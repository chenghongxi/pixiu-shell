use super::policy::{Disclosure, Execution, Permission};
use super::{builtin::ssh, policy, service::Output, tools};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) struct Target {
    pub pid: u32,
    pub start: u64,
    pub name: String,
}

#[derive(Default)]
pub(super) struct Targets {
    targets: BTreeMap<u32, Target>,
    modes: BTreeMap<u32, Vec<&'static str>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    pid: u32,
    mode: String,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Detail {
    Threads,
    Native,
    Application,
}

type Mode = (&'static str, &'static str, Permission, Detail);
const MODES: &[Mode] = &[
    (
        "threads",
        "线程 CPU 增量、等待点与可用剖析器",
        Permission::READ,
        Detail::Threads,
    ),
    (
        "cpu",
        "perf 采样 2 秒，解析热点调用栈、符号和可用行号",
        Permission::READ,
        Detail::Native,
    ),
    (
        "jvm",
        "附加 JVM 读取线程栈，可能短暂停顿，回传栈帧摘要",
        Permission::new(Execution::Confirm, Disclosure::Summary),
        Detail::Application,
    ),
    (
        "python",
        "读取 Python 运行栈，回传栈帧摘要",
        Permission::READ,
        Detail::Application,
    ),
    (
        "entry",
        "读取直接入口脚本前 8 KiB，回传脱敏正文",
        Permission::REVIEW,
        Detail::Application,
    ),
];

pub(super) struct Threads {
    summary: String,
    modes: Vec<&'static str>,
    idle: bool,
}

fn threads(output: &str) -> Option<Threads> {
    let mut lines = output.lines();
    let header = lines.next()?.split_whitespace().collect::<Vec<_>>();
    let ["threads", elapsed, hz, stable, scanned, active] = header[..] else {
        return None;
    };
    let seconds = elapsed.parse::<f64>().ok()?;
    let hz = hz.parse::<u32>().ok()?;
    let stable = stable.parse::<usize>().ok()?;
    let scanned = scanned.parse::<usize>().ok()?;
    if !(0.01..=60.0).contains(&seconds)
        || !(1..=512).contains(&stable)
        || !(stable..=513).contains(&scanned)
    {
        return None;
    }
    let cpu = |ticks: u64| {
        if hz == 0 {
            ticks.to_string()
        } else {
            format!("{:.1}", ticks as f64 * 1000.0 / f64::from(hz) / seconds)
        }
    };
    let unit = if hz == 0 { "ticks，未换算" } else { "mCPU" };
    let mut summary = format!(
        "窗口 {seconds:.2}s，稳定线程 {stable}/{}（最多 512）\nTID 状态 用户态({unit}) 内核态({unit}) 等待点",
        scanned.min(512)
    );
    for _ in 0..stable.min(8) {
        let row = lines.next()?.split_whitespace().collect::<Vec<_>>();
        let [tid, state, user, system, wait] = row[..] else {
            return None;
        };
        if !matches!(state, "R" | "S" | "D" | "T" | "t" | "X" | "Z" | "I" | "W")
            || wait.len() > 64
            || !wait
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        {
            return None;
        }
        let tid = tid.parse::<u32>().ok()?;
        let user = cpu(user.parse().ok()?);
        let system = cpu(system.parse().ok()?);
        summary.push_str(&format!("\n{tid} {state} {user} {system} {wait}"));
    }
    let discovered = lines
        .next()
        .and_then(|s| s.strip_prefix("modes "))
        .unwrap_or_default();
    let modes = MODES
        .iter()
        .filter(|mode| mode.3 != Detail::Threads)
        .filter_map(|&(m, ..)| discovered.split_whitespace().any(|v| v == m).then_some(m))
        .collect();
    if scanned > 512 {
        summary.push_str("\n线程数超过上限，不能代表全部线程。");
    }
    let idle = active == "0" && scanned == stable;
    if idle {
        summary.push_str(
            "\n稳定样本无可测 CPU 增量，结束时均为睡眠或空闲，不能据此判断死锁或排除间歇尖峰。",
        );
    }
    Some(Threads {
        summary: policy::redact(&summary),
        modes,
        idle,
    })
}

impl Targets {
    pub fn permission(&self, step: &Value) -> Option<Permission> {
        let args = &step["arguments"];
        let pid = u32::try_from(args["pid"].as_u64()?).ok()?;
        let target = self.targets.get(&pid)?;
        if step["startTicks"] != target.start || step["processName"] != target.name {
            return None;
        }
        self.mode(pid, args["mode"].as_str()?).map(|m| m.2)
    }

