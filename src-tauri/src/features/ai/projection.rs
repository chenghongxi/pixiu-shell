//! A transport result is not evidence until it has been projected or reviewed.
use super::{
    builtin,
    context::{Observation, Origin},
    environment::Environment,
    inventory, metrics, policy,
    service::{Output, Sample},
    tools::Registry,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

#[derive(Default)]
pub(super) struct Views {
    pub meters: Vec<Value>,
    pub tables: Vec<Value>,
    pub services: Vec<Value>,
    containers: bool,
}

#[derive(Default)]
pub(super) struct Batch {
    entries: Vec<Observation>,
    pending: Vec<(usize, String)>,
}

impl Batch {
    pub fn preview(&self) -> Option<String> {
        (!self.pending.is_empty()).then(|| {
            self.pending
                .iter()
                .map(|(_, s)| s.as_str())
                .collect::<Vec<_>>()
                .join("\n\n")
        })
    }

    pub fn finish(mut self, approved: Option<&str>) -> Result<Vec<Observation>> {
        if !self.pending.is_empty() {
            let text = approved
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| anyhow::anyhow!("缺少回传授权"))?;
            ensure!(text.len() <= 48000, "回传内容过长");
            ensure!(
                policy::redact(text) == text,
                "回传内容仍含敏感信息，请重新确认"
            );
            if self.preview().as_deref() == Some(text) {
                for (i, item) in self.pending {
                    self.entries[i].text = item;
                }
            } else {
                // Edited text is one excerpt. Never rehydrate a removed line from the samples.
                for (i, _) in &self.pending {
                    self.entries[*i].partial = true;
                }
                self.entries[self.pending[0].0].text = text.to_owned();
            }
        }
        Ok(self.entries)
    }
}

impl Views {
    pub fn visible_meters(&self) -> &[Value] {
        if self.containers { &[] } else { &self.meters }
    }

    pub fn collect(
        &mut self,
        registry: &mut Registry,
        samples: impl Iterator<Item = (Value, Sample)>,
        allow_logs: bool,
        mut save_env: impl FnMut(&Environment),
    ) -> Batch {
        let mut batch = Batch::default();
        for (mut step, sample) in samples {
            step["observedAt"] = json!(sample.at);
            self.containers |= matches!(
                step["name"].as_str(),
                Some("get_containers" | "get_container_stats")
            );
            let mut entry = Observation {
                step,
                text: String::new(),
                origin: Origin::Summary,
                partial: false,
            };
            match sample.output {
                Output::DirectorySummary { text, partial, .. } => {
                    entry.text = text;
                    entry.partial = partial;
                }
                Output::Failed(text) => {
                    entry.text = text;
                    entry.origin = Origin::Failure;
                }
                Output::Services(routes, data) => {
                    self.service(&mut entry, &data);
                    if entry.origin == Origin::Summary {
                        entry.text = format!("{}\n{}", routes.hint(), entry.text);
                        registry.services = routes;
                    }
                }
                Output::Data(data) if entry.step["kind"] == "snapshot" => entry.text = data,
                Output::Data(data)
                    if entry.step["kind"] == "builtin"
                        && entry.step["name"] == "get_process_usage" =>
                {
                    let name = entry.step["arguments"]["process"]
                        .as_str()
                        .unwrap_or_default();
                    let mut tables = Vec::new();
                    if let Some((text, partial)) = metrics::process_usage(name, &data, &mut tables)
                    {
                        entry.text = text;
                        entry.partial = partial;
                        for mut table in tables {
                            table["at"] = json!(sample.at);
                            self.tables.push(table);
                        }
                    } else {
                        entry.origin = Origin::Failure;
                        entry.text = "进程采样未通过校验，未回传原始内容。".into();
                    }
                }
                Output::Data(data)
                    if entry.step["sshService"].is_string() || entry.step["builtinMcp"] == true =>
                {
                    self.service(&mut entry, &data);
                }
                Output::Data(data)
                    if entry.step["kind"] == "builtin"
                        && entry.step["name"] == "get_system_info" =>
                {
                    let args = &entry.step["arguments"];
                    if let Some(env) = Environment::parse(&data, &registry.programs(args)) {
                        let env = env.with_requested(args);
                        entry.text = env.observation();
                        save_env(&env);
                        registry.environment = Some(env);
                    } else {
                        entry.origin = Origin::Failure;
                        entry.text = "未能验证主机环境，不能判断程序是否可用".into();
                    }
                }
                Output::Data(data)
                    if entry.step["kind"] == "builtin"
                        && matches!(
                            entry.step["name"].as_str(),
                            Some("get_service_inventory" | "get_process_groups")
                        ) =>
                {
                    entry.text = inventory::summary(&entry.step, &data).unwrap_or_else(|| {
                        entry.origin = Origin::Failure;
                        "无法校验运行环境摘要，未回传原始内容".into()
                    });
                }
                Output::Data(data) => {
                    if let Some(preview) = self.project_text(&mut entry, &data, allow_logs) {
                        batch.pending.push((batch.entries.len(), preview));
                    }
                }
            }
            batch.entries.push(entry);
        }
        batch
    }

    fn service(&mut self, entry: &mut Observation, data: &str) {
        if let Some((text, view)) = builtin::share(&mut entry.step, data) {
            entry.text = text;
            entry.partial = view["morePages"] == true
                || view["report"]["truncated"] == true
                || view["report"]["warnings"].as_u64().is_some_and(|n| n > 0);
            self.services.push(view);
        } else {
            entry.origin = Origin::Failure;
            entry.text = "服务摘要未通过校验，未回传原始结果。".into();
        }
    }

    fn project_text(
        &mut self,
        entry: &mut Observation,
        output: &str,
        allow_logs: bool,
    ) -> Option<String> {
        let step = &entry.step;
        let clean = policy::redact(output);
        let mut readings = Vec::new();
        let mut tables = Vec::new();
        if let Some(text) = metrics::summary(step, &clean, &mut readings, &mut tables) {
            for mut table in tables {
                table["at"] = step["observedAt"].clone();
                self.tables.push(table);
            }
            for meter in readings {
                self.meters.retain(|v| v["label"] != meter["label"]);
                self.meters.push(meter);
            }
            entry.text = text;
            return None;
        }
        let label = if step["kind"] == "mcp"
            || step["command"].as_str().is_some_and(|s| s.contains('\n'))
        {
            &step["label"]
        } else {
            &step["command"]
        };
        let label = label.as_str().unwrap_or("");
        let len = clean.chars().count();
        let skip = if step["name"] == "get_processes" || label.contains("| head") {
            0
        } else {
            len.saturating_sub(2000)
        };
        let excerpt: String = clean.chars().skip(skip).take(2000).collect();
        let item = format!("$ {label}\n{excerpt}");
        entry.origin = Origin::Excerpt;
        entry.partial = len > 2000;
        if allow_logs && step["kind"] == "builtin" && clean == output && step["name"] == "read_logs"
        {
            entry.text = policy::mask_log(&item);
            None
        } else {
            Some(item)
        }
    }
}
