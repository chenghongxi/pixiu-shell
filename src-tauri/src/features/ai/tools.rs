use super::environment::{self, Environment};
use super::policy::{Disclosure, Execution, Permission};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;

#[derive(Debug)]
struct CallHint(String);

impl std::fmt::Display for CallHint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

pub(super) fn plan_error(error: &anyhow::Error) -> &str {
    // Never reflect model input, server errors or credentials into a retry.
    if let Some(hint) = error.downcast_ref::<CallHint>() {
        return &hint.0;
    }
    error
        .downcast_ref::<&'static str>()
        .copied()
        .unwrap_or("工具调用格式或参数无效")
}

enum Command {
    Snapshot,
    Environment,
    PathMetadata,
    PodProfile,
    Repeatable(fn(&Value) -> String),
    BuiltinReadOnly(fn(&Value) -> String),
    Freeform,
    Review,
}

impl Command {
    fn kind(&self) -> &'static str {
        match self {
            Self::Freeform => "freeform",
            Self::Review => "review",
            Self::Snapshot => "snapshot",
            Self::Environment
            | Self::PodProfile
            | Self::PathMetadata
            | Self::Repeatable(_)
            | Self::BuiltinReadOnly(_) => "builtin",
        }
    }
}

enum Subjects {
    Fields(&'static [&'static str]),
    Explicit(&'static str),
}

struct Tool {
    permission: Permission,
    needs: &'static [&'static str],
    name: &'static str,
    label: &'static str,
    properties: Value,
    required: &'static [&'static str],
    subjects: Subjects,
    command: Command,
}

fn measurement(
    name: &'static str,
    permission: Permission,
    label: &'static str,
    needs: &'static [&'static str],
    command: fn(&Value) -> String,
) -> Tool {
    Tool {
        permission,
        needs,
        name,
        label,
        properties: json!({}),
        required: &[],
        subjects: Subjects::Fields(&[]),
        command: Command::Repeatable(command),
    }
}

#[derive(Default)]
pub(super) struct Registry {
    tools: Vec<Tool>,
    pub profiles: super::profiling::Targets,
    pub directory: super::discovery::Directory,
    pub mcp: super::mcp::Catalog,
    pub environment: Option<Environment>,
    pub services: super::builtin::cluster::Services,
    pub prior: Option<super::builtin::cluster::Candidate>,
}

pub(super) const SCAN_SECONDS: u64 = 90;

fn service_status(args: &Value) -> String {
    format!(
        "systemctl show --no-pager --property=LoadState,ActiveState,SubState,NRestarts,Result {}",
        args["service"].as_str().unwrap()
    )
}

fn pod_logs(args: &Value) -> String {
    let mut cmd = format!(
        "kubectl --request-timeout=10s logs -n {} {} --timestamps --tail={} --limit-bytes=48000",
        args["namespace"].as_str().unwrap(),
        args["pod"].as_str().unwrap(),
        args["lines"].as_u64().unwrap_or(60)
    );
    if let Some(container) = args["container"].as_str() {
        cmd.push_str(&format!(" -c {container}"));
    }
    if args["previous"] == true {
        cmd.push_str(" --previous");
    }
    if let Some(minutes) = args["minutes"].as_u64() {
        cmd.push_str(&format!(" --since={minutes}m"));
    }
    cmd
}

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

pub(super) fn cpu_script(options: &str) -> String {
    let script = include_str!("cpu.awk").replace("\r\n", "\n");
    format!("awk {options} '\n{script}'")
}

