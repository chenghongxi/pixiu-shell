use super::{Handler, Query, ServiceTool};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

pub(super) fn path(call: Query) -> Result<String> {
    if let Some(read) = call.read {
        return Ok(match read.name {
            "k8s_inventory" => super::inventory::discovery(read),
            "prometheus_query" => super::metrics::path(read),
            "elasticsearch_stats" => read.es_path(),
            _ => bail!("unsupported transport"),
        });
    }
    if let Some(resources) = call.resources {
        return Ok(resources.path());
    }
    let name = call.tool.name;
    let path = match name {
        "k8s_nodes" => "/api/v1/nodes?limit=500",
        "k8s_pods" => "/api/v1/pods?limit=500",
        "k8s_services" => "/api/v1/services?limit=500",
        "k8s_warnings" => "/api/v1/events?fieldSelector=type%3DWarning&limit=500",
        "k8s_metrics" => return Ok(call.ranking.context("missing query")?.path()),
        "prometheus_targets" | "prometheus_alerts" | "prometheus_metrics" => {
            let dimension = call.group.map_or_else(String::new, |g| format!(",{g}"));
            let expression = if let Some(ranking) = call.ranking {
                ranking.expression()
            } else if name == "prometheus_targets" {
                format!("count_values by(job{dimension}) (\"up_value\", up)")
            } else {
                format!("count by(alertstate{dimension}) (ALERTS)")
            };
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("query", &expression)
                .finish();
            if let Some((duration, step)) = call.ranking.and_then(|r| r.interval()) {
                let end = chrono::Utc::now().timestamp();
                let start = end - duration;
                return Ok(format!(
                    "/api/v1/query_range?{query}&start={start}&end={end}&step={step}"
                ));
            }
            return Ok(format!("/api/v1/query?{query}"));
        }
        "grafana_health" => "/api/health",
        "nginx_status" => "/nginx_status",
        "rabbitmq_overview" => "/api/overview",
        "elasticsearch_health" => "/_cluster/health",
        "grafana_dashboards" => "/api/search?type=dash-db&limit=51",
        _ => bail!("unknown query"),
    };
    Ok(path.into())
}

impl Handler {
    pub(super) async fn http_query(&self, call: Query<'_>) -> Result<Value> {
        let path = path(call)?;
        let mut bytes = self.fetch(call, &path).await?;
        if let Some(q) = call
            .read
            .filter(|r| r.name == "k8s_inventory" && !r.get("resource").is_empty())
        {
            let list = super::inventory::list_path(q, &serde_json::from_slice(&bytes)?)?;
            bytes = self.fetch(call, &list).await?;
        }
        parse_http(call, &bytes)
    }

    async fn fetch(&self, call: Query<'_>, path: &str) -> Result<Vec<u8>> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let mut req = client.get(format!("{}{path}", self.url.as_str().trim_end_matches('/')));
        if call.tool.service() == "rabbitmq" {
            req = req.basic_auth(
                self.account.as_deref().context("missing user")?,
                Some(self.key.as_str()),
            );
        } else if !self.key.is_empty() {
            req = req.bearer_auth(self.key.as_str());
        }
        let mut response = req.send().await?.error_for_status()?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                bytes.len() + chunk.len() <= 16 * 1024 * 1024,
                "response too large"
            );
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }
}

pub(super) fn parse_http(call: Query, bytes: &[u8]) -> Result<Value> {
    let name = call.tool.name;
    if name == "nginx_status" {
        let fields = std::str::from_utf8(bytes)?
            .split_ascii_whitespace()
            .collect::<Vec<_>>();
        let [
            "Active",
            "connections:",
            active,
            "server",
            "accepts",
            "handled",
            "requests",
            accepted,
            handled,
            requests,
            "Reading:",
            reading,
            "Writing:",
            writing,
            "Waiting:",
            waiting,
        ] = fields.as_slice()
        else {
            bail!("not stub_status")
        };
        return super::diagnostics::report(
            name,
            &json!({
                "active":active.parse::<u64>()?, "accepted":accepted.parse::<u64>()?,
                "handled":handled.parse::<u64>()?, "requests":requests.parse::<u64>()?,
                "reading":reading.parse::<u64>()?, "writing":writing.parse::<u64>()?, "waiting":waiting.parse::<u64>()?
            }),
        );
    }
    let data: Value = serde_json::from_slice(bytes)?;
    project(call, &data)
}

pub(super) fn report(name: &str, data: &Value) -> Result<Value> {
    let tool = ServiceTool::find(name).context("unknown service tool")?;
    project(
        tool.query(&json!({}), None).context("missing parameters")?,
        data,
    )
}

