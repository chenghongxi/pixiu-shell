//! Only projected data and authorized excerpts may reach the model.
use super::{
    builtin,
    context::{Observation, Origin},
    environment::Environment,
    inventory, metrics, policy,
    service::{Output, Sample},
    tools::Registry,
};
use serde_json::{Value, json};

fn log_stats(clean: &str) -> (usize, String) {
    static VARIABLE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)\b[0-9a-f]{8,}\b|\d+").unwrap());
    let mut groups = std::collections::HashMap::new();
    let mut times = Vec::new();
    let mut counts = [0usize; 3];
    let mut total = 0;
    for (index, line) in clean.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let lower = line.to_ascii_lowercase();
        let severity = if ["fatal", "panic", "error", "exception", "failed"]
            .iter()
            .any(|k| lower.contains(k))
        {
            0
        } else if lower.contains("warn") {
            1
        } else {
            2
        };
        counts[severity] += 1;
        total += 1;
        let mut body = lower.as_str();
        if let Some((stamp, rest)) = line.split_once(' ')
            && let Ok(time) = chrono::DateTime::parse_from_rfc3339(stamp)
                .or_else(|_| chrono::DateTime::parse_from_str(stamp, "%Y-%m-%dT%H:%M:%S%.f%z"))
        {
            times.push((time.timestamp(), severity));
            body = &lower[lower.len() - rest.len()..];
        }
        let pattern = VARIABLE.replace_all(body, "#").into_owned();
        let group =
            groups
                .entry((severity, pattern))
                .or_insert((severity, 0, index + 1, index + 1));
        group.1 += 1;
        group.3 = index + 1;
    }
    let mut groups = groups.into_values().collect::<Vec<_>>();
    groups.sort_by_key(|&(level, count, start, _)| (level, std::cmp::Reverse(count), start));
    let mut text = format!(
        "日志样本 {total} 个非空文本行，错误关键词 {} 行，警告关键词 {} 行（互斥，错误优先），归一化模板 {} 类。非事件数或完整时间窗。",
        counts[0],
        counts[1],
        groups.len()
    );
    if total > 0 {
        text.push_str(&format!(
            "错误行占比 {:.2}%。",
            100.0 * counts[0] as f64 / total as f64
        ));
    }
    for (level, count, first, last) in groups.into_iter().take(5) {
        text.push_str(&format!(
            " {}模板 {count} 行(首末 L{first}/L{last})。",
            ["错误", "警告", "其他"][level]
        ));
    }
    if let (Some(&(lo, _)), Some(&(hi, _))) = (times.iter().min(), times.iter().max()) {
        let mut bins = [[0usize; 3]; 4];
        for &(t, level) in &times {
            bins[((t - lo) * 4 / (hi - lo + 1)) as usize][level] += 1;
        }
        let utc = |t| chrono::DateTime::from_timestamp(t, 0).unwrap().to_rfc3339();
        text.push_str(&format!(
            "\n{} 行含时间，{} 至 {}。",
            times.len(),
            utc(lo),
            utc(hi)
        ));
        if hi - lo >= 3 {
            text.push_str(&format!(
                "按样本时间跨度四等分，依次为[错,警,其他]：{}。",
                json!(bins)
            ));
        }
    }
    (total, text)
}

#[derive(Default)]
pub(super) struct Views {
    pub focus: Vec<super::evidence::ResourceRef>,
    pub meters: Vec<Value>,
    pub tables: Vec<Value>,
    pub services: Vec<Value>,
    pub rankings: Vec<Value>,
    pod_uids: std::collections::HashMap<String, String>,
    containers: bool,
}

#[derive(Default)]
pub(super) struct Batch {
    pub entries: Vec<Observation>,
    documents: Vec<(usize, String, policy::Release)>,
}

impl Batch {
    pub fn withhold_private(&mut self) -> bool {
        let mut withheld = false;
        for item in self
            .entries
            .iter_mut()
            .filter(|o| o.origin == Origin::Excerpt)
        {
            withheld = true;
            item.step["withheld"] = json!(true);
            item.step["blocked"] = json!(true);
            item.origin = Origin::Failure;
            item.text = "只读对比不包含结果正文。".into();
        }
        self.documents.clear();
        withheld
    }

