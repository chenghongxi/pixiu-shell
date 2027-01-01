use super::{
    metrics,
    model::{Action, AiRequest},
    policy::{self, Budget},
    projection::Views,
    runs::Instruction,
    service::{self, AiService, Output},
    tools::Registry,
};
use crate::{features::settings::Preferences, infra::events::EventSink};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot, watch};
use uuid::Uuid;

type Approval = (Uuid, oneshot::Sender<Vec<String>>);

#[derive(Default)]
pub(super) struct Pending(Mutex<HashMap<Uuid, Approval>>);

impl Pending {
    pub fn clear(&self, id: Uuid) {
        self.0.lock().unwrap().remove(&id);
    }
    async fn ask(
        &self,
        id: Uuid,
        channel: &EventSink<Value>,
        payload: Value,
    ) -> Result<Vec<String>> {
        let (tx, rx) = oneshot::channel();
        let ticket = Uuid::new_v4();
        self.0.lock().unwrap().insert(id, (ticket, tx));
        channel.send(json!({"eventType":"approval_required","ticket":ticket,"payload":payload}))?;
        Ok(tokio::time::timeout(Duration::from_secs(600), rx)
            .await
            .context("审批已超时")??)
    }
    fn answer(&self, id: Uuid, ticket: Uuid, value: Vec<String>) -> Result<()> {
        let mut pending = self.0.lock().unwrap();
        ensure!(
            pending.get(&id).is_some_and(|(token, _)| *token == ticket),
            "审批已失效"
        );
        let (_, tx) = pending.remove(&id).unwrap();
        tx.send(value).map_err(|_| anyhow::anyhow!("任务已结束"))
    }
}

pub(crate) fn ai_respond(
    state: &AiService,
    request_id: Uuid,
    ticket: Uuid,
    value: Vec<String>,
) -> Result<()> {
    state.pending.answer(request_id, ticket, value)
}

async fn settings(state: &AiService) -> Result<Preferences> {
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || crate::features::settings::load(&path)).await?
}

async fn recheck(
    state: &AiService,
    request: &AiRequest,
    initial: &Preferences,
) -> Result<Preferences> {
    let current = settings(state).await?;
    ensure!(
        current.ai_agent_enabled
            && initial.ai_agent_auto_run == current.ai_agent_auto_run
            && initial.ai_agent_text == current.ai_agent_text
            && initial.ai_agent_commands == current.ai_agent_commands
            && initial.ai_agent_auto_commands == current.ai_agent_auto_commands
            && initial.ai_agent_review_commands == current.ai_agent_review_commands
            && initial.ai_agent_compatibility == current.ai_agent_compatibility
            && initial.ai_mcp_servers == current.ai_mcp_servers
            && initial.ai_agent_limit == current.ai_agent_limit,
        "工具授权已变化，请重新发起任务"
    );
    service::chat_endpoint(&current, request)?;
    ensure!(
        request.mcp_only || state.sessions.is_local_ssh(request.terminal_id)?,
        "来源会话已变化"
    );
    Ok(current)
}

fn publish(
    channel: &EventSink<Value>,
    payload: Value,
    status: &str,
    reason: Option<&str>,
) -> Result<()> {
    channel.send(json!({"eventType":"assistant_message","payload":payload}))?;
    channel.send(json!({"eventType":"run_finished","payload":{"status":status,"reason":reason}}))
}

fn finish(channel: &EventSink<Value>, content: &str, stopped: bool) -> Result<()> {
    publish(
        channel,
        json!({"content":content}),
        if stopped { "stopped" } else { "completed" },
        None,
    )
}

fn partial(channel: &EventSink<Value>, request: &AiRequest, reason: &str) -> Result<()> {
    let text = request.context.partial_report(reason);
    publish(channel, json!({"content":text}), "partial", None)
}

struct RunClock {
    started: Instant,
    paused: Duration,
    explore_until: Duration,
}

impl RunClock {
    const INITIAL: Duration = Duration::from_secs(60);
    const MAX_EXPLORE: Duration = Duration::from_secs(120);
    const SUMMARY: Duration = Duration::from_secs(40);

    fn elapsed(&self) -> Duration {
        self.started.elapsed().saturating_sub(self.paused)
    }

    fn summarizing(&self) -> bool {
        self.elapsed() >= self.explore_until
    }