pub(super) fn project(call: Query, data: &Value) -> Result<Value> {
    if let Some(read) = call.read {
        return match read.name {
            "k8s_inventory" => super::inventory::project(read, data),
            "prometheus_query" => super::metrics::project(read, data),
            "elasticsearch_stats" => read.es_report(data),
            _ => bail!("unsupported response"),
        };
    }
    if let Some(resources) = call.resources {
        return resources.project(data);
    }
    let name = call.tool.name;
    let mut report = match call.ranking {
        Some(ranking) => ranking.project(call.tool.service(), data)?,
        None => summarize_by(name, data, call.group)?,
    };
    if report["series"].is_object() {
        return Ok(report);
    }
    // Fit the evidence preview without cutting a JSON record in half.
    while report.to_string().chars().count() > 1900 {
        let key = [
            "titles", "groups", "details", "restarts", "services", "rows",
        ]
        .into_iter()
        .filter(|k| report[*k].as_array().is_some_and(|a| !a.is_empty()))
        .max_by_key(|k| report[*k].as_array().map_or(0, Vec::len))
        .context("summary too large")?;
        report[key].as_array_mut().unwrap().pop();
        let flag = if name.starts_with("k8s_") && call.ranking.is_none() {
            "detailsTruncated"
        } else {
            "truncated"
        };
        report[flag] = json!(true);
    }
    Ok(report)
}

fn field(v: &Value) -> String {
    v.as_str()
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect()
}

fn summarize_by(name: &str, data: &Value, group: Option<&str>) -> Result<Value> {
    match name {
        "rabbitmq_overview" => {
            let objects = &data["object_totals"];
            let messages = &data["queue_totals"];
            super::diagnostics::report(
                name,
                &json!({
                    "queues":objects["queues"],"connections":objects["connections"],"consumers":objects["consumers"],
                    "ready":messages["messages_ready"],"unacked":messages["messages_unacknowledged"]
                }),
            )
        }
        "elasticsearch_health" => super::diagnostics::report(
            name,
            &json!({
                "health":data["status"],"timedOut":data["timed_out"],"nodes":data["number_of_nodes"],
                "dataNodes":data["number_of_data_nodes"],"activeShards":data["active_shards"],"unassignedShards":data["unassigned_shards"]
            }),
        ),
        "grafana_health" => {
            ensure!(data["database"].is_string(), "missing database");
            Ok(json!({"database":field(&data["database"]),"version":field(&data["version"])}))
        }
        "grafana_dashboards" => {
            let items = data.as_array().context("expected dashboards")?;
            let titles: Vec<_> = items.iter().take(50).map(|d| field(&d["title"])).collect();
            Ok(json!({"titles":titles,"sampled":items.len(),"truncated":items.len()>50}))
        }
        "prometheus_targets" | "prometheus_alerts" => {
            ensure!(
                data["status"] == "success" && data["data"]["resultType"] == "vector",
                "invalid response"
            );
            let items = data["data"]["result"]
                .as_array()
                .context("expected vector")?;
            let mut rows = Vec::new();
            for item in items.iter().take(40) {
                let count = item["value"][1]
                    .as_str()
                    .context("missing count")?
                    .parse::<u64>()?;
                let m = &item["metric"];
                let mut row = if name == "prometheus_alerts" {
                    ensure!(
                        matches!(m["alertstate"].as_str(), Some("pending" | "firing")),
                        "invalid alert state"
                    );
                    json!({"state":field(&m["alertstate"]),"count":count})
                } else {
                    ensure!(
                        matches!(m["up_value"].as_str(), Some("0" | "1")),
                        "invalid target state"
                    );
                    json!({"job":field(&m["job"]),"up":field(&m["up_value"]),"count":count})
                };
                if let Some(key) = group {
                    let value = match m.get(key) {
                        None => "",
                        Some(v) => v.as_str().context("invalid group")?,
                    };
                    ensure!(
                        value.len() <= 80
                            && value
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
                        "invalid group"
                    );
                    row["dimension"] = json!(value);
                }
                rows.push(row);
            }
            Ok(
                json!({"groups":rows,"truncated":items.len()>40,"warnings":data["warnings"].as_array().map_or(0,Vec::len)}),
            )
        }
        _ => kubernetes(name, data),
    }
}