    pub fn stage(&mut self, pages: &mut super::pages::Pages, approved: bool) {
        for (index, text, release) in self.documents.drain(..) {
            let step = &mut self.entries[index].step;
            let label = step["label"].as_str().unwrap_or("服务日志").to_owned();
            let (field, requires_approval) = match release {
                policy::Release::PrivateSource => ("startup", !approved),
                _ => ("pages", false),
            };
            if let Some(meta) = pages.store(label, text, requires_approval) {
                step[field] = meta;
            }
        }
    }
}

impl Views {
    fn bind_pod(&mut self, entry: &mut Observation, id: &str, uid: &str) -> bool {
        if self.pod_uids.entry(id.into()).or_insert_with(|| uid.into()) == uid {
            return true;
        }
        entry.step["identityChanged"] = json!(true);
        entry.origin = Origin::Failure;
        entry.text = "Pod UID 已变化，未关联采样。".into();
        false
    }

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
        let mut remaining = 48000usize;
        let first = self.services.len();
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
            let release = policy::release(&entry.step, &sample.output, registry, allow_logs);
            match sample.output {
                _ if matches!(release, policy::Release::Withhold) => {
                    entry.step["withheld"] = json!(true);
                    entry.origin = Origin::Failure;
                    entry.text = "工具返回类型与权限声明不符，未回传内容。".into();
                }
                Output::Data(data) if matches!(release, policy::Release::Redacted) => {
                    let mut clean = policy::mask_log(&policy::redact(&data));
                    entry.origin = Origin::Excerpt;
                    entry.partial = clean.len() > remaining;
                    if entry.partial {
                        clean.truncate(clean.floor_char_boundary(remaining));
                    }
                    if clean.trim().is_empty() && !entry.partial {
                        entry.step["empty"] = json!(true);
                    } else if clean.is_empty() || policy::redact(&clean) != clean {
                        entry.step["withheld"] = json!(true);
                        entry.origin = Origin::Failure;
                        entry.text = "结果超限或未通过脱敏校验，未回传正文。".into();
                    } else {
                        remaining -= clean.len();
                        entry.text = clean;
                    }
                }
                Output::Profile(profile) => {
                    let args = &entry.step["arguments"];
                    let id = format!(
                        "{}/{}",
                        args["namespace"].as_str().unwrap(),
                        args["pod"].as_str().unwrap()
                    );
                    if !self.bind_pod(&mut entry, &id, &profile.uid) {
                        batch.entries.push(entry);
                        continue;
                    }
                    entry.text = profile.text;
                    entry.partial = profile.partial;
                    entry.step["podUid"] = json!(profile.uid);
                    entry.step["measured"] = json!(profile.measured);
                    entry.step["sampled"] = json!(profile.sampled);
                    registry.profiles.bind(&mut entry.step, profile.targets);
                    for mut table in profile.tables {
                        table["at"] = json!(sample.at);
                        self.tables.push(table);
                    }
                    if let Some(startup) = profile.startup {
                        batch
                            .documents
                            .push((batch.entries.len(), startup, release));
                    }
                }
                Output::Threads(sample) => {
                    entry.text = registry.profiles.observe(&mut entry.step, sample);
                }
                Output::Summary { text, partial, .. } => {
                    entry.text = text;
                    entry.partial = partial;
                }
                Output::Blocked(text) => {
                    entry.step["blocked"] = json!(true);
                    entry.text = text;
                    entry.origin = Origin::Failure;
                }
                Output::Failed(text) => {
                    entry.text = text;
                    entry.origin = Origin::Failure;
                }
                Output::Unavailable(text) => {
                    entry.step["unavailable"] = json!(true);
                    entry.text = text;
                    entry.origin = Origin::Failure;
                }
                Output::Services(routes, data) => {
                    self.service(&mut entry, &data);
                    if entry.origin == Origin::Summary {
                        // Routes are resolved from the full list before display rows are capped.
                        entry.step["routeDiscovery"] = json!(true);
                        entry.text = format!("{}\n{}", routes.hint(), entry.text);
                        if let Some(prior) = &registry.prior {
                            if !routes.changed(prior) {
                                entry.text.push_str(&format!(
                                    "\n历史入口 {} 已重新核对身份，仅供同一目标的追问使用。",
                                    prior.target
                                ));
                            } else {
                                entry.text.push_str("\n历史入口未找到或实例已变化，不能继承选择、合并证据或自动切换入口。请重新确认目标。");
                            }
                        }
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
                    let mut targets = Vec::new();
                    let mut samples = metrics::Samples::default();
                    if let Some((text, partial)) = metrics::process_sample(
                        name,
                        &data,
                        &mut tables,
                        false,
                        &mut targets,
                        &mut samples,
                    ) {
                        entry.step["metrics"] = json!(samples.points);
                        registry.profiles.bind(&mut entry.step, targets);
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
                    if let Some(preview) = self.project_text(&mut entry, &data, release) {
                        batch
                            .documents
                            .push((batch.entries.len(), preview, release));
                    }
                }
            }
            batch.entries.push(entry);
        }
        self.rankings
            .extend(super::evidence::rankings(&mut self.services[first..]));
        batch
    }

