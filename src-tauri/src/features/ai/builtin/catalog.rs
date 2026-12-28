//! One compiled-in contract for discovery, validation, routing and evidence.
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
    pub ssh: Option<Host>,
    pub label: String,
    pub facts: Vec<String>,
    #[serde(default, rename = "groupBy")]
    pub groups: Vec<String>,
}

pub(super) static PROVIDERS: LazyLock<Vec<Provider>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../../src/lib/mcp-builtins.json"))
        .expect("invalid built-in MCP catalog")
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
pub(in crate::features::ai) struct Query {
    pub tool: Tool,
    pub group: Option<&'static str>,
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

    pub fn facts(self) -> impl Iterator<Item = &'static str> {
        self.operation.facts.iter().map(String::as_str)
    }

    pub fn grouped_facts(self) -> impl Iterator<Item = String> {
        self.operation
            .groups
            .iter()
            .map(move |g| format!("{}:{g}", self.operation.facts[0]))
    }

    pub fn description(self) -> String {
        format!(
            "{}（needs: {}）",
            self.operation.label, self.operation.facts[0]
        )
    }

    pub fn schema(self) -> Value {
        let mut schema = json!({"type":"object","properties":{},"additionalProperties":false});
        if !self.operation.groups.is_empty() {
            schema["properties"]["groupBy"] = json!({"type":"string","enum":self.operation.groups,
                "description":"按需增加一个分组维度；只问总数时省略"});
        }
        schema
    }

    pub fn query(self, args: &Value, target: Option<&str>) -> Option<Query> {
        let mut group = None;
        for (key, value) in args.as_object()? {
            match key.as_str() {
                "target" if target.is_some() && target == value.as_str() => (),
                "groupBy" => {
                    let s = value.as_str()?;
                    group = Some(self.operation.groups.iter().find(|g| *g == s)?.as_str());
                }
                _ => return None,
            }
        }
        Some(Query { tool: self, group })
    }
}

impl Query {
    pub fn grouped_fact(self) -> Option<String> {
        self.group
            .map(|g| format!("{}:{g}", self.tool.operation.facts[0]))
    }

    pub fn label(self) -> String {
        let label = &self.tool.operation.label;
        self.group
            .map_or_else(|| label.clone(), |g| format!("{label} · 分组 {g}"))
    }

    // Only locally resolved steps get a binding. External MCP metadata is not a contract.
    pub fn bound(step: &Value) -> Option<(Self, Source<'_>)> {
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
