use super::environment::{self, Environment};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;

enum Command {
    Snapshot,
    Environment,
    BuiltinReadOnly(fn(&Value) -> String),
    Freeform,
}

struct Tool {
    needs: &'static [&'static str],
    name: &'static str,
    label: &'static str,
    properties: Value,
    required: &'static [&'static str],
    command: Command,
}

fn fixed(
    name: &'static str,
    label: &'static str,
    needs: &'static [&'static str],
    command: fn(&Value) -> String,
) -> Tool {
    Tool {
        needs,
        name,
        label,
        properties: json!({}),
        required: &[],
        command: Command::BuiltinReadOnly(command),
    }
}

#[derive(Default)]
pub(super) struct Registry {
    tools: Vec<Tool>,
    pub directory: super::discovery::Directory,
    pub mcp: super::mcp::Catalog,
    pub environment: Option<Environment>,
    pub services: super::builtin::cluster::Services,
}

pub(super) const SCAN_SECONDS: u64 = 90;

fn directory_command(args: &Value) -> String {
    let path = args["path"].as_str().unwrap();
    // Keep SSH stdin open as a cancellation signal. Only signal our own
    // timeout child, which supervises du even if the connection disappears.
    format!(
        r#"sh -c '
exec 3<&0
timeout -k 2 {SCAN_SECONDS} nice -n 15 du -x -k -d 1 -0 -- {path} 3<&- 2>/dev/null &
scan=$!
(read -r stop <&3; kill -TERM "$scan") 2>/dev/null &
watch=$!
wait "$scan"
status=$?
kill "$watch" 2>/dev/null
wait "$watch" 2>/dev/null
exit "$status"
'"#
    )
}

fn cpu_command(cpu: u64, memory: u64) -> String {
    cpu_script(&format!("-v cpuLimit={cpu} -v memLimit={memory}"))
}

fn cpu_script(options: &str) -> String {
    let script = include_str!("cpu.awk").replace("\r\n", "\n");
    format!("awk {options} '\n{script}'")
}

fn process_command(args: &Value) -> String {
    let limit = args["limit"].as_u64().unwrap_or(10);
    let other = args["otherLimit"].as_u64().unwrap_or_default();
    if args["sort"] == "memory" {
        cpu_command(other, limit)
    } else {
        cpu_command(limit, other)
    }
}

// Validate every call first. Only then combine overlapping built-ins into one
// approved SSH command and one sampling window, regardless of model call order.
fn combine_samples(steps: &mut Vec<Value>) {
    let mut cpu = 0;
    let mut memory = 0;
    for step in steps.iter().filter(|step| step["name"] == "get_processes") {
        let args = &step["arguments"];
        let target = if args["sort"] == "memory" {
            &mut memory
        } else {
            &mut cpu
        };
        *target = (*target).max(args["limit"].as_u64().unwrap_or(10));
    }
    if cpu + memory == 0 {
        if steps.iter().any(|step| step["name"] == "get_cpu_usage") {
            steps.retain(|step| step["name"] != "get_load");
        }
        return;
    }
    let mut kept = false;
    steps.retain_mut(|step| match step["name"].as_str() {
        Some("get_load" | "get_cpu_usage") => false,
        Some("get_processes") if kept => false,
        Some("get_processes") => {
            kept = true;
            let args = &mut step["arguments"];
            let (limit, other) = if args["sort"] == "memory" {
                (memory, cpu)
            } else {
                (cpu, memory)
            };
            args["limit"] = json!(limit);
            if other > 0 {
                args["otherLimit"] = json!(other);
            }
            step["command"] = json!(cpu_command(cpu, memory));
            true
        }
        _ => true,
    });
}

