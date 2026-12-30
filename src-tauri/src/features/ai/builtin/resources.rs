use super::cluster::dns;
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Deserialize)]
pub(super) struct Resource {
    api: String,
    columns: BTreeMap<String, String>,
    #[serde(default)]
    references: BTreeMap<String, String>,
}

#[derive(Clone, Copy)]
pub(super) struct Resources<'a> {
    resource: &'static Resource,
    kind: &'static str,
    namespace: Option<&'a str>,
    name: Option<&'a str>,
}

pub(super) fn object_name(s: &str) -> bool {
    s.len() <= 253 && s.split('.').all(dns)
}

fn identity(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.is_empty() && s.len() <= 128 && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    })
}

impl<'a> Resources<'a> {
    pub fn covers(self, other: Self) -> bool {
        self.kind == other.kind
            && (self.namespace.is_none() || self.namespace == other.namespace)
            && (self.name.is_none() || self.name == other.name)
    }

    fn fields(self) -> impl Iterator<Item = &'static String> {
        self.resource
            .columns
            .keys()
            .chain(self.resource.references.keys())
    }

    pub fn schema(resources: &BTreeMap<String, Resource>) -> Value {
        json!({"type":"object","required":["kind"],"additionalProperties":false,
            "properties":{
                "kind":{"type":"string","enum":resources.keys().collect::<Vec<_>>()},
                "namespace":{"type":"string","maxLength":63,"description":"省略表示全部命名空间"},
                "name":{"type":"string","maxLength":253,"description":"精确匹配资源名"}
            }
        })
    }

    pub fn parse(resources: &'static BTreeMap<String, Resource>, args: &'a Value) -> Option<Self> {
        let (kind, resource) = resources.get_key_value(args["kind"].as_str()?)?;
        let mut query = Self {
            resource,
            kind,
            namespace: None,
            name: None,
        };
        for (key, value) in args.as_object()? {
            let s = value.as_str()?;
            match key.as_str() {
                "kind" => (),
                "namespace" if dns(s) => query.namespace = Some(s),
                "name" if object_name(s) => query.name = Some(s),
                _ => return None,
            }
        }
        Some(query)
    }

    pub fn key(self) -> String {
        format!(
            "{}:{}:{}",
            self.kind,
            self.namespace.unwrap_or_default(),
            self.name.unwrap_or_default()
        )
    }

    pub fn label(self) -> String {
        format!(
            "{} · {}/{}",
            self.kind,
            self.namespace.unwrap_or("*"),
            self.name.unwrap_or("*")
        )
    }

    pub fn path(self) -> String {
        let ns = self
            .namespace
            .map(|ns| format!("/namespaces/{ns}"))
            .unwrap_or_default();
        let filter = self
            .name
            .map(|name| format!("&fieldSelector=metadata.name%3D{name}"))
            .unwrap_or_default();
        let prefix = if self.resource.api == "v1" {
            "api"
        } else {
            "apis"
        };
        format!(
            "/{prefix}/{}{ns}/{}?limit=500{filter}",
            self.resource.api, self.kind
        )
    }

    pub fn command(self) -> Result<String> {
        let resource = match self.resource.api.split_once('/') {
            Some((group, version)) => format!("{}.{version}.{group}", self.kind),
            None => self.kind.to_owned(),
        };
        let ns = self
            .namespace
            .map_or_else(|| "-A".into(), |ns| format!("-n {ns}"));
        let filter = self
            .name
            .map(|name| format!(" --field-selector=metadata.name={name}"))
            .unwrap_or_default();
        let fields = self
            .fields()
            .map(|key| format!(r#"{{"\t"}}{{.{key}}}"#))
            .collect::<String>();
        let owner = ["kind", "name", "uid"]
            .map(|key| {
                format!(r#"{{"\t"}}{{.metadata.ownerReferences[?(@.controller==true)].{key}}}"#)
            })
            .join("");
        Ok(format!(
            r#"ctx=$(kubectl config current-context) && test -n "$ctx" && kubectl --context="$ctx" --request-timeout=8s get {resource} {ns}{filter} -o jsonpath='{{range .items[*]}}{{.metadata.namespace}}{{"\t"}}{{.metadata.name}}{{"\t"}}{{.metadata.uid}}{owner}{fields}{{"\n"}}{{end}}{{"PIXIU_END\n"}}'"#
        ))
    }

    pub fn parse_ssh(self, text: &str) -> Result<Value> {
        let mut lines = text.lines();
        ensure!(
            lines.next_back() == Some("PIXIU_END"),
            "incomplete resource list"
        );
        let mut items = Vec::new();
        for line in lines {
            let mut fields = line.split('\t');
            let mut item = json!({"metadata":{"namespace":fields.next(),"name":fields.next(),"uid":fields.next()}});
            let [kind, name, uid] =
                ["kind", "name", "uid"].map(|_| fields.next().unwrap_or_default());
            if !kind.is_empty() || !name.is_empty() || !uid.is_empty() {
                item["metadata"]["ownerReferences"] =
                    json!([{"controller":true,"kind":kind,"name":name,"uid":uid}]);
            }
            for key in self.fields() {
                let value = fields.next().context("missing column")?;
                if !value.is_empty() {
                    let (section, field) = key.split_once('.').context("invalid column")?;
                    item[section][field] = if self.resource.references.contains_key(key) {
                        json!(value)
                    } else {
                        json!(value.parse::<u64>()?)
                    };
                }
            }
            ensure!(fields.next().is_none(), "unexpected column");
            items.push(item);
        }
        self.project(&json!({"items":items}))
    }

    pub fn project(self, data: &Value) -> Result<Value> {
        let items = data["items"].as_array().context("missing resources")?;
        let mut rows = Vec::new();
        for item in items.iter().take(30) {
            let meta = &item["metadata"];
            let ns = meta["namespace"]
                .as_str()
                .filter(|s| dns(s))
                .context("invalid namespace")?;
            let name = meta["name"]
                .as_str()
                .filter(|s| object_name(s))
                .context("invalid resource")?;
            ensure!(
                self.namespace.is_none_or(|v| v == ns) && self.name.is_none_or(|v| v == name),
                "resource scope mismatch"
            );
            let mut row = vec![json!(format!("{ns}/{name}"))];
            for key in self.fields() {
                let (section, field) = key.split_once('.').context("invalid column")?;
                let value = &item[section][field];
                if self.resource.references.contains_key(key) {
                    ensure!(
                        value.is_null() || value.as_str().is_some_and(object_name),
                        "invalid resource reference"
                    );
                } else {
                    ensure!(value.is_null() || value.is_u64(), "invalid resource count");
                }
                row.push(value.clone());
            }
            let mut refs = meta["ownerReferences"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|r| r["controller"] == true);
            let owner = refs.next();
            ensure!(refs.next().is_none(), "ambiguous controller");
            row.push(json!([
                meta["uid"],
                owner.map(|o| json!([o["kind"], o["name"], o["uid"]]))
            ]));
            rows.push(row);
        }
        let partial = items.len() > rows.len()
            || data["metadata"]["continue"]
                .as_str()
                .is_some_and(|s| !s.is_empty());
        Ok(json!({"rows":rows,"partial":partial}))
    }

    pub fn share(self, data: &Value, view: &mut Value) -> Option<(String, Value)> {
        let mut columns = vec!["命名空间 / 名称"];
        columns.extend(self.resource.columns.values().map(String::as_str));
        columns.extend(self.resource.references.values().map(String::as_str));
        columns.push("控制器");
        let mut rows = Vec::new();
        let mut links = Vec::new();
        let mut objects = Vec::new();
        let mut lines = vec![self.label(), columns.join(" | ")];
        for row in data["rows"].as_array()? {
            let cells = row.as_array()?;
            let id = cells.first()?.as_str()?;
            let (ns, name) = id.split_once('/')?;
            if !dns(ns)
                || !object_name(name)
                || cells.len() != columns.len()
                || self.namespace.is_some_and(|v| v != ns)
                || self.name.is_some_and(|v| v != name)
            {
                return None;
            }
            let mut values = vec![id.to_owned()];
            let meta = cells.last()?;
            let uid = identity(&meta[0])?;
            let mut link = json!({"uid":uid,"id":id,"kind":self.kind});
            for (key, value) in self.fields().zip(&cells[1..cells.len() - 1]) {
                values.push(if value.is_null() {
                    "—".into()
                } else if self.resource.references.contains_key(key) {
                    let target = value.as_str().filter(|s| object_name(s))?;
                    link["references"][key] = json!(target);
                    target.to_owned()
                } else {
                    value.as_u64()?.to_string()
                });
            }
            let owner = &meta[1];
            values.push(if owner.is_null() {
                "—".to_owned()
            } else {
                let kind = identity(&owner[0])?;
                let name = owner[1].as_str().filter(|s| object_name(s))?;
                link["parent"] = json!(identity(&owner[2])?);
                link["owner"] = json!(format!("{ns}/{name}"));
                link["controller"] = json!(kind);
                format!("{kind}/{name}")
            });
            links.push(link);
            objects.push(id);
            lines.push(values.join(" | "));
            rows.push(values);
        }
        let partial = data["partial"].as_bool()?;
        if partial {
            lines.push("仅显示部分资源，不能据此判断全部状态。".into());
        } else if rows.is_empty() {
            lines.push("指定范围未找到匹配的资源。".into());
        }
        view["title"] = json!(self.label());
        view["links"] = json!(links);
        view["columns"] = json!(columns);
        view["rows"] = json!(rows);
        view["morePages"] = json!(partial);
        view["completeList"] = json!(!partial);
        Some((lines.join("\n"), json!(objects)))
    }
}