    fn progressed(&mut self) {
        self.explore_until = self
            .explore_until
            .max(self.elapsed() + Duration::from_secs(35))
            .min(Self::MAX_EXPLORE);
    }

    fn allowance(&self, final_only: bool) -> Duration {
        // Accept a conclusion already in flight without spending the entire summary window.
        let grace = if final_only {
            Self::SUMMARY
        } else {
            Duration::from_secs(10)
        };
        (self.explore_until + grace).saturating_sub(self.elapsed())
    }
}

pub(super) async fn run(
    state: &AiService,
    known_hosts: PathBuf,
    mut request: AiRequest,
    channel: &EventSink<Value>,
    cancelled: watch::Receiver<bool>,
    instructions: &mut mpsc::Receiver<Instruction>,
) -> Result<()> {
    let initial = settings(state).await?;
    if !matches!(request.action, Action::Diagnose) {
        let reply = service::run_local_chat(&initial, &request, channel, None).await?;
        return finish(
            channel,
            reply["conclusion"].as_str().context("未收到回答")?,
            false,
        );
    }
    ensure!(initial.ai_agent_enabled, "Agent 已关闭");
    ensure!(
        !request.comparison || initial.ai_agent_auto_run,
        "多主机对比需要开启只读自动采集"
    );
    request.prepare_pages();
    let host_id = if request.mcp_only {
        None
    } else {
        state.sessions.ssh_host(request.terminal_id)?.id
    };
    let monitor = || state.samples.read(request.terminal_id, host_id?);
    let mut registry = if request.mcp_only {
        Registry::external()
    } else {
        let mut registry = Registry::host(initial.ai_agent_commands && !request.comparison);
        if !request.comparison && initial.ai_agent_commands && initial.ai_agent_review_commands {
            registry.enable_review();
        }
        if monitor().is_some() {
            registry.enable_monitor();
        }
        registry.environment = state.environments.read(&request);
        registry
    };
    registry.directory.configure(
        !request.mcp_only,
        host_id,
        if request.comparison {
            &[]
        } else {
            &initial.ai_mcp_servers
        },
    );
    ensure!(
        !request.mcp_only || !registry.definitions().is_empty(),
        "暂无可用的 MCP 工具，请检查服务与授权"
    );
    request.context.previous = state.evidence.restore(&request, &mut registry.prior);
    let mut gateway = Gateway {
        state,
        initial: &initial,
        channel,
        known_hosts,
        cancelled,
        instructions,
        budget: Budget::default(),
        restricted: false,
        clock: RunClock {
            started: Instant::now(),
            paused: Duration::ZERO,
            explore_until: RunClock::INITIAL,
        },
        ssh: None,
        views: Views::default(),
    };
    if let Some(check) = request.repeat_check.take() {
        ensure!(
            !request.mcp_only && !request.comparison,
            "复查仅适用于当前 SSH 会话"
        );
        let plan = registry
            .repeat_plan(&check)
            .context("该检查不可复查或已不可用")?;
        if !gateway.execute(&mut request, &mut registry, &plan).await? {
            return finish(channel, "已取消复查。", true);
        }
        recheck(state, &request, &initial).await?;
        return finish(
            channel,
            if request.context.entries().any(|item| item.trusted()) {
                "复查采样完成。"
            } else {
                "未取得同口径样本，无法判断是否恢复。"
            },
            false,
        );
    }
    let mut turns = 0u32;
    let mut recovered = false;
    let mut followups = 0;
    loop {
        turns += 1;
        if turns > u32::from(initial.ai_agent_limit) * 2 + 6 {
            return partial(channel, &request, "达到分析轮次上限。");
        }
        let current;
        let prefs = if turns == 1 {
            &initial
        } else {
            current = recheck(state, &request, &initial).await?;
            &current
        };
        let has_samples = request.context.has_results();
        if gateway.clock.summarizing() && has_samples && !request.final_only {
            request.final_only = true;
            request
                .context
                .guidance
                .push_str("排查时间已到，仅汇总已取得的证据，明确尚未核实的部分。");
            channel.send(
                json!({"eventType":"status","payload":{"message":"正在汇总已采集的证据…"}}),
            )?;
        }
        let allowance = gateway.clock.allowance(request.final_only);
        if allowance.is_zero() {
            return partial(channel, &request, "已到分析时限，以下仅保留已核实的采样。");
        }
        request.context.remaining = Some(gateway.budget.remaining(initial.ai_agent_limit));
        let proposed = tokio::select! {
            biased;
            Some(instruction) = gateway.instructions.recv() => {
                request.context.steer(instruction.text);
                channel.send(json!({"eventType":"status","payload":{"message":"已收到追加要求，正在调整计划…"}}))?;
                let _ = instruction.applied.send(());
                continue;
            }
            result = tokio::time::timeout(allowance,service::run_local_chat(prefs, &request, channel, Some(&registry))) => match result {
                Ok(reply) => reply,
                Err(_) if has_samples && !request.final_only => continue,
                Err(_) => return partial(channel,&request,"模型未在时限内返回，以下仅保留已核实的采样。"),
            },
        };
        let plan = match proposed {
            Ok(plan) => plan,
            Err(error) if !recovered && service::transient_model_failure(&error) => {
                recovered = true;
                channel.send(json!({"eventType":"status","payload":{"message":"模型连接暂时不可用，正在重试…","detail":"仅重试本次模型请求，保留已采集证据"}}))?;
                tokio::time::sleep(Duration::from_millis(750)).await;
                continue;
            }
            Err(error) if request.context.has_results() => {
                recheck(state, &request, &initial).await?;
                let reason = service::failure_reason(&error);
                let stage = if request.context.entries().all(|o| {
                    matches!(
                        o.step["name"].as_str(),
                        Some("get_system_info" | "ssh_k8s_services")
                    )
                }) {
                    "仅尝试了环境或入口探测，未采集业务指标。"
                } else {
                    "未完成分析，已采集的结果可在工具记录中查看。"
                };
                return partial(channel, &request, &format!("{reason}。{stage}"));
            }
            Err(error) => return Err(error),
        };
        request.context.compatibility = plan["compatibility"] == true;
        if request.final_only && !plan["conclusion"].is_string() {
            return partial(channel, &request, "模型未返回完整结论，已保留可用采样。");
        }
        if gateway.clock.summarizing() && !plan["conclusion"].is_string() {
            if has_samples {
                continue;
            }
            return partial(channel, &request, "本次未取得有效采样，请稍后重试。");
        }
        if let Some(args) = plan.get("read") {
            let (handle, calls, pending) = match request.context.pages.batch(args) {
                Ok(batch) => batch,
                Err(error) => {
                    if request
                        .context
                        .retry(&format!("{error}，请使用已读材料或核对本轮编号。"))
                    {
                        continue;
                    }
                    return partial(channel, &request, "无法读取指定片段，已停止重复请求。");
                }
            };
            if let Some(label) = pending {
                let step = json!({"name":"tool_output_read","kind":"document",
                    "callId":handle,"label":label,"command":label});
                if gateway
                    .approve(&mut request, &[step], &Value::Null)
                    .await?
                    .is_empty()
                {
                    continue;
                }
            }
            request.context.pages.read(handle, calls);
            request.context.guidance.clear();
            channel.send(
                json!({"eventType":"status","payload":{"message":"正在分析本轮材料片段…"}}),
            )?;
            continue;
        }
        for entry in plan["discover"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            recheck(state, &request, &initial).await?;
            channel.send(
                json!({"eventType":"status","payload":{"message":"正在连接所选 MCP 服务…"}}),
            )?;
            let guide = registry.directory.load(entry, &mut registry.mcp).await;
            request.context.discovery.push(guide);
        }
        if plan["steps"].as_array().is_some_and(Vec::is_empty) {
            continue;
        }
        if let Some(text) = plan["conclusion"].as_str() {
            ensure!(!text.trim().is_empty(), "AI 未返回排查结论");
            let missing = request.investigation_gap(&plan);
            if let Some(reason) = missing
                && plan["finding"] != "blocked"
                && !request.final_only && !gateway.restricted && !request.comparison
                && !gateway.clock.summarizing() && !request.context.correcting()
                && followups < 2
                && request.context.retry(&format!("{reason} 尊重用户的采集限制。仅在原目标、时间和授权范围内补查未尝试的直接证据；没有新路径时用 blocked 说明限制，不重复采集。"))
            {
                followups += 1;
                channel.send(json!({"eventType":"status","payload":{"message":"正在补查原因…","detail":reason}}))?;
                continue;
            }
            if request.context.has_results() {
                let (metrics, rejected) = request.context.metrics(&plan);
                let note = (rejected > 0).then(|| {
                    format!(
                        "已略去 {rejected} 项无法核实的指标。正文为模型分析，请以采样记录为准。"
                    )
                });
                let gap = if gateway.restricted {
                    Some("部分采集或回传受限")
                } else if rejected > 0 {
                    Some("部分指标引用未通过校验")
                } else {
                    request.context.evidence_gap(&plan).or(missing)
                };
                publish(
                    channel,
                    json!({"content":text,"metrics":metrics,"note":note}),
                    if gap.is_some() {
                        "partial"
                    } else {
                        "completed"
                    },
                    gap,
                )?;
                if !gateway.restricted {
                    state.evidence.conclude(&request, &plan, gap.is_some());
                }
                return Ok(());
            }
            if missing.is_some() {
                return publish(
                    channel,
                    json!({"content":text}),
                    "partial",
                    Some("仅分析了提供的材料，尚未通过现场采集核实原因"),
                );
            }
            if plan["source"].is_string() {
                if plan["source"] == "unavailable" {
                    return partial(channel, &request, text);
                }
                if plan["source"] == "history" && request.history.trim().is_empty() {
                    return partial(channel, &request, "当前上下文没有可用的历史记录。");
                }
                if !plan["chart"].is_null() {
                    if let Some(chart) = request.context.chart(&plan["chart"]) {
                        return publish(
                            channel,
                            json!({"content":text,"chart":chart}),
                            "completed",
                            None,
                        );
                    }
                    if request.context.retry("未匹配到历史曲线。仅引用已提供的 chartId 和对应 chartNames 的完整名称，不重采；无匹配时请澄清。") {
                        continue;
                    }
                    return partial(
                        channel,
                        &request,
                        "无法匹配历史曲线，请确认对象和时间范围。",
                    );
                }
                return finish(channel, text, false);
            }
            if request.context.pages.has_reads() {
                return finish(channel, text, false);
            }
            if request.context.retry("尚未开始采集。按语义选择：无需采集请用 answer_from_context（含 source），查询实时状态请先调用所需工具。") {
                    channel.send(
                        json!({"eventType":"status","payload":{"message":"正在核对采集需求…"}}),
                    )?;
                    continue;
                }
            return partial(
                channel,
                &request,
                "模型未能区分历史回答和实时查询，本轮没有执行工具。",
            );
        }
        if plan["invalid"] == true {
            let reason = plan["reason"].as_str().unwrap_or("工具调用无效");
            channel.send(json!({"eventType":"status","payload":{
                "message":"正在校正工具参数…","detail":reason
            }}))?;
            if request.context.retry(&format!(
                "{reason}，本轮没有执行。请核对已注册工具及参数，勿请求未授权操作。"
            )) {
                continue;
            }
            if !request.context.has_results() {
                return partial(channel, &request, &format!("{reason}，本轮未执行工具。"));
            }
            if request.context.pending_discovery()
                && request
                    .context
                    .entries()
                    .all(|o| o.step["name"] == "get_system_info")
            {
                return partial(
                    channel,
                    &request,
                    "仅完成环境探测，后续工具调用未通过校验，未采集到服务数据。",
                );
            }
            request.final_only = true;
            continue;
        }
        if request.context.goal.is_none() && !plan["goal"].is_null() {
            request.context.goal = Some(serde_json::from_value(plan["goal"].clone())?);
        }
        request.context.investigate |= plan["investigate"] == true;
        if !request.context.has_results()
            && request.context.correcting()
            && let Some(goal) = request.context.goal
            && plan["steps"]
                .as_array()
                .is_some_and(|steps| steps.iter().all(|s| !goal.allows(s)))
        {
            return partial(
                channel,
                &request,
                "本次计划只有当前状态查询，无法核实历史情况。未执行采集。",
            );
        }
        if !gateway.execute(&mut request, &mut registry, &plan).await? {
            return finish(channel, "排查已停止。", true);
        }
        if let Some(name) = plan["follow"]["name"].as_str()
            && gateway.instructions.is_empty()
            && !gateway.clock.summarizing()
            && !request.final_only
            && registry.environment.is_some()
            && request
                .context
                .entries()
                .last()
                .is_some_and(|o| o.step["name"] == "get_system_info" && o.usable())
            && let Some(next) = registry.builtin_plan(name, plan["follow"]["arguments"].clone())
            && request
                .context
                .goal
                .is_none_or(|g| g.allows(&next["steps"][0]))
        {
            recheck(state, &request, &initial).await?;
            if !gateway.execute(&mut request, &mut registry, &next).await? {
                return finish(channel, "排查已停止。", true);
            }
        }
    }
}

