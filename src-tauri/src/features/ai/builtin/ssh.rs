//! Native binding of the built-in MCP catalog to the current task's SSH connection.
//! The model selects a tool, never an endpoint, credential, query or command.
use super::super::policy::{Disclosure, Execution, Permission};
use super::{Query, ServiceTool, Source, api, cluster, diagnostics, wire};
use crate::features::ai::{environment::Environment, service::Output};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::io::{Read, Write};

pub(in crate::features::ai) const PERMISSION: Permission =
    Permission::new(Execution::Service, Disclosure::Summary);

pub(in crate::features::ai) fn service_names() -> Vec<&'static str> {
    super::PROVIDERS.iter().map(|p| p.name.as_str()).collect()
}

pub(in crate::features::ai) fn discovery_catalog() -> Value {
    let mut catalog = std::collections::BTreeMap::new();
    let mut choices = Vec::new();
    for tool in ServiceTool::all() {
        let label = &tool.operation.label;
        choices.push(tool.name);
        let schema = tool.schema();
        let fields = schema["properties"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(key, _)| {
                if schema["required"]
                    .as_array()
                    .is_some_and(|list| list.iter().any(|v| v == key))
                {
                    key.clone()
                } else {
                    format!("{key}?")
                }
            })
            .collect::<Vec<_>>();
        let description = format!("{}({}):{label}", tool.name, fields.join(","));
        catalog
            .entry(tool.provider_name())
            .or_insert_with(Vec::new)
            .push(description);
    }
    let description = catalog
        .into_iter()
        .map(|(name, items)| format!("{name}: {}", items.join("；")))
        .collect::<Vec<_>>()
        .join("\n");
    json!({"type":"string","enum":choices,"description":format!("仅在单独探测且已确定本机查询和参数时填写，参数放 thenArguments（? 表示可选）。不确定时只探测，不选近似查询。集群内服务先发现代理入口。\n{description}")})
}

pub(in crate::features::ai) fn programs() -> impl Iterator<Item = &'static str> {
    ServiceTool::all().flat_map(|t| {
        t.host()
            .program
            .iter()
            .chain(&t.host().requires)
            .map(String::as_str)
    })
}

pub(in crate::features::ai) fn files() -> std::collections::BTreeSet<&'static str> {
    ServiceTool::all()
        .filter_map(|t| t.host().file.as_deref())
        .collect()
}

pub(in crate::features::ai) fn ports() -> std::collections::BTreeSet<u16> {
    ServiceTool::all().filter_map(|t| t.host().port).collect()
}

pub(in crate::features::ai) fn tools(env: &Environment) -> impl Iterator<Item = ServiceTool> + '_ {
    ServiceTool::all().filter(|tool| {
        let host = tool.host();
        host.program
            .as_deref()
            .is_none_or(|program| env.found(program))
            && host.requires.iter().all(|program| env.found(program))
            && host.file.as_deref().is_none_or(|file| env.readable(file))
            && host.port.is_none_or(|port| env.may_listen(port))
    })
}

pub(in crate::features::ai) fn label(tool: ServiceTool, action: &str) -> String {
    let p = tool.provider;
    let target = tool
        .host()
        .port
        .map(|port| format!("127.0.0.1:{port}"))
        .or_else(|| tool.host().local.clone())
        .expect("missing host binding");
    format!("SSH · {}（{target}）：{action}", p.name)
}