pub(super) fn cpu_preview(command: &str) -> String {
    format!("{}…'", command.lines().next().unwrap_or("awk '"))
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
        let (target, other) = if args["sort"] == "memory" {
            (&mut memory, &mut cpu)
        } else {
            (&mut cpu, &mut memory)
        };
        *target = (*target).max(args["limit"].as_u64().unwrap_or(10));
        *other = (*other).max(args["otherLimit"].as_u64().unwrap_or_default());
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
    // Resolve against the local registration, never against model-supplied metadata.
    pub fn permission(&self, step: &Value) -> Option<Permission> {
        let name = step["name"].as_str()?;
        let kind = step["kind"].as_str()?;
        if kind == "mcp" {
            return self.mcp.permission(step);
        }
        if kind == "builtin" && name == "profile_process" {
            return self.profiles.permission(step);
        }
        if kind == "builtin" && step["sshService"].is_string() {
            return super::builtin::Query::bound(step).map(|_| super::builtin::ssh::PERMISSION);
        }
        let tool = self.tools.iter().find(|t| t.name == name)?;
        (kind == tool.command.kind()).then_some(tool.permission)
    }

    pub fn enable_review(&mut self) {
        self.tools.push(Tool {
            name: "request_command",
            permission: Permission::REVIEW,
            label: "申请人工核对一条只读查询。仅用于现有工具无法表达的需求，单独调用。只接受程序名和空格分开的简单参数，不含脚本、解释器、管道、重定向、凭据或写操作。确认执行后一并回传脱敏结果。",
            needs: &[],
            properties: json!({"command":{"type":"string","maxLength":2000}}),
            required: &["command"],
            command: Command::Review,
            subjects: Subjects::Fields(&[]),
        });
    }

    pub fn enable_monitor(&mut self) {
        self.tools.push(Tool {
            permission: Permission::READ,
            name:"get_monitor_snapshot", label:"读取本终端最近 20 秒的监控数值（CPU、负载、可用内存、网络和磁盘速率）。不是新采样；用户要求刷新时禁止使用。",
            needs:&[], properties:json!({}), required:&[], command:Command::Snapshot,
            subjects: Subjects::Fields(&[]),
        });
    }
    pub fn host(allow_command: bool) -> Self {
        let service = json!({"type":"string","description":"systemd 单元名称，不含选项或路径","maxLength":128});
        let filter = json!({"prefix":{"type":"string","description":"可选，按短名称前缀缩小范围，区分大小写","maxLength":48,"pattern":"^[A-Za-z0-9][A-Za-z0-9_.-]*$"}});
        let mut tools = vec![
            Tool {
                name: "get_system_info",
                permission: Permission::READ,
                label: "识别系统、权限、工具依赖和本机监听线索。一次探测覆盖 service 枚举的全部服务，下一轮按环境开放 SSH 只读查询。可附加程序名检查 PATH，不运行指定程序。",
                needs: &[],
                properties: json!({
                    "service":{"type":"string","enum":super::builtin::ssh::service_names(),"description":"目标服务，仅用于标记本次通用探测，不连接服务"},
                    "serviceOnly":{"type":"boolean","description":"只需单个服务内部数据时填 true。无查询入口即停止。主机排障、部署发现或联合排查时省略。"},
                    "programs":{"type":"array","maxItems":12,"items":{"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9_.+-]{0,47}$"}}
                }),
                required: &[],
                command: Command::Environment,
                subjects: Subjects::Fields(&["programs"]),
            },
            Tool {
                name: "get_service_inventory",
                permission: Permission::READ,
                label: "发现运行、失败及启动中的 systemd 服务，异常优先，最多 48 项",
                needs: &["systemctl", "/run/systemd/system", "awk"],
                properties: filter.clone(),
                required: &[],
                command: Command::Repeatable(super::inventory::services),
                subjects: Subjects::Fields(&["prefix"]),
            },
            Tool {
                name: "get_process_groups",
                permission: Permission::READ,
                label: "发现进程短名，汇总数量、RSS、D/Z 状态，不提供 CPU",
                needs: &["ps", "awk"],
                properties: filter,
                required: &[],
                command: Command::Repeatable(super::inventory::processes),
                subjects: Subjects::Fields(&["prefix"]),
            },
            measurement(
                "get_load",
                Permission::READ,
                "查看系统负载和逻辑 CPU 数",
                &["awk", "/proc"],
                |_| {
                    r#"awk '/^cpu[0-9]+ / {n++} END {if (!n || (getline < "/proc/loadavg") != 1) exit 1; print "load", n, $1, $2, $3}' /proc/stat"#.into()
                },
            ),
            measurement(
                "get_cpu_usage",
                Permission::WATCH,
                "查看整机 CPU 使用率、逻辑 CPU 数和负载",
                &["awk", "sleep", "/proc"],
                |_| cpu_command(0, 0),
            ),
            measurement(
                "get_memory_usage",
                Permission::WATCH,
                "查看内存和交换空间",
                &["free"],
                |_| "free -k".into(),
            ),
            Tool {
                name: "get_process_usage",
                permission: Permission::READ,
                label: "指定进程的 PID、状态、约 1 秒整机 CPU 占比和 RSS，按短名精确匹配，最多 20 个",
                needs: &["awk", "sleep", "/proc"],
                properties: json!({"process":{"type":"string","description":"Linux 进程短名，区分大小写；未知先用 get_process_groups 确认","maxLength":15,"pattern":"^[A-Za-z0-9][A-Za-z0-9_.-]*$"}}),
                required: &["process"],
                subjects: Subjects::Fields(&["process"]),
                command: Command::Repeatable(|args| {
                    let name = args["process"].as_str().unwrap();
                    cpu_script(&format!("-v target='{name}'"))
                }),
            },
            Tool {
                name: "get_processes",
                permission: Permission::READ,
                needs: &["awk", "sleep", "/proc"],
                label: "整机进程排行（按 CPU 或内存降序）、整机 CPU 和负载，不适用于指定进程",
                properties: json!({
                    "sort":{"type":"string","enum":["cpu","memory"]},
                    "otherLimit":{"type":"integer","minimum":1,"maximum":20,"description":"同时采集另一排序的条数"},
                    "limit":{"type":"integer","minimum":1,"maximum":20}
                }),
                required: &[],
                command: Command::Repeatable(process_command),
                subjects: Subjects::Fields(&[]),
            },
            Tool {
                name: "get_disk_usage",
                subjects: Subjects::Fields(&[]),
                permission: Permission::READ,
                needs: &["df"],
                label: "查看磁盘空间或 inode 使用情况",
                properties: json!({"metric":{"type":"string","enum":["space","inode"]}}),
                required: &[],
                command: Command::Repeatable(|args| {
                    if args["metric"] == "inode" {
                        "df -i"
                    } else {
                        "df -h"
                    }
                    .into()
                }),
            },
            Tool {
                name: "get_path_metadata",
                permission: Permission::READ,
                needs: &[],
                label: "通过 SFTP 核实用户所给路径及父目录的类型、属主 UID、组 GID 和权限。只读属性，不读取文件内容，不跟随符号链接。",
                properties: json!({"path":{"type":"string","maxLength":512,"description":"用户问题、所选材料或历史 verifiedTargets 中该工具核实过的原始绝对路径，不得扩展"}}),
                required: &["path"],
                command: Command::PathMetadata,
                subjects: Subjects::Explicit("path"),
            },
            Tool {
                name: "get_directory_usage",
                permission: Permission::new(Execution::Directory, Disclosure::Summary),
                needs: &["du", "timeout", "nice"],
                label: "统计指定目录同文件系统下的一级子目录占用排行（最多 10 项）。根目录会遍历整个文件系统，小范围检查必须明确子目录",
                properties: json!({"path":{"type":"string","enum":["/","/var","/var/log","/var/lib","/usr","/opt"]}}),
                required: &["path"],
                command: Command::Repeatable(directory_command),
                subjects: Subjects::Fields(&["path"]),
            },
            measurement(
                "get_failed_services",
                Permission::READ,
                "列出失败的服务",
                &["systemctl", "/run/systemd/system"],
                |_| "systemctl list-units --type=service --state=failed --no-pager".into(),
            ),
            Tool {
                name: "get_service_status",
                permission: Permission::WATCH,
                needs: &["systemctl", "/run/systemd/system"],
                label: "查看指定服务状态、systemd 重启计数和执行结果（如可用）",
                properties: json!({"service":service}),
                required: &["service"],
                command: Command::Repeatable(service_status),
                subjects: Subjects::Fields(&["service"]),
            },
            Tool {
                name: "get_pod_profile",
                permission: Permission::new(Execution::Read, Disclosure::SummaryWithPrivateSource),
                needs: &["kubectl"],
                label: "核对指定 Pod 各容器的资源请求、限制和同实例 Metrics 用量。查原因时指定 container，追加同节点进程采样和可审阅的启动参数/内联代码。configOnly 只看声明配置。",
                properties: json!({
                    "namespace":{"type":"string","maxLength":63},
                    "pod":{"type":"string","maxLength":253},
                    "container":{"type":"string","maxLength":63},
                    "configOnly":{"type":"boolean"}
                }),
                required: &["namespace", "pod"],
                command: Command::PodProfile,
                subjects: Subjects::Fields(&["pod", "namespace", "container"]),
            },
            Tool {
                name: "get_pod_logs",
                permission: Permission::LOG,
                needs: &["kubectl"],
                label: "读取当前 kubectl 上下文中指定 Pod 的时间戳日志。多容器指定 container，previous=true 查看上次终止容器；仅返回有界样本",
                properties: json!({
                    "namespace":{"type":"string","maxLength":63},
                    "pod":{"type":"string","maxLength":253},
                    "container":{"type":"string","maxLength":63},
                    "lines":{"type":"integer","minimum":1,"maximum":200},
                    "minutes":{"type":"integer","minimum":1,"maximum":1440},
                    "previous":{"type":"boolean"}
                }),
                required: &["namespace", "pod"],
                command: Command::BuiltinReadOnly(pod_logs),
                subjects: Subjects::Fields(&["pod", "namespace", "container"]),
            },
            Tool {
                name: "read_logs",
                subjects: Subjects::Fields(&["service"]),
                permission: Permission::LOG,
                needs: &["journalctl"],
                label: "查看指定服务的最近日志",
                properties: json!({"service":service,"lines":{"type":"integer","minimum":1,"maximum":100}}),
                required: &["service"],
                command: Command::BuiltinReadOnly(|args| {
                    format!(
                        "journalctl --no-pager --quiet -o short-iso -n {} -u {}",
                        args["lines"].as_u64().unwrap_or(30),
                        args["service"].as_str().unwrap()
                    )
                }),
            },
            measurement(
                "get_listening_ports",
                Permission::READ,
                "查看监听端口",
                &["ss"],
                |_| "ss -tuln".into(),
            ),
            measurement(
                "get_containers",
                Permission::READ,
                "查看 Docker 容器名称、运行状态和访问端口映射（宿主机到容器）",
                &["docker"],
                |_| "docker ps -a --format '{{.Names}} {{.State}} {{.Ports}}'".into(),
            ),
            measurement(
                "get_container_stats",
                Permission::READ,
                "查看运行中的 Docker 容器各自的 CPU、内存用量和上限",
                &["docker"],
                |_| {
                    "docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}'"
                        .into()
                },
            ),
        ];
        for tool in &mut tools {
            if tool.permission.execution == Execution::Watch {
                tool.properties["observeSeconds"] = json!({
                    "type":"integer","minimum":10,"maximum":600,
                    "description":"仅用户明确要求持续观察未来一段时长时指定秒数，单独调用；历史趋势、当前值不要设置。"
                });
            }
        }
        if allow_command {
            tools.push(Tool {
                name: "execute_command",
                permission: Permission::new(Execution::Command, Disclosure::Redacted),
                needs: &[],
                label: "受限只读命令，支持本地可验证的系统查询和简单过滤管道。禁止写入、提权、重定向。校验未通过时不得变形绕过限制。",
                properties: json!({"command":{"type":"string","maxLength":2000}}),
                required: &["command"],
                command: Command::Freeform,
                subjects: Subjects::Fields(&[]),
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
        if tool.needs.contains(&"kubectl") && self.environment.is_none() {
            return false;
        }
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

    fn combine_probes(&self, steps: &mut Vec<Value>) -> Result<()> {
        let probes = steps
            .iter()
            .filter(|s| s["name"] == "get_system_info")
            .collect::<Vec<_>>();
        if probes.len() < 2 {
            return Ok(());
        }
        let programs = probes
            .iter()
            .flat_map(|step| {
                step["arguments"]["programs"]
                    .as_array()
                    .into_iter()
                    .flatten()
            })
            .filter_map(Value::as_str)
            .collect::<BTreeSet<_>>();
        if programs.len() > 12 {
            return Ok(());
        }
        let mut merged = self.resolve(&Call {
            name: "get_system_info".into(),
            arguments: json!({"programs":programs}),
        })?;
        merged["sources"] = Value::Array(probes.iter().map(|s| s["sources"][0].clone()).collect());
        let mut replacement = Some(merged);
        steps.retain_mut(|step| {
            if step["name"] != "get_system_info" {
                return true;
            }
            let Some(probe) = replacement.take() else {
                return false;
            };
            *step = probe;
            true
        });
        Ok(())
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
                let label = super::builtin::ssh::label(tool,tool.description());
                json!({
                    "type":"function","function":{"name":format!("ssh_{name}"),"description":if name == "k8s_services" {format!("{label}。{}",super::builtin::cluster::discovery_hint())} else {label},
                        "parameters":tool.schema()}
                })
            }))
            .chain(self.services.definitions())
            .chain(self.profiles.definition())
            .chain(self.mcp.definitions.iter().cloned())
            .chain(self.directory.definition())
            .collect()
    }

    pub fn missing_route(&self, context: &super::context::Context) -> Option<String> {
        let mut entries = context.entries();
        let probe = entries.next()?;
        if probe.step["name"] != "get_system_info"
            || !probe.usable()
            || probe.step["arguments"]["serviceOnly"] != true
            || probe.step["sources"]
                .as_array()
                .is_some_and(|v| v.len() > 1)
            || context.goal.is_none()
            || context.redirected()
        {
            return None;
        }
        let name = probe.step["arguments"]["service"].as_str()?;
        let target = super::builtin::ServiceTool::all().find(|t| t.provider_name() == name)?;
        let service = target.service();
        if self.ssh_tools().any(|t| t.service() == service)
            || self.directory.may_provide(service)
            || !self.mcp.definitions.is_empty()
            || self.services.tools().any(|(t, _)| t.service() == service)
        {
            return None;
        }
        let mut discovered = false;
        for entry in entries {
            if !entry.discovered_routes() {
                return None;
            }
            discovered = true;
        }
        if !discovered
            && super::builtin::cluster::supports(target)
            && self.ssh_tools().any(|t| t.name == "k8s_services")
        {
            return None;
        }
        Some(format!(
            "当前授权范围未发现可直接查询 {name} 内部数据的入口。仅说明缺少的证据并请用户指定实例；不能断言服务不存在或数值为零。"
        ))
    }

    pub fn agent_tools(&self, request: &super::model::AiRequest) -> Vec<Value> {
        let mut tools = if request.final_only {
            Vec::new()
        } else {
            self.definitions()
        };
        if request.context.has_results() {
            tools.retain(|tool| {
                let f = &tool["function"];
                if request.context.entries().any(|entry| {
                    entry.step["name"] == f["name"]
                        && (entry.step["blocked"] == true || entry.step["unavailable"] == true)
                }) {
                    return false;
                }
                !f["parameters"]["properties"]
                    .as_object()
                    .is_some_and(|p| p.is_empty())
                    || !request.context.entries().any(|entry| {
                        entry.step["kind"] == "builtin"
                            && entry.step["name"] == f["name"]
                            && entry.step["arguments"]
                                .as_object()
                                .is_some_and(|a| a.is_empty())
                    })
            });
        }
        if !request.final_only
            && let Some(read) = request.context.pages.definition()
        {
            tools.push(read);
        }
        if !request.final_only && request.context.goal.is_none() {
            super::planning::Goal::advertise(&mut tools, request.needs_target());
        }
        if !request.context.has_results() && !request.final_only {
            if self.environment.is_none()
                && !request.context.correcting()
                && let Some(probe) = tools
                    .iter_mut()
                    .find(|t| t["function"]["name"] == "get_system_info")
            {
                probe["function"]["parameters"]["properties"]["thenQuery"] =
                    super::builtin::ssh::discovery_catalog();
                probe["function"]["parameters"]["properties"]["thenArguments"] = json!({"type":"object","description":"仅填写 thenQuery 对应的结构化参数。无参数省略。"});
            }
            let mut answer = json!({"type":"function","function":{"name":"answer_from_context",
            "description":"无需采集时直接答复。若缺少能验证目标的能力且没有可行的发现路径，用 unavailable 说明所需证据和缺口，不查无关状态。不可声称已核实实时状态。",
            "parameters":{"type":"object","required":["source","conclusion"],"additionalProperties":false,
                "properties":{"source":{"type":"string","enum":["knowledge","history","provided","clarify","unavailable"]},
                    "conclusion":{"type":"string"}}}}});
            if request.diagnoses_logs() {
                let schema = &mut answer["function"]["parameters"];
                schema["properties"]["finding"] = json!({
                    "type":"string","enum":["observation","cause","unresolved","blocked"],
                    "description":"仅要求解释、禁止采集或未见异常用 observation；样本直接证明原因用 cause；需要澄清或确无可行路径用 blocked。只有现象或推测是 unresolved，应先调用相关工具核实。"
                });
                schema["required"] = json!(["source", "conclusion", "finding"]);
            }
            let charts = request.context.charts();
            if !charts.is_empty() {
                answer["function"]["parameters"]["properties"]["chart"] = json!({
                    "type":"object","description":"历史曲线筛选或重绘时必须提供。只选已有采样与完整对象名，按原 rows 排列，不重新查询。改变时间窗需重新采集。",
                    "required":["sample","names"],"additionalProperties":false,
                    "properties":{"sample":{"type":"integer","minimum":1,"maximum":charts.len(),"description":"历史图表 chartId"},
                    "names":{"type":"array","minItems":1,"maxItems":5,"uniqueItems":true,"items":{"type":"string"}}}
                });
            }
            tools.push(answer);
            return tools;
        }
        let ids = request.context.citation_ids();
        let mut finish = json!({"type":"function","function":{"name":"finish_diagnosis",
            "description":"仅当直接证据覆盖用户全部目标时用 complete。需澄清、仅有线索、用户指定的证据缺失或原因未核实用 partial。results 填直接支持结论的本轮结果 id，含所读材料的来源，不填辅助空查询或仅定位入口的步骤。缺证据可为空。",
            "parameters":{"type":"object","additionalProperties":false,"properties":{
                "coverage":{"type":"string","enum":["complete","partial"]},
                "finding":{"type":"string","enum":["observation","cause","unresolved","blocked"],"description":"仅查状态用 observation；要求原因时有直接机制证据用 cause，仅有症状或线索用 unresolved，需澄清或无授权路径用 blocked。"},
                "results":{"type":"array","uniqueItems":true,"items":{"type":"integer","minimum":1,"maximum":request.context.entries().count()}},
                "conclusion":{"type":"string","description":"先给简短结论。多对象逐项换行，用 Markdown 列表解释原因、表格对比相同指标，剩余缺口另起一段。"}
            },"required":["coverage","finding","results","conclusion"]}}});
        if request.environment_scope().is_some() && request.context.can_remember() {
            let schema = &mut finish["function"]["parameters"];
            schema["properties"]["diagnoses"] = json!({
                "type":"array","maxItems":8,
                "description":"按对象记录本轮诊断，复盘时使用。不记录普通排行。每项引用 results 中最直接的一个结果 id，优先已审阅的脚本、日志或热点栈。按触发条件、作用机制、表现的顺序选标签，优先保留区别于其他对象的原因，不要只列资源用量。没有对应标签则留空，不猜测。",
                "items":{"type":"object","additionalProperties":false,"required":["result","level","tags"],
                    "properties":{
                        "result":{"type":"integer","minimum":1,"maximum":request.context.entries().count()},
                        "level":{"type":"string","enum":["现象","推测","有直接依据"]},
                        "tags":{"type":"array","maxItems":3,"uniqueItems":true,
                            "items":{"type":"string","enum":super::evidence::DIAGNOSIS_TAGS}}
                    }}
            });
            if request.context.investigate || request.context.summary_only() {
                schema["required"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!("diagnoses"));
            }
        }
        if !ids.is_empty() {
            finish["function"]["parameters"]["properties"]["metrics"] = json!({
                "description":"正文所引用的原始指标，按工具结果中的 citations 编号选择。",
                "type":"array","maxItems":12,"uniqueItems":true,"items":{"type":"string","enum":ids}
            });
        }
        tools.push(finish);
        tools
    }

    fn resolve(&self, call: &Call) -> Result<Value> {
        if call.name == "profile_process" {
            return self.profiles.resolve(&call.arguments);
        }
        if let Some(name) = call.name.strip_prefix("ssh_cluster_") {
            let mut step = self.services.resolve(name, &call.arguments)?;
            if self
                .prior
                .as_ref()
                .is_some_and(|p| self.services.changed(p))
            {
                step["identityChanged"] = json!(true);
                step["label"] = json!(format!(
                    "历史入口已变化，请核对新目标：{}",
                    step["label"].as_str().unwrap()
                ));
            }
            return Ok(step);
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
            "工具缺少必要参数"
        );
        for (key, value) in args {
            let rule = &tool.properties[key];
            let valid = match rule["type"].as_str() {
                Some("boolean") => value.is_boolean(),
                Some("string") if tool.needs.contains(&"kubectl") => {
                    value.as_str().is_some_and(|s| {
                        if key == "pod" {
                            s.len() <= 253 && s.split('.').all(super::builtin::cluster::dns)
                        } else {
                            super::builtin::cluster::dns(s)
                        }
                    })
                }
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
            ensure!(valid, "工具参数无效");
        }
        // The registry, not the model or the rendered command, determines the execution path.
        let kind = tool.command.kind();
        let command = match tool.command {
            Command::PodProfile => {
                let mode = if call.arguments["configOnly"] == true {
                    "资源配置"
                } else if args.contains_key("container") {
                    "资源、进程与启动声明（含脱敏参数和内联代码）"
                } else {
                    "资源配置与用量"
                };
                let target = ["namespace", "pod", "container"]
                    .into_iter()
                    .filter_map(|key| call.arguments[key].as_str())
                    .collect::<Vec<_>>()
                    .join("/");
                format!("Pod {mode} · {target}")
            }
            Command::Snapshot => "读取本终端监控快照".to_owned(),
            Command::PathMetadata => {
                let path = args["path"].as_str().unwrap();
                ensure!(
                    path.starts_with('/')
                        && !path.contains('\\')
                        && !path.contains("//")
                        && path.split('/').count() <= 33
                        && !path.split('/').any(|part| matches!(part, "." | "..")),
                    "请提供未含相对路径段的绝对路径"
                );
                format!("SFTP · 路径属性 {path}")
            }
            Command::Environment => environment::probe(&self.programs(&call.arguments)),
            Command::BuiltinReadOnly(build) | Command::Repeatable(build) => build(&call.arguments),
            Command::Freeform => super::pipeline::compile(args["command"].as_str().unwrap())?,
            Command::Review => super::pipeline::review(args["command"].as_str().unwrap())?,
        };
        let label = if kind == "review" {
            "无法验证只读，可能更改主机状态。请核对完整命令及参数。".to_owned()
        } else if kind == "freeform" {
            "额外只读查询".to_owned()
        } else if matches!(tool.command, Command::PodProfile | Command::PathMetadata) {
            command.clone()
        } else if tool.name == "get_pod_logs" {
            format!(
                "Pod 日志 · {}/{}{} · {} · {}",
                args["namespace"].as_str().unwrap(),
                args["pod"].as_str().unwrap(),
                args.get("container")
                    .and_then(Value::as_str)
                    .map(|s| format!("/{s}"))
                    .unwrap_or_default(),
                if args.get("previous") == Some(&Value::Bool(true)) {
                    "上次退出"
                } else {
                    "当前实例"
                },
                args.get("minutes")
                    .and_then(Value::as_u64)
                    .map_or_else(|| "未限定时间".to_owned(), |m| format!("近 {m} 分钟"))
            )
        } else if let Some(seconds) = args.get("observeSeconds").and_then(Value::as_u64) {
            let target = args
                .get("service")
                .and_then(Value::as_str)
                .unwrap_or(tool.label);
            format!("持续观察 · {target}（{seconds} 秒）")
        } else if tool.name == "get_system_info" {
            let extra = args
                .get("programs")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            if let Some(service) = args.get("service").and_then(Value::as_str) {
                format!("识别 {service} 查询环境与工具依赖")
            } else if extra.is_empty() {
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
        let (fields, explicit) = match &tool.subjects {
            Subjects::Fields(fields) => (*fields, false),
            Subjects::Explicit(field) => (std::slice::from_ref(field), true),
        };
        let subjects = fields
            .iter()
            .filter_map(|key| args.get(*key))
            .flat_map(|value| {
                value
                    .as_array()
                    .map_or(std::slice::from_ref(value), Vec::as_slice)
            })
            .filter_map(Value::as_str)
            .collect::<Vec<_>>();
        Ok(json!({
            "name":tool.name, "label":label, "command":command,
            "subjects":subjects,"subjectKind":fields.first(),"requiresSource":explicit,
            "repeatable":matches!(tool.command, Command::Repeatable(_)) && !args.contains_key("observeSeconds"),
            "kind":kind, "arguments":call.arguments
        }))
    }

    // Both transports terminate here. Never treat model text as an executable plan.
    pub fn plan(&self, message: &Value, compatibility: bool, needs_target: bool) -> Result<Value> {
        let text = message["content"].as_str().unwrap_or_default().trim();
        let (reason, calls) = if let Some(native) =
            message["tool_calls"].as_array().filter(|v| !v.is_empty())
        {
            ensure!(
                native.len() <= super::policy::PLAN_LIMIT,
                "工具计划长度无效"
            );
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
            (text.to_owned(), calls)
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
                    return direct_answer(&source, &conclusion, &plan.chart, &plan.finding);
                }
                return Ok(
                    json!({"conclusion":conclusion,"metrics":plan.metrics,"note":plan.note,
                            "coverage":plan.coverage,"finding":plan.finding,"results":plan.results,"diagnoses":plan.diagnoses}),
                );
            }
            ensure!(plan.source.is_none(), "不可同时直接回答和调用工具");
            (plan.reason, plan.calls)
        };
        ensure!(
            (1..=super::policy::PLAN_LIMIT).contains(&calls.len()),
            "工具计划长度无效"
        );
        if calls.len() == 1 && calls[0].name == "answer_from_context" {
            let args = &calls[0].arguments;
            return direct_answer(
                args["source"].as_str().context("缺少回答来源")?,
                args["conclusion"].as_str().context("缺少回答")?,
                &args["chart"],
                &args["finding"],
            );
        }
        if calls.len() == 1 && calls[0].name == "finish_diagnosis" {
            let args = &calls[0].arguments;
            let text = args["conclusion"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .context("缺少结论")?;
            return Ok(
                json!({"conclusion":text,"metrics":args["metrics"],"note":args["note"],
                "coverage":args["coverage"],"finding":args["finding"],"results":args["results"],"diagnoses":args["diagnoses"]}),
            );
        }
        self.resolve_plan(message, &reason, calls, needs_target)
    }

    pub(super) fn builtin_plan(&self, name: &str, arguments: Value) -> Option<Value> {
        let call = Call {
            name: name.into(),
            arguments,
        };
        let plan = self
            .resolve_plan(&Value::Null, "", vec![call], false)
            .ok()?;
        (plan["steps"][0]["kind"] == "builtin").then_some(plan)
    }

    pub(super) fn repeat_plan(&self, check: &Value) -> Option<Value> {
        let mut plan = self.builtin_plan(check["name"].as_str()?, check["arguments"].clone())?;
        if plan["steps"][0]["repeatable"] != true {
            return None;
        }
        plan["reason"] = json!("复查原只读指标，核对处理前后的变化");
        Some(plan)
    }

    fn resolve_plan(
        &self,
        message: &Value,
        reason: &str,
        calls: Vec<Call>,
        needs_target: bool,
    ) -> Result<Value> {
        let mut discover = Vec::new();
        let mut steps = Vec::new();
        let mut goal = None;
        let mut investigate = false;
        let mut targets = Vec::new();
        let mut follow = None;
        let count = calls.len();
        if count > 1
            && calls
                .iter()
                .all(|c| c.name == "tool_output_read" && c.arguments.is_object())
        {
            return Ok(json!({"read":calls.into_iter().map(|c|c.arguments).collect::<Vec<_>>()}));
        }
        for (index, mut call) in calls.into_iter().enumerate() {
            if call.name == "tool_output_read" {
                ensure!(
                    count == 1 && call.arguments.is_object(),
                    "每次分段读取须提供一个参数对象，不能和其他操作混用"
                );
                return Ok(json!({"read":call.arguments}));
            }
            if call.name == "discover_tools" {
                let entry = call.arguments["entry"].as_str().context("缺少目录项")?;
                ensure!(self.directory.contains(entry), "该能力未授权或已经加载");
                ensure!(
                    count == 1,
                    "连接 MCP 服务必须单独调用 discover_tools，不能和其他操作混用"
                );
                discover.push(entry.to_owned());
                continue;
            }
            let external = call.name.starts_with("mcp_");
            let mut target = None;
            if !external || needs_target {
                let args = call
                    .arguments
                    .as_object_mut()
                    .context("工具参数必须是对象")?;
                target = args.remove("evidenceTarget");
                if let Some(value) = args.remove("investigate") {
                    investigate |= value.as_bool().context("排查目标无效")?;
                }
                if let Some(value) = args.remove("evidenceGoal") {
                    let next: super::planning::Goal =
                        serde_json::from_value(value).context("排查时间目标无效")?;
                    ensure!(
                        goal.is_none_or(|g| g == next),
                        "同一批次应使用一致的排查时间目标"
                    );
                    goal = Some(next);
                }
                if external {
                    call.arguments = args.remove("arguments").context("缺少 MCP 工具参数")?;
                }
            }
            if call.name == "get_system_info"
                && let Some(name) = call
                    .arguments
                    .as_object_mut()
                    .and_then(|a| a.remove("thenQuery"))
            {
                ensure!(self.environment.is_none(), "已探测，请直接选择已注册的工具");
                let name = name.as_str().context("后续能力必须是目录标识")?;
                let tool =
                    super::builtin::ServiceTool::find(name.strip_prefix("ssh_").unwrap_or(name));
                let args = call
                    .arguments
                    .as_object_mut()
                    .unwrap()
                    .remove("thenArguments")
                    .unwrap_or_else(|| json!({}));
                let target = &mut call.arguments["service"];
                if let Some(tool) = tool {
                    ensure!(
                        target.is_null() || *target == tool.provider_name(),
                        "探测与后续服务不一致"
                    );
                    *target = json!(tool.provider_name());
                    if count == 1
                        && args.is_object()
                        && args.to_string().len() <= 8192
                        && tool.query(&args, None).is_some()
                    {
                        follow =
                            Some(json!({"name":format!("ssh_{}", tool.name),"arguments":args}));
                    }
                }
                ensure!(
                    target.is_string(),
                    "请只填写目录中的 service，探测后再选择工具及参数"
                );
            }
            let mut step = self.resolve(&call).map_err(|error| {
                let hint = self.call_hint(&call, plan_error(&error));
                error.context(CallHint(format!("第 {} 项：{hint}", index + 1)))
            })?;
            if needs_target || step["requiresSource"] == true {
                targets.push(json!({"tool":step["name"],"quote":target,"subjects":step["subjects"],"explicit":step["requiresSource"]}));
            }
            if step["name"] == "get_system_info" && count != 1 {
                step["arguments"]
                    .as_object_mut()
                    .unwrap()
                    .remove("serviceOnly");
            }
            ensure!(
                count == 1 || step["kind"] != "review",
                "未验证的命令必须单独申请"
            );
            ensure!(
                count == 1 || super::policy::observation(&step, self).is_none(),
                "持续观察必须单独调用"
            );
            let id = message["tool_calls"][index]["id"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control));
            step["sources"] = json!([{"id":id,"name":step["name"],"arguments":step["arguments"]}]);
            steps.push(step);
        }
        self.combine_probes(&mut steps)?;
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
        Ok(
            json!({"reason":reason, "steps":steps, "discover":discover,"goal":goal,"targets":targets,"investigate":investigate,"follow":follow}),
        )
    }

    fn call_hint(&self, call: &Call, reason: &str) -> String {
        use super::builtin::{ServiceTool, cluster};
        if call.name.starts_with("ssh_") && self.environment.is_none() && !self.tools.is_empty() {
            return "尚未探测 SSH 环境，请先单独调用 get_system_info".into();
        }
        let name = call
            .name
            .strip_prefix("ssh_cluster_")
            .or_else(|| call.name.strip_prefix("ssh_"))
            .unwrap_or(&call.name);
        let tool = ServiceTool::find(name);
        let discovery = tool.is_some_and(|t| {
            cluster::supports(t)
                || (t.service() == "kubernetes" && call.arguments.get("range").is_some())
        }) && self.ssh_tools().any(|t| t.name == "k8s_services")
            && self.services.definitions().next().is_none();
        if !call.name.starts_with("mcp_")
            && let Some(definition) = self
                .definitions()
                .into_iter()
                .find(|d| d["function"]["name"] == call.name)
        {
            let schema = &definition["function"]["parameters"];
            let properties = &schema["properties"];
            let mut hint = format!("{}，{reason}", call.name);
            if let Some(required) = schema["required"].as_array() {
                for key in required.iter().filter_map(Value::as_str) {
                    if call.arguments.get(key).is_none() {
                        hint.push_str(&format!("，缺少 {key}"));
                    }
                }
            }
            if let Some(fields) = properties.as_object() {
                hint.push_str(&format!(
                    "，允许参数：[{}]",
                    fields.keys().cloned().collect::<Vec<_>>().join(", ")
                ));
                if let Some(range) = properties["range"]["description"].as_str() {
                    hint.push_str(&format!("。range：{range}"));
                }
            }
            if !discovery || properties.get("range").is_some() {
                return hint;
            }
        }
        if discovery {
            return format!(
                "{reason}。集群服务需先调用 ssh_k8s_services（空参数）发现入口，再按新工具定义查询"
            );
        }
        reason.to_owned()
    }
}

fn direct_answer(source: &str, text: &str, chart: &Value, finding: &Value) -> Result<Value> {
    ensure!(
        matches!(
            source,
            "knowledge" | "history" | "provided" | "clarify" | "unavailable"
        ) && !text.trim().is_empty(),
        "直接回答格式无效"
    );
    let mut answer = json!({"source":source,"conclusion":text,"finding":finding});
    if !chart.is_null() {
        ensure!(source == "history", "只能引用当前会话历史图表");
        answer["chart"] = chart.clone();
    }
    Ok(answer)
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
    diagnoses: Value,
    coverage: Value,
    finding: Value,
    results: Value,
    chart: Value,
    source: Option<String>,
    reason: String,
    calls: Vec<Call>,
    conclusion: Option<String>,
    metrics: Value,
    note: Value,
}