    fn mode(&self, pid: u32, mode: &str) -> Option<&'static Mode> {
        if mode != "threads" && !self.modes.get(&pid)?.contains(&mode) {
            return None;
        }
        MODES.iter().find(|m| m.0 == mode)
    }

    pub fn bind(&mut self, step: &mut Value, targets: Vec<Target>) {
        if targets.is_empty() {
            return;
        }
        step["targets"] = json!(
            targets
                .iter()
                .map(|t| [t.pid as u64, t.start])
                .collect::<Vec<_>>()
        );
        for t in targets {
            if self
                .targets
                .get(&t.pid)
                .is_some_and(|old| old.start != t.start || old.name != t.name)
            {
                self.modes.remove(&t.pid);
            }
            self.targets.insert(t.pid, t);
        }
    }

    pub fn observe(&mut self, step: &mut Value, sample: Threads) -> String {
        let pid = step["arguments"]["pid"].as_u64().unwrap() as u32;
        let Threads {
            summary,
            modes,
            idle,
        } = sample;
        let mut text = format!("PID {pid} · 线程采样\n{summary}");
        if modes.is_empty() {
            text.push_str("\n未发现可用的增强剖析方式。可关联同一实例的日志、配置或指标，不能据此推断具体函数。");
        } else {
            if !idle {
                step["followUps"] = json!(modes);
            }
            text.push_str(&format!(
                "\n候选方式：{}。按证据缺口选择，不必逐个尝试。",
                modes.join(", ")
            ));
        }
        self.modes.insert(pid, modes);
        text
    }

    pub fn definition(&self) -> Option<Value> {
        if self.targets.is_empty() {
            return None;
        }
        let available = MODES
            .iter()
            .filter(|(m, ..)| *m == "threads" || self.modes.values().any(|v| v.contains(m)))
            .collect::<Vec<_>>();
        let modes = available
            .iter()
            .map(|(k, v, ..)| format!("{k}: {v}"))
            .collect::<Vec<_>>()
            .join("；");
        Some(json!({"type":"function","function":{
            "name":"profile_process","description":format!("深入剖析本轮 SSH 进程，先用 threads 再按可用性选择。{modes}。JVM 附加和读取入口脚本需在执行前确认。"),
            "parameters":{"type":"object","additionalProperties":false,"required":["pid","mode"],"properties":{
                "pid":{"type":"integer","enum":self.targets.keys().collect::<Vec<_>>()},
                "mode":{"type":"string","enum":available.iter().map(|m|m.0).collect::<Vec<_>>()}
            }}
        }}))
    }

    pub fn resolve(&self, args: &Value) -> Result<Value> {
        let req: Request = serde_json::from_value(args.clone())?;
        let target = self
            .targets
            .get(&req.pid)
            .context("只能剖析本轮采样中的 PID")?;
        let (_, title, _, detail) = self
            .mode(req.pid, &req.mode)
            .context("请先查看该 PID 的 threads 采样并选择已发现的候选方式")?;
        let label = format!("{} · PID {} · {title}", target.name, target.pid);
        let follow_ups = MODES
            .iter()
            .filter(|m| {
                *detail != Detail::Threads && m.3 > *detail && self.mode(req.pid, m.0).is_some()
            })
            .map(|m| m.0)
            .collect::<Vec<_>>();
        Ok(
            json!({"kind":"builtin","name":"profile_process","arguments":args,
            "instance":[target.pid,target.start],"capability":req.mode,"followUps":follow_ups,
            "behaviorEvidence":*detail != Detail::Threads,
            "indirect":*detail == Detail::Native && !follow_ups.is_empty(),
            "startTicks":target.start,"processName":target.name,"label":label,"command":label}),
        )
    }
}

