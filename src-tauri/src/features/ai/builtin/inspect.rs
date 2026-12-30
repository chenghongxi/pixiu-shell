//! Parameterized diagnostics. Both transports compile from the same closed contract.
use super::{inventory, metrics};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Read<'a> {
    pub name: &'static str,
    pub args: &'a Value,
}

pub(super) fn choice(values: &[&str]) -> Value {
    json!({"type":"string","enum":values})
}

pub(super) fn schema(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object","additionalProperties":false,"properties":properties,"required":required})
}

fn views(name: &str) -> &'static [(&'static str, &'static str, &'static str)] {
    match name {
        "mysql_query" => &[
            (
                "information_schema.tables",
                "engine table_type",
                "table_rows data_length index_length data_free",
            ),
            ("information_schema.processlist", "command", "time"),
            (
                "performance_schema.events_statements_summary_global_by_event_name",
                "event_name",
                "count_star sum_timer_wait sum_errors sum_warnings sum_rows_sent sum_rows_examined",
            ),
        ],
        "postgresql_query" => &[
            (
                "pg_catalog.pg_stat_activity",
                "state backend_type wait_event_type",
                "",
            ),
            (
                "pg_catalog.pg_stat_database",
                "",
                "numbackends xact_commit xact_rollback blks_read blks_hit tup_returned tup_fetched deadlocks temp_files temp_bytes",
            ),
            (
                "pg_catalog.pg_stat_user_tables",
                "",
                "seq_scan idx_scan n_live_tup n_dead_tup vacuum_count autovacuum_count analyze_count autoanalyze_count",
            ),
            ("pg_catalog.pg_locks", "locktype mode granted", ""),
        ],
        _ => &[],
    }
}

impl<'a> Read<'a> {
    pub fn schema(name: &str) -> Option<Value> {
        let text = json!({"type":"string","minLength":1,"maxLength":128});
        Some(match name {
            "k8s_inventory" => inventory::schema(),
            "prometheus_query" => metrics::schema(),
            "redis_inspect" => schema(
                json!({
                    "section":choice(&["commandstats","errorstats","latencystats","keyspace","server","clients","memory","stats","persistence","replication","cpu","cluster","slowlog_len","dbsize"]),
                    "prefix":{"type":"string","description":"可选数值字段前缀，例如 cmdstat_get、db0 或 uptime_in_，不支持通配符"}
                }),
                &["section"],
            ),
            "kafka_inspect" => schema(
                json!({"view":choice(&["brokers","partitions"]),"topic":{"type":"string","description":"partitions 必填主题名；brokers 可按主题筛选"}}),
                &["view"],
            ),
            "elasticsearch_stats" => schema(
                json!({
                    "scope":choice(&["indices","nodes"]),
                    "category":choice(&["docs","store","indexing","get","search","merge","refresh","flush","segments","fielddata","query_cache","jvm","fs","os","process","breaker"]),
                    "index":text
                }),
                &["scope", "category"],
            ),
            "mysql_query" | "postgresql_query" => {
                let tables = views(name);
                let options = tables
                    .iter()
                    .map(|(view, groups, fields)| format!("{view} 分组[{groups}] 数值[{fields}]"))
                    .collect::<Vec<_>>()
                    .join("；");
                schema(
                    json!({
                        "view":{"type":"string","enum":tables.iter().map(|v|v.0).collect::<Vec<_>>(),"description":options},
                        "aggregate":choice(&["count","sum","avg","max","min"]),
                        "field":{"type":"string","description":"count 省略；其他聚合必填对应数值列"},
                        "groupBy":text
                    }),
                    &["view", "aggregate"],
                )
            }
            _ => return None,
        })
    }

