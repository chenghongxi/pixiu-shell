use super::{builtin::Query, service::Output, tools::Registry};
pub(super) use crate::features::security::redact;
use anyhow::{Result, ensure};
use regex::Regex;
use serde_json::Value;
use std::{collections::HashSet, sync::LazyLock};

pub(super) const PLAN_LIMIT: usize = 12;
pub(super) const SSH_BATCH: usize = 3;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Execution {
    Read,
    Watch,
    Directory,
    Service,
    Command,
    Confirm,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Disclosure {
    Summary,
    SummaryWithPrivateSource,
    Log,
    Redacted,
}

#[derive(Clone, Copy)]
pub(super) struct Permission {
    pub execution: Execution,
    pub result: Disclosure,
}

impl Permission {
    pub const READ: Self = Self::new(Execution::Read, Disclosure::Summary);
    pub const WATCH: Self = Self::new(Execution::Watch, Disclosure::Summary);
    pub const LOG: Self = Self::new(Execution::Read, Disclosure::Log);
    pub const REVIEW: Self = Self::new(Execution::Confirm, Disclosure::Redacted);

    pub const fn new(execution: Execution, result: Disclosure) -> Self {
        Self { execution, result }
    }
}

pub(super) fn observation(step: &Value, registry: &Registry) -> Option<u64> {
    let seconds = step["arguments"]["observeSeconds"].as_u64()?;
    (registry.permission(step)?.execution == Execution::Watch && (10..=600).contains(&seconds))
        .then_some(seconds)
}

pub(super) fn automatic(
    step: &Value,
    prefs: &crate::features::settings::Preferences,
    registry: &Registry,
) -> bool {
    if !prefs.ai_agent_enabled
        || !prefs.ai_agent_auto_run
        || step["identityChanged"] == true
        || step["arguments"].get("observeSeconds").is_some()
    {
        return false;
    }
    let Some(permission) = registry.permission(step) else {
        return false;
    };
    match permission.execution {
        Execution::Read | Execution::Watch => true,
        Execution::Directory => step["arguments"]["path"]
            .as_str()
            .is_some_and(|path| path != "/"),
        Execution::Service => {
            step.get("clusterSource").is_none() || registry.services.route(step).is_some()
        }
        Execution::Command => {
            prefs.ai_agent_commands
                && prefs.ai_agent_auto_commands
                && step["command"]
                    .as_str()
                    .is_some_and(|line| super::pipeline::compile(line).is_ok())
        }
        Execution::Confirm => false,
    }
}

#[derive(Clone, Copy)]
pub(super) enum Release {
    Project,
    PrivateSource,
    Log { excerpts: bool },
    Redacted,
    Withhold,
}

pub(super) fn release(
    step: &Value,
    output: &Output,
    registry: &Registry,
    allow_logs: bool,
) -> Release {
    match (registry.permission(step).map(|p| p.result), output) {
        (_, Output::Blocked(_) | Output::Unavailable(_) | Output::Failed(_)) => Release::Project,
        (Some(Disclosure::SummaryWithPrivateSource), Output::Profile(_)) => Release::PrivateSource,
        (Some(Disclosure::Log), Output::Data(_)) => Release::Log {
            excerpts: allow_logs,
        },
        (Some(Disclosure::Redacted), Output::Data(_)) => Release::Redacted,
        (
            Some(Disclosure::Summary),
            Output::Data(_) | Output::Threads(_) | Output::Summary { .. } | Output::Services(..),
        ) => Release::Project,
        _ => Release::Withhold,
    }
}

pub(super) fn mask_log(text: &str) -> String {
    static IDS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[a-f0-9]{0,4}:){3,}[a-f0-9:]*|[a-f0-9]{0,4}::[a-f0-9:]*",
            r"|[\w.+-]+@[\w.-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+",
            r#"|\b(?:user(?:name)?|session[_-]?id|client[_-]?secret|id[_-]?token)["']?[ \t:=]+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)"#,
        )).unwrap()
    });
    IDS.replace_all(text, "[已隐藏]").into_owned()
}

#[derive(Default)]
pub(super) struct Budget {
    dispatched: HashSet<String>,
    rejected: HashSet<String>,
    repeats: usize,
}

fn key(step: &Value) -> String {
    if let Some((query, source)) = Query::bound(step) {
        query.execution_key(source)
    } else if step["kind"] == "mcp" {
        format!("{}:{}", step["name"], step["arguments"])
    } else {
        step["command"].as_str().unwrap_or_default().to_owned()
    }
}

impl Budget {
    pub fn next_batch(
        &self,
        steps: Vec<Value>,
        limit: u8,
        automatic: impl Fn(&Value) -> bool,
        context: &super::context::Context,
    ) -> Result<(Vec<Value>, bool, usize)> {
        ensure!((1..=PLAN_LIMIT).contains(&steps.len()), "工具计划长度无效");
        let (mut ready, pending): (Vec<_>, Vec<_>) = steps.into_iter().partition(|s| automatic(s));
        context.prioritize(&mut ready);
        let ready = self.propose(ready, limit);
        if ready.is_empty() {
            return Ok((self.propose(pending, limit), true, 0));
        }
        // Reassess gated calls against new evidence before requesting approval.
        Ok((ready, false, pending.len()))
    }

    fn propose(&self, steps: Vec<Value>, limit: u8) -> Vec<Value> {
        let mut fresh: Vec<Value> = Vec::new();
        let mut selected = std::collections::HashMap::<String, usize>::new();
        let remaining = self.remaining(limit);
        for mut step in steps {
            let id = key(&step);
            if self.dispatched.contains(&id) || self.rejected.contains(&id) {
                continue;
            }
            let shared = selected.get(&id).copied().or_else(|| {
                if step["kind"] != "builtin" || step["identityChanged"] == true {
                    return None;
                }
                let (next, source) = Query::bound(&step)?;
                fresh.iter().position(|s| {
                    s["kind"] == "builtin"
                        && s["identityChanged"] != true
                        && Query::bound(s)
                            .is_some_and(|(prior, from)| source == from && prior.covers(next))
                })
            });
            if let Some(index) = shared {
                if let (Some(sources), Some(shared)) = (
                    fresh[index]["sources"].as_array_mut(),
                    step["sources"].as_array_mut(),
                ) {
                    sources.append(shared);
                }
                continue;
            }
            if remaining > fresh.len() {
                selected.insert(id, fresh.len());
                step["callId"] = Value::String(uuid::Uuid::new_v4().to_string());
                fresh.push(step);
            }
        }
        fresh
    }
    pub fn reject(&mut self, step: &Value) {
        self.rejected.insert(key(step));
    }
    pub fn dispatch(&mut self, steps: &[Value]) {
        self.dispatched.extend(steps.iter().map(key));
    }
    pub fn exhausted(&self, limit: u8) -> bool {
        self.remaining(limit) == 0
    }
    pub fn remaining(&self, limit: u8) -> usize {
        usize::from(limit).saturating_sub(self.dispatched.len() + self.repeats)
    }
    pub fn repeat(&mut self) {
        self.repeats += 1;
    }
}
