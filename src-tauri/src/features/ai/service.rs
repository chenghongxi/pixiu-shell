use super::{model::*, runs::AiRuns, runtime, tools::Registry};
use crate::{features::terminal::Sessions, infra::events::EventSink};
use anyhow::{Context, Result, anyhow, ensure};
use reqwest::Client;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::watch;
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

pub(crate) struct AiService {
    pub(super) database: PathBuf,
    runs: AiRuns,
    pub(super) sessions: Arc<Sessions>,
    pub(super) pending: runtime::Pending,
    pub(super) environments: super::environment::Cache,
    pub(super) samples: crate::features::monitor::Samples,
}

impl AiService {
    pub(crate) fn new(
        database: PathBuf,
        sessions: Arc<Sessions>,
        samples: crate::features::monitor::Samples,
    ) -> Self {
        Self {
            database,
            sessions,
            samples,
            runs: Default::default(),
            pending: Default::default(),
            environments: Default::default(),
        }
    }
    pub(crate) fn cancel_terminal(&self, id: Uuid) {
        self.runs.cancel_terminal(id);
        self.environments.forget(Some(id));
        self.samples.forget(id);
    }
    pub(crate) fn cancel_all(&self) {
        self.runs.cancel_all();
        self.environments.forget(None);
    }
}

pub(crate) async fn ai_key_configured(gateway_id: Uuid) -> Result<bool> {
    tokio::task::spawn_blocking(move || crate::infra::credentials::ai_key_configured(gateway_id))
        .await?
}

pub(crate) async fn ai_key_save(
    gateway_id: Uuid,
    api_key: String,
    clear: Option<bool>,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        if clear == Some(true) {
            crate::infra::credentials::delete_ai_key(gateway_id)
        } else {
            crate::infra::credentials::save_ai_key(gateway_id, &api_key)
        }
    })
    .await?
}

pub(crate) async fn ai_chat(
    state: &AiService,
    known_hosts: PathBuf,
    mut request: AiRequest,
    channel: EventSink<Value>,
) -> Result<()> {
    request.validate()?;
    request.sanitize()?;
    if matches!(request.action, Action::Custom | Action::Diagnose) && !request.mcp_only {
        let ssh = state.sessions.is_local_ssh(request.terminal_id)?;
        ensure!(
            ssh || matches!(request.action, Action::Custom),
            "请先连接 SSH 终端后再自动排查"
        );
    }
    let run = state.runs.begin(request.request_id, request.terminal_id)?;
    let mut cancelled = run.receiver.clone();
    if *cancelled.borrow() {
        return Ok(());
    }
    let request_id = request.request_id;
    let result = tokio::select! {
        biased;
        _ = cancelled.changed() => Ok(()),
        result = runtime::run(state,known_hosts,request,&channel,run.receiver.clone()) => result,
    };
    state.pending.clear(request_id);
    result
}

pub(crate) async fn ai_models(
    state: &AiService,
    base_url: String,
    api_key: String,
    gateway_id: Option<Uuid>,
) -> Result<Vec<String>> {
    let api_key = Zeroizing::new(api_key);
    async {
        let endpoint = gateway_endpoint(&base_url, "models")?;
        let key = if api_key.trim().is_empty() {
            let id = gateway_id.context("请先填写 API Key")?;
            let database = state.database.to_path_buf();
            let preferences =
                tokio::task::spawn_blocking(move || crate::features::settings::load(&database))
                    .await??;
            let gateway = preferences
                .ai_gateways
                .iter()
                .find(|gateway| gateway.id == id)
                .context("AI 网关不存在，请重新填写 API Key")?;
            ensure!(
                gateway_endpoint(&gateway.base_url, "models")? == endpoint,
                "网关地址已变更，请重新填写 API Key"
            );
            tokio::task::spawn_blocking(move || crate::infra::credentials::read_ai_key(id))
                .await??
        } else {
            ensure!(
                api_key.len() <= 4096 && !api_key.contains(['\r', '\n']),
                "API Key 无效"
            );
            Zeroizing::new(api_key.trim().to_owned())
        };
        let response = gateway_client()?
            .get(endpoint)
            .bearer_auth(key.as_str())
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|_| anyhow!("获取模型列表失败，请检查网关地址和网络连接"))?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            anyhow::bail!("网关拒绝认证（HTTP 401），请核对 API Key、网关地址及模型列表接口权限");
        }
        if response.status() == reqwest::StatusCode::FORBIDDEN {
            anyhow::bail!("网关拒绝访问模型列表（HTTP 403），请检查 API Key 的接口权限");
        }
        ensure!(
            response.status().is_success(),
            "获取模型列表失败（HTTP {}），请检查网关地址和 API Key",
            response.status().as_u16()
        );
        let body: Value = response.json().await.context("模型列表响应格式错误")?;
        let data = body["data"].as_array().context("网关未返回有效模型列表")?;
        let mut models: Vec<String> = data
            .iter()
            .filter_map(|item| item["id"].as_str())
            .filter(|id| !id.trim().is_empty() && id.len() <= 256)
            .map(str::to_owned)
            .collect();
        models.sort();
        models.dedup();
        Ok(models)
    }
    .await
}