    pub fn validate(self, schema: &Value, target: Option<&str>) -> bool {
        let Some(args) = self.args.as_object() else {
            return false;
        };
        if !schema["required"]
            .as_array()
            .unwrap()
            .iter()
            .all(|k| args.contains_key(k.as_str().unwrap()))
        {
            return false;
        }
        for (k, v) in args {
            if k == "target" && target.is_some() && target == v.as_str() {
                continue;
            }
            let p = &schema["properties"][k];
            if p["enum"].as_array().is_some_and(|opts| !opts.contains(v)) {
                return false;
            }
            let valid = match p["type"].as_str() {
                Some("string") => v.as_str().is_some_and(|s| {
                    !s.is_empty()
                        && s.len() <= 128
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._:-/".contains(&b))
                }),
                Some("object") => v.is_object(),
                Some("integer") => v
                    .as_u64()
                    .is_some_and(|n| (1..=p["maximum"].as_u64().unwrap_or(0)).contains(&n)),
                _ => false,
            };
            if !valid {
                return false;
            }
        }
        match self.name {
            "k8s_inventory" => inventory::valid(self),
            "prometheus_query" => metrics::valid(self),
            "redis_inspect" => {
                !matches!(self.get("section"), "dbsize" | "slowlog_len")
                    || !args.contains_key("prefix")
            }
            "kafka_inspect" => {
                (self.get("view") == "brokers" || args.contains_key("topic"))
                    && !self.get("topic").contains([':', '/'])
            }
            "elasticsearch_stats" => {
                let node = matches!(
                    self.get("category"),
                    "jvm" | "fs" | "os" | "process" | "breaker"
                );
                let index = self.get("index");
                node == (self.get("scope") == "nodes")
                    && (index.is_empty() || (!node && super::resources::object_name(index)))
            }
            "mysql_query" | "postgresql_query" => self.sql().is_some(),
            _ => false,
        }
    }

