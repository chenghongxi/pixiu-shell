//! One compiled-in contract for discovery, validation, routing and evidence.
use super::inspect::Read;
use super::ranking::Ranking;
use super::resources::{Resource, Resources};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::LazyLock};

#[derive(Deserialize)]
pub(super) struct Provider {
    pub id: String,
    pub endpoint: Option<String>,
    pub name: String,
    pub ssh: Host,
    pub proxy: Option<Proxy>,
    pub tools: BTreeMap<String, Operation>,
}

#[derive(Deserialize)]
pub(super) struct Host {
    pub program: Option<String>,
    pub file: Option<String>,
    #[serde(default)]
    pub requires: Vec<String>,
    pub port: Option<u16>,
    pub local: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct Proxy {
    pub selectors: Vec<String>,
    pub roles: Vec<String>,
}

#[derive(Deserialize)]
pub(super) struct Operation {
    #[serde(skip)]
    read_schema: Option<Value>,
    pub ssh: Option<Host>,
    pub label: String,
    pub facts: Vec<String>,
    #[serde(default)]
    pub evidence: Evidence,
    #[serde(default, rename = "groupBy")]
    pub groups: Vec<String>,
    #[serde(default)]
    pub ranking: bool,
    #[serde(default)]
    pub fields: BTreeMap<String, String>,
    pub section: Option<String>,
    #[serde(default)]
    sections: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub resources: BTreeMap<String, Resource>,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(in crate::features::ai) enum Evidence {
    #[default]
    Snapshot,
    Lookup,
    Records,
    Window,
}

pub(super) static PROVIDERS: LazyLock<Vec<Provider>> = LazyLock::new(|| {
    let mut providers: Vec<Provider> =
        serde_json::from_str(include_str!("../../../../../src/lib/mcp-builtins.json"))
            .expect("invalid built-in MCP catalog");
    for provider in &mut providers {
        for (name, operation) in &mut provider.tools {
            operation.read_schema = Read::schema(name);
        }
    }
    providers
});

#[derive(Clone, Copy)]
pub(in crate::features::ai) struct Tool {
    pub(super) provider: &'static Provider,
    pub(super) operation: &'static Operation,
    pub name: &'static str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::features::ai) enum Source<'a> {
    Host,
    Cluster(&'a str),
    Mcp(u64),
}

impl Source<'_> {
    pub fn id(self) -> String {
        match self {
            Self::Host => "ssh".into(),
            Self::Cluster(target) => format!("k8s:{target}"),
            Self::Mcp(index) => format!("mcp_{index}"),
        }
    }
}

#[derive(Clone, Copy)]
pub(in crate::features::ai) struct Query<'a> {
    pub tool: Tool,
    pub(super) read: Option<Read<'a>>,
    pub(super) section: Option<&'static str>,
    pub group: Option<&'static str>,
    pub(super) ranking: Option<Ranking<'a>>,
    pub(super) resources: Option<Resources<'a>>,
    fields: Option<&'a [Value]>,
}

impl Tool {
    pub(super) fn host(self) -> &'static Host {
        self.operation.ssh.as_ref().unwrap_or(&self.provider.ssh)
    }

    pub(super) fn independent(self) -> bool {
        self.provider.endpoint.is_some() && self.operation.ssh.is_none()
    }

    pub fn all() -> impl Iterator<Item = Self> {
        PROVIDERS.iter().flat_map(|provider| {
            provider.tools.iter().map(move |(name, operation)| Self {
                provider,
                operation,
                name,
            })
        })
    }

    pub fn find(name: &str) -> Option<Self> {
        Self::all().find(|t| t.name == name)
    }

    pub fn service(self) -> &'static str {
        &self.provider.id
    }

