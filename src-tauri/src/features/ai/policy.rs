use super::builtin::{Query, Source, cluster::Services};
pub(super) use crate::features::security::redact;
use anyhow::{Result, ensure};
use regex::Regex;
use serde_json::Value;
use std::{collections::HashSet, sync::LazyLock};

pub(super) fn automatic(
    step: &Value,
    prefs: &crate::features::settings::Preferences,
    services: &Services,
) -> bool {
    prefs.ai_agent_enabled
        && prefs.ai_agent_auto_run
        && match step["kind"].as_str() {
            Some("builtin")
                if step.get("sshService").is_some() || step.get("clusterSource").is_some() =>
            {
                match Query::bound(step) {
                    Some((_, Source::Host)) => step.get("clusterSource").is_none(),
                    Some((_, Source::Cluster(_))) => services.route(step).is_some(),
                    _ => false,
                }
            }
            Some("builtin" | "snapshot") => true,
            Some("freeform") => {
                prefs.ai_agent_commands
                    && prefs.ai_agent_auto_commands
                    && step["command"].as_str().is_some_and(read_only)
            }
            _ => false,
        }
}

// Freeform input never inherits a built-in tool's trust. Restrict the grammar,
// including option values, before any member of a batch can run on SSH.
pub(super) fn read_only(line: &str) -> bool {
    super::pipeline::compile(line).is_ok()
}

pub(super) fn mask_log(text: &str) -> String {
    static IDS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[a-f0-9]{0,4}:){2,}[a-f0-9:]+|[\w.+-]+@[\w.-]+|\buser(?:name)?[=: ]+\S+"
    ).unwrap()
    });
    IDS.replace_all(text, "[已隐藏]").into_owned()
}

#[derive(Default)]
pub(super) struct Budget {
    dispatched: HashSet<String>,
    rejected: HashSet<String>,
}

fn key(step: &Value) -> String {
    if let Some((query, source)) = super::builtin::Query::bound(step) {
        format!(
            "service:{}:{}:{}",
            source.id(),
            query.tool.name,
            query.group.unwrap_or_default()
        )
    } else if step["kind"] == "mcp" {
        format!("{}:{}", step["name"], step["arguments"])
    } else {
        step["command"].as_str().unwrap_or_default().to_owned()
    }
}

impl Budget {
    pub fn propose(&self, steps: &[Value], limit: u8) -> Result<Vec<Value>> {
        ensure!((1..=3).contains(&steps.len()), "每轮需调用 1 到 3 个工具");
        let mut fresh = Vec::new();
        for step in steps {
            if self.dispatched.len() + fresh.len() >= usize::from(limit) {
                break;
            }
            let id = key(step);
            if !self.dispatched.contains(&id)
                && !self.rejected.contains(&id)
                && !fresh.iter().any(|s| key(s) == id)
            {
                let mut call = step.clone();
                call["callId"] = Value::String(uuid::Uuid::new_v4().to_string());
                fresh.push(call);
            }
        }
        Ok(fresh)
    }
    pub fn reject(&mut self, step: &Value) {
        self.rejected.insert(key(step));
    }
    pub fn dispatch(&mut self, steps: &[Value]) {
        self.dispatched.extend(steps.iter().map(key));
    }
    pub fn exhausted(&self, limit: u8) -> bool {
        self.dispatched.len() >= usize::from(limit)
    }
}