fn kubernetes(name: &str, data: &Value) -> Result<Value> {
    let items = data["items"].as_array().context("missing items")?;
    let more = data["metadata"]["continue"]
        .as_str()
        .is_some_and(|v| !v.is_empty());
    let mut anomalies = Vec::new();
    let mut services = Vec::new();
    let mut restarts = Vec::new();
    let mut restart_total = 0u64;
    let mut completed = 0;
    for obj in items {
        let meta = &obj["metadata"];
        let id = field(&meta["name"]);
        ensure!(!id.is_empty(), "missing resource name");
        let ns = field(&meta["namespace"]);
        let status = &obj["status"];
        match name {
            "k8s_services" => {
                let ports = obj["spec"]["ports"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|p| p["port"].as_u64())
                    .filter(|p| (1..=65535).contains(p))
                    .take(8)
                    .collect::<Vec<_>>();
                if services.len() < 32 {
                    services.push(json!({"namespace":ns, "name":id, "ports":ports}));
                }
            }
            "k8s_nodes" => {
                let conditions = status["conditions"]
                    .as_array()
                    .context("missing conditions")?;
                let ready = conditions
                    .iter()
                    .any(|c| c["type"] == "Ready" && c["status"] == "True");
                let pressure: Vec<_> = conditions
                    .iter()
                    .filter(|c| {
                        c["status"] == "True"
                            && matches!(
                                c["type"].as_str(),
                                Some(
                                    "MemoryPressure"
                                        | "DiskPressure"
                                        | "PIDPressure"
                                        | "NetworkUnavailable"
                                )
                            )
                    })
                    .map(|c| field(&c["type"]))
                    .collect();
                if !ready || !pressure.is_empty() {
                    anomalies.push(json!({"node":id,"ready":ready,"conditions":pressure}));
                }
            }
            "k8s_pods" => {
                let node = obj["spec"]["nodeName"].as_str().filter(|s| !s.is_empty());
                ensure!(
                    node.is_none_or(super::resources::object_name),
                    "invalid node binding"
                );
                if status["phase"] == "Succeeded" {
                    completed += 1;
                    continue;
                }
                let ready = status["conditions"].as_array().is_some_and(|cs| {
                    cs.iter()
                        .any(|c| c["type"] == "Ready" && c["status"] == "True")
                });
                let mut reasons = Vec::new();
                for c in ["initContainerStatuses", "containerStatuses"]
                    .iter()
                    .flat_map(|key| status[*key].as_array().into_iter().flatten())
                {
                    let waiting = field(&c["state"]["waiting"]["reason"]);
                    if !waiting.is_empty() {
                        reasons.push(waiting);
                    }
                    let last = &c["lastState"]["terminated"];
                    let count = c["restartCount"]
                        .as_u64()
                        .context("missing restart count")?;
                    if count > 0 {
                        restart_total = restart_total
                            .checked_add(count)
                            .context("invalid restart total")?;
                        restarts.push(json!({"pod":id,"namespace":ns,"node":node,"container":field(&c["name"]),"count":count,
                            "lastReason":field(&last["reason"]),"finishedAt":field(&last["finishedAt"]),"exitCode":last["exitCode"].as_i64()}));
                    }
                }
                if !ready || status["phase"] != "Running" || !reasons.is_empty() {
                    anomalies.push(json!({"pod":id,"namespace":ns,"node":node,"phase":field(&status["phase"]),"ready":ready,"waiting":reasons}));
                }
            }
            "k8s_warnings" => {
                ensure!(obj["type"] == "Warning", "unexpected event");
                let at = [
                    &obj["series"]["lastObservedTime"],
                    &obj["lastTimestamp"],
                    &obj["eventTime"],
                ]
                .into_iter()
                .find(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                .map(field);
                anomalies.push(
                    json!({"namespace":ns,"object":field(&obj["involvedObject"]["name"]),
                    "reason":field(&obj["reason"]),"at":at}),
                );
            }
            _ => bail!("unknown resource"),
        }
    }
    if name == "k8s_services" {
        return Ok(
            json!({"sampled":items.len(),"services":services,"morePages":more,
            "detailsTruncated":items.len()>services.len()}),
        );
    }
    restarts.sort_by(|a, b| b["finishedAt"].as_str().cmp(&a["finishedAt"].as_str()));
    anomalies.sort_by(|a, b| b["at"].as_str().cmp(&a["at"].as_str()));
    let mut report = json!({"sampled":items.len(),"morePages":more,
        "issues":anomalies.len(),
        "detailsTruncated":anomalies.len()>5 || restarts.len()>4});
    anomalies.truncate(5);
    report["details"] = json!(anomalies);
    if name == "k8s_pods" {
        report["completed"] = json!(completed);
        report["restartedContainers"] = json!(restarts.len());
        report["restartTotal"] = json!(restart_total);
        restarts.truncate(4);
        report["restarts"] = json!(restarts);
    }
    Ok(report)
}
