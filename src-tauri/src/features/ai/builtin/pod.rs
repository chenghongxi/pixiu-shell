use super::{cluster::dns, ranking::quantity, ssh};
use crate::features::ai::{metrics, policy, service::Output, tools};
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};

#[derive(Default)]
pub(in crate::features::ai) struct Profile {
    pub text: String,
    pub tables: Vec<Value>,
    pub startup: Option<String>,
    pub uid: String,
    pub partial: bool,
    pub measured: bool,
    pub sampled: bool,
    pub targets: Vec<crate::features::ai::profiling::Target>,
}

const GROUPS: [(&str, &str, &str); 3] = [
    ("containers", "containerStatuses", "业务"),
    ("initContainers", "initContainerStatuses", "初始化"),
    ("ephemeralContainers", "ephemeralContainerStatuses", "临时"),
];

fn named<'a>(items: &'a Value, name: &str) -> Option<&'a Value> {
    let mut found = items.as_array()?.iter().filter(|v| v["name"] == name);
    let item = found.next()?;
    found.next().is_none().then_some(item)
}

fn startup(spec: &Value) -> Option<String> {
    let mut text = String::new();
    let mut hide_next = false;
    for field in ["command", "args"] {
        for (i, v) in spec[field].as_array().into_iter().flatten().enumerate() {
            let value = v.as_str()?;
            let shown = if hide_next {
                "[凭据已隐藏]"
            } else {
                value
            };
            text.push_str(&format!("{field}[{i}]:\n{shown}\n"));
            hide_next = value.starts_with('-') && !value.contains([' ', '\t', '\n', '=']) && {
                let option = format!("{value} value");
                policy::redact(&option) != option
            };
        }
    }
    if text.is_empty() || text.len() > 48000 {
        return None;
    }
    let clean = policy::mask_log(&policy::redact(&text));
    (clean.len() <= 48000).then_some(clean)
}

fn timestamp(v: &Value) -> Option<i64> {
    Some(
        DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()?
            .timestamp_millis(),
    )
}

// Metrics Server often omits UID. Never use a window overlapping a restart.
fn window(data: &Value, pod: &Value) -> Option<(i64, String)> {
    let meta = &data["metadata"];
    if ["namespace", "name"]
        .iter()
        .any(|k| meta[*k] != pod["metadata"][*k])
        || (meta["uid"].is_string() && meta["uid"] != pod["metadata"]["uid"])
    {
        return None;
    }
    let end = timestamp(&data["timestamp"])?;
    let duration = data["window"].as_str()?;
    let seconds = duration.strip_suffix('s')?.parse::<f64>().ok()?;
    if !(0.0 < seconds && seconds <= 120.0)
        || !(-5000..=120000).contains(&(Utc::now().timestamp_millis() - end))
    {
        return None;
    }
    Some((
        end - (seconds * 1000.).ceil() as i64,
        format!("Metrics {}，窗口 {seconds}s", data["timestamp"].as_str()?),
    ))
}

fn resource_row(name: &str, key: &str, resources: &Value, usage: &Value) -> Vec<String> {
    let (label, factor, unit) = if key == "cpu" {
        ("CPU", 1000., "m")
    } else {
        ("内存", 1. / 1048576., "MiB")
    };
    let number = |v: &Value| {
        quantity(&v[key])
            .ok()
            .map(|n| n * factor)
            .filter(|n| n.is_finite())
    };
    let show = |v: Option<f64>| {
        v.map_or_else(
            || "—".into(),
            |n| {
                let s = format!("{n:.3}");
                format!("{}{unit}", s.trim_end_matches('0').trim_end_matches('.'))
            },
        )
    };
    let used = number(usage);
    let limit = number(&resources["limits"]);
    let ratio = used
        .zip(limit)
        .filter(|(_, n)| *n > 0.)
        .map_or_else(|| "—".into(), |(n, l)| format!("{:.1}%", n / l * 100.));
    vec![
        name.into(),
        label.into(),
        show(number(&resources["requests"])),
        show(limit),
        show(used),
        ratio,
    ]
}