struct Gateway<'a> {
    state: &'a AiService,
    initial: &'a Preferences,
    channel: &'a EventSink<Value>,
    known_hosts: PathBuf,
    cancelled: watch::Receiver<bool>,
    instructions: &'a mut mpsc::Receiver<Instruction>,
    budget: Budget,
    restricted: bool,
    clock: RunClock,
    ssh: Option<crate::infra::ssh::Connection>,
    views: Views,
}

impl Gateway<'_> {
    async fn approve(
        &mut self,
        request: &mut AiRequest,
        steps: &[Value],
        reason: &Value,
    ) -> Result<Vec<String>> {
        let waiting = Instant::now();
        let selected = self
            .state
            .pending
            .ask(
                request.request_id,
                self.channel,
                json!({"steps":steps,"reason":reason}),
            )
            .await?;
        self.clock.paused += waiting.elapsed();
        ensure!(
            selected
                .iter()
                .all(|id| steps.iter().any(|s| s["callId"] == *id)),
            "审批调用已失效"
        );
        if selected.is_empty() && request.context.has_results() {
            self.restricted = true;
            request.final_only = true;
            request.context.guidance =
                "用户拒绝了本次授权。仅根据已有证据回答，说明未能核实的部分，不再采集。".into();
        }
        Ok(selected)
    }

    async fn observe(
        &mut self,
        request: &mut AiRequest,
        step: &Value,
        seconds: u64,
    ) -> Result<service::Sample> {
        let intervals = (seconds / 10)
            .min(10)
            .min(self.budget.remaining(self.initial.ai_agent_limit) as u64);
        ensure!(intervals > 0, "观察需要至少两次采集");
        let begin = tokio::time::Instant::now();
        let mut lines = Vec::new();
        let mut rows = Vec::new();
        for index in 0..=intervals {
            let mut call = step.clone();
            if index > 0 {
                let due = begin + Duration::from_secs(seconds * index / intervals);
                if due <= tokio::time::Instant::now() {
                    continue;
                }
                tokio::select! {
                    _ = tokio::time::sleep_until(due) => (),
                    Some(instruction) = self.instructions.recv() => {
                        // Keep the samples collected before the change of direction.
                        request.context.steer(instruction.text);
                        let _ = instruction.applied.send(());
                        break;
                    }
                }
                recheck(self.state, request, self.initial).await?;
                self.budget.repeat();
                call["callId"] = json!(Uuid::new_v4());
                self.channel
                    .send(json!({"eventType":"tool_batch","payload":{"count":1}}))?;
            }
            let sample = service::collect(
                self.state,
                self.known_hosts.clone(),
                request.terminal_id,
                self.cancelled.clone(),
                vec![(call, None)],
                self.channel.clone(),
                &mut self.ssh,
            )
            .await?
            .into_iter()
            .next()
            .context("缺少观察采样")?;
            let summary = match sample.output {
                Output::Data(data) => metrics::summary(
                    step,
                    &policy::redact(&data),
                    &mut Vec::new(),
                    &mut Vec::new(),
                    &mut metrics::Samples::default(),
                ),
                Output::Blocked(reason) if rows.is_empty() => {
                    return Ok(service::Sample::new(Output::Blocked(reason)));
                }
                Output::Failed(reason) if rows.is_empty() => {
                    return Ok(service::Sample::new(Output::Failed(reason)));
                }
                Output::Unavailable(reason) if rows.is_empty() => {
                    return Ok(service::Sample::new(Output::Unavailable(reason)));
                }
                Output::Failed(reason) | Output::Blocked(reason) | Output::Unavailable(reason) => {
                    lines.push(reason);
                    break;
                }
                _ => None,
            };
            let Some(text) = summary else { break };
            let elapsed = begin.elapsed().as_secs();
            lines.push(format!("+{elapsed}s {text}"));
            rows.push(json!([format!("+{elapsed}s"), text]));
            self.channel.send(json!({"eventType":"status","payload":{
                "message":format!("正在观察 · {elapsed}/{seconds} 秒 · 已采集 {} 次",rows.len())
            }}))?;
        }
        if rows.is_empty() {
            return Ok(service::Sample::new(Output::Failed(
                "观察未获得有效样本，已停止。".into(),
            )));
        }
        let partial = rows.len() != intervals as usize + 1;
        if partial {
            lines.push("部分采样点缺失，不能推断缺失时段的状态。".into());
        }
        let result = service::Sample::new(Output::Summary {
            text: lines.join("\n"),
            partial,
            local: None,
        });
        self.views.tables.push(json!({"title":step["label"],"at":result.at,"columns":["经过时间","采样结果"],"rows":rows}));
        Ok(result)
    }

    async fn execute(
        &mut self,
        request: &mut AiRequest,
        registry: &mut Registry,
        plan: &Value,
    ) -> Result<bool> {
        let (state, initial, channel) = (self.state, self.initial, self.channel);
        let budget = &mut self.budget;
        let proposed = plan["steps"].as_array().context("工具计划无效")?;
        let mut reused = std::collections::BTreeSet::new();
        let mut excluded = 0;
        let mut eligible: Vec<_> = proposed
            .iter()
            .filter(|step| {
                let keep = request.context.goal.is_none_or(|g| g.allows(step));
                excluded += usize::from(!keep);
                keep
            })
            .filter(|step| !request.context.failed_operation(step))
            .filter(|step| {
                if let Some(id) = request.context.covered_by(step) {
                    reused.insert(id);
                    return false;
                }
                true
            })
            .cloned()
            .collect();
        if eligible.is_empty() && !proposed.is_empty() {
            if !budget.exhausted(initial.ai_agent_limit)
                && !request.context.correcting()
                && !request.context.stalled()
                && (excluded > 0 || reused.is_empty())
                && !request.context.entries().any(|o| o.step["blocked"] == true)
            {
                request.context.retry("当前计划无法补齐证据。仅在同一目标和权限范围内，选择另一种能直接核验缺项的只读查询；没有可行入口就说明限制。");
                return Ok(true);
            }
            if excluded > 0 {
                let gap = "当前快照不覆盖历史目标，已跳过。仅选择有对应记录的入口；没有适用入口请说明缺失证据。";
                if request.context.has_results() {
                    request.context.guidance = gap.into();
                    request.final_only = true;
                    return Ok(true);
                }
                request.context.retry(gap);
                return Ok(true);
            }
            if reused.is_empty() {
                request.context.guidance =
                    "此入口的查询已失败。请根据已有证据作答，说明缺失项。".into();
                request.final_only = true;
            } else {
                request.context.guidance =
                    format!("已由本轮结果 {reused:?} 覆盖，请按原样本作答并说明缺口。");
                request.final_only = true;
            }
            return Ok(true);
        }
        let before = eligible.len();
        if registry.environment.is_none()
            && eligible.iter().any(|s| {
                s["name"] == "get_system_info"
                    && s["sources"].as_array().is_some_and(|calls| {
                        calls.iter().any(|c| c["arguments"]["service"].is_string())
                    })
            })
        {
            eligible.retain(|s| s["name"] == "get_system_info");
        }
        let automatic = |step: &Value| policy::automatic(step, initial, registry);
        if request.comparison {
            let count = eligible.len();
            eligible.retain(|s| {
                matches!(s["kind"].as_str(), Some("builtin" | "snapshot")) && automatic(s)
            });
            self.restricted |= count != eligible.len();
            if eligible.is_empty() {
                let reason = "对比仅允许自动授权的内置只读采集，不能执行该计划。请说明证据缺口。";
                if !request.context.retry(reason) {
                    ensure!(request.context.has_results(), "{reason}");
                    request.final_only = true;
                }
                return Ok(true);
            }
        }
        let filtered = before - eligible.len();
        let (mut steps, needs_approval, pending) = budget.next_batch(
            eligible,
            initial.ai_agent_limit,
            automatic,
            &request.context,
        )?;
        let deferred =
            filtered + pending + request.context.focus(&mut steps, initial.ai_agent_limit);
        if steps.is_empty() && deferred > 0 && request.context.has_results() {
            request.context.guidance.push_str(
                "探索预算已用完，未执行无直接证据关联的新方向。请说明原问题中哪些部分无法核实。",
            );
            request.final_only = true;
            return Ok(true);
        }
        if steps.is_empty() {
            if request
                .context
                .retry("请求的查询均已执行。请使用已有结果，或针对缺口选择不同的已授权查询。")
            {
                channel.send(
                    json!({"eventType":"status","payload":{"message":"正在检查其他采集方式…","detail":"查询已执行或被拒绝，未重复调用"}}),
                )?;
                return Ok(true);
            }
            request.final_only = true;
            return Ok(true);
        }
        let observation = steps
            .first()
            .and_then(|step| policy::observation(step, registry));
        if observation.is_some() && budget.remaining(initial.ai_agent_limit) < 2 {
            request.context.guidance =
                "本轮采集预算不足以持续观察，请说明限制，未启动任务。".into();
            request.final_only = true;
            return Ok(true);
        }
        if needs_approval {
            let selected = self.approve(request, &steps, &plan["reason"]).await?;
            if selected.is_empty() {
                return Ok(request.final_only);
            }
            steps.retain(|step| {
                let keep = selected.iter().any(|id| step["callId"] == *id);
                if !keep {
                    self.budget.reject(step);
                    self.restricted = true;
                }
                keep
            });
        }
        // Planning or approval can outlive the idle discovery connection.
        if steps.iter().any(|s| s["clusterSource"].is_string()) {
            self.ssh = None;
        }
        let mut results = Vec::new();
        let mut i = 0;
        while i < steps.len() {
            recheck(state, request, initial).await?;
            if self.clock.summarizing() || !self.instructions.is_empty() {
                if results.is_empty() {
                    return Ok(true);
                }
                break;
            }
            let start = i;
            let external = steps[i]["kind"] == "mcp";
            let snapshot = steps[i]["kind"] == "snapshot";
            i += 1;
            while !external
                && !snapshot
                && i - start < policy::SSH_BATCH
                && i < steps.len()
                && steps[i]["kind"] != "mcp"
                && steps[i]["kind"] != "snapshot"
            {
                i += 1;
            }
            let batch = &steps[start..i];
            channel.send(json!({"eventType":"tool_batch","payload":{"count":batch.len()}}))?;
            self.budget.dispatch(batch);
            let started = Instant::now();
            let outputs = if let Some(seconds) = observation {
                let sample = self.observe(request, &batch[0], seconds).await?;
                self.clock.paused += started.elapsed().min(Duration::from_secs(seconds));
                vec![sample]
            } else if snapshot {
                channel.send(json!({"eventType":"tool_start","payload":batch[0]}))?;
                let host = state.sessions.ssh_host(request.terminal_id)?.id;
                let sample =
                    match host.and_then(|host| state.samples.read(request.terminal_id, host)) {
                        Some(s) => {
                            let usage = s.values["memTotalKiB"]
                                .as_u64()
                                .zip(s.values["memAvailableKiB"].as_u64())
                                .and_then(|(t, a)| metrics::memory(t, a, &mut self.views.meters))
                                .unwrap_or_else(|| "内存数据不可用".into());
                            service::Sample {
                                at: s.at,
                                output: Output::Data(format!("监控快照：{usage}；{}", s.values)),
                            }
                        }
                        None => service::Sample::new(Output::Failed(
                            "监控快照已过期，请按需实时采集".into(),
                        )),
                    };
                sample.output.report(channel, &batch[0])?;
                vec![sample]
            } else if external {
                channel.send(json!({"eventType":"tool_start","payload":batch[0]}))?;
                let output = match registry.mcp.execute(&batch[0]).await {
                    Ok(super::mcp::Reply::ToolError) => {
                        Output::Failed("MCP 工具报告执行失败".into())
                    }
                    Ok(super::mcp::Reply::Text(text)) => Output::Data(text),
                    Err(_) => Output::Blocked(
                        "MCP 调用失败或超时，实际执行状态未知，不要重试该操作".into(),
                    ),
                };
                output.report(channel, &batch[0])?;
                vec![service::Sample::new(output)]
            } else if batch.len() > 1
                && batch.iter().all(|step| {
                    step["kind"] == "builtin" && automatic(step) && step["sshService"].is_string()
                })
            {
                // Independent service reads use isolated sessions; never clone a live SSH channel.
                let reads: Vec<_> = batch
                    .iter()
                    .map(|step| {
                        let task = (step.clone(), registry.services.route(step));
                        let hosts = self.known_hosts.clone();
                        let terminal = request.terminal_id;
                        let stop = self.cancelled.clone();
                        async move {
                            let mut connection = None;
                            match service::collect(
                                state,
                                hosts,
                                terminal,
                                stop,
                                vec![task],
                                channel.clone(),
                                &mut connection,
                            )
                            .await
                            {
                                Ok(mut result) if result.len() == 1 => result.remove(0),
                                _ => {
                                    let output =
                                        Output::Failed("独立采集未完成，无法判断目标状态".into());
                                    let _ = output.report(channel, step);
                                    service::Sample::new(output)
                                }
                            }
                        }
                    })
                    .collect();
                use futures_util::StreamExt;
                futures_util::stream::iter(reads)
                    .buffered(policy::SSH_BATCH)
                    .collect()
                    .await
            } else {
                service::collect(
                    state,
                    self.known_hosts.clone(),
                    request.terminal_id,
                    self.cancelled.clone(),
                    batch
                        .iter()
                        .map(|s| (s.clone(), registry.services.route(s)))
                        .collect(),
                    channel.clone(),
                    &mut self.ssh,
                )
                .await?
            };
            channel.send(json!({"eventType":"timing","payload":{"phase":"collect","ms":started.elapsed().as_millis()}}))?;
            ensure!(outputs.len() == batch.len(), "采集结果不完整");
            results.extend(outputs);
        }
        let views = &mut self.views;
        views.focus = request.context.resources(&steps);
        let first_service = views.services.len();
        let mut batch = views.collect(
            registry,
            steps.into_iter().zip(results),
            initial.ai_agent_text,
            |env| state.environments.save(request, env),
        );
        if request.comparison {
            self.restricted |= batch.withhold_private();
        } else {
            batch.stage(&mut request.context.pages, needs_approval);
        }
        let observations = batch.entries;
        recheck(state, request, initial).await?;
        for (title, guide) in registry.directory.guides(&observations) {
            request.context.discovery.push(format!("排查参考：{guide}"));
            channel.send(json!({"eventType":"skill_loaded","payload":{"title":title}}))?;
        }
        if observations
            .iter()
            .any(|o| o.trusted() && !o.discovered_routes() && o.step["name"] != "get_system_info")
        {
            self.clock.progressed();
        }
        request.context.record(observations);
        if self.restricted && request.comparison {
            request.context.guidance.push_str(
                "对比仅允许自动授权的内置只读采集。需审批的操作和正文未纳入，请标明缺失项。",
            );
        } else if self.restricted {
            request
                .context
                .guidance
                .push_str("部分操作未授权，未执行。不得重试或绕过，请说明证据缺口。");
        }
        if excluded > 0 {
            request
                .context
                .guidance
                .push_str("已跳过不能核实历史目标的当前快照，不得当作已采集。");
        }
        if !reused.is_empty() {
            request.context.guidance.push_str(&format!(
                "部分查询已由本轮结果 {reused:?} 覆盖，请直接引用。"
            ));
        }
        if deferred > 0 {
            request.context.guidance.push_str(&format!("本批另有 {deferred} 项尚未执行。根据已获证据重新判断：只补能直接验证原目标的缺项，无法验证时说明限制，不继续枚举外围状态。"));
        }
        if request
            .context
            .entries()
            .any(|o| o.step["identityChanged"] == true)
        {
            request.context.previous = None;
            state.evidence.forget(Some(request.terminal_id));
        } else {
            let selection = request
                .context
                .selected_service()
                .and_then(|target| registry.services.identity(target));
            state
                .evidence
                .save(request, &views.services[first_service..], selection);
        }
        let derived = super::evidence::derive(
            request.context.entries(),
            request.context.previous.as_ref().map(|h| &h.data),
            &views.rankings,
        );
        request.context.derived = derived;
        request.final_only = self.budget.exhausted(initial.ai_agent_limit);
        if request.final_only {
            request.context.guidance.push_str("采集预算已用完。结合本轮和同一对象的历史证据回答，分清采样时间，只列与问题相关的缺口。");
        } else if let Some(reason) = registry.missing_route(&request.context) {
            request.context.guidance = reason;
            request.final_only = true;
        } else if request.context.stalled() {
            request.final_only = true;
            request
                .context
                .guidance
                .push_str("连续两批未取得可用样本，停止扩展查询，按原问题说明已知事实与证据缺口。");
        }
        channel.send(json!({"eventType":"approved","payload":{
            "executionApproved":needs_approval,
            "evidence":request.context.evidence(),"meters":views.visible_meters(),
            "tables":views.tables,"services":views.services,"relations":request.context.derived,"memory":request.context.memory(),"references":request.context.references(),
            "summaryOnly":request.context.summary_only(),
            "selectedService":request.context.selected_service()
        }}))?;
        Ok(true)
    }
}