pub(crate) async fn ai_cancel(state: &AiService, request_id: Uuid) -> Result<()> {
    state.runs.cancel(request_id);
    Ok(())
}

pub(super) enum Output {
    Data(String),
    Services(super::builtin::cluster::Services, String),
    DirectorySummary {
        text: String,
        partial: bool,
        local: Option<String>,
    },
    Failed(String),
}

impl Output {
    pub fn report(&self, channel: &EventSink<Value>, step: &Value) -> Result<()> {
        let error = match self {
            Self::Failed(message) => Some(message.as_str()),
            Self::DirectorySummary { partial: true, .. } => Some("仅获得部分结果"),
            _ => None,
        };
        let mut payload = json!({"label":step["label"],"error":error});
        if let Self::DirectorySummary {
            local: Some(detail),
            ..
        } = self
        {
            payload["localDirectory"] = json!(detail);
        }
        channel.send(json!({"eventType":"tool_result","payload":payload}))
    }
}

fn directory_output(path: &str, code: i32, bytes: &[u8]) -> Output {
    let partial = code != 0;
    let reason = match code {
        0 => "",
        124 | 137 => "目录统计超时",
        1 => "部分目录不可读或统计失败",
        -1 => "SSH 读取中断",
        -2 => "目录结果过长",
        _ => return ssh_failure(code, bytes),
    };
    // An interrupted record may contain arbitrary text. Only consume whole NUL frames.
    let bytes = if partial {
        bytes
            .iter()
            .rposition(|&b| b == 0)
            .map_or(&[][..], |end| &bytes[..=end])
    } else {
        bytes
    };
    let raw = String::from_utf8_lossy(bytes);
    match super::metrics::directories(path, &raw, partial) {
        Some((mut text, local)) => {
            if partial {
                text.push_str(&format!(
                    "\n{reason}，排名仅含已统计目录，不能确定完整排名。"
                ));
            }
            Output::DirectorySummary {
                text,
                partial,
                local,
            }
        }
        None if partial => Output::Failed(reason.into()),
        None => Output::Failed("无法验证目录统计输出".into()),
    }
}

