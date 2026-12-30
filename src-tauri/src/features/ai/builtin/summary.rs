//! Only validated queries resolved by the local registry produce shareable service reports.
use super::{Query, Source};
use serde_json::{Value, json};

fn identifier(value: &Value) -> Option<&str> {
    let s = value.as_str()?;
    (s.len() <= 80
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)))
    .then_some(s)
}

// Project once more at the sharing boundary. Never pass through an event message,
// a dashboard title, arbitrary labels, or an unexpected field from the wire.
fn cluster(name: &str, data: &Value, view: &mut Value) -> Option<(String, Vec<String>)> {
    let sampled = data["sampled"].as_u64()?;
    let heading = match name {
        "k8s_services" => format!("Service：采样 {sampled}，端口仅作部署线索，未验证可达性"),
        "k8s_warnings" => format!("Warning 事件：{} 条", data["issues"].as_u64()?),
        _ => format!(
            "{}：采样 {sampled}，异常 {}",
            if name == "k8s_nodes" { "节点" } else { "Pod" },
            data["issues"].as_u64()?
        ),
    };
    let mut lines = vec![format!("Kubernetes {heading}")];
    view["sampled"] = json!(sampled);
    view["issues"] = json!(data["issues"].as_u64());
    view["completed"] = json!(data["completed"].as_u64());
    view["morePages"] = json!(data["morePages"].as_bool()?);
    view["truncated"] = json!(data["detailsTruncated"].as_bool()?);
    if sampled == 0 && view["morePages"] == false && view["truncated"] == false {
        view["completeList"] = json!(true);
    }
    if data["morePages"].as_bool()? {
        lines[0].push_str("（仅当前页，不代表全部资源）");
    } else if data["detailsTruncated"].as_bool()? {
        lines[0].push_str("（统计包含未展示的明细）");
    }
    let mut subjects = Vec::new();
    let mut object = |row: &Value, key: &str| -> Option<String> {
        let ns = identifier(&row["namespace"])?;
        let id = identifier(&row[key])?;
        if id.is_empty() {
            return None;
        }
        let full = if ns.is_empty() {
            id.to_owned()
        } else {
            format!("{ns}/{id}")
        };
        if !subjects.contains(&full) {
            subjects.push(full.clone());
        }
        Some(full)
    };
    let timestamp = |value: &Value| -> Option<String> {
        if value.is_null() || value == "" {
            return Some("时间未知".into());
        }
        let s = value.as_str()?;
        chrono::DateTime::parse_from_rfc3339(s).ok()?;
        Some(s.to_owned())
    };
    let key = if name == "k8s_services" {
        "services"
    } else {
        "details"
    };
    let mut rows = Vec::new();
    let mut events = Vec::new();
    fn binding(row: &Value) -> Option<&str> {
        if row["node"].is_null() {
            return Some("未知");
        }
        row["node"]
            .as_str()
            .filter(|s| super::resources::object_name(s))
    }
    for row in data[key].as_array()? {
        let list = |key: &str| -> Option<String> {
            Some(
                row[key]
                    .as_array()?
                    .iter()
                    .map(identifier)
                    .collect::<Option<Vec<_>>>()?
                    .join(","),
            )
        };
        lines.push(match name {
            "k8s_services" => {
                let ports = row["ports"]
                    .as_array()?
                    .iter()
                    .map(|p| p.as_u64().map(|p| p.to_string()))
                    .collect::<Option<Vec<_>>>()?;
                let id = object(row, "name")?;
                rows.push(json!([id, ports.join(", ")]));
                format!("{id} {}", ports.join(","))
            }
            "k8s_nodes" => {
                let id = identifier(&row["node"])?;
                let ready = row["ready"].as_bool()?;
                let conditions = list("conditions")?;
                rows.push(json!([
                    id,
                    if ready { "就绪" } else { "未就绪" },
                    conditions
                ]));
                format!("{id} Ready={ready} 压力或网络异常={conditions}")
            }
            "k8s_pods" => {
                let id = object(row, "pod")?;
                let node = binding(row)?;
                let phase = identifier(&row["phase"])?;
                let ready = row["ready"].as_bool()?;
                let waiting = list("waiting")?;
                rows.push(json!([
                    format!("{id}\n节点：{node}"),
                    format!("{phase} · {}", if ready { "就绪" } else { "未就绪" }),
                    waiting
                ]));
                format!("{id} 绑定节点={node} {phase} Ready={ready} 等待={waiting}")
            }
            _ => {
                let id = object(row, "object")?;
                let reason = identifier(&row["reason"])?;
                let at = timestamp(&row["at"])?;
                if at != "时间未知" {
                    events.push(
                        json!({"eventAt":at,"object":id,"detail":format!("Warning · {reason}")}),
                    );
                }
                rows.push(json!([id, reason, at]));
                format!("{id} {reason} {at}")
            }
        });
    }
    view["rows"] = json!(rows);
    if name == "k8s_pods" {
        let containers = data["restartedContainers"].as_u64()?;
        let total = data["restartTotal"].as_u64()?;
        if total < containers || (containers == 0 && total != 0) {
            return None;
        }
        lines.insert(
            1,
            format!(
                "已完成 {} 个 Pod；其余 Pod 中 {containers} 个容器有历史重启，累计重启 {total} 次（非近期增量）",
                data["completed"].as_u64()?
            ),
        );
        let mut restarts = Vec::new();
        for row in data["restarts"].as_array()? {
            let pod = object(row, "pod")?;
            let node = binding(row)?;
            let container = identifier(&row["container"])?;
            let count = row["count"].as_u64()?;
            let reason = identifier(&row["lastReason"])?;
            let code = row["exitCode"]
                .as_i64()
                .map_or_else(|| "未知".into(), |n| n.to_string());
            let at = timestamp(&row["finishedAt"])?;
            if at != "时间未知" {
                events.push(json!({"eventAt":at,"object":format!("{pod}/{container}"),"detail":format!("上次退出 · {reason} (exit {code})")}));
            }
            restarts.push(json!([
                format!("{pod}\n{container}\n节点：{node}"),
                format!("{count} 次 · {reason} (exit {code})"),
                at
            ]));
            lines.push(format!(
                "{pod} {container} 绑定节点={node} 重启 {count} 次，上次 {reason} exit={code} {at}"
            ));
        }
        view["restarts"] = json!(restarts);
        view["restartedContainers"] = json!(containers);
        view["restartTotal"] = json!(total);
    }
    if !events.is_empty() {
        view["events"] = json!(events);
    }
    Some((lines.join("\n"), subjects))
}

