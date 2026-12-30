use super::inspect::{self, Read, choice, table};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

const LABELS: &[&str] = &[
    "namespace",
    "pod",
    "container",
    "node",
    "job",
    "service",
    "phase",
    "status",
    "reason",
    "condition",
    "type",
    "code",
    "mode",
    "device",
    "resource",
    "state",
    "method",
    "cluster",
];

pub(super) fn schema() -> Value {
    inspect::schema(
        json!({
            "metric":{"type":"string","description":"单个 Prometheus 指标名，非表达式"},
            "labels":{"type":"object","description":format!("最多 4 个精确匹配标签：{}",LABELS.join(",")),"additionalProperties":{"type":"string"}},
            "aggregate":choice(&["sum","avg","count","min","max"]),
            "groupBy":choice(LABELS),
            "function":choice(&["rate","increase","changes","min_over_time","max_over_time","avg_over_time","sum_over_time"]),
            "window":{"type":"integer","minimum":1,"maximum":1440,"description":"窗口函数回看分钟数，与 function 同时填写"},
            "range":{"type":"integer","minimum":1,"maximum":1440,"description":"绘图最近分钟数，省略为即时查询"}
        }),
        &["metric", "aggregate"],
    )
}

pub(super) fn metric_name(metric: &str) -> bool {
    metric.len() <= 128
        && !metric.starts_with("__")
        && metric
            .as_bytes()
            .first()
            .is_some_and(|b| !b.is_ascii_digit())
        && metric
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_:".contains(&b))
}

fn label_value(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:/-".contains(&b))
}

pub(super) fn valid(q: Read) -> bool {
    let a = q.args;
    metric_name(q.get("metric"))
        && a["function"].is_null() == a["window"].is_null()
        && (a["range"].is_null() || a["window"].as_u64().unwrap_or_default() <= 120)
        && a["labels"].as_object().is_none_or(|m| {
            m.len() <= 4
                && m.iter().all(|(k, v)| {
                    LABELS.contains(&k.as_str()) && v.as_str().is_some_and(label_value)
                })
        })
}

pub(super) fn expression(q: Read) -> String {
    let mut expr = q.get("metric").to_owned();
    if let Some(map) = q.args["labels"].as_object() {
        let mut pairs = map
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>();
        pairs.sort_unstable();
        if !pairs.is_empty() {
            expr = format!("{expr}{{{}}}", pairs.join(","))
        }
    }
    if let Some(minutes) = q.args["window"].as_u64() {
        expr = format!("{}({expr}[{minutes}m])", q.get("function"));
    }
    let group = q.args["groupBy"]
        .as_str()
        .map(|s| format!(" by ({s})"))
        .unwrap_or_default();
    format!("{}{group} ({expr})", q.get("aggregate"))
}

pub(super) fn interval(q: Read) -> Option<(u64, u64)> {
    let seconds = q.args["range"].as_u64()? * 60;
    Some((seconds, seconds / 20))
}

pub(super) fn path(q: Read) -> String {
    let params = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("query", &expression(q))
        .append_pair("timeout", "5s")
        .append_pair("limit", "51")
        .finish();
    if let Some((seconds, step)) = interval(q) {
        let end = chrono::Utc::now().timestamp();
        let start = end - seconds as i64;
        format!("/api/v1/query_range?{params}&start={start}&end={end}&step={step}")
    } else {
        format!("/api/v1/query?{params}")
    }
}

pub(super) fn project(q: Read, data: &Value) -> Result<Value> {
    let group = q.get("groupBy");
    let range = interval(q);
    let result = &data["data"];
    ensure!(
        data["status"] == "success"
            && result["resultType"] == if range.is_some() { "matrix" } else { "vector" },
        "unexpected result"
    );
    let samples = result["result"].as_array().context("missing samples")?;
    let mut rows = Vec::new();
    let mut series = json!({});
    let mut partial =
        samples.len() > 20 || data["warnings"].as_array().is_some_and(|v| !v.is_empty());
    for sample in samples.iter().take(20) {
        let name = match sample["metric"].get(group) {
            _ if group.is_empty() => "汇总",
            None => "未标注",
            Some(v) => v
                .as_str()
                .filter(|s| label_value(s))
                .context("invalid label")?,
        };
        let points = if range.is_some() {
            sample["values"]
                .as_array()
                .context("missing values")?
                .as_slice()
        } else {
            std::slice::from_ref(&sample["value"])
        };
        ensure!(
            !points.is_empty() && points.len() <= 21,
            "invalid sample size"
        );
        let mut values = Vec::new();
        for p in points {
            let timestamp = p[0].as_f64().context("invalid timestamp")?;
            ensure!(
                (0.0..253402300800.0).contains(&timestamp)
                    && (range.is_none() || timestamp.fract() == 0.0),
                "invalid sample time"
            );
            let t = timestamp as i64;
            let Some(value) = p[1]
                .as_str()
                .and_then(|s| s.parse::<f64>().ok())
                .filter(|v| v.is_finite())
            else {
                partial = true;
                continue;
            };
            values.push((t, value));
        }
        if let Some(&(t, v)) = values.last() {
            rows.push(vec![name.to_owned(), v.to_string(), t.to_string()]);
            if let Some((_, step)) = range {
                ensure!(series.get(name).is_none(), "duplicate group");
                partial |= values.len() != 21
                    || values
                        .windows(2)
                        .any(|w| w[1].0.checked_sub(w[0].0) != Some(step as i64));
                if rows.len() <= 5 {
                    series[name] = json!(values);
                }
            }
        }
    }
    let mut report = table(
        &[
            if group.is_empty() { "范围" } else { group },
            "采样值",
            "Unix 秒",
        ],
        rows,
        partial,
    );
    if let Some((_, step)) = range {
        report["step"] = json!(step);
        report["series"] = series;
    }
    Ok(report)
}

pub(super) fn trend(id: &str, points: &Value, end: f64) -> Option<String> {
    let points = points.as_array().filter(|p| (1..=21).contains(&p.len()))?;
    let first = points.first()?;
    let last = points.last()?;
    let start = first[1].as_f64()?;
    if last[1].as_f64()? != end {
        return None;
    }
    let mut low = start;
    let mut peak = start;
    let mut peak_time = first[0].as_i64()?;
    for point in points {
        let time = point[0].as_i64()?;
        let value = point[1].as_f64()?;
        low = low.min(value);
        if value > peak {
            peak = value;
            peak_time = time;
        }
    }
    let delta = end - start;
    let span = peak - low;
    if !delta.is_finite() || !span.is_finite() {
        return None;
    }
    let change = (start > 0.0)
        .then(|| delta / start * 100.0)
        .filter(|v| v.is_finite())
        .map(|v| format!(" ({v:+.2}%)"))
        .unwrap_or_default();
    Some(format!(
        "{id} Unix 秒 {} 至 {}，{} 点，起始 {start}，末值 {end}，变化 {delta:+.5}{change}，最低 {low}，峰值 {peak} (Unix {peak_time})，极差 {span:.5}",
        first[0],
        last[0],
        points.len()
    ))
}