fn scan_directory(
    session: &ssh2::Session,
    channel: &mut ssh2::Channel,
    path: &str,
    events: &EventSink<Value>,
    check: impl Fn() -> Result<()>,
) -> Result<Output> {
    use std::io::{ErrorKind, Read};
    let start = Instant::now();
    let mut last = 0;
    let mut count = 0;
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 8192];
    // No output is normal while du is descending a large subtree. Poll the
    // independent SSH session so silence never blocks progress or cancellation.
    session.set_blocking(false);
    let result = (|| -> Result<Option<i32>> {
        loop {
            check()?;
            let elapsed = start.elapsed().as_secs();
            if elapsed >= super::tools::SCAN_SECONDS + 4 {
                return Ok(Some(124));
            }
            if elapsed > last {
                last = elapsed;
                let message = format!("正在统计 {path} · 已用 {elapsed} 秒 · 已返回 {count} 项");
                events.send(json!({"eventType":"status","payload":{"message":message}}))?;
            }
            match channel.read(&mut buffer) {
                Ok(0) => return Ok(None),
                Ok(n) => {
                    if bytes.len() + n > 1024 * 1024 {
                        return Ok(Some(-2));
                    }
                    count += buffer[..n].iter().filter(|&&b| b == 0).count();
                    bytes.extend_from_slice(&buffer[..n]);
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => return Ok(Some(-1)),
            }
        }
    })();
    session.set_blocking(true);
    let _ = channel.send_eof();
    let code = match result? {
        Some(code) => code,
        None => channel
            .wait_close()
            .and_then(|_| channel.exit_status())
            .unwrap_or(-1),
    };
    Ok(directory_output(path, code, &bytes))
}

fn ssh_failure(code: i32, bytes: &[u8]) -> Output {
    // Never concatenate stderr into the automatic model or UI response.
    let message = String::from_utf8_lossy(bytes).to_ascii_lowercase();
    let cause = if code == 127 {
        "命令未安装或不在 PATH 中"
    } else if code == 126
        || message.contains("permission denied")
        || message.contains("not permitted")
    {
        "当前用户权限不足，不要尝试提权"
    } else if message.contains("cannot connect to the docker daemon")
        || message.contains("connection refused")
    {
        "服务连接失败，请检查服务状态"
    } else if message.contains("unknown flag")
        || message.contains("invalid option")
        || message.contains("unrecognized option")
    {
        "当前版本不支持该参数"
    } else {
        "查询失败，未获得有效数据"
    };
    Output::Failed(format!("{cause}（退出码 {code}）"))
}

fn transient_connection(error: &anyhow::Error) -> bool {
    use std::io::ErrorKind;
    error.chain().any(|cause| {
        cause.downcast_ref::<std::io::Error>().is_some_and(|e| {
            matches!(
                e.kind(),
                ErrorKind::TimedOut
                    | ErrorKind::ConnectionReset
                    | ErrorKind::ConnectionAborted
                    | ErrorKind::Interrupted
            )
        })
    })
}

pub(super) struct Sample {
    pub output: Output,
    pub at: u64,
}

impl Sample {
    pub fn new(output: Output) -> Self {
        Self {
            output,
            at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        }
    }
}