fn thread_command(sample: &str, probe: &str) -> String {
    // An optional profiler probe must not discard an already valid /proc sample.
    format!(
        "LC_ALL=C {sample} || exit $?\nif command -v python3 >/dev/null && command -v timeout >/dev/null; then {probe} || :; fi"
    )
}

pub(super) fn query(
    session: &ssh2::Session,
    step: &Value,
    trace: &ssh::Trace<'_>,
) -> Result<Output> {
    let req: Request = serde_json::from_value(step["arguments"].clone())?;
    let start = step["startTicks"]
        .as_u64()
        .context("missing process identity")?;
    let name = step["processName"]
        .as_str()
        .context("missing process name")?;
    let script = shell_words::quote(include_str!("profile.py"));
    let pid = req.pid;
    let name_arg = shell_words::quote(name);
    let run = |body: &str, mode: &str, seconds: u8| {
        format!(
            "LC_ALL=C timeout -k 1 {seconds} python3 -I -S -c {body} {pid} {start} {name_arg} {mode}"
        )
    };
    let (command, display) = if req.mode == "threads" {
        let sample = tools::cpu_script(&format!(
            "-v threadPid={pid} -v born={start} -v target={name_arg}"
        ));
        let display = format!(
            "读取 /proc/{pid}/task/*/{{stat,wchan}}\n{}\n按需探测增强剖析器（python3、timeout 可用时）",
            tools::cpu_preview(&sample)
        );
        let probe = run(&script, "discover", 2);
        let command = thread_command(&sample, &probe);
        (command, display)
    } else {
        let method = match req.mode.as_str() {
            "cpu" => format!("perf record --call-graph fp … -p {pid} … -- sleep 2 | perf script …"),
            "jvm" => format!("JVM PID {pid} · jcmd Thread.print 或 jstack（含运行时自带诊断模块）"),
            "python" => "py-spy 或 Python RemoteUnwinder".to_owned(),
            "entry" => format!("读取 /proc/{pid}/cmdline 指向的入口脚本"),
            _ => anyhow::bail!("未知剖析方式"),
        };
        (
            run(&script, &req.mode, 9),
            format!("{method}\n{}", run("'…'", &req.mode, 9)),
        )
    };
    let Some((code, bytes)) = ssh::execute(session, &command, || trace(&display))? else {
        return Ok(Output::Failed("剖析响应超限，未使用结果。".into()));
    };
    if code != 0 {
        return Ok(match code {
            3 => Output::Blocked("进程已退出、不可见或实例发生变化，采样已丢弃。".into()),
            _ if req.mode == "threads" => Output::Unavailable(
                "无法读取稳定线程样本，请核对 /proc 访问权限、awk 和 sleep。".into(),
            ),
            4 => Output::Failed(
                "没有可解析的采样，可能在等待、缺少权限、符号或运行时不兼容。".into(),
            ),
            127 => Output::Unavailable("SSH 主机需要 python3 和 timeout。".into()),
            _ => Output::Failed("剖析超时或工具不可用，不能判定代码行为。".into()),
        });
    }
    ensure!(
        !bytes.is_empty() && bytes.len() <= 16384,
        "invalid runtime profile"
    );
    let text = std::str::from_utf8(&bytes)?;
    if req.mode == "threads" {
        return Ok(threads(text)
            .map(Output::Threads)
            .unwrap_or_else(|| Output::Failed("线程采样未通过校验，未回传原始内容。".into())));
    }
    if req.mode == "entry" {
        return Ok(Output::Data(text.to_owned()));
    }
    let text = policy::redact(text);
    Ok(Output::Summary {
        text: format!("PID {} {} · {}\n{text}", req.pid, name, req.mode),
        partial: false,
        local: None,
    })
}
