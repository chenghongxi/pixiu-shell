use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const GROUPS: &[&str] = &["pod", "container", "namespace", "node"];
const PROM_GROUPS: &[&str] = &["pod", "container", "namespace", "node", "job", "all"];
const AGGREGATES: &[&str] = &["sum", "avg", "max", "min", "count"];
const FUNCTIONS: &[&str] = &[
    "rate",
    "increase",
    "delta",
    "avg_over_time",
    "max_over_time",
    "min_over_time",
];
fn duration(s: &str) -> Option<i64> {
    let (n, unit) = s.split_at_checked(s.len().checked_sub(1)?)?;
    if n.len() > 4 || n.starts_with('0') || !n.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let seconds = n.parse::<i64>().ok()?
        * match unit {
            "m" => 60,
            "h" => 3600,
            _ => return None,
        };
    (60..=86400).contains(&seconds).then_some(seconds)
}

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Ranking<'a> {
    metric: &'a str,
    group: &'a str,
    namespace: Option<&'a str>,
    pod: Option<&'a str>,
    job: Option<&'a str>,
    aggregate: &'a str,
    function: Option<&'a str>,
    window: Option<&'a str>,
    range: Option<&'a str>,
    limit: usize,
    ascending: bool,
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 253
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

impl<'a> Ranking<'a> {
    pub fn covers(self, other: Self) -> bool {
        self.limit >= other.limit
            && Self {
                limit: other.limit,
                ..self
            } == other
    }

    pub fn is_resource(self) -> bool {
        matches!(self.metric, "cpu" | "memory")
    }

    pub fn schema(service: &str) -> Value {
        let mut schema = json!({
            "type":"object","additionalProperties":false,"required":["metric","groupBy"],
            "properties":{
                "metric":{"type":"string","enum":["cpu","memory"]},
                "groupBy":{"type":"string","enum":GROUPS},
                "namespace":{"type":"string","maxLength":63,"description":"精确匹配，省略表示全部命名空间"},
                "pod":{"type":"string","maxLength":253,"description":"精确匹配 Pod 名，节点分组不可使用 Pod 或命名空间筛选"},
                "order":{"type":"string","enum":["desc","asc"],"default":"desc"},
                "limit":{"type":"integer","minimum":1,"maximum":20,"default":10}
            }
        });
        if service == "prometheus" {
            let p = &mut schema["properties"];
            p["metric"] = json!({"type":"string","maxLength":128,"description":"指标名或 memory、cpu（5 分钟速率）按 pod/container/namespace 汇总。别名仅支持 sum；峰值用 max_over_time + window"});
            p["groupBy"]["enum"] = json!(PROM_GROUPS);
            p["groupBy"]["description"] =
                json!("all 为指定入口的整体汇总，不分组；按 cluster 区分时用 prometheus_query。");
            p["job"] = json!({"type":"string","maxLength":128});
            p["aggregation"] = json!({"type":"string","enum":AGGREGATES,"default":"sum"});
            p["function"] = json!({"type":"string","enum":FUNCTIONS,"description":"可选时间函数，需同时指定 window"});
            p["window"] = json!({"type":"string","description":"1m 至 24h，整数分钟或小时。与 function 配对，返回单个窗口统计值，不返回趋势"});
            p["range"] = json!({"type":"string","description":"趋势图时间跨度，1m 至 24h，整数分钟或小时。按末值选取序列，不与 function/window 同用"});
            p["limit"]["description"] = json!("有 range 时为 1 到 5，默认 5；否则默认 10，最多 20");
            p["limit"].as_object_mut().unwrap().remove("default");
        }
        schema
    }