pub(super) async fn collect(
    state: &AiService,
    known_hosts: PathBuf,
    terminal_id: Uuid,
    cancelled: watch::Receiver<bool>,
    steps: Vec<(Value, Option<super::builtin::cluster::Route>)>,
    events: EventSink<Value>,
    connection: &mut Option<crate::infra::ssh::Connection>,
) -> Result<Vec<Sample>> {
    use std::io::Read;
    ensure!(
        (1..=3).contains(&steps.len())
            && steps
                .iter()
                .all(|(s, _)| s["kind"] == "builtin" || s["kind"] == "freeform"),
        "SSH 工具无效"
    );
    let sessions = Arc::clone(&state.sessions);
    let database = state.database.clone();
    let cached = connection.take();
    let (results, reusable) = tokio::task::spawn_blocking(move || -> Result<_> {
        let check = || -> Result<()> {
            ensure!(
                !*cancelled.borrow()
                    && cancelled.has_changed().is_ok()
                    && sessions.is_local_ssh(terminal_id)?,
                "排查已停止或终端已关闭"
            );
            Ok(())
        };
        check()?;
        ensure!(
            crate::features::settings::load(&database)?.ai_agent_enabled,
            "SSH Agent 已关闭"
        );
        let host = sessions.ssh_host(terminal_id)?;
        let connect = || {
            events.send(json!({"eventType":"status","payload":{"message":"正在连接后台 SSH…"}}))?;
            let started = Instant::now();
            let result = crate::infra::ssh::connect_session_silent_with_io(
                &host,
                &known_hosts,
                Duration::from_secs(15),
            );
            events.send(json!({"eventType":"timing","payload":{"phase":"ssh","ms":started.elapsed().as_millis()}}))?;
            result
        };
        let session = match cached
            .filter(|s| s.authenticated() && !s.send_stalled())
            .map(Ok)
            .unwrap_or_else(connect)
        {
            Err(error) if transient_connection(&error) => {
                check()?;
                connect()
            }
            result => result,
        }
        .context("无法建立后台 SSH 连接，请检查连接状态和主机配置")?;
        let mut results = Vec::new();
        let mut healthy = true;
        for (step, route) in steps {
            check()?;
            events.send(json!({"eventType":"tool_start","payload":step}))?;
            let read = || -> Result<Output> {
                if step["kind"] == "builtin" && step["sshService"].is_string() {
                    return Ok(match super::builtin::ssh::query(&session, &step, route.as_ref()) {
                        Ok(output) => output,
                        Err(error) if route.is_some() || error.is::<ssh2::Error>() || error.is::<std::io::Error>() => return Err(error),
                        Err(_) if step["name"] == "ssh_k8s_services" => Output::Failed("无法完整读取集群 Service，请核对 kubectl 当前上下文和列举 Service 的权限。不能据此判断是否部署 Prometheus。".into()),
                        Err(_) => Output::Failed("未能验证当前 SSH 用户的服务访问。请核对目标、客户端及只读授权，不能据此判断服务异常或改查其他目标。".into()),
                    });
                }
                let mut channel = session.channel_session()?;
                let scan = step["name"] == "get_directory_usage";
                channel.handle_extended_data(if scan {
                    ssh2::ExtendedData::Ignore
                } else {
                    ssh2::ExtendedData::Merge
                })?;
                let line = step["command"].as_str().context("工具命令缺失")?;
                channel.exec(&format!("LC_ALL=C {line}"))?;
                if scan {
                    return scan_directory(
                        &session,
                        &mut channel,
                        step["arguments"]["path"].as_str().context("缺少统计路径")?,
                        &events,
                        check,
                    );
                }
                channel.send_eof()?;
                let mut bytes = Vec::new();
                // Container hosts can have hundreds of overlay mounts in df output.
                let limit = if step["name"] == "get_disk_usage" {
                    1024 * 1024
                } else {
                    65536
                };
                channel.by_ref().take(limit + 1).read_to_end(&mut bytes)?;
                if bytes.len() as u64 > limit {
                    return Ok(Output::Failed("结果过长，请缩小查询范围".into()));
                }
                channel.wait_close()?;
                let code = channel.exit_status()?;
                Ok(if code == 0 {
                    Output::Data(String::from_utf8_lossy(&bytes).trim().to_owned())
                } else {
                    ssh_failure(code, &bytes)
                })
            };
            let output = read();
            check()?;
            healthy &= output.is_ok();
            let output = output.unwrap_or_else(|e| {
                let message = if transient_connection(&e) {
                    "SSH 连接超时或中断，未取得完整结果。"
                } else {
                    "SSH 通道异常，未取得完整结果，勿重复执行原命令"
                };
                Output::Failed(message.into())
            });
            output.report(&events, &step)?;
            results.push(Sample::new(output));
        }
        Ok((results, healthy.then_some(session)))
    })
    .await??;
    *connection = reusable;
    Ok(results)
}

fn gateway_endpoint(base: &str, resource: &str) -> Result<Url> {
    ensure!(base.len() <= 2048, "AI 网关地址过长");
    let mut endpoint = Url::parse(base.trim()).context("AI 网关地址无效")?;
    ensure!(
        matches!(endpoint.scheme(), "http" | "https")
            && endpoint.host().is_some()
            && endpoint.username().is_empty()
            && endpoint.password().is_none()
            && endpoint.query().is_none()
            && endpoint.fragment().is_none(),
        "AI 网关地址无效"
    );
    let path = endpoint.path().trim_end_matches('/');
    endpoint.set_path(&format!("{path}/{resource}"));
    Ok(endpoint)
}

fn gateway_client() -> Result<Client> {
    static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    Ok(CLIENT.get_or_init(|| client).clone())
}