    pub fn provider_name(self) -> &'static str {
        &self.provider.name
    }

    pub fn facts(self) -> impl Iterator<Item = &'static str> {
        self.operation.facts.iter().map(String::as_str)
    }

    pub fn description(self) -> &'static str {
        &self.operation.label
    }

    pub fn evidence(self) -> Evidence {
        self.operation.evidence
    }

    pub fn schema(self) -> Value {
        if let Some(schema) = &self.operation.read_schema {
            return schema.clone();
        }
        if !self.operation.resources.is_empty() {
            return Resources::schema(&self.operation.resources);
        }
        if self.operation.ranking {
            return Ranking::schema(self.service());
        }
        let mut schema = json!({"type":"object","properties":{},"additionalProperties":false});
        if !self.operation.sections.is_empty() {
            schema["properties"]["section"] =
                json!({"type":"string","enum":self.operation.sections.keys().collect::<Vec<_>>()});
            schema["required"] = json!(["section"]);
        }
        if !self.operation.groups.is_empty() {
            schema["properties"]["groupBy"] = json!({"type":"string","enum":self.operation.groups,
                "description":"按需增加一个分组维度；只问总数时省略"});
        }
        if !self.operation.fields.is_empty() {
            schema["properties"]["fields"] = json!({
                "type":"array","minItems":1,"maxItems":self.operation.fields.len(),"uniqueItems":true,
                "items":{"type":"string","enum":self.operation.fields.keys().collect::<Vec<_>>()},
                "description":"只查询指定字段；综合排查时省略"
            });
        }
        schema
    }

    pub fn query<'a>(self, args: &'a Value, target: Option<&str>) -> Option<Query<'a>> {
        let base = Query {
            tool: self,
            read: None,
            group: None,
            section: None,
            fields: None,
            ranking: None,
            resources: None,
        };
        if let Some(schema) = &self.operation.read_schema {
            let read = Read {
                name: self.name,
                args,
            };
            return read.validate(schema, target).then_some(Query {
                read: Some(read),
                ..base
            });
        }
        if !self.operation.resources.is_empty() {
            return Some(Query {
                resources: Some(Resources::parse(&self.operation.resources, args)?),
                ..base
            });
        }
        if self.operation.ranking {
            let ranking = Ranking::parse(self.service(), args, target)?;
            return Some(Query {
                ranking: Some(ranking),
                ..base
            });
        }
        let mut group = None;
        let mut section = self.operation.section.as_deref();
        let mut fields = None;
        for (key, value) in args.as_object()? {
            match key.as_str() {
                "target" if target.is_some() && target == value.as_str() => (),
                "section" => {
                    let s = value.as_str()?;
                    section = Some(self.operation.sections.get_key_value(s)?.0.as_str());
                }
                "groupBy" => {
                    let s = value.as_str()?;
                    group = Some(self.operation.groups.iter().find(|g| *g == s)?.as_str());
                }
                "fields" => {
                    let list = value.as_array()?;
                    if list.is_empty() || list.len() > self.operation.fields.len() {
                        return None;
                    }
                    for (i, field) in list.iter().enumerate() {
                        if !self.operation.fields.contains_key(field.as_str()?)
                            || list[..i].contains(field)
                        {
                            return None;
                        }
                    }
                    fields = Some(list.as_slice());
                }
                _ => return None,
            }
        }
        if !self.operation.sections.is_empty() {
            let allowed = self.operation.sections.get(section?)?;
            if fields.is_some_and(|list| list.iter().any(|v| !allowed.iter().any(|k| v == k))) {
                return None;
            }
        }
        Some(Query {
            section,
            group,
            fields,
            ..base
        })
    }
}

impl<'a> Query<'a> {
    // Only unranked, equivalent expressions can share a read across tools.
    fn metric_key(self) -> Option<(String, Option<(u64, u64)>)> {
        if self.tool.service() != "prometheus" {
            return None;
        }
        if let Some(read) = self.read {
            return Some((
                super::metrics::expression(read),
                super::metrics::interval(read),
            ));
        }
        let ranking = self.ranking?;
        Some((
            ranking.total()?,
            ranking.interval().map(|(s, step)| (s as u64, step as u64)),
        ))
    }

    pub fn execution_key(self, source: Source) -> String {
        if let Some((expression, interval)) = self.metric_key() {
            return json!([source.id(), self.tool.service(), expression, interval]).to_string();
        }
        json!([source.id(), self.tool.name, self.scope()]).to_string()
    }