fn command(query: Query) -> Result<String> {
    if let Some(resources) = query.resources {
        return resources.command();
    }
    let name = query.tool.name;
    let port = || query.tool.host().port.context("missing port");
    Ok(match name {
        "postgresql_query"=> diagnostics::psql_query(&query.read.and_then(|q|q.sql()).context("invalid query")?),
        "redis_inspect"=>format!("redis-cli -h 127.0.0.1 -p {} --raw {}",port()?,query.read.context("missing operation")?.redis().join(" ")),
        "mysql_query"=>format!("mysql --protocol=SOCKET --connect-timeout=5 --batch --skip-column-names --skip-reconnect --init-command='' --execute=\"START TRANSACTION READ ONLY; {}; ROLLBACK\"",query.read.and_then(|q|q.sql()).context("invalid query")?),
        "postgresql_activity" | "postgresql_database" | "postgresql_replication" => diagnostics::psql(name)?,
        "mongodb_status" => format!(
            r#"MONGOSH_DISABLE_TELEMETRY=1 mongosh --quiet --norc 'mongodb://127.0.0.1:{}/admin?directConnection=true&serverSelectionTimeoutMS=5000' --eval 'const s=db.serverStatus(); print(JSON.stringify({{connections:Number(s.connections.current),availableConnections:Number(s.connections.available),residentMiB:Number(s.mem.resident)}}))'"#,port()?
        ),
        "nginx_config" => r#"test -f PATH_TO_CONFIG && awk '
            $1=="include" {i++} $1=="listen" {l++} $1=="proxy_pass" {p++}
            $1=="stub_status;" || $1=="stub_status" {s++}
            END {printf "{\"includes\":%d,\"listeners\":%d,\"proxies\":%d,\"statusPages\":%d}\n",i,l,p,s}
        ' PATH_TO_CONFIG"#.replace("PATH_TO_CONFIG",query.tool.host().file.as_deref().context("missing config")?),
        "nginx_access" | "nginx_upstream" => nginx_logs(name, query.tool.host().file.as_deref().context("missing log")?),
        _ if query.tool.service() == "redis" => format!(
            "redis-cli -h 127.0.0.1 -p {} --raw INFO {}",
            port()?,
            query.section.context("missing section")?
        ),
        _ if query.tool.service() == "mysql" => format!(
            "mysql --protocol=SOCKET --connect-timeout=5 --batch --skip-column-names --skip-reconnect --init-command='' --execute=\"{}\"",
            wire::mysql_sql(query)?
        ),
        _ if query.tool.host().program.as_deref() == Some("curl") => {
            let port = port()?;
            format!(
                "curl -q --noproxy '*' --fail --silent --max-time 8 --max-filesize 4194304 'http://127.0.0.1:{port}{}'",
                api::path(query)?
            )
        }
        "k8s_services" => cluster::LIST.into(),
        "k8s_metrics" => format!(
            r#"ctx=$(kubectl config current-context) && test -n "$ctx" || exit 41
result=$(kubectl --context="$ctx" --request-timeout=8s get --raw='{}' 2>&1) || {{
  case "$result" in
    *Forbidden*|*Unauthorized*) exit 42 ;;
    *NotFound*|*ServiceUnavailable*|*"could not find the requested resource"*) exit 43 ;;
    *) exit 44 ;;
  esac
}}
printf '%s' "$result""#, api::path(query)?
        ),
        "k8s_nodes" | "k8s_pods" | "k8s_warnings" => {
            // Only request status and the binding field, never full specs or event messages.
            let (resource, fields) = match name {
                "k8s_nodes" => ("nodes", r#"{.status.conditions}"#),
                "k8s_pods" => ("pods -A", r#"{.spec.nodeName}{"\t"}{.status}"#),
                _ => (
                    "events -A --field-selector=type=Warning",
                    r#"{.involvedObject.name}{"\t"}{.reason}{"\t"}{.series.lastObservedTime}{"\t"}{.lastTimestamp}{"\t"}{.eventTime}"#,
                ),
            };
            format!(
                r#"ctx=$(kubectl config current-context) && test -n "$ctx" && kubectl --context="$ctx" --request-timeout=8s get {resource} -o jsonpath='{{range .items[*]}}{{.metadata.name}}{{"\t"}}{{.metadata.namespace}}{{"\t"}}{fields}{{"\n"}}{{end}}{{"PIXIU_END\n"}}'"#
            )
        }
        _ => bail!("unknown SSH service query"),
    })
}

fn nginx_logs(name: &str, file: &str) -> String {
    let program = if name == "nginx_access" {
        r#"
        match($0, /\] "[^"]*" [0-9][0-9][0-9] /) {
            status=substr($0,RSTART+RLENGTH-4,3)+0
            parsed++; if(status>=500 && status<600) errors++
            if(status==502) bad++; if(status==504) timeout++
        }
        END { if(!ok) exit 1; printf "{\"sampleLines\":%d,\"parsedLines\":%d,\"http5xx\":%d,\"http502\":%d,\"http504\":%d}\n",n,parsed,errors,bad,timeout }
        "#
    } else {
        r#"
        /upstream timed out/ {timeout++}
        /Connection refused/ && /upstream/ {refused++}
        /upstream prematurely closed/ {closed++}
        END { if(!ok) exit 1; printf "{\"sampleLines\":%d,\"upstreamTimeouts\":%d,\"upstreamRefused\":%d,\"upstreamClosed\":%d}\n",n,timeout,refused,closed }
        "#
    };
    format!(
        r#"test -f {file} && (tail -n 1000 {file} && echo PIXIU_END) | LC_ALL=C awk '
        {{ok=($0=="PIXIU_END"); if(ok) next; n++}}
        {program}'"#
    )
}