pub(super) fn chat_endpoint(
    preferences: &crate::features::settings::Preferences,
    request: &AiRequest,
) -> Result<(Uuid, Url)> {
    let gateway = preferences
        .ai_gateways
        .iter()
        .find(|g| Some(g.id) == preferences.active_ai_gateway_id)
        .context("请先在设置 > AI 中选择网关")?;
    ensure!(
        !gateway.model.trim().is_empty(),
        "请先在设置 > AI 中填写模型名称"
    );
    request.check_gateway(gateway.id, &gateway.base_url, &gateway.model)?;
    Ok((
        gateway.id,
        gateway_endpoint(&gateway.base_url, "chat/completions")?,
    ))
}

pub(super) async fn run_local_chat(
    preferences: &crate::features::settings::Preferences,
    request: &AiRequest,
    channel: &EventSink<Value>,
    registry: Option<&Registry>,
) -> Result<Value> {
    let phase = if request.final_only {
        "正在整理回答…"
    } else if request.context.has_results() {
        "正在分析采集结果…"
    } else if request.context.guidance.is_empty() {
        "正在准备请求…"
    } else {
        "正在核对排查计划…"
    };
    channel.send(json!({"eventType":"status","payload":{"message":phase}}))?;
    let (gateway_id, endpoint) = chat_endpoint(preferences, request)?;
    let base = request.gateway_body()?;
    if matches!(request.action, Action::Explain) {
        ensure!(preferences.ai_mysql_explain, "MySQL 执行计划工具已关闭");
    }
    let mut compatibility = preferences.ai_agent_compatibility || request.context.compatibility;
    let key_task =
        tokio::task::spawn_blocking(move || crate::infra::credentials::read_ai_key(gateway_id));
    let mut body = agent_body(base, request, registry, compatibility);
    let key = key_task.await??;
    let mut stream = Some(!compatibility || registry.is_none());
    loop {
        if let Some(enabled) = stream {
            body["stream"] = json!(enabled);
        } else {
            body.as_object_mut().unwrap().remove("stream");
        }
        if registry.is_some() && !request.context.has_results() {
            let message = if request.context.correcting() {
                "正在等待模型校正排查计划…"
            } else {
                "正在等待模型响应…"
            };
            channel.send(json!({"eventType":"status","payload":{"message":message}}))?;
        }
        let started = Instant::now();
        let reply = async {
            let response = post_chat(endpoint.clone(), key.as_str(), &body).await?;
            let status = response.status();
            // Planning drafts may be rejected by the evidence check.
            use super::provider::Stream;
            let progress = match registry {
                None => Stream::Answer(channel),
                Some(_) if !request.context.has_results() => Stream::Plan(channel, started),
                Some(_) => Stream::Silent,
            };
            let response = super::provider::response(response, progress).await;
            Ok::<_, anyhow::Error>((status, response))
        }
        .await;
        if registry.is_some() {
            let phase = if request.context.correcting() {
                "correct"
            } else {
                "model"
            };
            channel.send(json!({"eventType":"timing","payload":{"phase":phase,"ms":started.elapsed().as_millis()}}))?;
        }
        let (status, response) = reply?;
        if matches!(status.as_u16(), 400 | 422)
            && body.get("stream").is_some()
            && response.as_ref().is_ok_and(|r| {
                r["error"]["param"] == "stream"
                    || r["error"]["message"]
                        .as_str()
                        .is_some_and(|s| s.to_lowercase().contains("stream"))
            })
        {
            stream = None;
            continue;
        }
        if registry.is_some()
            && !compatibility
            && response
                .as_ref()
                .is_ok_and(|v| unsupported_tools(status.as_u16(), v))
        {
            compatibility = true;
            let base = request.gateway_body()?;
            body = agent_body(base, request, registry, compatibility);
            stream = None;
            continue;
        }
        ensure!(
            status.is_success(),
            "AI 网关拒绝请求（HTTP {}）",
            status.as_u16()
        );
        let response = response.context("AI 网关响应格式错误")?;
        let message = &response["choices"][0]["message"];
        if let Some(tools) = registry {
            let mut plan = tools
                .plan(message, compatibility)
                .unwrap_or_else(|_| json!({"invalid":true}));
            plan["compatibility"] = json!(compatibility);
            return Ok(plan);
        }
        let reply = message["content"]
            .as_str()
            .context("AI 网关未返回回复内容")?;
        return Ok(json!({"conclusion":reply}));
    }
}