impl Registry {
    pub fn enable_monitor(&mut self) {
        self.tools.push(Tool {
            name:"get_monitor_snapshot", label:"读取本终端最近 20 秒的监控数值（CPU、负载、可用内存、网络和磁盘速率）。不是新采样；用户要求刷新时禁止使用。",
            needs:&[], properties:json!({}), required:&[], command:Command::Snapshot,
        });
    }
    pub fn host(allow_command: bool) -> Self {
        let service = json!({"type":"string","description":"systemd 单元名称，不含选项或路径","maxLength":128});
        let filter = json!({"prefix":{"type":"string","description":"可选，按短名称前缀缩小范围，区分大小写","maxLength":48,"pattern":"^[A-Za-z0-9][A-Za-z0-9_.-]*$"}});
        let mut tools = vec![
            Tool {
                name: "get_system_info",
                label: "识别系统、权限、工具依赖和本机监听线索，按环境开放内置服务的 SSH 只读查询。可附加程序名检查 PATH，不运行指定程序。",
                needs: &[],
                properties: json!({"programs":{"type":"array","maxItems":12,"items":{"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9_.+-]{0,47}$"}}}),
                required: &[],
                command: Command::Environment,
            },
            Tool {
                name: "get_service_inventory",
                label: "发现运行、失败及启动中的 systemd 服务，异常优先，最多 48 项",
                needs: &["systemctl", "/run/systemd/system", "awk"],
                properties: filter.clone(),
                required: &[],
                command: Command::BuiltinReadOnly(super::inventory::services),
            },
            Tool {
                name: "get_process_groups",
                label: "发现进程短名，汇总数量、RSS、D/Z 状态，不提供 CPU（needs: process_groups）",
                needs: &["ps", "awk"],
                properties: filter,
                required: &[],
                command: Command::BuiltinReadOnly(super::inventory::processes),
            },
            fixed(
                "get_load",
                "查看系统负载和逻辑 CPU 数",
                &["awk", "/proc"],
                |_| {
                    r#"awk '/^cpu[0-9]+ / {n++} END {if (!n || (getline < "/proc/loadavg") != 1) exit 1; print "load", n, $1, $2, $3}' /proc/stat"#.into()
                },
            ),
            fixed(
                "get_cpu_usage",
                "查看整机 CPU 使用率、逻辑 CPU 数和负载",
                &["awk", "sleep", "/proc"],
                |_| cpu_command(0, 0),
            ),
            fixed(
                "get_memory_usage",
                "查看内存和交换空间",
                &["free"],
                |_| "free -k".into(),
            ),
            Tool {
                name: "get_process_usage",
                label: "指定进程的 PID、状态、约 1 秒整机 CPU 占比和 RSS，按短名精确匹配，最多 20 个（needs: process_usage）",
                needs: &["awk", "sleep", "getconf", "/proc"],
                properties: json!({"process":{"type":"string","description":"Linux 进程短名，区分大小写；未知先用 get_process_groups 确认","maxLength":15,"pattern":"^[A-Za-z0-9][A-Za-z0-9_.-]*$"}}),
                required: &["process"],
                command: Command::BuiltinReadOnly(|args| {
                    let name = args["process"].as_str().unwrap();
                    cpu_script(&format!("-v target='{name}'"))
                }),
            },
            Tool {
                name: "get_processes",
                needs: &["awk", "sleep", "/proc"],
                label: "整机进程排行（按 CPU 或内存降序）、整机 CPU 和负载，不适用于指定进程（needs: processes）",
                properties: json!({
                    "sort":{"type":"string","enum":["cpu","memory"]},
                    "limit":{"type":"integer","minimum":1,"maximum":20}
                }),
                required: &[],
                command: Command::BuiltinReadOnly(process_command),
            },
            Tool {
                name: "get_disk_usage",
                needs: &["df"],
                label: "查看磁盘空间或 inode 使用情况",
                properties: json!({"metric":{"type":"string","enum":["space","inode"]}}),
                required: &[],
                command: Command::BuiltinReadOnly(|args| {
                    if args["metric"] == "inode" {
                        "df -i"
                    } else {
                        "df -h"
                    }
                    .into()
                }),
            },
            Tool {
                name: "get_directory_usage",
                needs: &["du", "timeout", "nice"],
                label: "统计指定目录同文件系统下的一级子目录占用排行（最多 10 项，不读取文件内容）",
                properties: json!({"path":{"type":"string","enum":["/","/var","/var/log","/var/lib","/usr","/opt"]}}),
                required: &["path"],
                command: Command::BuiltinReadOnly(directory_command),
            },
            fixed(
                "get_failed_services",
                "列出失败的服务",
                &["systemctl", "/run/systemd/system"],
                |_| "systemctl list-units --type=service --state=failed --no-pager".into(),
            ),
            Tool {
                name: "get_service_status",
                needs: &["systemctl", "/run/systemd/system"],
                label: "查看指定服务状态、systemd 重启计数和执行结果（如可用）",
                properties: json!({"service":service}),
                required: &["service"],
                command: Command::BuiltinReadOnly(|args| {
                    format!(
                        "systemctl show --no-pager --property=LoadState,ActiveState,SubState,NRestarts,Result {}",
                        args["service"].as_str().unwrap()
                    )
                }),
            },
            Tool {
                name: "read_logs",
                needs: &["journalctl"],
                label: "查看指定服务的最近日志",
                properties: json!({"service":service,"lines":{"type":"integer","minimum":1,"maximum":100}}),
                required: &["service"],
                command: Command::BuiltinReadOnly(|args| {
                    format!(
                        "journalctl --no-pager -n {} -u {}",
                        args["lines"].as_u64().unwrap_or(30),
                        args["service"].as_str().unwrap()
                    )
                }),
            },
            fixed("get_listening_ports", "查看监听端口", &["ss"], |_| {
                "ss -tuln".into()
            }),
            fixed(
                "get_containers",
                "查看 Docker 容器名称、运行状态和访问端口映射（宿主机到容器）",
                &["docker"],
                |_| "docker ps -a --format '{{.Names}} {{.State}} {{.Ports}}'".into(),
            ),
            fixed(
                "get_container_stats",
                "查看运行中的 Docker 容器各自的 CPU、内存用量和上限",
                &["docker"],
                |_| {
                    "docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}'"
                        .into()
                },
            ),
        ];
        if allow_command {
            tools.push(Tool {
                name: "execute_command",
                needs: &[],
                label: "内置不足时的受限只读查询：uname、uptime、free、df、lsblk、vmstat 1 2、ss、ip、ps、systemctl、journalctl、docker ps/stats/port、lscpu、nproc、uptime -p、date -u。ps -eo 可组合 pid,ppid,comm,stat,state,rss,vsz,pcpu,pmem,etime,nlwp 中至多10列。允许至多4步 grep/head/tail/sort/uniq/wc -l 管道。禁止写入、提权、重定向。",
                properties: json!({"command":{"type":"string","maxLength":2000}}),
                required: &["command"],
                command: Command::Freeform,
            });
        }
        Self {
            tools,
            ..Self::default()
        }
    }