fn resources(name: &str, text: &str) -> Result<Value> {
    let mut lines = text.lines();
    ensure!(lines.next_back() == Some("PIXIU_END"), "incomplete list");
    let mut items = Vec::new();
    for line in lines {
        let fields = line.split('\t').collect::<Vec<_>>();
        let obj = match fields.as_slice() {
            [id, _, conditions] if name == "k8s_nodes" => json!({
                "metadata":{"name":id},"status":{"conditions":serde_json::from_str::<Value>(conditions)?}
            }),
            [id, ns, node, status] if name == "k8s_pods" => json!({
                "metadata":{"name":id,"namespace":ns},"spec":{"nodeName":node},"status":serde_json::from_str::<Value>(status)?
            }),
            [id, ns, object, reason, series, last, event] if name == "k8s_warnings" => {
                let timestamp = [series, last, event].into_iter().find(|s| !s.is_empty());
                json!({
                    "metadata":{"name":id,"namespace":ns},"type":"Warning",
                    "involvedObject":{"name":object},"reason":reason,
                    "lastTimestamp":timestamp
                })
            }
            _ => bail!("invalid resource"),
        };
        items.push(obj);
    }
    api::report(name, &json!({"items":items}))
}

fn parse(query: Query, text: &str) -> Result<Value> {
    if let Some(resources) = query.resources {
        return resources.parse_ssh(text);
    }
    let name = query.tool.name;
    match name {
        "postgresql_query" | "mysql_query" => {
            let rows = text
                .lines()
                .map(|line| {
                    let (k, v) = line.split_once('\t').context("invalid aggregate row")?;
                    Ok((k.into(), v.into()))
                })
                .collect::<Result<Vec<_>>>()?;
            query.read.context("invalid query")?.sql_report(rows)
        }
        "postgresql_activity"
        | "postgresql_database"
        | "postgresql_replication"
        | "nginx_config"
        | "nginx_access"
        | "nginx_upstream"
        | "mongodb_status" => diagnostics::report(name, &serde_json::from_str(text)?),
        _ if query.tool.service() == "redis" => wire::redis_report(query, text),
        _ if query.tool.service() == "mysql" => {
            let rows = text
                .lines()
                .map(|line| line.split_once('\t').context("invalid row"))
                .collect::<Result<Vec<_>>>()?;
            wire::mysql_report(&wire::mysql_sql(query)?, rows.into_iter())
        }
        "k8s_nodes" | "k8s_pods" | "k8s_warnings" => resources(name, text),
        "k8s_metrics" => api::parse_http(query, text.as_bytes()),
        _ if query.tool.host().program.as_deref() == Some("curl") => {
            api::parse_http(query, text.as_bytes())
        }
        _ => bail!("unknown SSH service result"),
    }
}

// Only return fixed stage diagnostics. Proxy responses may contain credentials
// or arbitrary error pages, even if kubectl exited successfully.
fn proxy_output(query: Query, bytes: &[u8]) -> Output {
    let Ok(data) = serde_json::from_slice::<Value>(bytes) else {
        return Output::Failed("集群代理未返回有效 JSON，请核对服务路径或认证。".into());
    };
    if data["status"] == "error" {
        return Output::Failed("Prometheus 返回查询错误，未取得指标。".into());
    }
    match api::project(query, &data) {
        Ok(report) => Output::Data(report.to_string()),
        Err(_) => Output::Failed("Prometheus 响应未通过向量、分组或计数校验，未回传原文。".into()),
    }
}