    pub fn parse(service: &str, args: &'a Value, target: Option<&str>) -> Option<Self> {
        let prom = service == "prometheus";
        let metric = args["metric"].as_str()?;
        let group = args["groupBy"].as_str()?;
        let groups = if prom { PROM_GROUPS } else { GROUPS };
        if !groups.contains(&group) {
            return None;
        }
        let mut q = Self {
            metric,
            group,
            namespace: None,
            pod: None,
            job: None,
            aggregate: "sum",
            function: None,
            window: None,
            range: None,
            limit: 10,
            ascending: false,
        };
        for (key, value) in args.as_object()? {
            let s = value.as_str().unwrap_or_default();
            match key.as_str() {
                "metric" | "groupBy" => (),
                "target" if target.is_some() && target == value.as_str() => (),
                "namespace" if group != "node" && super::cluster::dns(s) => q.namespace = Some(s),
                "pod" if group != "node" && identifier(s) => q.pod = Some(s),
                "limit" => q.limit = value.as_u64().filter(|n| (1..=20).contains(n))? as usize,
                "order" if matches!(s, "asc" | "desc") => q.ascending = s == "asc",
                "job" if prom && identifier(s) && s.len() <= 128 => q.job = Some(s),
                "aggregation" if prom && AGGREGATES.contains(&s) => q.aggregate = s,
                "function" if prom && FUNCTIONS.contains(&s) => q.function = Some(s),
                "window" if prom && duration(s).is_some() => q.window = Some(s),
                "range" if prom && duration(s).is_some() => q.range = Some(s),
                _ => return None,
            }
        }
        if q.function.is_some() != q.window.is_some() || (q.range.is_some() && q.window.is_some()) {
            return None;
        }
        if q.range.is_some() {
            if args.get("limit").is_none() {
                q.limit = 5;
            }
            if q.limit > 5 {
                return None;
            }
        }
        if q.is_resource() {
            if q.function.is_some_and(|f| !f.ends_with("_over_time"))
                || q.aggregate != "sum"
                || (prom && !matches!(group, "pod" | "container" | "namespace"))
            {
                return None;
            }
        } else if !prom || !super::metrics::metric_name(metric) {
            return None;
        }
        Some(q)
    }

    pub fn key(self) -> String {
        format!(
            "{}:{}:{}:{}:{}:{}:{}:{}:{}:{}:{}",
            self.metric,
            self.group,
            self.namespace.unwrap_or_default(),
            self.pod.unwrap_or_default(),
            self.job.unwrap_or_default(),
            self.aggregate,
            self.function.unwrap_or_default(),
            self.window.unwrap_or_default(),
            self.range.unwrap_or_default(),
            self.limit,
            if self.ascending { "asc" } else { "desc" }
        )
    }