    pub fn get(self, key: &str) -> &'a str {
        self.args[key].as_str().unwrap_or_default()
    }

    pub fn label(self) -> String {
        match self.name {
            "k8s_inventory" => format!(
                "API 资源 {} {}",
                self.get("apiVersion"),
                self.get("resource")
            ),
            "prometheus_query" => match self.args["range"].as_u64() {
                Some(minutes) => format!("{minutes}m 趋势 · {}", metrics::expression(self)),
                None => format!("即时 · {}", metrics::expression(self)),
            },
            "redis_inspect" => self.redis().join(" "),
            "elasticsearch_stats" => format!("{} · {}", self.get("scope"), self.get("category")),
            "kafka_inspect" => format!("Kafka · {}", self.get("view")),
            _ => format!(
                "{} · {}({})",
                self.get("view"),
                self.get("aggregate"),
                self.get("field")
            ),
        }
    }

    pub fn redis(self) -> Vec<&'a str> {
        match self.get("section") {
            "slowlog_len" => vec!["SLOWLOG", "LEN"],
            "dbsize" => vec!["DBSIZE"],
            s => vec!["INFO", s],
        }
    }

    pub fn sql(self) -> Option<String> {
        let (table, groups, fields) = views(self.name).iter().find(|v| v.0 == self.get("view"))?;
        let group = self.get("groupBy");
        let field = self.get("field");
        let agg = self.get("aggregate");
        let col = match agg {
            "count" if field.is_empty() => "*",
            "sum" | "avg" | "max" | "min" if fields.split_whitespace().any(|f| f == field) => field,
            _ => return None,
        };
        let (key, by) = if group.is_empty() {
            ("'all'", "")
        } else if groups.split_whitespace().any(|g| g == group) {
            (group, " GROUP BY 1")
        } else {
            return None;
        };
        let (key, value) = if self.name == "mysql_query" {
            (
                format!("CAST({key} AS CHAR)"),
                format!("CAST({agg}({col}) AS CHAR)"),
            )
        } else {
            (format!("{key}::text"), format!("{agg}({col})::text"))
        };
        Some(format!(
            "SELECT COALESCE({key},'-'), COALESCE({value},'-') FROM {table}{by} ORDER BY 1 LIMIT 21"
        ))
    }

    pub fn sql_report(self, rows: Vec<(String, String)>) -> Result<Value> {
        let lines = rows
            .into_iter()
            .map(|(key, value)| {
                ensure!(
                    key.len() <= 96
                        && key
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b" _/-".contains(&b)),
                    "invalid group"
                );
                ensure!(
                    value == "-" || value.parse::<f64>().is_ok_and(f64::is_finite),
                    "invalid aggregate"
                );
                Ok(vec![key, value])
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(table(
            &[
                self.args["groupBy"].as_str().unwrap_or("范围"),
                self.get("aggregate"),
            ],
            lines,
            false,
        ))
    }

    pub fn redis_report(self, text: &str) -> Result<Value> {
        let mut rows = Vec::new();
        if self.redis()[0] != "INFO" {
            rows.push(vec![
                self.get("section").to_string(),
                text.trim().parse::<u64>()?.to_string(),
            ]);
        } else {
            let mut lines = text.trim().lines();
            let section = self.get("section");
            ensure!(
                lines
                    .next()
                    .and_then(|s| s.strip_prefix("# "))
                    .is_some_and(|s| s.eq_ignore_ascii_case(section)),
                "unexpected Redis INFO section"
            );
            if section == "keyspace"
                && self.get("prefix").is_empty()
                && lines.clone().next().is_none()
            {
                return Ok(table(&["字段", "数值"], rows, false));
            }
            for (key, value) in lines.filter_map(|s| s.split_once(':')) {
                if !key.starts_with(self.get("prefix")) || !identifier(key) {
                    continue;
                }
                if value.parse::<f64>().is_ok_and(f64::is_finite) {
                    rows.push(vec![key.into(), value.into()]);
                } else if matches!(
                    self.get("section"),
                    "keyspace" | "commandstats" | "errorstats" | "latencystats"
                ) {
                    for (field, v) in value.split(',').filter_map(|s| s.split_once('=')) {
                        if identifier(field) && v.parse::<f64>().is_ok_and(f64::is_finite) {
                            rows.push(vec![format!("{key}.{field}"), v.into()]);
                        }
                    }
                }
                if rows.len() > 20 {
                    break;
                }
            }
            ensure!(
                section != "keyspace" || !self.get("prefix").is_empty() || !rows.is_empty(),
                "invalid keyspace"
            );
        }
        Ok(table(&["字段", "数值"], rows, false))
    }

    pub fn es_path(self) -> String {
        let category = self.get("category");
        if self.get("scope") == "nodes" {
            format!("/_nodes/stats/{category}?filter_path=_nodes.failed,nodes.*.{category}")
        } else {
            let index = self.get("index");
            let prefix = if index.is_empty() {
                String::new()
            } else {
                format!("/{index}")
            };
            format!("{prefix}/_stats/{category}?filter_path=_shards.failed,_all.total.{category}")
        }
    }

    pub fn es_report(self, data: &Value) -> Result<Value> {
        fn flatten(key: &str, v: &Value, rows: &mut Vec<Vec<String>>) {
            if rows.len() > 20 || key.len() > 128 {
                return;
            }
            if v.is_number() {
                rows.push(vec![key.into(), v.to_string()]);
            }
            if let Some(map) = v.as_object() {
                for (name, value) in map {
                    if identifier(name) {
                        flatten(&format!("{key}.{name}"), value, rows)
                    }
                    if rows.len() > 20 {
                        break;
                    }
                }
            }
        }
        let category = self.get("category");
        let mut rows = Vec::new();
        if self.get("scope") == "nodes" {
            ensure!(data["_nodes"]["failed"] == 0, "partial nodes");
            for (i, node) in data["nodes"]
                .as_object()
                .context("missing nodes")?
                .values()
                .enumerate()
            {
                flatten(
                    &format!("node{}.{}", i + 1, category),
                    &node[category],
                    &mut rows,
                );
            }
        } else {
            ensure!(data["_shards"]["failed"] == 0, "partial shards");
            flatten(category, &data["_all"]["total"][category], &mut rows);
        }
        ensure!(!rows.is_empty(), "missing stats");
        Ok(table(&["统计字段", "数值"], rows, false))
    }
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 80
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.|-".contains(&c))
}

pub(super) fn table(columns: &[&str], mut rows: Vec<Vec<String>>, partial: bool) -> Value {
    let mut truncated = partial || rows.len() > 20;
    rows.truncate(20);
    while !rows.is_empty() && json!(rows).to_string().chars().count() > 1550 {
        rows.pop();
        truncated = true;
    }
    json!({"columns":columns,"rows":rows,"truncated":truncated})
}