    pub fn external() -> Self {
        Self::default()
    }

    fn available(&self, tool: &Tool) -> bool {
        self.environment
            .as_ref()
            .is_none_or(|env| env.supports(tool.needs))
    }

    pub fn programs<'a>(&self, args: &'a Value) -> BTreeSet<&'a str> {
        let mut names: BTreeSet<&'a str> = self
            .tools
            .iter()
            .flat_map(|tool| tool.needs.iter().copied())
            .chain(super::builtin::ssh::programs())
            .filter(|s| !s.starts_with('/'))
            .collect();
        names.extend(
            args["programs"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str),
        );
        names
    }

    fn ssh_tools(&self) -> impl Iterator<Item = super::builtin::ServiceTool> + '_ {
        self.environment
            .iter()
            .filter(|_| !self.tools.is_empty())
            .flat_map(super::builtin::ssh::tools)
    }

    pub fn definitions(&self) -> Vec<Value> {
        self.tools
            .iter()
            .filter(|tool| self.available(tool))
            .map(|tool| {
                json!({
                    "type":"function",
                    "function":{
                        "name":tool.name, "description":tool.label,
                        "parameters":{"type":"object","properties":tool.properties,
                            "required":tool.required,"additionalProperties":false}
                    }
                })
            })
            .chain(self.ssh_tools().map(|tool| {
                let name = tool.name;
                let label = super::builtin::ssh::label(tool,&tool.description());
                json!({
                    "type":"function","function":{"name":format!("ssh_{name}"),"description":if name == "k8s_services" {format!("{label}，发现支持代理查询的集群服务")} else {label},
                        "parameters":tool.schema()}
                })
            }))
            .chain(self.services.definitions())
            .chain(self.mcp.definitions.iter().cloned())
            .chain(self.directory.definition())
            .collect()
    }

    pub fn agent_tools(
        &self,
        request: &super::model::AiRequest,
        compatibility: bool,
    ) -> Vec<Value> {
        let mut tools = if request.final_only {
            Vec::new()
        } else {
            self.definitions()
        };
        // JSON plans declare goals once at the top level.
        if !compatibility {
            for tool in &mut tools {
                if tool["function"]["name"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("mcp_") || s == "discover_tools")
                {
                    continue;
                }
                let schema = &mut tool["function"]["parameters"];
                if schema["properties"].is_object() && schema["properties"].get("_goals").is_none()
                {
                    schema["properties"]["_goals"] = json!({"type":"array","maxItems":24,
                    "items":{"type":"object","required":["target","needs"],"properties":{
                        "target":{"type":"string"},
                        "subject":{"type":"string"},
                        "needs":{"type":"array","minItems":1,"items":{"type":"string"}}
                    }}});
                }
            }
        }
        if !request.context.has_results() && !request.final_only {
            tools.push(json!({"type":"function","function":{"name":"answer_from_context",
            "description":"无需实时查询时直接答复。知识、历史、用户已提供的内容或澄清。不可声称已核实实时状态。",
            "parameters":{"type":"object","required":["source","conclusion"],"additionalProperties":false,
                "properties":{"source":{"type":"string","enum":["knowledge","history","provided","clarify"]},
                    "conclusion":{"type":"string"}}}}}));
            return tools;
        }
        tools.push(json!({"type":"function","function":{"name":"finish_diagnosis",
            "description":"逐项核对后提交结论。每项目标引用成功的结果编号，确实无法继续时填写 blocked 原因。",
            "parameters":{"type":"object","properties":{
                "conclusion":{"type":"string"},
                "checks":{"type":"array","items":{"type":"object","properties":{
                    "goal":{"type":"integer","minimum":1},
                    "evidence":{"type":"array","items":{"type":"integer","minimum":1}},
                    "blocked":{"type":"string"}
                },"required":["goal"]}}
            },"required":["conclusion","checks"]}}}));
        tools
    }

    pub(super) fn resolve(&self, call: Call) -> Result<Value> {
        if let Some(name) = call.name.strip_prefix("ssh_cluster_") {
            return self.services.resolve(name, &call.arguments);
        }
        if let Some(name) = call.name.strip_prefix("ssh_") {
            let tool = self
                .ssh_tools()
                .find(|tool| tool.name == name)
                .context("当前 SSH 环境没有此服务查询")?;
            let query = tool
                .query(&call.arguments, None)
                .context("SSH 服务查询参数无效")?;
            let label = super::builtin::ssh::label(tool, &query.label());
            return Ok(
                json!({"name":call.name,"kind":"builtin","sshService":tool.service(),
                "command":label,"label":label,"arguments":call.arguments}),
            );
        }
        if call.name.starts_with("mcp_") {
            return self.mcp.resolve(&call.name, &call.arguments);
        }
        let tool = self
            .tools
            .iter()
            .find(|tool| tool.name == call.name && self.available(tool))
            .context("模型请求了未注册或未授权的工具")?;
        let args = call.arguments.as_object().context("工具参数必须是对象")?;
        ensure!(
            tool.required.iter().all(|key| args.contains_key(*key)),
            "工具缺少必要参数：{}",
            tool.name
        );
        for (key, value) in args {
            let rule = &tool.properties[key];
            let valid = match rule["type"].as_str() {
                Some("array") if key == "programs" => environment::valid_programs(value),
                Some("string") if key == "prefix" => {
                    value.as_str().is_some_and(super::inventory::valid_prefix)
                }
                Some("string") if key == "process" => value
                    .as_str()
                    .is_some_and(|s| s.len() <= 15 && super::inventory::valid_prefix(s)),
                Some("integer") => value.as_u64().is_some_and(|n| {
                    n >= rule["minimum"].as_u64().unwrap() && n <= rule["maximum"].as_u64().unwrap()
                }),
                Some("string") => value.as_str().is_some_and(|s| {
                    if let Some(choices) = rule["enum"].as_array() {
                        return choices.contains(value);
                    }
                    !s.is_empty()
                        && s.len() <= rule["maxLength"].as_u64().unwrap() as usize
                        && !s.chars().any(char::is_control)
                        && (key != "service"
                            || (!s.starts_with('-')
                                && s.bytes()
                                    .all(|c| c.is_ascii_alphanumeric() || b"_.@-".contains(&c))))
                }),
                _ => false,
            };
            ensure!(valid, "工具参数无效：{}", tool.name);
        }
        // The registry, not the model or the rendered command, determines the execution path.
        let (kind, command) = match tool.command {
            Command::Snapshot => ("snapshot", "读取本终端监控快照".to_owned()),
            Command::Environment => (
                "builtin",
                environment::probe(&self.programs(&call.arguments)),
            ),
            Command::BuiltinReadOnly(build) => ("builtin", build(&call.arguments)),
            Command::Freeform => {
                let line = args["command"].as_str().unwrap();
                ("freeform", super::pipeline::compile(line)?)
            }
        };
        let label = if tool.name == "get_system_info" {
            let extra = args
                .get("programs")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            if extra.is_empty() {
                "识别主机环境与工具依赖".to_owned()
            } else {
                format!("识别主机环境并检查 {}", extra.join("、"))
            }
        } else if let Some(process) = args.get("process").and_then(Value::as_str) {
            format!("采集 {process} 进程 CPU、RSS 和状态")
        } else if let Some(prefix) = args.get("prefix").and_then(Value::as_str) {
            format!("{}（前缀 {prefix}）", tool.label)
        } else if tool.name == "get_directory_usage" {
            format!(
                "统计 {} 一级子目录占用（最多 {SCAN_SECONDS} 秒）",
                args["path"].as_str().unwrap()
            )
        } else {
            tool.label.to_owned()
        };
        Ok(json!({
            "name":tool.name, "label":label, "command":command,
            "kind":kind, "arguments":call.arguments
        }))
    }

    pub(super) fn shortcut(&self, question: &str, limit: u8) -> Option<Value> {
        static SHORTCUTS: std::sync::LazyLock<Vec<Shortcut>> = std::sync::LazyLock::new(|| {
            serde_json::from_str(include_str!("../../../../src/lib/ai-host-shortcuts.json"))
                .expect("invalid host shortcuts")
        });
        let item = SHORTCUTS.iter().find(|item| item.question == question)?;
        if item.calls.len() > usize::from(limit) {
            return None;
        }
        let goals = vec![json!({"target":question,"needs":item.needs})];
        let plan = self
            .resolve_plan(&Value::Null, "", item.calls.clone(), goals)
            .ok()?;
        plan["steps"]
            .as_array()?
            .iter()
            .all(|s| s["kind"] == "builtin")
            .then_some(plan)
    }

    // Both transports terminate here. Never treat model text as an executable plan.
    pub fn plan(&self, message: &Value, compatibility: bool) -> Result<Value> {
        let text = message["content"].as_str().unwrap_or_default().trim();
        let (reason, mut calls, mut goals) =
            if let Some(native) = message["tool_calls"].as_array().filter(|v| !v.is_empty()) {
                ensure!(native.len() <= 3, "单轮最多允许调用 3 个工具");
                let mut calls = Vec::new();
                for item in native {
                    ensure!(item["type"] == "function", "不支持的工具类型");
                    let function = &item["function"];
                    let arguments = match &function["arguments"] {
                        Value::String(raw) => {
                            serde_json::from_str(raw).context("工具参数不是有效 JSON")?
                        }
                        other => other.clone(),
                    };
                    calls.push(Call {
                        name: function["name"].as_str().context("工具名缺失")?.to_owned(),
                        arguments,
                    });
                }
                (text.to_owned(), calls, Vec::new())
            } else {
                ensure!(!text.is_empty(), "模型未返回工具调用或结论");
                let raw = text
                    .strip_prefix("```json")
                    .or_else(|| text.strip_prefix("```"))
                    .and_then(|s| s.strip_suffix("```"))
                    .unwrap_or(text)
                    .trim();
                if !compatibility && !raw.starts_with('{') {
                    return Ok(json!({"conclusion":text}));
                }
                let plan: Plan = serde_json::from_str(raw).context("模型返回的排查计划格式无效")?;
                if let Some(conclusion) = plan.conclusion {
                    ensure!(
                        plan.calls.is_empty() && !conclusion.trim().is_empty(),
                        "排查结论格式无效"
                    );
                    if let Some(source) = plan.source {
                        ensure!(
                            plan.checks.is_empty() && plan.goals.is_empty(),
                            "直接回答不能引用本轮工具"
                        );
                        return direct_answer(&source, &conclusion);
                    }
                    return Ok(json!({"conclusion":conclusion,"checks":plan.checks}));
                }
                ensure!(plan.source.is_none(), "不可同时直接回答和调用工具");
                (plan.reason, plan.calls, plan.goals)
            };
        ensure!((1..=3).contains(&calls.len()), "每轮需调用 1 到 3 个工具");
        if calls.len() == 1 && calls[0].name == "discover_tools" {
            let entry = calls[0].arguments["entry"].as_str().context("缺少目录项")?;
            ensure!(self.directory.contains(entry), "该能力未授权或已经加载");
            return Ok(json!({"discover":entry}));
        }
        if calls.len() == 1 && calls[0].name == "answer_from_context" {
            let args = &calls[0].arguments;
            return direct_answer(
                args["source"].as_str().context("缺少回答来源")?,
                args["conclusion"].as_str().context("缺少回答")?,
            );
        }
        if calls.len() == 1 && calls[0].name == "finish_diagnosis" {
            let args = &calls[0].arguments;
            let text = args["conclusion"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .context("缺少结论")?;
            return Ok(json!({"conclusion":text,"checks":args["checks"]}));
        }
        for call in &mut calls {
            if call.name.starts_with("mcp_") {
                continue;
            }
            if let Some(items) = call
                .arguments
                .as_object_mut()
                .and_then(|args| args.remove("_goals"))
            {
                goals.extend(serde_json::from_value::<Vec<Value>>(items)?);
            }
        }
        self.resolve_plan(message, &reason, calls, goals)
    }

    fn resolve_plan(
        &self,
        message: &Value,
        reason: &str,
        calls: Vec<Call>,
        goals: Vec<Value>,
    ) -> Result<Value> {
        let mut steps = calls
            .into_iter()
            .enumerate()
            .map(|(index, call)| {
                let mut step = self.resolve(call)?;
                let id = message["tool_calls"][index]["id"].as_str().filter(|s| {
                    !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control)
                });
                step["sources"] =
                    json!([{"id":id,"name":step["name"],"arguments":step["arguments"]}]);
                Ok(step)
            })
            .collect::<Result<Vec<_>>>()?;
        let sample = |s: &Value| {
            matches!(
                s["name"].as_str(),
                Some("get_cpu_usage" | "get_load" | "get_processes")
            )
        };
        let sources: Vec<_> = steps
            .iter()
            .filter(|s| sample(s))
            .map(|s| s["sources"][0].clone())
            .collect();
        let before = steps.len();
        combine_samples(&mut steps);
        if steps.len() < before
            && let Some(combined) = steps.iter_mut().find(|s| sample(s))
        {
            combined["sources"] = Value::Array(sources);
        }
        Ok(json!({"reason":reason, "steps":steps, "goals":goals}))
    }
}

fn direct_answer(source: &str, text: &str) -> Result<Value> {
    ensure!(
        matches!(source, "knowledge" | "history" | "provided" | "clarify")
            && !text.trim().is_empty(),
        "直接回答格式无效"
    );
    Ok(json!({"source":source,"conclusion":text}))
}

#[derive(Deserialize)]
struct Shortcut {
    question: String,
    needs: Vec<String>,
    calls: Vec<Call>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Call {
    name: String,
    #[serde(default = "empty_args")]
    arguments: Value,
}

fn empty_args() -> Value {
    json!({})
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Plan {
    source: Option<String>,
    reason: String,
    calls: Vec<Call>,
    conclusion: Option<String>,
    goals: Vec<Value>,
    checks: Vec<Value>,
}
