use super::{
    cluster::dns,
    inspect::{self, Read, table},
    resources::object_name,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

pub(super) fn schema() -> Value {
    inspect::schema(
        json!({
            "apiVersion":{"type":"string","description":"groups 列出 API 组；v1 或 group/version 发现该版本资源。"},
            "resource":{"type":"string","description":"可选，资源复数名，例如 persistentvolumeclaims。禁止凭据、配置和子资源。"},
            "namespace":{"type":"string"},"name":{"type":"string"}
        }),
        &["apiVersion"],
    )
}

fn allowed(name: &str) -> bool {
    dns(name)
        && ![
            "secret",
            "token",
            "credential",
            "password",
            "configmap",
            "serviceaccount",
        ]
        .iter()
        .any(|s| name.contains(s))
}

pub(super) fn valid(q: Read) -> bool {
    let api = q.get("apiVersion");
    let resource = q.get("resource");
    (api == "v1"
        || api == "groups"
        || api
            .split_once('/')
            .is_some_and(|(g, v)| object_name(g) && dns(v) && v.starts_with('v')))
        && (if resource.is_empty() {
            q.args.as_object().is_some_and(|m| m.len() == 1)
        } else {
            api != "groups" && allowed(resource)
        })
        && q.args["namespace"].as_str().is_none_or(dns)
        && q.args["name"].as_str().is_none_or(object_name)
}

pub(super) fn discovery(q: Read) -> String {
    match q.get("apiVersion") {
        "groups" => "/apis".into(),
        "v1" => "/api/v1".into(),
        api => format!("/apis/{api}"),
    }
}

fn listable(entry: &Value) -> bool {
    entry["name"].as_str().is_some_and(allowed)
        && entry["verbs"]
            .as_array()
            .is_some_and(|v| v.iter().any(|s| s == "list"))
        && entry["namespaced"].is_boolean()
}

pub(super) fn list_path(q: Read, discovered: &Value) -> Result<String> {
    let resource = q.get("resource");
    ensure!(
        discovered["groupVersion"] == q.get("apiVersion"),
        "unexpected version"
    );
    let entry = discovered["resources"]
        .as_array()
        .context("missing API resources")?
        .iter()
        .find(|r| r["name"] == resource && listable(r))
        .context("resource not available")?;
    let mut path = discovery(q);
    if let Some(ns) = q.args["namespace"].as_str() {
        ensure!(entry["namespaced"] == true, "cluster-scoped resource");
        path.push_str(&format!("/namespaces/{ns}"));
    }
    path.push_str(&format!("/{resource}?limit=100"));
    if let Some(name) = q.args["name"].as_str() {
        path.push_str(&format!("&fieldSelector=metadata.name%3D{name}"));
    }
    Ok(path)
}

pub(super) fn project(q: Read, data: &Value) -> Result<Value> {
    let mut rows = Vec::new();
    if q.get("apiVersion") == "groups" {
        for group in data["groups"].as_array().context("missing groups")? {
            if let Some(v) = group["preferredVersion"]["groupVersion"]
                .as_str()
                .filter(|s| {
                    s.split_once('/')
                        .is_some_and(|(g, v)| object_name(g) && dns(v))
                })
            {
                rows.push(vec![v.to_owned()]);
            }
        }
        return Ok(table(&["API 组首选版本"], rows, false));
    }
    if q.get("resource").is_empty() {
        ensure!(
            data["groupVersion"] == q.get("apiVersion"),
            "unexpected version"
        );
        for entry in data["resources"]
            .as_array()
            .context("missing resources")?
            .iter()
            .filter(|r| listable(r))
        {
            rows.push(vec![
                entry["name"].as_str().unwrap().into(),
                if entry["namespaced"] == true {
                    "命名空间"
                } else {
                    "集群"
                }
                .into(),
            ]);
        }
        return Ok(table(&["资源", "范围"], rows, false));
    }
    let meta = &data["metadata"];
    ensure!(
        data["apiVersion"] == q.get("apiVersion")
            && data["kind"].as_str().is_some_and(|k| k.ends_with("List"))
            && meta.is_object()
            && meta.get("continue").is_none_or(Value::is_string),
        "unexpected resource list"
    );
    for item in data["items"].as_array().context("missing list")? {
        let m = &item["metadata"];
        let name = m["name"]
            .as_str()
            .filter(|s| object_name(s))
            .context("invalid object")?;
        let ns = m["namespace"].as_str().unwrap_or_default();
        ensure!(
            (ns.is_empty() || dns(ns))
                && q.args["namespace"].as_str().is_none_or(|s| s == ns)
                && q.args["name"].as_str().is_none_or(|s| s == name),
            "unexpected scope"
        );
        let phase = item["status"]["phase"]
            .as_str()
            .filter(|s| s.len() <= 32 && s.bytes().all(|b| b.is_ascii_alphanumeric()))
            .unwrap_or("—");
        let ready = item["status"]["conditions"]
            .as_array()
            .and_then(|c| c.iter().find(|v| v["type"] == "Ready"))
            .and_then(|v| v["status"].as_str())
            .filter(|s| matches!(*s, "True" | "False" | "Unknown"))
            .unwrap_or("—");
        let created = m["creationTimestamp"]
            .as_str()
            .filter(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
            .unwrap_or("—");
        rows.push(vec![
            if ns.is_empty() {
                name.into()
            } else {
                format!("{ns}/{name}")
            },
            phase.into(),
            ready.into(),
            created.into(),
        ]);
    }
    Ok(table(
        &["对象", "阶段", "Ready", "创建时间"],
        rows,
        meta["continue"].as_str().is_some_and(|v| !v.is_empty())
            || meta["remainingItemCount"].as_u64().is_some_and(|n| n > 0),
    ))
}
