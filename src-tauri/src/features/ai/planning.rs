use super::{
    builtin::{Evidence, Query},
    context::{Context, Observation, Origin},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Goal {
    Current,
    History,
    Both,
}

impl Goal {
    pub fn advertise(tools: &mut [Value], needs_target: bool) {
        for tool in tools {
            let function = &mut tool["function"];
            let name = function["name"].as_str().unwrap_or_default();
            let external = name.starts_with("mcp_");
            if (external && !needs_target) || matches!(name, "discover_tools" | "tool_output_read")
            {
                continue;
            }
            let schema = &mut function["parameters"];
            if external {
                let input = schema.take();
                *schema = json!({"type":"object","properties":{"arguments":input},
                    "required":["arguments"],"additionalProperties":false});
            }
            schema["properties"]["evidenceGoal"] =
                json!({"type":"string","enum":[Self::Current,Self::History,Self::Both]});
            schema["properties"]["investigate"] = json!({"type":"boolean","description":"用户要求分析原因、解释异常或追问根因时为 true；仅查看现状、排行、配置为 false。"});
            if schema["required"].is_null() {
                schema["required"] = json!([]);
            }
            if let Some(required) = schema["required"].as_array_mut() {
                required.push(json!("evidenceGoal"));
                if needs_target {
                    required.push(json!("evidenceTarget"));
                }
            }
            if needs_target {
                schema["properties"]["evidenceTarget"] = json!({
                    "type":"string","maxLength":512,
                    "description":"从用户问题或样本逐字引用本次核实的资源名、路径、进程标识或指标名。现象和错误码不是对象，无法定位时用 clarify 追问。"
                });
            }
        }
    }

    pub fn allows(self, step: &Value) -> bool {
        if self != Self::History || matches!(step["kind"].as_str(), Some("freeform" | "review")) {
            return true;
        }
        if step["kind"] == "mcp" && step["builtinMcp"] != true {
            return true;
        }
        evidence(step) != Evidence::Snapshot
    }
}

fn evidence(step: &Value) -> Evidence {
    let args = &step["arguments"];
    if let Some((query, _)) = Query::bound(step) {
        return match query.tool.evidence() {
            Evidence::Window if args["window"].is_null() && args["range"].is_null() => {
                Evidence::Snapshot
            }
            other => other,
        };
    }
    match step["name"].as_str() {
        Some("get_path_metadata") => Evidence::Lookup,
        Some("read_logs" | "get_pod_logs") => Evidence::Records,
        Some("get_pod_profile") if args["configOnly"] == true => Evidence::Lookup,
        Some("get_system_info")
            if args["service"].is_string()
                || args["programs"].as_array().is_some_and(|v| !v.is_empty()) =>
        {
            Evidence::Lookup
        }
        Some("get_service_inventory") if args["prefix"].is_string() => Evidence::Lookup,
        _ => Evidence::Snapshot,
    }
}

impl Observation {
    pub fn has_history(&self) -> bool {
        match evidence(&self.step) {
            Evidence::Window => true,
            Evidence::Records => {
                if let Some((query, _)) = Query::bound(&self.step) {
                    if query.tool.service() == "kubernetes" {
                        return self.step["events"]
                            .as_array()
                            .is_some_and(|v| !v.is_empty());
                    }
                    return self.step["sampleLines"].as_u64().is_some_and(|n| n > 0);
                }
                self.step["sampleLines"].as_u64().is_some_and(|n| n > 0)
                    || (self.origin == Origin::Excerpt && self.step["empty"] != true)
            }
            _ => false,
        }
    }
}

impl Context {
    pub fn investigation_gap(&self, plan: &Value) -> Option<&'static str> {
        if plan["finding"] == "blocked" {
            return Some("缺少可核实目标的授权路径或需要澄清");
        }
        if !self.investigate && plan["finding"] != "cause" && plan["finding"] != "unresolved" {
            return None;
        }
        if self.entries().any(|o| {
            ["blocked", "withheld", "identityChanged"]
                .iter()
                .any(|k| o.step[*k] == true)
        }) {
            return None;
        }
        let ids = plan["results"].as_array()?;
        let cited = self
            .entries()
            .enumerate()
            .filter_map(|(i, o)| (o.trusted() && ids.contains(&json!(i + 1))).then_some(o))
            .collect::<Vec<_>>();
        if self.goal != Some(Goal::History) {
            for item in &cited {
                if (plan["finding"] != "cause" || item.step["indirect"] == true)
                    && let Some(options) = item.step["followUps"].as_array()
                    && !options.is_empty()
                    && !self.entries().any(|o| {
                        o.trusted()
                            && o.step["instance"] == item.step["instance"]
                            && options.contains(&o.step["capability"])
                    })
                    && options.iter().any(|option| {
                        !self.entries().any(|o| {
                            o.step["instance"] == item.step["instance"]
                                && o.step["capability"] == *option
                        })
                    })
                {
                    return Some(
                        "当前采样可能只说明资源消耗的位置。若还不能解释原因，按同一实例已发现的能力补查直接证据；已有充分依据则说明。",
                    );
                }
                if item.step["targets"].is_array()
                    && plan["finding"] != "cause"
                    && !self.entries().any(|o| {
                        item.step["targets"]
                            .as_array()
                            .is_some_and(|ids| ids.contains(&o.step["instance"]))
                    })
                {
                    return Some(
                        "已定位实例。若要解释资源消耗，请按该实例可用能力核实运行时行为。",
                    );
                }
                if item.step["startup"].is_object()
                    && !self.pages.has_content(&item.step["startup"]["handle"])
                    && (item.step["sampled"] == true || item.step["measured"] == true)
                    && plan["finding"] != "cause"
                {
                    return Some(
                        "已有目标容器的启动声明可按需审阅。若需解释进程行为，使用该结果 startup.handle 读取首段，核对执行路径、阻塞与退出条件。",
                    );
                }
            }
        }
        if !cited.is_empty()
            && cited.iter().all(|o| {
                o.provides().iter().any(|f| {
                    matches!(
                        f.as_str(),
                        "system"
                            | "host_cpu"
                            | "host_memory"
                            | "load"
                            | "processes"
                            | "process_groups"
                            | "process_usage"
                            | "container_stats"
                            | "resource_metrics"
                            | "cluster_resources"
                            | "configuration"
                    )
                }) && !self.pages.has_content(&o.step["startup"]["handle"])
            })
        {
            return Some("只有用量、进程排行或资源归属，没有解释异常的直接证据。");
        }
        if plan["finding"] == "unresolved" || plan["coverage"] == "partial" {
            return Some("异常原因尚未核实。");
        }
        None
    }

    // Only reorder independent built-in reads. Preserve the order of user-reviewed operations.
    pub fn prioritize(&self, steps: &mut [Value]) {
        if steps.len() < 2
            || steps
                .iter()
                .any(|s| !matches!(s["kind"].as_str(), Some("builtin" | "snapshot")))
        {
            return;
        }
        let mut history = false;
        let mut current = false;
        for item in self.entries().filter(|o| o.trusted()) {
            history |= item.has_history();
            current |= evidence(&item.step) == Evidence::Snapshot;
        }
        steps.sort_by_cached_key(|s| {
            let fills_gap = match evidence(s) {
                Evidence::Window | Evidence::Records => {
                    !history && matches!(self.goal, Some(Goal::History | Goal::Both))
                }
                Evidence::Snapshot => {
                    !current && matches!(self.goal, Some(Goal::Current | Goal::Both))
                }
                Evidence::Lookup => false,
            };
            (!fills_gap, !self.entries().any(|o| o.links_to(s)))
        });
    }

    pub fn evidence_gap(&self, plan: &Value) -> Option<&'static str> {
        if self.pending_discovery() {
            return Some("仅完成环境探测，未取得服务数据");
        }
        if self.stalled_plan() {
            return Some("后续采集计划未通过校验");
        }
        if plan["coverage"] != "complete" {
            return Some(if plan["coverage"] == "partial" {
                "模型判定仍有目标未核实"
            } else {
                "模型未提交证据覆盖情况"
            });
        }
        let Some(ids) = plan["results"].as_array().filter(|ids| !ids.is_empty()) else {
            return Some("结论未引用本轮采样");
        };
        let entries = self.entries().collect::<Vec<_>>();
        let mut cited = vec![false; entries.len()];
        for id in ids {
            let Some(slot) = id
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .and_then(|n| n.checked_sub(1))
                .and_then(|n| cited.get_mut(n))
            else {
                return Some("引用的采样编号无效");
            };
            *slot = true;
        }
        let mut history = false;
        let mut current = false;
        let profiled = |sample: &Observation| {
            entries.iter().enumerate().any(|(i, profile)| {
                cited[i]
                    && profile.trusted()
                    && profile.step["behaviorEvidence"] == true
                    && sample.links_to(&profile.step)
            })
        };
        let current_cause = self.goal == Some(Goal::Current) && plan["finding"] == "cause";
        let traced = current_cause
            && entries
                .iter()
                .enumerate()
                .any(|(i, o)| cited[i] && o.trusted() && o.step["sampled"] == true && profiled(o));
        let explained = |log: &Observation| {
            current_cause
                && entries.iter().enumerate().any(|(i, o)| {
                    cited[i]
                        && o.trusted()
                        && o.links_to(&log.step)
                        && log.step["arguments"]["previous"] != true
                        && log.step["arguments"]["container"] == o.step["arguments"]["container"]
                        && (o.step["sampled"] == true || o.step["measured"] == true)
                        && (self.pages.has_content(&o.step["startup"]["handle"]) || profiled(o))
                })
        };
        for (i, o) in entries.iter().enumerate() {
            if !o.trusted() {
                if o.step["identityChanged"] == true {
                    return Some("采样目标已变更");
                }
                if traced
                    && !cited[i]
                    && o.partial
                    && o.discovered_routes()
                    && o.origin == Origin::Summary
                    && !entries.iter().any(|next| next.step["via"] == i + 1)
                {
                    continue;
                }
                if !cited[i]
                    && o.origin == Origin::Summary
                    && o.step["empty"] == true
                    && o.step["logStats"] == true
                    && explained(o)
                {
                    continue;
                }
                // A capped directory can establish a route, never a complete inventory.
                let recovered = entries.iter().enumerate().skip(i + 1).any(|(j, next)| {
                    cited[j]
                        && next.trusted()
                        && ((o.discovered_routes() && o.partial && next.step["via"] == i + 1)
                            || (!cited[i] && next.replaces(o)))
                });
                if recovered {
                    continue;
                }
                return Some(if o.step["withheld"] == true || o.step["blocked"] == true {
                    "部分采集或回传受限"
                } else if o.origin == Origin::Failure {
                    "有采集失败且未补齐"
                } else if o.step["empty"] == true {
                    "查询未返回有效样本"
                } else {
                    "采样不完整或明细被截断"
                });
            }
            if !cited[i] {
                continue;
            }
            history |= o.has_history();
            current |= evidence(&o.step) == Evidence::Snapshot;
        }
        match self.goal {
            Some(Goal::History | Goal::Both) if !history => Some("缺少历史记录或时间窗证据"),
            Some(Goal::Both) if !current => Some("缺少当前状态证据"),
            _ => None,
        }
    }
}