    fn dimension(self) -> &'static str {
        match self.group {
            "pod" => "Pod",
            "container" => "容器",
            "namespace" => "命名空间",
            "node" => "节点",
            "job" => "任务",
            _ => "汇总",
        }
    }

    fn title(self) -> String {
        let title = match self.metric {
            "cpu" => "CPU (m)".to_owned(),
            "memory" => "内存 (MiB)".to_owned(),
            metric => match (self.function, self.window) {
                (Some(f), Some(w)) => format!("{} {f}({metric}[{w}])", self.aggregate),
                _ => format!("{} {metric}", self.aggregate),
            },
        };
        if let Some(range) = self.range {
            return format!("{range} 趋势 · {title}");
        }
        if self.is_resource()
            && let (Some(f), Some(w)) = (self.function, self.window)
        {
            let op = match f {
                "max_over_time" => "峰值",
                "min_over_time" => "最低值",
                _ => "均值",
            };
            return format!("{w} {op} · {title}");
        }
        title
    }

    pub fn label(self) -> String {
        let mut parts = vec![self.dimension().to_owned(), self.title()];
        for (key, value) in [
            ("namespace", self.namespace),
            ("pod", self.pod),
            ("job", self.job),
        ] {
            if let Some(value) = value {
                parts.push(format!("{key}={value}"));
            }
        }
        if self.group != "all" {
            parts.push(format!(
                "{} {}",
                if self.ascending { "最低" } else { "Top" },
                self.limit
            ));
        }
        parts.join(" · ")
    }

    pub fn path(self) -> String {
        let scope = self
            .namespace
            .map(|s| format!("/namespaces/{s}"))
            .unwrap_or_default();
        let resource = if self.group == "node" {
            "nodes"
        } else {
            "pods"
        };
        format!("/apis/metrics.k8s.io/v1beta1{scope}/{resource}")
    }

    pub(super) fn total(self) -> Option<String> {
        if self.group != "all" || self.is_resource() {
            return None;
        }
        let mut args = json!({"metric":self.metric,"aggregate":self.aggregate});
        for (key, value) in [
            ("namespace", self.namespace),
            ("pod", self.pod),
            ("job", self.job),
        ] {
            if let Some(value) = value {
                args["labels"][key] = json!(value);
            }
        }
        if let Some((function, window)) = self.function.zip(self.window) {
            args["function"] = json!(function);
            args["window"] = json!(duration(window)? / 60);
        }
        Some(super::metrics::expression(super::inspect::Read {
            name: "prometheus_query",
            args: &args,
        }))
    }

    // Only typed selectors and fixed operators reach the Prometheus API.
    pub fn expression(self) -> String {
        if let Some(total) = self.total() {
            return total;
        }
        let metric = match self.metric {
            "memory" => "container_memory_working_set_bytes",
            "cpu" => "container_cpu_usage_seconds_total",
            other => other,
        };
        let mut filters = vec![format!(r#"__name__="{metric}""#)];
        if matches!(self.metric, "cpu" | "memory") {
            filters.push(r#"container!="",container!="POD",pod!="""#.into());
        }
        let labels = match self.group {
            "container" => "namespace,pod,container",
            "pod" => "namespace,pod",
            group => group,
        };
        for key in labels.split(',').filter(|k| !k.is_empty()) {
            if matches!(self.metric, "cpu" | "memory") && matches!(key, "container" | "pod") {
                continue;
            }
            filters.push(format!(r#"{key}!="""#));
        }
        for (key, value) in [
            ("namespace", self.namespace),
            ("pod", self.pod),
            ("job", self.job),
        ] {
            if let Some(value) = value {
                filters.push(format!(r#"{key}="{value}""#));
            }
        }
        let selector = format!("{{{}}}", filters.join(","));
        let value = |at: &str| match (self.metric, self.function, self.window) {
            ("cpu", _, _) => format!("rate({selector}[5m]{at})"),
            (_, Some(f), Some(w)) if !self.is_resource() => format!("{f}({selector}[{w}])"),
            _ => format!("{selector}{at}"),
        };
        let by = format!("cluster,{labels}");
        let grouped = |at: &str| format!("{} by ({by}) ({})", self.aggregate, value(at));
        let mut aggregate = grouped("");
        if self.is_resource()
            && let (Some(f), Some(w)) = (self.function, self.window)
        {
            let step = if matches!(w, "1h" | "6h") {
                "1m"
            } else {
                "15s"
            };
            aggregate = format!("{f}(({aggregate})[{w}:{step}])");
        }
        let op = if self.ascending { "bottomk" } else { "topk" };
        if self.range.is_some() {
            // Fix membership at the end so a moving top-k cannot produce unbounded series.
            let at_end = grouped(" @ end()");
            return format!("({aggregate}) and {op}({}, {at_end})", self.limit);
        }
        format!("{op}({}, {aggregate})", self.limit)
    }

    pub fn interval(self) -> Option<(i64, i64)> {
        let seconds = duration(self.range?)?;
        let step = seconds / 20;
        Some((
            seconds,
            if self.group == "all" {
                step
            } else {
                step.max(15)
            },
        ))
    }

    fn kubernetes(self, data: &Value) -> Result<BTreeMap<String, f64>> {
        let mut rows = BTreeMap::new();
        for item in data["items"].as_array().context("missing metrics")? {
            let meta = &item["metadata"];
            let name = meta["name"]
                .as_str()
                .filter(|s| identifier(s))
                .context("invalid object")?;
            if self.group == "node" {
                let value = quantity(&item["usage"][self.metric])?;
                ensure!(
                    rows.insert(name.to_owned(), value).is_none(),
                    "duplicate node"
                );
                continue;
            }
            let ns = meta["namespace"]
                .as_str()
                .filter(|s| identifier(s))
                .context("invalid namespace")?;
            if self.namespace.is_some_and(|s| s != ns) || self.pod.is_some_and(|s| s != name) {
                continue;
            }
            let containers = item["containers"]
                .as_array()
                .filter(|a| !a.is_empty())
                .context("missing containers")?;
            for c in containers {
                let id = match self.group {
                    "container" => {
                        let container = c["name"]
                            .as_str()
                            .filter(|s| identifier(s))
                            .context("invalid container")?;
                        format!("{ns}/{name}/{container}")
                    }
                    "namespace" => ns.to_owned(),
                    _ => format!("{ns}/{name}"),
                };
                *rows.entry(id).or_default() += quantity(&c["usage"][self.metric])?;
            }
        }
        Ok(rows)
    }

    fn prometheus(self, data: &Value, series: &mut Value) -> Result<BTreeMap<String, f64>> {
        let kind = if self.range.is_some() {
            "matrix"
        } else {
            "vector"
        };
        ensure!(
            data["status"] == "success" && data["data"]["resultType"] == kind,
            "invalid metric response"
        );
        let items = data["data"]["result"]
            .as_array()
            .context("missing vector")?;
        ensure!(items.len() <= self.limit, "unexpected series");
        let mut rows = BTreeMap::new();
        for item in items {
            let labels = &item["metric"];
            let mut keys = Vec::new();
            if labels.get("cluster").is_some() {
                keys.push("cluster");
            }
            match self.group {
                "pod" => keys.extend(["namespace", "pod"]),
                "container" => keys.extend(["namespace", "pod", "container"]),
                "all" => (),
                key => keys.push(key),
            }
            let mut id = Vec::new();
            for key in keys {
                id.push(
                    labels[key]
                        .as_str()
                        .filter(|s| identifier(s))
                        .context("invalid label")?,
                );
            }
            let name = if id.is_empty() {
                "total".into()
            } else {
                id.join("/")
            };
            let sample = if let Some((duration, step)) = self.interval() {
                let points = item["values"]
                    .as_array()
                    .filter(|p| !p.is_empty() && p.len() <= 21)
                    .context("invalid series")?;
                let mut values = Vec::new();
                let mut last = None;
                for point in points {
                    let time = point[0].as_i64().context("invalid timestamp")?;
                    ensure!(
                        time >= 0 && last.is_none_or(|t| time > t && (time - t) % step == 0),
                        "invalid sequence"
                    );
                    last = Some(time);
                    let n = point[1]
                        .as_str()
                        .context("missing sample")?
                        .parse::<f64>()?;
                    values.push(json!([time, self.convert(n)?]));
                }
                ensure!(
                    last.unwrap() - points[0][0].as_i64().unwrap() <= duration,
                    "invalid duration"
                );
                series[&name] = json!(values);
                points.last().unwrap()
            } else {
                &item["value"]
            };
            let value = sample[1]
                .as_str()
                .context("missing sample")?
                .parse::<f64>()?;
            ensure!(rows.insert(name, value).is_none(), "duplicate series");
        }
        Ok(rows)
    }

    fn convert(self, value: f64) -> Result<f64> {
        ensure!(!self.is_resource() || value >= 0.0, "invalid usage");
        let n = match self.metric {
            "memory" => value / 1048576.0,
            "cpu" => value * 1000.0,
            _ => value,
        };
        ensure!(n.is_finite(), "invalid quantity");
        Ok(n)
    }

    pub fn project(self, service: &str, data: &Value) -> Result<Value> {
        let prom = service == "prometheus";
        let mut series = json!({});
        let values = if prom {
            self.prometheus(data, &mut series)?
        } else {
            self.kubernetes(data)?
        };
        let mut rows = values.into_iter().collect::<Vec<_>>();
        rows.sort_by(|a, b| {
            if self.ascending {
                a.1.total_cmp(&b.1)
            } else {
                b.1.total_cmp(&a.1)
            }
        });
        rows.truncate(self.limit);
        let mut result = Vec::new();
        for (id, value) in rows {
            result.push(json!([id, self.convert(value)?]));
        }
        let partial = data["metadata"]["continue"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
            || data["warnings"].as_array().is_some_and(|a| !a.is_empty());
        let mut report = json!({"rows":result,"partial":partial});
        if let Some((duration, step)) = self.interval() {
            report["partial"] = json!(
                partial
                    || series.as_object().unwrap().values().any(|points| points
                        .as_array()
                        .unwrap()
                        .len()
                        as i64
                        != duration / step + 1)
            );
            report["series"] = series;
        }
        Ok(report)
    }

    pub fn share(self, data: &Value, view: &mut Value) -> Option<String> {
        let rows = data["rows"].as_array()?;
        if rows.len() > self.limit {
            return None;
        }
        let mut lines = vec![self.label()];
        let mut table = Vec::new();
        for row in rows {
            let id = row[0].as_str()?;
            if !id.split('/').all(identifier) {
                return None;
            }
            let n = row[1].as_f64()?;
            let value = if n.abs() >= 0.001 {
                format!("{n:.3}")
                    .trim_end_matches('0')
                    .trim_end_matches('.')
                    .to_owned()
            } else {
                n.to_string()
            };
            if let Some((_, step)) = self.interval() {
                let points = &data["series"][id];
                lines.push(super::metrics::trend(id, points, n)?);
                view["series"][id] = points.clone();
                view["step"] = json!(step);
            } else {
                lines.push(format!("{id} {value}"));
            }
            table.push([id.to_owned(), value]);
        }
        let partial = data["partial"].as_bool()? || data["truncated"] == true;
        if rows.is_empty() {
            lines.push("指定范围未返回指标样本，不能据此判断用量为零。".into());
        } else if partial {
            lines.push("查询有警告或数据不完整，不能确认完整排名。".into());
        }
        view["rows"] = json!(table);
        view["dimension"] = json!(self.dimension());
        view["measure"] = json!(self.metric);
        view["metric"] = json!(self.title());
        view["scope"] = json!(self.key());
        if self.range.is_none()
            && self.group == "pod"
            && let (Some(ns), Some(pod)) = (self.namespace, self.pod)
            && rows.len() == 1
            && rows[0][0] == format!("{ns}/{pod}")
        {
            view["seriesGroup"] = json!(
                Self {
                    namespace: None,
                    pod: None,
                    ..self
                }
                .key()
            );
        }
        view["ascending"] = json!(self.ascending);
        view["truncated"] = json!(partial || rows.is_empty());
        Some(lines.join("\n"))
    }
}

pub(super) fn quantity(value: &Value) -> Result<f64> {
    let s = value.as_str().context("missing quantity")?;
    let (number, factor) = [
        ("n", 1e-9),
        ("u", 1e-6),
        ("m", 1e-3),
        ("k", 1e3),
        ("M", 1e6),
        ("G", 1e9),
        ("T", 1e12),
        ("P", 1e15),
        ("E", 1e18),
        ("Ki", 1024.0),
        ("Mi", 1048576.0),
        ("Gi", 1073741824.0),
        ("Ti", 2f64.powi(40)),
        ("Pi", 2f64.powi(50)),
        ("Ei", 2f64.powi(60)),
    ]
    .into_iter()
    .find_map(|(suffix, factor)| s.strip_suffix(suffix).map(|n| (n, factor)))
    .unwrap_or((s, 1.0));
    let n = number.parse::<f64>()? * factor;
    ensure!(n.is_finite() && n >= 0.0, "invalid resource quantity");
    Ok(n)
}