    pub fn covers(self, other: Self) -> bool {
        if let Some(key) = self.metric_key() {
            return Some(key) == other.metric_key();
        }
        if self.tool.name != other.tool.name
            || self.read != other.read
            || self.section != other.section
            || self.group != other.group
        {
            return false;
        }
        match (self.resources, other.resources, self.ranking, other.ranking) {
            (Some(a), Some(b), _, _) => a.covers(b),
            (_, _, Some(a), Some(b)) => a.covers(b),
            (None, None, None, None) => other.fields().all(|key| self.fields().any(|k| k == key)),
            _ => false,
        }
    }

    pub(super) fn fields(self) -> impl Iterator<Item = &'static str> + 'a {
        let subset = self
            .section
            .and_then(|s| self.tool.operation.sections.get(s));
        self.tool
            .operation
            .fields
            .keys()
            .map(String::as_str)
            .filter(move |key| subset.is_none_or(|fields| fields.iter().any(|f| f == key)))
            .filter(move |key| self.fields.is_none_or(|list| list.iter().any(|v| v == key)))
    }

    pub fn scope(self) -> Option<String> {
        let primary = &self.tool.operation.facts[0];
        if let Some(read) = self.read {
            return Some(format!("{primary}:{}", read.args));
        }
        if !self.tool.operation.sections.is_empty() {
            return Some(format!(
                "{primary}:{}:{}",
                self.section?,
                self.fields().collect::<Vec<_>>().join(",")
            ));
        }
        if let Some(resources) = self.resources {
            return Some(format!("{primary}:{}", resources.key()));
        }
        if let Some(ranking) = self.ranking {
            return Some(format!("{primary}:{}", ranking.key()));
        }
        if self.fields.is_some() {
            return Some(format!(
                "{primary}:{}",
                self.fields().collect::<Vec<_>>().join(",")
            ));
        }
        self.group.map(|g| format!("{primary}:{g}"))
    }

    pub fn cluster_metric(self) -> bool {
        self.ranking.is_some_and(|r| r.is_resource())
    }

    pub(super) fn select(self, mut report: Value) -> Option<Value> {
        let data = report.as_object_mut()?;
        data.retain(|key, _| self.fields().any(|field| key == field));
        (!data.is_empty()).then_some(report)
    }

    pub(super) fn missing_fields(self, report: &Value) -> Vec<&'static str> {
        self.fields()
            .filter(|key| self.fields.is_some() && report[*key].is_null())
            .collect()
    }

    pub fn label(self) -> String {
        if let Some(read) = self.read {
            return read.label();
        }
        if let Some(resources) = self.resources {
            return resources.label();
        }
        if let Some(ranking) = self.ranking {
            return ranking.label();
        }
        let label = &self.tool.operation.label;
        if !self.tool.operation.sections.is_empty() {
            return format!("INFO {}", self.section.unwrap_or_default());
        }
        if self.fields.is_some() {
            return self
                .fields()
                .map(|key| self.tool.operation.fields[key].as_str())
                .collect::<Vec<_>>()
                .join("、");
        }
        self.group
            .map_or_else(|| label.clone(), |g| format!("{label} · 分组 {g}"))
    }

    // Only locally resolved steps get a binding. External MCP metadata is not a contract.
    pub fn bound(step: &'a Value) -> Option<(Self, Source<'a>)> {
        let (tool, source) = match step["kind"].as_str()? {
            "builtin" => {
                let name = step["name"].as_str()?.strip_prefix("ssh_")?;
                let (tool, source) = if let Some(target) = step["clusterSource"].as_str() {
                    let tool = Tool::find(name.strip_prefix("cluster_")?)?;
                    tool.provider.proxy.as_ref()?;
                    (tool, Source::Cluster(target))
                } else {
                    (Tool::find(name)?, Source::Host)
                };
                if step["sshService"] != tool.service() {
                    return None;
                }
                (tool, source)
            }
            "mcp" if step["builtinMcp"] == true => (
                Tool::find(step["serviceTool"].as_str()?).filter(|t| t.independent())?,
                Source::Mcp(step["serviceSource"].as_u64()?),
            ),
            _ => return None,
        };
        let target = match source {
            Source::Cluster(s) => Some(s),
            _ => None,
        };
        Some((tool.query(&step["arguments"], target)?, source))
    }
}
