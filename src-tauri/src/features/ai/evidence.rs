use super::{
    builtin::{Query, cluster::Candidate},
    context::{Context, Observation, Origin},
    model::AiRequest,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

const HISTORY_BYTES: usize = 12_000;
const BASELINE_BYTES: usize = 4096;
const TTL: Duration = Duration::from_secs(3600);
const DIAGNOSIS_BYTES: usize = 4096;

// Only controlled concepts cross the review boundary, never a model-written excerpt.
pub(super) const DIAGNOSIS_TAGS: &[&str] = &[
    "输入为空",
    "退出条件不可达",
    "反复重试",
    "忙等",
    "持续计算",
    "热点已定位",
    "阻塞等待",
    "锁竞争",
    "排队积压",
    "资源不足",
    "资源用量达到限额",
    "资源泄漏",
    "负载增加",
    "分布不均",
    "响应变慢",
    "超时",
    "连接失败",
    "依赖不可用",
    "权限不足",
    "认证失败",
    "配置不匹配",
    "版本不兼容",
    "异常退出",
    "反复重启",
    "数据异常",
    "已恢复",
    "原因待核实",
];

#[derive(Clone, serde::Serialize)]
pub(super) struct ResourceRef {
    pub kind: String,
    pub subject: String,
    tool: String,
    at: i64,
}

impl ResourceRef {
    pub(super) fn from_step(step: &Value) -> Option<Self> {
        let kind = step["subjectKind"].as_str()?;
        Some(Self {
            kind: kind.into(),
            subject: step["arguments"][kind].as_str()?.into(),
            tool: step["name"].as_str()?.into(),
            at: step["observedAt"].as_i64().unwrap_or_default(),
        })
    }
}

pub(super) struct History {
    pub data: Value,
    verified: Vec<ResourceRef>,
}

impl Context {
    pub fn verified(&self, tool: &Value, subject: &str) -> bool {
        self.previous.as_ref().is_some_and(|history| {
            history
                .verified
                .iter()
                .any(|r| tool == &r.tool && r.subject == subject)
        })
    }

    pub fn resources(&self, steps: &[Value]) -> Vec<ResourceRef> {
        let mut current: Vec<_> = steps
            .iter()
            .chain(self.entries().filter(|o| o.trusted()).map(|o| &o.step))
            .filter_map(ResourceRef::from_step)
            .collect();
        if let Some(history) = &self.previous {
            for resource in &history.verified {
                if !current.iter().any(|c| c.kind == resource.kind) {
                    current.push(resource.clone());
                }
            }
        }
        current
    }
}

struct Records {
    scope: Value,
    updated: Instant,
    samples: VecDeque<Value>,
    baselines: VecDeque<Value>,
    diagnoses: VecDeque<Value>,
    verified_targets: Vec<ResourceRef>,
    target: Option<Candidate>,
}

#[derive(Default)]
pub(super) struct Store(Mutex<HashMap<Uuid, Records>>);

impl Store {
    pub fn forget(&self, terminal: Option<Uuid>) {
        self.0
            .lock()
            .unwrap()
            .retain(|id, _| terminal.is_some_and(|t| *id != t));
    }

    pub fn restore(&self, request: &AiRequest, prior: &mut Option<Candidate>) -> Option<History> {
        *prior = None;
        let mut cache = self.0.lock().unwrap();
        cache.retain(|_, r| r.updated.elapsed() < TTL);
        let r = cache.get_mut(&request.terminal_id)?;
        if request.history.trim().is_empty() || r.scope != request.environment_scope()? {
            return None;
        }
        prior.clone_from(&r.target);
        let target = prior.as_ref().map(|c| &c.target);
        let cutoff = chrono::Utc::now().timestamp_millis() - TTL.as_millis() as i64;
        let samples = r
            .samples
            .iter()
            .filter(|s| s["at"].as_i64().is_some_and(|t| t >= cutoff))
            .cloned()
            .collect::<Vec<_>>();
        let baselines: Vec<_> = r
            .baselines
            .iter()
            .filter(|s| s["at"].as_i64().is_some_and(|t| t >= cutoff) && !samples.contains(s))
            .collect();
        let mut samples = samples;
        for (i, sample) in samples
            .iter_mut()
            .filter(|s| s["series"].is_object() && s["step"].is_number())
            .enumerate()
        {
            sample["chartId"] = json!(i + 1);
        }
        r.diagnoses
            .retain(|d| d["at"].as_i64().is_some_and(|t| t >= cutoff));
        r.verified_targets.retain(|v| v.at >= cutoff);
        if samples.is_empty()
            && baselines.is_empty()
            && target.is_none()
            && r.diagnoses.is_empty()
            && r.verified_targets.is_empty()
        {
            return None;
        }
        let mut history = json!({"selected":target,"samples":samples,"earliestRetained":baselines});
        if !r.diagnoses.is_empty() {
            history["diagnoses"] = json!(r.diagnoses);
        }
        Some(History {
            data: history,
            verified: r.verified_targets.clone(),
        })
    }

    pub fn save(&self, request: &AiRequest, views: &[Value], selection: Option<Candidate>) {
        let Some(scope) = request.evidence_scope() else {
            return;
        };
        if !request.context.can_remember() {
            return;
        }
        let mut cache = self.0.lock().unwrap();
        let now = Instant::now();
        cache.retain(|id, r| {
            r.updated.elapsed() < TTL && (*id != request.terminal_id || r.scope == scope)
        });
        let r = cache.entry(request.terminal_id).or_insert_with(|| Records {
            scope,
            updated: now,
            samples: VecDeque::new(),
            baselines: VecDeque::new(),
            diagnoses: VecDeque::new(),
            verified_targets: Vec::new(),
            target: None,
        });
        r.updated = now;
        if request.history.trim().is_empty() || request.diagnoses_logs() {
            r.verified_targets.clear();
        }
        for resource in request
            .context
            .entries()
            .filter(|o| {
                o.trusted() && o.origin == Origin::Summary && o.step["requiresSource"] == true
            })
            .filter_map(|o| ResourceRef::from_step(&o.step))
        {
            r.verified_targets
                .retain(|v| v.tool != resource.tool || v.subject != resource.subject);
            r.verified_targets.insert(0, resource);
        }
        r.verified_targets.truncate(8);
        if request.diagnoses_logs() {
            return;
        }
        for note in &mut r.diagnoses {
            mark_replaced(note, &request.context);
        }
        if let Some(selection) = selection {
            r.target = Some(selection);
        }
        for view in views {
            let scalar = view["report"].as_object().is_some_and(|fields| {
                !fields.is_empty()
                    && fields
                        .values()
                        .all(|v| v.is_number() || v.is_boolean() || v.is_string())
            });
            if (scalar
                || ["rows", "restarts"]
                    .iter()
                    .any(|k| view[*k].as_array().is_some_and(|a| !a.is_empty())))
                && view["tool"] != "k8s_services"
                && view["missing"].is_null()
                && view["truncated"] != true
                && view["morePages"] != true
            {
                let mut sample = view.clone();
                let fields = sample.as_object_mut().unwrap();
                for key in ["title", "source"] {
                    fields.remove(key);
                }
                r.push(&sample);
            }
        }
    }

    pub fn conclude(&self, request: &AiRequest, plan: &Value, partial: bool) {
        let Some(scope) = request.environment_scope() else {
            return;
        };
        let notes = request.context.diagnoses(plan, partial);
        if notes.is_empty() {
            return;
        }
        let mut cache = self.0.lock().unwrap();
        let Some(r) = cache
            .get_mut(&request.terminal_id)
            .filter(|r| r.scope == scope)
        else {
            return;
        };
        for note in notes {
            if note.to_string().len() <= DIAGNOSIS_BYTES - 2 {
                r.diagnoses.push_back(note);
            }
        }
        while json!(r.diagnoses).to_string().len() > DIAGNOSIS_BYTES {
            r.diagnoses.pop_front();
        }
    }
}

fn mark_replaced(note: &mut Value, context: &Context) {
    if context.entries().filter(|o| o.trusted()).any(|o| {
        let step = &o.step;
        (note["scope"]["uid"].is_string()
            && step["podUid"].is_string()
            && note["scope"]["uid"] != step["podUid"]
            && o.scope()
                .is_some_and(|s| s["object"] == note["scope"]["object"]))
            || (note["pid"].is_number()
                && step["startTicks"].is_number()
                && note["pid"] == step["arguments"]["pid"]
                && note["startTicks"] != step["startTicks"])
    }) {
        note["instanceChanged"] = json!(true);
    }
}

impl Context {
    fn diagnoses(&self, plan: &Value, partial: bool) -> Vec<Value> {
        if !self.can_remember()
            || self
                .entries()
                .any(|o| o.step["withheld"] == true || o.step["blocked"] == true)
        {
            return Vec::new();
        }
        let ids = plan["results"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut notes = Vec::new();
        for (i, item) in self.entries().enumerate() {
            let id = json!(i + 1);
            if !item.trusted() {
                continue;
            }
            let step = &item.step;
            let reviewed = item.origin == Origin::Excerpt
                || self.pages.has_content(&step["startup"]["handle"]);
            let diagnosis = plan["diagnoses"]
                .as_array()
                .into_iter()
                .flatten()
                .take(8)
                .find(|d| d["result"] == id && ids.contains(&id));
            let profile =
                step["name"] == "profile_process" && step["arguments"]["mode"] != "threads";
            if diagnosis.is_none() && !reviewed && !profile {
                continue;
            }
            let d = diagnosis.unwrap_or(&Value::Null);
            let tags: Vec<_> = d["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|s| DIAGNOSIS_TAGS.contains(s))
                .take(3)
                .collect();
            let level = match d["level"].as_str() {
                Some("有直接依据") if !partial && plan["finding"] == "cause" => "有直接依据",
                Some("有直接依据" | "推测") => "推测",
                _ => "现象",
            };
            let mut note =
                json!({"at":step["observedAt"],"tool":step["name"],"level":level,"tags":tags});
            if reviewed {
                note["material"] = json!("已读取，未保留正文");
            }
            if partial {
                note["partial"] = json!(true);
            }
            let mut target = item;
            if step["name"] == "profile_process" {
                note["mode"] = step["arguments"]["mode"].clone();
                note["pid"] = step["arguments"]["pid"].clone();
                note["startTicks"] = step["startTicks"].clone();
                if let Some(parent) = self
                    .entries()
                    .find(|o| o.trusted() && o.links_to(step) && o.step["podUid"].is_string())
                {
                    target = parent;
                }
            }
            if let Some(scope) = target.scope() {
                note["scope"] = scope;
            } else if target.origin == Origin::Summary {
                note["subjects"] = json!(target.subjects().into_iter().take(4).collect::<Vec<_>>());
            }
            notes.push(note);
        }
        notes
    }
}

// Only combine exact single-object queries from the same collection plan.
pub fn rankings(batch: &mut [Value]) -> Vec<Value> {
    let mut results = Vec::new();
    let mut groups = std::collections::BTreeMap::new();
    for view in batch.iter_mut().filter(|v| v["metric"].is_string()) {
        let key = view.as_object_mut().unwrap().remove("seriesGroup");
        if view["truncated"] != false {
            continue;
        }
        if let Some(key) = key {
            let group = json!([view["tool"], view["origin"], key]).to_string();
            let indices: &mut Vec<usize> = groups.entry(group).or_default();
            indices.push(results.len());
        }
        results.push(view.clone());
    }
    for indices in groups.values().filter(|v| v.len() > 1) {
        let mut names = std::collections::HashSet::new();
        let rows = indices
            .iter()
            .map(|&index| {
                let row = &results[index]["rows"][0];
                let value = row[1].as_str()?.parse::<f64>().ok()?;
                (value.is_finite() && names.insert(row[0].as_str()?)).then(|| (value, row.clone()))
            })
            .collect::<Option<Vec<_>>>();
        let Some(mut rows) = rows else { continue };
        let last = *indices.last().unwrap();
        let asc = results[last]["ascending"] == true;
        rows.sort_by(|a, b| {
            if asc {
                a.0.total_cmp(&b.0)
            } else {
                b.0.total_cmp(&a.0)
            }
        });
        let times = indices
            .iter()
            .filter_map(|&i| results[i]["at"].as_i64())
            .collect::<Vec<_>>();
        if times.len() != indices.len() {
            continue;
        }
        for &i in &indices[..indices.len() - 1] {
            results[i] = Value::Null;
        }
        let merged = &mut results[last];
        merged["scope"] = Value::Null;
        merged["from"] = json!(times.iter().min());
        merged["at"] = json!(times.iter().max());
        merged["rows"] = Value::Array(rows.into_iter().map(|(_, row)| row).collect());
    }
    results.retain(|v| !v.is_null());
    results
}

// Keep point arrays local even when their chart metadata is sent for a follow-up.
pub(super) fn history_preview(previous: &History, context: &Context) -> Value {
    let mut preview = previous.data.clone();
    if !previous.verified.is_empty() {
        preview["verifiedTargets"] = json!(previous.verified);
    }
    if let Some(notes) = preview.get_mut("diagnoses").and_then(Value::as_array_mut) {
        for note in notes {
            mark_replaced(note, context);
        }
    }
    for key in ["samples", "earliestRetained"] {
        if let Some(items) = preview.get_mut(key).and_then(Value::as_array_mut) {
            for item in items.iter_mut().filter_map(Value::as_object_mut) {
                if let Some(Value::Object(series)) = item.remove("series")
                    && item.contains_key("chartId")
                {
                    item.insert(
                        "chartNames".into(),
                        json!(series.keys().collect::<Vec<_>>()),
                    );
                }
            }
        }
    }
    preview
}

fn align(a: &Value, b: &Value) -> Option<Value> {
    if a["measure"].as_str()? == b["measure"].as_str()? {
        return None;
    }
    let tolerance = a["step"].as_u64()?.min(b["step"].as_u64()?) / 2;
    let mut rows = Vec::new();
    for (name, series) in a["series"].as_object()? {
        let Some(other) = b["series"][name].as_array() else {
            continue;
        };
        let points = series.as_array()?;
        let peak = points.iter().max_by(|x, y| {
            x[1].as_f64()
                .unwrap_or_default()
                .total_cmp(&y[1].as_f64().unwrap_or_default())
        })?;
        let t = peak[0].as_i64()?;
        let start = other.first()?[0].as_i64()?;
        let end = other.last()?[0].as_i64()?;
        let nearest = other
            .iter()
            .filter_map(|p| Some((p[0].as_i64()?, p[1].as_f64()?)))
            .min_by_key(|(at, _)| at.abs_diff(t))
            .filter(|(at, _)| (start..=end).contains(&t) && at.abs_diff(t) <= tolerance);
        rows.push(
            json!({"object":name,"peakAt":t,"peak":peak[1],"matchedAt":nearest.map(|p|p.0),
            "value":nearest.map(|p|p.1),"deltaSeconds":nearest.map(|p|p.0-t),
            "windowA":[points.first()?[0],points.last()?[0]],"windowB":[start,end],
            "sameWindow":points.first()?[0]==start && points.last()?[0]==end}),
        );
    }
    (!rows.is_empty()).then(||json!({"kind":"alignment","source":a["origin"],"a":a["metric"],"b":b["metric"],
        "rows":rows,"toleranceSeconds":tolerance,
        "note":"Unix 秒。sameWindow=false 表示实际起止不同，禁止称同窗口，分别列出两个时间范围。A 采样峰值时最近的 B 实测值，差值为 B 时间减 A 时间；非零差必须说明近似，空值未匹配。不推断因果或同一实例。"}))
}

fn comparison(a: &Value, b: &Value) -> Option<Value> {
    let left = a["rows"].as_array()?;
    let right = b["rows"].as_array()?;
    if left.is_empty() || right.is_empty() {
        return None;
    }
    let same = a["metric"] == b["metric"]
        && a["scope"].is_string()
        && a["scope"] == b["scope"]
        && a["at"].as_i64()? < b["at"].as_i64()?;
    let mut shared = Vec::new();
    let mut only_left = Vec::new();
    let mut only_right = Vec::new();
    let mut original = Vec::new();
    for (i, row) in left.iter().enumerate() {
        if let Some(j) = right.iter().position(|r| r[0] == row[0]) {
            original.push((j, i, &right[j]));
            shared.push(if same {
                json!([row[0], i + 1, j + 1])
            } else {
                row[0].clone()
            });
        } else {
            only_left.push(&row[0]);
        }
    }
    for row in right {
        if !left.iter().any(|r| r[0] == row[0]) {
            only_right.push(&row[0]);
        }
    }
    let label = |v: &Value| json!({"tool":v["tool"],"source":v["origin"],"metric":v["metric"],"at":v["at"],"from":v["from"]});
    if !same
        && a["measure"].is_string()
        && a["measure"] == b["measure"]
        && a["ascending"] == b["ascending"]
        && !original.is_empty()
    {
        original.sort_by_key(|(j, _, _)| *j);
        let matched = original
            .iter()
            .map(|(_, i, row)| json!([row[0], i + 1, row[1]]))
            .collect::<Vec<_>>();
        return Some(
            json!({"kind":"cohort","a":label(a),"b":label(b),"matched":matched,"missing":only_left,
            "note":"按 B 的顺序仅列 A 原集合中的同名项、A 的原序号和 B 的值。from 至 at 表示分次采集，非同一时刻。未匹配项未知，不证明实例相同或全局名次变化。"}),
        );
    }
    Some(
        json!({"kind":"comparison","a":label(a),"b":label(b),"count":shared.len(),"shared":shared,"onlyA":only_left,"onlyB":only_right,
        "ranks":same,"note":if same {"同名项依次为名称、原名次、现名次，仅比较返回的榜单"}else{"仅比较榜单完整名称，不代表同一实例或名次变化"}}),
    )
}

pub fn derive<'a>(
    entries: impl Iterator<Item = &'a Observation>,
    previous: Option<&Value>,
    views: &[Value],
) -> Vec<Value> {
    let mut events = Vec::new();
    let links = entries.enumerate()
        .filter(|(_, o)| o.origin == Origin::Summary && !o.text.is_empty() && o.step["identityChanged"] != true)
        .flat_map(|o| {
            let (index, o) = o;
            let source = Query::bound(&o.step).map(|(_, s)| s);
            if let Some(source) = source {
                for event in o.step["events"].as_array().into_iter().flatten() {
                    if let Some(at) = event["eventAt"].as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()) {
                        events.push((at, json!({"resultId":index+1,"source":source.id(),"eventAt":event["eventAt"],
                            "object":event["object"],"detail":event["detail"]})));
                    }
                }
            }
            o.step["links"]
                .as_array()
                .into_iter()
                .flatten()
                .map(move |link| (source, link))
        })
        .collect::<Vec<_>>();
    let mut facts = Vec::new();
    for (source, item) in &links {
        if source.is_none() || item["parent"].is_null() {
            continue;
        }
        let Some((_, parent)) = links.iter().find(|(s, link)| {
            s == source
                && link["uid"] == item["parent"]
                && link["id"] == item["owner"]
                && link["kind"].as_str().is_some_and(|kind| {
                    item["controller"]
                        .as_str()
                        .is_some_and(|c| kind == format!("{}s", c.to_ascii_lowercase()))
                })
        }) else {
            continue;
        };
        if parent["owner"].is_string() {
            facts.push(json!({"kind":"ownership","chain":[item["id"],item["controller"],item["owner"],parent["controller"],parent["owner"]]}));
        }
    }
    let history = previous
        .and_then(|p| p["samples"].as_array())
        .map(Vec::as_slice)
        .unwrap_or_default();
    for (index, b) in views
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, v)| {
            v["dimension"].is_string() && v["dimension"] != "汇总" && v["truncated"] == false
        })
        .take(3)
    {
        let candidates = history
            .iter()
            .chain(views[..index].iter())
            .rev()
            .filter(|a| {
                a["origin"] == b["origin"]
                    && a["tool"] == b["tool"]
                    && a["dimension"] == b["dimension"]
                    && a["truncated"] == false
            });
        let mut seen = [false; 3];
        let mut aligned = std::collections::HashSet::new();
        for a in candidates {
            if let Some(mut data) = align(a, b) {
                data["rows"]
                    .as_array_mut()
                    .unwrap()
                    .retain(|row| aligned.insert(json!([a["measure"], row["object"]]).to_string()));
                if data["rows"].as_array().is_some_and(|r| !r.is_empty()) {
                    facts.push(data);
                }
                continue;
            }
            if let Some(data) = comparison(a, b) {
                let category = if data["ranks"] == true {
                    0
                } else if data["kind"] == "cohort" {
                    1
                } else {
                    2
                };
                if seen[category] || (category == 2 && seen[1]) {
                    continue;
                }
                seen[category] = true;
                facts.push(data);
            }
            if seen[0] && seen[1] && !b["series"].is_object() {
                break;
            }
        }
    }
    if !events.is_empty() {
        events.sort_by_key(|(at, _)| *at);
        let mut rows = Vec::new();
        let mut bytes = 1600;
        for (_, event) in events.iter().rev() {
            let size = event.to_string().len();
            if size > bytes {
                break;
            }
            rows.push(event);
            bytes -= size;
        }
        rows.reverse();
        facts.push(json!({"kind":"timeline","events":rows,"partial":rows.len()<events.len()}));
    }
    let mut remaining = 4096;
    facts.reverse();
    facts.retain(|f| {
        let size = f.to_string().len();
        if size > remaining {
            return false;
        }
        remaining -= size;
        true
    });
    facts
}

impl Records {
    fn push(&mut self, view: &Value) {
        let size = view.to_string().len() + 2;
        if size > HISTORY_BYTES {
            return;
        }
        let cutoff = chrono::Utc::now().timestamp_millis() - TTL.as_millis() as i64;
        self.baselines
            .retain(|s| s["at"].as_i64().is_some_and(|t| t >= cutoff));
        if size <= BASELINE_BYTES
            && view["tool"].is_string()
            && !self.baselines.iter().any(|item| {
                ["origin", "scope", "tool", "metric", "dimension"]
                    .iter()
                    .all(|&k| item[k] == view[k])
            })
        {
            self.baselines.push_back(view.clone());
            while json!(self.baselines).to_string().len() > BASELINE_BYTES {
                self.baselines.pop_front();
            }
        }
        self.samples.push_back(view.clone());
        while json!(self.samples).to_string().len() > HISTORY_BYTES {
            self.samples.pop_front();
        }
    }
}