pub(in crate::features::ai) fn share(step: &mut Value, output: &str) -> Option<(String, Value)> {
    let (call, source) = Query::bound(step)?;
    let name = call.tool.name;
    if super::super::policy::redact(output) != output {
        return None;
    }
    let data: Value = serde_json::from_str(output).ok()?;
    let mut view = json!({"tool":name,"at":step["observedAt"],"origin":source.id()});
    let prefix = match source {
        Source::Cluster(target) => Some(format!("Kubernetes · {target}")),
        Source::Host if call.tool.host().program.as_deref() == Some("curl") => {
            Some(format!("SSH · 127.0.0.1:{}", call.tool.host().port?))
        }
        Source::Mcp(_) => {
            view["source"] = step["label"].clone();
            None
        }
        _ => None,
    };
    let mut text = match name {
        _ if call.read.is_some() => {
            let read = call.read?;
            let columns = data["columns"].as_array()?;
            let rows = data["rows"].as_array()?;
            if rows.len() > 20
                || columns.is_empty()
                || columns.len() > 5
                || !columns
                    .iter()
                    .all(|v| v.as_str().is_some_and(|s| s.len() <= 128))
                || !rows.iter().all(|r| {
                    r.as_array().is_some_and(|values| {
                        values.len() == columns.len()
                            && values.iter().all(|v| {
                                v.as_str().is_some_and(|s| {
                                    s.len() <= 320 && !s.chars().any(char::is_control)
                                })
                            })
                    })
                })
            {
                return None;
            }
            let title = format!("{} · {}", call.tool.provider.name, call.label());
            view["title"] = json!(title);
            view["columns"] = json!(columns);
            view["rows"] = json!(rows);
            view["scope"] = json!(call.scope());
            let truncated = data["truncated"].as_bool()?;
            view["truncated"] = json!(truncated);
            let mut trends = Vec::new();
            if name == "prometheus_query" && read.args["range"].is_u64() {
                view["metric"] = json!(call.label());
                view["step"] = json!(data["step"].as_u64()?);
                for row in rows.iter().take(5) {
                    let id = row[0].as_str()?;
                    let points = &data["series"][id];
                    trends.push(super::metrics::trend(
                        id,
                        points,
                        row[1].as_str()?.parse().ok()?,
                    )?);
                    view["series"][id] = points.clone();
                }
                if rows.len() > 5 {
                    trends.push("仅前 5 组展示趋势，其余仅列末值。".into());
                }
            }
            let note = if truncated {
                "结果不完整，仅供参考"
            } else if rows.is_empty() && name == "k8s_inventory" && !read.get("resource").is_empty()
            {
                view["completeList"] = json!(true);
                "当前查询范围完整返回，匹配对象为 0 个，无需补查无关资源。"
            } else if rows.is_empty()
                && name == "redis_inspect"
                && read.get("section") == "keyspace"
                && read.get("prefix").is_empty()
            {
                view["completeList"] = json!(true);
                "当前实例完整返回 Keyspace 分区，未报告非空数据库。不能据此推断配置的数据库数量。"
            } else if rows.is_empty() {
                "没有返回可用样本，不代表数值为零"
            } else {
                ""
            };
            format!(
                "{title} {note}\n{}列：{}；数据：{}",
                trends
                    .into_iter()
                    .map(|s| format!("{s}\n"))
                    .collect::<String>(),
                data["columns"],
                data["rows"],
            )
        }
        _ if call.resources.is_some() => {
            let (text, subjects) = call.resources?.share(&data, &mut view)?;
            step["links"] = view.as_object_mut()?.remove("links")?;
            step["objects"] = subjects;
            text
        }
        _ if call.ranking.is_some() => {
            let text = call.ranking?.share(&data, &mut view)?;
            step["objects"] = json!(
                view["rows"]
                    .as_array()?
                    .iter()
                    .map(|r| &r[0])
                    .collect::<Vec<_>>()
            );
            text
        }
        "k8s_nodes" | "k8s_pods" | "k8s_warnings" | "k8s_services" => {
            let (text, subjects) = cluster(name, &data, &mut view)?;
            step["objects"] = json!(subjects);
            if let Some(events) = view.as_object_mut()?.remove("events") {
                step["events"] = events;
            }
            text
        }
        "prometheus_targets" | "prometheus_alerts" => {
            let mut groups = Vec::new();
            for row in data["groups"].as_array()? {
                let count = row["count"].as_u64()?;
                let mut projected = if name == "prometheus_alerts" {
                    json!({"state":identifier(&row["state"])?,"count":count})
                } else {
                    json!({"job":identifier(&row["job"])?,"up":identifier(&row["up"])?,"count":count})
                };
                if call.group.is_some() {
                    projected["dimension"] = json!(identifier(&row["dimension"])?);
                }
                groups.push(projected);
            }
            view["report"] = json!({"groups":groups,"truncated":data["truncated"].as_bool()?,"warnings":data["warnings"].as_u64()?});
            if let Some(group) = call.group {
                view["report"]["groupBy"] = json!(group);
            }
            let suffix = if data["truncated"] == true || data["warnings"].as_u64()? > 0 {
                "（分组不全或查询有警告，不能据此排除异常）"
            } else {
                ""
            };
            if groups.is_empty() {
                if name == "prometheus_alerts" {
                    format!("Prometheus 未返回活跃告警序列，不能证明规则已加载或抓取正常{suffix}")
                } else {
                    format!("Prometheus 未返回 up 序列，无法判断抓取状态{suffix}")
                }
            } else {
                let count = |key: &str, state: &str| {
                    groups
                        .iter()
                        .filter(|g| g[key] == state)
                        .try_fold(0u64, |n, g| n.checked_add(g["count"].as_u64()?))
                };
                let (mut summary, group) = if name == "prometheus_alerts" {
                    (
                        format!(
                            "Prometheus 活跃告警：触发 {} 条，等待 {} 条{suffix}",
                            count("state", "firing")?,
                            count("state", "pending")?
                        ),
                        call.group,
                    )
                } else {
                    (
                        format!(
                            "Prometheus 抓取目标：{} 在线，{} 离线{suffix}。抓取失败不等于组件宕机。",
                            count("up", "1")?,
                            count("up", "0")?
                        ),
                        call.group.or(Some("job")),
                    )
                };
                if let Some(group) = group
                    && name == "prometheus_alerts"
                {
                    summary.push_str("\n分组标签按原值引用，非空值均为实际标签值：");
                    for row in &groups {
                        let label = if row["dimension"] == "" {
                            format!("{group} 未标注")
                        } else {
                            format!("{group}={}", row["dimension"])
                        };
                        summary.push_str(&format!(
                            "\n{label} {}：{} 条",
                            row["state"].as_str()?,
                            row["count"]
                        ));
                    }
                } else if let Some(group) = group {
                    summary.push_str(&format!(
                        "\n分组明细（{group}）：{}",
                        view["report"]["groups"]
                    ));
                }
                summary
            }
        }
        "grafana_dashboards" => {
            let sampled = data["sampled"].as_u64()?;
            let truncated = data["truncated"].as_bool()?;
            view["sampled"] = json!(sampled);
            view["truncated"] = json!(truncated);
            format!("可见仪表盘采样 {sampled} 个，截断={truncated}，标题未发送")
        }
        _ => {
            let report = call.select(data)?;
            if !report
                .as_object()?
                .iter()
                .all(|(key, value)| super::diagnostics::valid_field(key, value))
            {
                return None;
            }
            let missing = call.missing_fields(&report);
            if call.section.is_some() {
                view["title"] = json!(format!("{} · {}", call.tool.provider.name, call.label()));
            }
            let mut text = format!("{} · {}：{report}", call.tool.provider.name, call.label());
            if !missing.is_empty() {
                text.push_str(&format!("；未返回字段：{}", missing.join("、")));
                view["missing"] = json!(missing);
            }
            view["scope"] = json!(call.scope());
            if let Some(lines) = report["sampleLines"].as_u64() {
                step["sampleLines"] = json!(lines);
            }
            view["report"] = report;
            text
        }
    };
    if let Some(prefix) = prefix {
        view["source"] = json!(prefix);
        text = format!("{prefix} · {text}");
    }
    Some((text, view))
}