pub(in crate::features::ai) fn query(
    session: &ssh2::Session,
    step: &Value,
    route: Option<&cluster::Route>,
    trace: &Trace<'_>,
) -> Result<Output> {
    let (query, source) = Query::bound(step).context("invalid service tool")?;
    let name = query.tool.name;
    ensure!(
        match source {
            Source::Host => route.is_none(),
            Source::Cluster(target) => route.is_some_and(|r| r.matches(query.tool, target)),
            Source::Mcp(_) => false,
        },
        "missing service route"
    );
    if query.tool.service() == "kafka" {
        let mut stream = session.channel_direct_tcpip(
            "127.0.0.1",
            query.tool.provider.ssh.port.context("missing port")?,
            None,
        )?;
        let req = wire::METADATA_REQUEST;
        trace("Kafka · Metadata API（SSH 直连）")?;
        stream.write_all(&(req.len() as u32).to_be_bytes())?;
        stream.write_all(req)?;
        let mut header = [0; 4];
        stream.read_exact(&mut header)?;
        let n = u32::from_be_bytes(header) as usize;
        ensure!(n <= 8 * 1024 * 1024, "oversized metadata");
        let mut payload = vec![0; n];
        stream.read_exact(&mut payload)?;
        return Ok(Output::Data(
            wire::metadata(&payload, query.read)?.to_string(),
        ));
    }
    if name == "k8s_inventory" {
        let q = query.read.context("missing inventory")?;
        let get = kubectl(session, trace)?;
        let mut data = get(&super::inventory::discovery(q))?;
        if !q.get("resource").is_empty() {
            data = get(&super::inventory::list_path(q, &data)?)?;
        }
        return Ok(Output::Data(
            super::inventory::project(q, &data)?.to_string(),
        ));
    }
    let line = match route {
        Some(route) => route.command(query)?,
        None => command(query)?,
    };
    // The route preamble checks the local context and revision, neither belongs in history.
    let display = if route.is_some() {
        line.lines()
            .last()
            .unwrap_or_default()
            .trim_end_matches(" || exit 43")
    } else {
        &line
    };
    let Some((code, bytes)) = execute(session, &line, || trace(display))? else {
        return Ok(Output::Failed("服务响应超过 4 MiB，已停止读取。".into()));
    };
    if name == "k8s_metrics" && code != 0 {
        return Ok(Output::Failed(
            match code {
                41 => "未取得 kubectl 当前上下文。",
                42 => "当前身份无权读取 Kubernetes Metrics API，未尝试提权。",
                43 => "Kubernetes Metrics API 不可用，请检查指标服务或改用已授权的 Prometheus。",
                _ => "Kubernetes Metrics API 请求失败，请检查连接和当前上下文。",
            }
            .into(),
        ));
    }
    if route.is_some() && code != 0 {
        return Ok(Output::Failed(match code {
            41 => "集群上下文或 Service 已变化，已停止查询，请重新发现目标。",
            42 => "无法复核 Service，请检查当前用户的 services 读取权限及服务是否仍存在。",
            _ => "集群代理查询失败，请核对 services/proxy 的 get 权限、服务端点及认证。未取得监控数据。",
        }.into()));
    }
    ensure!(code == 0, "query failed");
    if route.is_some() {
        return Ok(proxy_output(query, &bytes));
    }
    let text = std::str::from_utf8(&bytes)?;
    if name == "k8s_services" {
        let (services, report) = cluster::Services::parse(text)?;
        return Ok(Output::Services(services, report.to_string()));
    }
    Ok(Output::Data(parse(query, text)?.to_string()))
}

pub(in crate::features::ai) type Trace<'a> = dyn Fn(&str) -> Result<()> + 'a;

pub(super) fn kubectl<'a>(
    session: &'a ssh2::Session,
    trace: &'a Trace<'_>,
) -> Result<impl Fn(&str) -> Result<Value> + 'a> {
    let read = move |cmd: &str, display: &str| -> Result<Vec<u8>> {
        let (code, bytes) =
            execute(session, cmd, || trace(display))?.context("oversized response")?;
        ensure!(code == 0, "kubectl read failed");
        Ok(bytes)
    };
    let current = "kubectl config current-context";
    let ctx = String::from_utf8(read(current, current)?)?;
    let ctx = ctx.trim();
    ensure!(
        !ctx.is_empty() && ctx.len() <= 512 && !ctx.chars().any(char::is_control),
        "invalid context"
    );
    let context = shell_words::quote(ctx).into_owned();
    Ok(move |path: &str| {
        let args = format!("--request-timeout=8s get --raw='{path}'");
        let cmd = format!("kubectl --context={context} {args}");
        Ok(serde_json::from_slice(&read(
            &cmd,
            &format!("kubectl --context=\"$ctx\" {args}"),
        )?)?)
    })
}

pub(in crate::features::ai) fn execute(
    session: &ssh2::Session,
    line: &str,
    started: impl FnOnce() -> Result<()>,
) -> Result<Option<(i32, Vec<u8>)>> {
    const LIMIT: u64 = 4 * 1024 * 1024;
    let mut channel = session.channel_session()?;
    channel.handle_extended_data(ssh2::ExtendedData::Ignore)?;
    channel.exec(line)?;
    started()?;
    channel.send_eof()?;
    let mut out = Vec::new();
    Read::by_ref(&mut channel)
        .take(LIMIT + 1)
        .read_to_end(&mut out)?;
    if out.len() as u64 > LIMIT {
        return Ok(None);
    }
    channel.wait_close()?;
    Ok(Some((channel.exit_status()?, out)))
}