fn agent_body(
    mut body: Value,
    request: &AiRequest,
    registry: Option<&Registry>,
    compatibility: bool,
) -> Value {
    if let Some(registry) = registry {
        if !request.mcp_only
            && !request.context.has_results()
            && let Some(env) = &registry.environment
        {
            super::environment::planning_hint(&mut body, env);
        }
        if !request.final_only
            && !request.mcp_only
            && let Some(env) = &registry.environment
        {
            let system = body["messages"][0]["content"].as_str().unwrap_or_default();
            body["messages"][0]["content"] = json!(format!(
                "{system}\nSSH 查询条件（仅供选工具，非实时证据）：{}。",
                super::builtin::ssh::monitoring_hint(env)
            ));
        }
        let tools = registry.agent_tools(request, compatibility);
        if !request.final_only && !request.mcp_only {
            let system = body["messages"][0]["content"].as_str().unwrap_or_default();
            body["messages"][0]["content"] = json!(format!(
                "{system}\n_goals 只在第一个查询中列出，后续仅补充新目标。整机指标省略 subject。额外命令用 other。needs 只能选：{}。\
                先区分对象层级，每个对象和层级单独列目标。整机排行才用 get_processes（processes）；容器资源用 get_container_stats。\
                指定进程或服务的 CPU、RSS、PID、进程情况用 get_process_usage（process_usage，subject 与 process 均填实际短名）。\
                短名未知先 get_process_groups 按前缀发现，再用实际短名追加定向采样目标。若多个短名可能对应同一服务，分别核对，勿猜测通用运行时的归属。\
                问服务内部指标，或同时问服务内存与进程时，按需用 get_system_info 发现入口，优先补查同一目标已开放的对应服务指标，单独列目标；只问进程时不扩大采集。\
                工具不可用或实例不明时明确缺口，不用排行、发现结果或其他实例替代。",
                super::context::CAPABILITIES.join(",")
            ));
        }
        if compatibility {
            use_json_tools(&mut body, Value::Array(tools));
        } else {
            body["tools"] = Value::Array(tools);
        }
    }
    request.context.append(&mut body, compatibility);
    body
}

fn unsupported_tools(status: u16, response: &Value) -> bool {
    if !matches!(status, 400 | 422) {
        return false;
    }
    let error = &response["error"];
    let message = error["message"].as_str().unwrap_or_default().to_lowercase();
    (error["param"] == "tools" || message.contains("tool") || message.contains("function calling"))
        && (error["code"] == "unsupported_parameter"
            || [
                "not support",
                "unsupported",
                "not allowed",
                "unknown parameter",
                "unrecognized",
                "不支持",
            ]
            .iter()
            .any(|phrase| message.contains(phrase)))
}

fn use_json_tools(body: &mut Value, tools: Value) {
    let system = body["messages"][0]["content"].as_str().unwrap_or_default();
    body["messages"][0]["content"] = json!(format!(
        "{system}\n仅返回 JSON。_goals 改用顶层 goals，对象目标另含 subject。首轮无需采集：{{\"source\":\"knowledge|history|provided|clarify 四选一\",\"conclusion\":\"回答\"}}；采集：{{\"goals\":[{{\"target\":\"目标\",\"needs\":[\"space\"]}}],\"reason\":\"目的\",\"calls\":[{{\"name\":\"工具名\",\"arguments\":{{}}}}]}}；结束：{{\"conclusion\":\"中文结论\",\"checks\":[{{\"goal\":1,\"evidence\":[1]}}]}}。可用工具：{tools}"
    ));
}