fn project(
    args: &Value,
    pod: &Value,
    data: &Value,
    mut sample: impl FnMut(&str, &str) -> Option<String>,
) -> Result<Profile> {
    let meta = &pod["metadata"];
    ensure!(
        meta["namespace"] == args["namespace"] && meta["name"] == args["pod"],
        "different pod"
    );
    let uid = meta["uid"].as_str().context("missing UID")?;
    let uid = uuid::Uuid::parse_str(uid)?.to_string();
    let id = format!(
        "{}/{}",
        meta["namespace"].as_str().unwrap(),
        meta["name"].as_str().unwrap()
    );
    let mut profile = Profile {
        uid,
        ..Profile::default()
    };
    let target = args["container"].as_str();
    let live = args["configOnly"] != true;
    let interval = window(data, pod);
    let mut rows = Vec::new();
    let mut lines = vec![format!("{id} 资源声明，— 表示未设置或无可关联样本。")];
    let columns = ["容器", "资源", "请求", "限制", "用量", "占限制"];
    lines.push(columns.join(" | "));
    for (group, statuses, kind) in GROUPS {
        for c in pod["spec"][group].as_array().into_iter().flatten() {
            let name = c["name"]
                .as_str()
                .filter(|s| dns(s))
                .context("invalid container")?;
            if target.is_some_and(|s| s != name) {
                continue;
            }
            if rows.len() >= 40 {
                profile.partial = true;
                break;
            }
            let status = named(&pod["status"][statuses], name).unwrap_or(&Value::Null);
            let started = timestamp(&status["state"]["running"]["startedAt"]);
            let reading = interval
                .as_ref()
                .filter(|(start, _)| started.is_some_and(|t| t <= *start))
                .and_then(|_| named(&data["containers"], name));
            let usage = reading.map_or(&Value::Null, |m| &m["usage"]);
            for key in ["cpu", "memory"] {
                let row = resource_row(&format!("{name} ({kind})"), key, &c["resources"], usage);
                profile.measured |= row[4] != "—";
                lines.push(row.join(" | "));
                rows.push(row);
            }
            if !live || target.is_none() {
                continue;
            }
            profile.startup = startup(c);
            let process = status["containerID"]
                .as_str()
                .and_then(|s| s.split_once("://"))
                .map(|(_, id)| id)
                .filter(|s| {
                    started.is_some() && s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
                })
                .and_then(|id| sample(&profile.uid, id))
                .and_then(|raw| {
                    metrics::process_sample(
                        name,
                        &raw,
                        &mut profile.tables,
                        true,
                        &mut profile.targets,
                        &mut metrics::Samples::default(),
                    )
                });
            if let Some((text, partial)) = process {
                lines.push(text);
                profile.sampled = true;
                profile.partial |= partial;
            } else {
                profile.targets.clear();
                lines
                    .push("未匹配到同节点运行进程，可能不在当前 SSH 主机、已退出或不可见。".into());
            }
            if profile.startup.is_none() {
                lines.push(
                    "无可审阅的启动声明（镜像默认入口或内容超限），不能据此判断代码行为。".into(),
                );
            }
        }
    }
    ensure!(!rows.is_empty(), "missing container");
    if live {
        lines.push(if profile.measured {
            interval.unwrap().1
        } else {
            "未取得同实例有效窗口的 Metrics 样本，不能当作零。".into()
        });
    }
    profile.tables.insert(
        0,
        json!({"title":format!("{id} · 资源"),"columns":columns,"rows":rows}),
    );
    profile.text = lines.join("\n");
    Ok(profile)
}

pub(in crate::features::ai) fn query(
    session: &ssh2::Session,
    args: &Value,
    trace: &ssh::Trace<'_>,
) -> Result<Output> {
    let ns = args["namespace"]
        .as_str()
        .filter(|s| dns(s))
        .context("invalid namespace")?;
    let name = args["pod"]
        .as_str()
        .filter(|s| super::resources::object_name(s))
        .context("invalid pod")?;
    let get = ssh::kubectl(session, trace)?;
    let path = format!("/api/v1/namespaces/{ns}/pods/{name}");
    let pod = get(&path)?;
    let data = if args["configOnly"] == true {
        Value::Null
    } else {
        get(&format!(
            "/apis/metrics.k8s.io/v1beta1/namespaces/{ns}/pods/{name}"
        ))
        .unwrap_or_default()
    };
    let profile = project(args, &pod, &data, |uid, id| {
        let cmd = tools::cpu_script(&format!("-v pod={uid} -v container={id}"));
        let (code, bytes) =
            ssh::execute(session, &cmd, || trace(&tools::cpu_preview(&cmd))).ok()??;
        (code == 0).then(|| String::from_utf8(bytes).ok()).flatten()
    })?;
    if args["configOnly"] != true {
        let latest = get(&path)?;
        if pod["metadata"]["uid"] != latest["metadata"]["uid"]
            || GROUPS.iter().any(|(group, status, _)| {
                pod["spec"][*group] != latest["spec"][*group]
                    || pod["status"][*status]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|s| {
                            s["name"]
                                .as_str()
                                .and_then(|n| named(&latest["status"][*status], n))
                                .is_none_or(|now| {
                                    now["containerID"] != s["containerID"]
                                        || now["state"]["running"] != s["state"]["running"]
                                })
                        })
            })
        {
            return Ok(Output::Blocked(
                "采样时 Pod 或容器实例发生变化，已丢弃本次结果。".into(),
            ));
        }
    }
    Ok(Output::Profile(profile))
}