    fn service(&mut self, entry: &mut Observation, data: &str) {
        if let Some((text, view)) = builtin::share(&mut entry.step, data) {
            if entry.step["name"] == "ssh_k8s_resources" {
                let links = entry.step["links"].clone();
                for link in links
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|l| l["kind"] == "pods")
                {
                    if let (Some(id), Some(uid)) = (link["id"].as_str(), link["uid"].as_str())
                        && !self.bind_pod(entry, id, uid)
                    {
                        return;
                    }
                }
            }
            entry.text = text;
            entry.step["empty"] = json!(
                view["completeList"] != true
                    && view["sampled"].as_u64().map_or_else(
                        || view["rows"].as_array().is_some_and(Vec::is_empty),
                        |n| n == 0,
                    )
            );
            entry.partial = view["morePages"] == true
                || view["missing"].as_array().is_some_and(|v| !v.is_empty())
                || view["truncated"] == true
                || view["report"]["truncated"] == true
                || view["report"]["warnings"].as_u64().is_some_and(|n| n > 0);
            if let Some(readings) = view["report"].as_object() {
                let citations = readings.iter().filter(|(_, value)| value.is_number()).map(|(key,value)| {
                    json!({"label":key,"unit":"","value":value.to_string(),"quote":format!("{}:{value}",json!(key))})
                }).collect::<Vec<_>>();
                entry.step["citations"] = json!(citations);
            }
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
        release: policy::Release,
    ) -> Option<String> {
        let step = &entry.step;
        let clean = policy::redact(output);
        let mut readings = Vec::new();
        let mut tables = Vec::new();
        let mut samples = metrics::Samples {
            focus: &self.focus,
            ..Default::default()
        };
        if let Some(text) = metrics::summary(step, &clean, &mut readings, &mut tables, &mut samples)
        {
            entry.step["metrics"] = json!(samples.points);
            if !samples.subjects.is_empty() {
                entry.step["subjects"] = json!(samples.subjects);
            }
            if let [table] = tables.as_slice()
                && table["title"].is_string()
                && entry.step["repeatable"] == true
            {
                entry.step["label"] = table["title"].clone();
            }
            for mut table in tables {
                table["at"] = entry.step["observedAt"].clone();
                self.tables.push(table);
            }
            for meter in readings {
                self.meters.retain(|v| v["label"] != meter["label"]);
                self.meters.push(meter);
            }
            entry.text = text;
            if samples.document.is_some() {
                entry.step["previewOnly"] = json!(true);
            }
            return samples.document;
        }
        if let policy::Release::Log { excerpts } = release {
            let clean = policy::mask_log(&clean);
            let (lines, stats) = log_stats(&clean);
            entry.text = stats;
            entry.step["logStats"] = json!(true);
            entry.step["sampleLines"] = json!(lines);
            entry.step["empty"] = json!(lines == 0);
            if lines == 0 {
                return None;
            }
            if !excerpts {
                entry
                    .text
                    .push_str("隐私设置仅允许发送统计，不可读取日志正文。");
                return None;
            }
            let mut numbered = String::new();
            for (index, line) in clean.lines().enumerate() {
                let next = format!("L{}: {line}\n", index + 1);
                if numbered.len() + next.len() > 48000 {
                    entry.text.push_str("脱敏日志已截短。");
                    break;
                }
                numbered.push_str(&next);
            }
            return Some(numbered);
        }
        entry.origin = Origin::Failure;
        entry.text = "无法生成有效摘要，未回传原始内容。".into();
        None
    }
}