async fn post_chat(endpoint: Url, key: &str, body: &Value) -> Result<reqwest::Response> {
    gateway_client()?
        .post(endpoint)
        .bearer_auth(key)
        .json(body)
        .timeout(Duration::from_secs(90))
        .send()
        .await
        .context("本机 AI 网关请求失败")
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture(action: &str, scope: &str) -> Value {
        json!({
            "requestId": Uuid::new_v4(),
            "terminalId": Uuid::new_v4(),
            "action": action, "scope": scope, "include": {},
            "gatewayId": Uuid::nil(), "gatewayUrl":"http://localhost", "model":"test",
            "hostName": "", "hostIp": "",
            "prompt": "继续",
            "recentOutput": "", "selectedText": "", "currentCommand": "", "cwd": ""
        })
    }
    fn payload(value: Value) -> Result<Value> {
        serde_json::from_value::<AiRequest>(value)?.gateway_body()
    }

    #[test]
    fn rejects_mixed_sources_and_unapproved_extras() -> Result<()> {
        let mut selection = fixture("custom", "selection");
        assert!(payload(selection.clone()).is_err());
        selection["selectedText"] = json!("SELECTED");
        selection["commandIntent"] = json!("explain");
        let body = payload(selection.clone())?;
        assert!(
            body["messages"][1]["content"]
                .as_str()
                .unwrap()
                .contains("SELECTED")
        );
        assert!(body.get("tools").is_none());
        for (field, value) in [
            ("action", json!("diagnose")),
            ("environmentId", json!(Uuid::new_v4())),
            ("attachments", json!([{"text":"extra"}])),
        ] {
            let mut mixed = selection.clone();
            mixed[field] = value;
            assert!(payload(mixed).is_err());
        }
        let mut dirty = serde_json::from_value::<AiRequest>(selection.clone())?;
        dirty.selected_text = "redis-cli -a example".into();
        assert!(dirty.sanitize().is_err());
        for field in [
            "hostName",
            "hostIp",
            "cwd",
            "currentCommand",
            "history",
            "recentOutput",
            "evidence",
        ] {
            let mut mixed = selection.clone();
            mixed[field] = json!("private");
            assert!(payload(mixed).is_err(), "{field}");
        }
        let mut recent = fixture("custom", "recent");
        recent["recentOutput"] = json!(" \n\t");
        assert!(payload(recent.clone()).is_err());
        recent["recentOutput"] = json!("disk full");
        recent["cwd"] = json!("/private");
        assert!(payload(recent.clone()).is_err());
        recent["include"]["cwd"] = json!(true);
        assert!(payload(recent.clone())?.to_string().contains("/private"));
        recent["selectedText"] = json!("another source");
        assert!(payload(recent).is_err());
        let mut chat = fixture("chat", "none");
        chat["history"] = json!("earlier");
        assert!(payload(chat.clone()).is_err());
        chat["include"]["history"] = json!(true);
        assert!(payload(chat.clone())?.to_string().contains("earlier"));
        chat["hostIp"] = json!("private");
        assert!(payload(chat).is_err());
        let mut diagnosis = fixture("diagnose", "none");
        diagnosis["evidence"] = json!("approved result");
        assert!(payload(diagnosis.clone()).is_err());
        diagnosis["include"]["evidence"] = json!(true);
        assert!(payload(diagnosis.clone()).is_err());
        diagnosis["evidence"] = json!("");
        diagnosis["history"] = json!("private");
        assert!(payload(diagnosis).is_err());
        Ok(())
    }

    #[test]
    fn stop_before_run_id_is_retained_and_duplicate_requests_are_rejected() -> Result<()> {
        let runs = AiRuns::default();
        let id = Uuid::new_v4();
        let terminal = Uuid::new_v4();
        runs.cancel(id);
        let run = runs.begin(id, terminal)?;
        assert!(*run.receiver.borrow());
        assert!(runs.begin(Uuid::new_v4(), terminal).is_err());
        runs.cancel(id);
        assert!(*run.receiver.borrow());
        drop(run);
        assert!(runs.begin(Uuid::new_v4(), terminal).is_ok());
        Ok(())
    }
}
