//! Only validated fields from built-in collectors may bypass raw-text review.
use super::evidence::ResourceRef;
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{cmp::Reverse, collections::BTreeSet, net::IpAddr, sync::LazyLock};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Metric {
    metric_id: String,
    object_id: String,
    label: String,
    value: Value,
    unit: String,
}

#[derive(Default)]
pub(super) struct Samples<'a> {
    pub focus: &'a [ResourceRef],
    pub points: Vec<Metric>,
    pub subjects: Vec<String>,
    pub document: Option<String>,
}

impl Samples<'_> {
    fn add(
        &mut self,
        metric: &str,
        object: &str,
        label: &str,
        value: impl Into<Value>,
        unit: &str,
    ) {
        self.points.push(Metric {
            metric_id: metric.into(),
            object_id: object.into(),
            label: label.into(),
            value: value.into(),
            unit: unit.into(),
        });
    }

    // Only projected rows go into the searchable document. Keep every point for comparison.
    fn preview<T, K: Ord>(
        &mut self,
        mut header: String,
        rows: &mut Vec<T>,
        rank: impl Fn(&T, &[ResourceRef]) -> K,
        render: impl Fn(&T) -> String,
    ) -> String {
        const LIMIT: usize = 20;
        rows.sort_by_cached_key(|row| rank(row, self.focus));
        let lines = rows.iter().map(render).collect::<Vec<_>>();
        if lines.len() > LIMIT {
            self.document = Some(format!("{header}\n{}", lines.join("\n")));
            header.push_str(&format!("，仅展示前 {LIMIT} 行，共 {} 行", lines.len()));
            rows.truncate(LIMIT);
        }
        for line in &lines[..rows.len()] {
            header.push('\n');
            header.push_str(line);
        }
        header
    }
}

macro_rules! re {
    ($pattern:literal) => {{
        static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new($pattern).unwrap());
        &*RE
    }};
}

fn size(value: &str) -> Option<f64> {
    let m = re!(r"^([0-9]{1,7}(?:\.[0-9]{1,3})?)(?:B|([KMGTPE])i?B?)?$").captures(value)?;
    let exp = m
        .get(2)
        .and_then(|u| "KMGTPE".find(u.as_str()))
        .map_or(0, |n| n + 1);
    Some(m[1].parse::<f64>().ok()? * 1024f64.powi(exp as i32))
}

fn safe_name(name: &str, limit: usize) -> &str {
    if name.len() <= limit
        && re!(r"^[a-zA-Z0-9_.-]+$").is_match(name)
        && !re!(r"^[0-9]+(?:\.[0-9]+){3}$").is_match(name)
    {
        name
    } else {
        "名称已隐藏"
    }
}

fn ports(value: &str) -> Option<String> {
    if value.is_empty() {
        return Some("未见发布端口".into());
    }
    let mut mapped = Vec::new();
    let mut exposed = Vec::new();
    for item in value.split(',') {
        let m = re!(r"^(?:([0-9a-fA-F:.\[\]]+):([0-9]{1,5}(?:-[0-9]{1,5})?)->)?([0-9]{1,5}(?:-[0-9]{1,5})?)/(tcp|udp|sctp)$")
            .captures(item.trim())?;
        for range in [m.get(2), m.get(3)].into_iter().flatten() {
            let mut last = 1;
            for port in range.as_str().split('-') {
                let port = port.parse::<u16>().ok()?;
                if port < last {
                    return None;
                }
                last = port;
            }
        }
        let target = format!("{}/{}", &m[3], &m[4]);
        if let Some(addr) = m.get(1) {
            let host = addr.as_str();
            let ip = if host.starts_with('[') {
                host.strip_prefix('[')?.strip_suffix(']')?
            } else {
                host
            };
            let ip = ip.parse::<IpAddr>().ok()?;
            let scope = if ip.is_unspecified() {
                "宿主机"
            } else if ip.is_loopback() {
                "宿主机回环"
            } else {
                "宿主机指定地址"
            };
            let entry = format!("{scope}:{}→{target}", &m[2]);
            if !mapped.contains(&entry) {
                mapped.push(entry);
            }
        } else if !exposed.contains(&target) {
            exposed.push(target);
        }
    }
    if !exposed.is_empty() {
        mapped.push(format!("仅声明未发布：{}", exposed.join("、")));
    }
    Some(mapped.join("；"))
}

fn containers(output: &str, stats: bool, samples: &mut Samples) -> Option<String> {
    let mut rows = Vec::new();
    for line in output.lines() {
        if stats {
            let m = re!(r"^([a-zA-Z0-9][a-zA-Z0-9_.-]*)\s+([0-9]{1,7}(?:\.[0-9]{1,2})?%)\s+(\S+)\s+/\s+(\S+)$").captures(line)?;
            let used = size(&m[3])?;
            size(&m[4])?;
            let name = safe_name(&m[1], 96);
            let cpu = m[2].strip_suffix('%')?.parse::<f64>().ok()?;
            if name == &m[1] {
                samples.add("container.cpu", name, &format!("{name} CPU"), cpu, "%");
                samples.add("container.memory", name, &format!("{name} 内存"), used, "B");
            }
            rows.push((
                cpu.to_bits(),
                format!("{name}：CPU {}，内存 {} / {}", &m[2], &m[3], &m[4]),
            ));
        } else {
            let m = re!(r"^([a-zA-Z0-9][a-zA-Z0-9_.-]*) (created|restarting|running|removing|paused|exited|dead)(?: (.+))?$").captures(line.trim_end())?;
            let access = ports(m.get(3).map_or("", |s| s.as_str()))?;
            let name = safe_name(&m[1], 96);
            if name == &m[1] {
                samples.add("container.state", name, name, &m[2], "");
            }
            let suffix = if &m[2] == "running" {
                format!("；{access}")
            } else {
                String::new()
            };
            rows.push((
                u64::from(&m[2] != "running"),
                format!("{name}：{}{suffix}", &m[2]),
            ));
        }
    }
    let header = if stats {
        "Docker 容器资源快照（内存为用量 / 上限）".into()
    } else {
        format!("Docker 容器：{} 个", rows.len())
    };
    if rows.is_empty() {
        return Some(if stats {
            "未采到运行中 Docker 容器的资源数据".into()
        } else {
            header
        });
    }
    let note = if stats {
        ""
    } else {
        "（宿主机端口→容器端口，未验证外网可达性）"
    };
    Some(samples.preview(
        format!("{header}{note}"),
        &mut rows,
        |row, _| Reverse(row.0),
        |row| row.1.clone(),
    ))
}

fn load(line: &str, samples: &mut Samples) -> Option<String> {
    let m = re!(r"^load ([1-9][0-9]{0,5}) ([0-9]{1,7}\.[0-9]{2}) ([0-9]{1,7}\.[0-9]{2}) ([0-9]{1,7}\.[0-9]{2})$").captures(line)?;
    for (i, minutes) in [1, 5, 15].into_iter().enumerate() {
        samples.add(
            &format!("load.{minutes}m"),
            "host",
            &format!("{minutes} 分钟负载"),
            m[i + 2].parse::<f64>().ok()?,
            "",
        );
    }
    Some(format!(
        "逻辑 CPU 数：{}；系统负载（1、5、15 分钟）：{}、{}、{}",
        &m[1], &m[2], &m[3], &m[4]
    ))
}

fn cpu(
    output: &str,
    args: Option<&Value>,
    meters: &mut Vec<Value>,
    tables: &mut Vec<Value>,
    samples: &mut Samples,
) -> Option<String> {
    let mut lines = output.lines();
    let ticks = re!(r"^ticks ([0-9]{1,12}) ([0-9]{1,12}) ([0-9]{1,12}) ([0-9]{1,12})$")
        .captures(lines.next()?)?;
    let [busy, idle, wait, steal] = [1, 2, 3, 4].map(|i: usize| ticks[i].parse::<u64>().unwrap());
    let total = busy + idle + wait + steal;
    if total == 0 {
        return None;
    }
    let ratio = |n: u64| n as f64 * 100.0 / total as f64;
    let percent = |n: u64| (ratio(n) * 10.0).round() / 10.0;
    samples.add("cpu.busy", "host", "CPU 使用率", ratio(busy), "%");
    samples.add("cpu.wait", "host", "I/O 等待", ratio(wait), "%");
    samples.add("cpu.steal", "host", "虚拟化偷取", ratio(steal), "%");
    let mut summary = vec![
        load(lines.next()?, samples)?,
        format!(
            "整机 CPU（约 1 秒）：使用率 {}%，空闲 {}%，I/O 等待 {}%，虚拟化偷取 {}%",
            percent(busy),
            percent(idle),
            percent(wait),
            percent(steal)
        ),
    ];
    let mut ranks = [Vec::new(), Vec::new()];
    for line in lines {
        args?;
        let m = re!(r"^(cpu|memory) ([0-9]{1,12}) (-|[0-9]{1,3}\.[0-9]) (.+)$").captures(line)?;
        let n = m[2].parse::<u64>().ok()?;
        if n > total {
            return None;
        }
        let memory = match &m[3] {
            "-" => "—".to_owned(),
            value if value.parse::<f64>().ok()? <= 100.0 => format!("{value}%"),
            _ => return None,
        };
        let used = if n > busy {
            "采样不一致".into()
        } else {
            format!("{}%", percent(n))
        };
        ranks[usize::from(&m[1] == "memory")].push([safe_name(&m[4], 32).to_owned(), used, memory]);
    }
    if let Some(args) = args {
        summary.push("进程 CPU 为同期整机占比，仅统计两次采样均可见的进程。".into());
        for (index, rows) in ranks.into_iter().enumerate() {
            let primary = (args["sort"] == "memory") == (index == 1);
            let limit = if primary {
                args["limit"].as_u64().unwrap_or(10)
            } else {
                args["otherLimit"].as_u64().unwrap_or(0)
            };
            if limit > 20 || rows.len() as u64 > limit {
                return None;
            }
            if limit > 0 {
                let sort = if index == 0 { " CPU " } else { "内存" };
                let list = if rows.is_empty() {
                    "没有可用的排行样本".into()
                } else {
                    rows.iter()
                        .map(|[name, cpu, mem]| format!("{name}：CPU {cpu}，内存 {mem}"))
                        .collect::<Vec<_>>()
                        .join("\n")
                };
                summary.push(format!("进程排行（按{sort}占用降序）\n{list}"));
                if !rows.is_empty() {
                    tables.push(json!({
                        "title":format!("进程排行 · 按{}降序",sort.trim()),
                        "columns":["进程","整机 CPU","内存"],"rows":rows
                    }));
                }
            }
        }
    }
    meters.push(json!({"label":"CPU","percent":percent(busy)}));
    Some(summary.join("\n"))
}

pub(super) fn process_sample(
    name: &str,
    output: &str,
    tables: &mut Vec<Value>,
    container: bool,
    targets: &mut Vec<super::profiling::Target>,
    samples: &mut Samples,
) -> Option<(String, bool)> {
    let mut lines = output.trim().lines();
    let sample = re!(r"^sample ([1-9][0-9]{0,11}) (0|[1-9][0-9]{0,6})(?: ([1-9][0-9]{0,4}))?$")
        .captures(lines.next()?)?;
    let cores = match (container, sample.get(3)) {
        (true, Some(n)) => n.as_str().parse::<f64>().ok()?,
        (false, None) => 1.0,
        _ => return None,
    };
    let ticks = sample[1].parse::<u64>().ok()?;
    let page = sample[2].parse::<u64>().ok()?;
    if page != 0 && (!page.is_power_of_two() || page < 1024) {
        return None;
    }
    let count = lines
        .next_back()?
        .strip_prefix("matched ")?
        .parse::<u32>()
        .ok()?;
    let mut rows = std::collections::BTreeMap::new();
    for line in lines {
        let m = re!(r"^pid ([1-9][0-9]{0,6}) ([RSDTtZXIW]) ([0-9]{1,12}) ([0-9]{1,12}) ([0-9]{1,18}) ([a-zA-Z0-9_.?-]{1,15})$")
            .captures(line)?;
        let pid = m[1].parse::<u32>().ok()?;
        let used = m[3].parse::<u64>().ok()?;
        if used > ticks || rows.contains_key(&pid) || rows.len() >= 20 {
            return None;
        }
        let state = match &m[2] {
            "R" => "运行",
            "S" => "休眠",
            "D" => "不可中断",
            "Z" => "僵尸",
            "T" | "t" => "暂停",
            "I" => "空闲",
            "X" => "退出",
            _ => "其他",
        };
        let fraction = used as f64 / ticks as f64;
        let (process, cpu) = match container {
            true => (
                format!("{pid} {}", &m[6]),
                format!("{:.1}m", fraction * cores * 1000.0),
            ),
            false if &m[6] == name => (pid.to_string(), format!("{:.2}%", fraction * 100.0)),
            _ => return None,
        };
        let start = m[5].parse().ok()?;
        targets.push(super::profiling::Target {
            pid,
            start,
            name: m[6].to_owned(),
        });
        let pages = m[4].parse::<u64>().ok()?;
        if !container {
            let id = format!("{pid}:{start}");
            samples.add(
                "process.cpu",
                &id,
                &format!("PID {pid} CPU"),
                fraction * 100.0,
                "%",
            );
            samples.add("process.state", &id, &format!("PID {pid} 状态"), state, "");
            let (amount, unit) = if page == 0 {
                (pages, "页")
            } else {
                (pages.checked_mul(page / 1024)?, "KiB")
            };
            samples.add("process.rss", &id, &format!("PID {pid} RSS"), amount, unit);
        }
        let rss = if page == 0 {
            format!("{pages} 页")
        } else {
            format!("{} KiB", pages.checked_mul(page / 1024)?)
        };
        rows.insert(pid, [process, state.to_owned(), cpu, rss]);
    }
    if rows.len() != count.min(20) as usize {
        return None;
    }
    if count == 0 {
        if container {
            return None;
        }
        return Some((
            format!(
                "{name}：未取得两次均可见的同名进程样本，不能判断 CPU 和内存占用。请核对短名和运行范围。"
            ),
            true,
        ));
    }
    let mut text = if container {
        format!(
            "{name}：按 Pod UID 和容器 ID 匹配，约 1 秒内两次可见 {count} 个进程，CPU 为估算毫核，RSS 含共享页。"
        )
    } else {
        format!(
            "{name}：约 1 秒内两次均可见 {count} 个同名进程，CPU 为整机占比，RSS 含共享页；不代表服务内部或容器指标。"
        )
    };
    if count > 20 {
        text.push_str("仅展示 20 个，不能推算总占用。");
    }
    for [pid, state, cpu, rss] in rows.values() {
        text.push_str(&format!("\nPID {pid} {state} CPU {cpu} RSS {rss}"));
    }
    tables.push(json!({
        "title":format!("{name} · 进程采样 {}/{count}",rows.len()),
        "columns":if container {["PID / 进程","状态","CPU","RSS"]} else {["PID","状态","整机 CPU","RSS"]},"rows":rows.into_values().collect::<Vec<_>>()
    }));
    Some((text, count > 20))
}

fn disk(
    output: &str,
    inode: bool,
    tables: &mut Vec<Value>,
    samples: &mut Samples,
) -> Option<String> {
    let mut lines = output.lines();
    let header = if inode {
        "Filesystem Inodes IUsed IFree IUse% Mounted on"
    } else {
        "Filesystem Size Used Avail Use% Mounted on"
    };
    if !lines
        .next()?
        .split_whitespace()
        .eq(header.split_whitespace())
    {
        return None;
    }
    let metric = if inode { "inode" } else { "磁盘空间" };
    let mut rows = Vec::new();
    let mut omitted = 0;
    for line in lines {
        let mut fields = line.split_whitespace();
        let (source, total, used, free, percent, mount) = (
            fields.next()?,
            fields.next()?,
            fields.next()?,
            fields.next()?,
            fields.next()?,
            fields.next()?,
        );
        if !mount.starts_with('/') {
            return None;
        }
        if fields.next().is_some()
            || !re!(r"^/[\p{L}\p{N}_.@+/-]{0,127}$").is_match(mount)
            || (mount != "/"
                && re!(r"^(overlay|devtmpfs|squashfs|/dev/loop[0-9]+)$").is_match(source))
            || percent == "-"
        {
            omitted += 1;
            continue;
        }
        for amount in [total, used, free] {
            if inode {
                amount.parse::<u64>().ok()?;
            } else {
                size(amount)?;
            }
        }
        let usage = percent.strip_suffix('%')?.parse::<u8>().ok()?;
        if usage > 100 {
            return None;
        }
        // Keep the device identity local, without exposing source names or network paths.
        let id = format!("{mount}:{:x}", Sha256::digest(source.as_bytes()));
        samples.add(
            if inode { "fs.inode" } else { "fs.space" },
            &id,
            &format!("{mount} {metric}"),
            usage,
            "%",
        );
        rows.push((usage, [mount, total, free, percent]));
    }
    if rows.is_empty() {
        return None;
    }
    let mut header = format!("{metric}（挂载点 总量 可用 使用率）");
    if omitted > 0 {
        header.push_str(&format!("，已过滤 {omitted} 行，未列出的挂载点状态未知"));
    }
    let text = samples.preview(
        header,
        &mut rows,
        |(usage, row), focus| {
            let mount = row[0];
            let matched = focus.iter().any(|target| {
                target.kind == "path"
                    && (mount == "/"
                        || target.subject == mount
                        || target
                            .subject
                            .strip_prefix(mount)
                            .is_some_and(|tail| tail.starts_with('/')))
            });
            (
                Reverse(if matched { mount.len() } else { 0 }),
                Reverse(*usage),
                mount != "/",
            )
        },
        |(_, row)| row.join(" "),
    );
    let rows: Vec<_> = rows.into_iter().map(|(_, row)| row).collect();
    samples
        .subjects
        .extend(rows.iter().map(|row| row[0].to_owned()));
    tables.push(json!({"title":metric,"columns":["挂载点","总量","可用","使用率"],"rows":rows}));
    Some(text)
}

#[test]
fn disk_samples_keep_their_mount_and_metric() {
    let mut tables = vec![];
    let output = "Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/a 100 12 88 12% /\n/dev/b 100 100 0 100% /data\n/dev/c 50 25 25 50% /var";
    let mut samples = Samples::default();
    let text = disk(output, true, &mut tables, &mut samples).unwrap();
    assert!(text.contains("/data 100 0 100%"));
    assert!(text.contains("/ 100 88 12%"));
    assert_eq!(tables[0]["rows"][0][0], "/data");
    let mut many = output.replace("/dev/b 100 100 0 100%", "/dev/b 100 1 99 1%");
    for n in 0..20 {
        many.push_str(&format!("\n/dev/x{n} 100 90 10 90% /disk{n}"));
    }
    let mut next = Samples::default();
    let text = disk(&many, true, &mut tables, &mut next).unwrap();
    assert!(!text.contains("/data"));
    let target = |path: &str| {
        ResourceRef::from_step(&json!({
            "subjectKind":"path","name":"get_path_metadata","arguments":{"path":path}
        }))
        .unwrap()
    };
    let mut focused = Samples {
        focus: &[target("/data/job")],
        ..Default::default()
    };
    let text = disk(&many, true, &mut tables, &mut focused).unwrap();
    assert!(text.contains("/data 100 99 1%"));
    let mut focused = Samples {
        focus: &[target("/data2/job")],
        ..Default::default()
    };
    let text = disk(&many, true, &mut tables, &mut focused).unwrap();
    assert!(!text.contains("/data "));
    assert_eq!(focused.subjects[0], "/");
    let document = focused.document.unwrap();
    assert!(document.contains("/data 100 99 1%"));
    assert!(!document.contains("/dev/"));
    assert_eq!(next.points.len(), 23);
    assert_eq!(samples.points[1].object_id, next.points[1].object_id);
    assert_eq!(next.points[1].value, 1);
    let mut replaced = Samples::default();
    disk(
        &output.replace("/dev/b", "/dev/d"),
        true,
        &mut tables,
        &mut replaced,
    )
    .unwrap();
    assert_ne!(samples.points[1].object_id, replaced.points[1].object_id);
    assert!(disk(output, false, &mut tables, &mut samples).is_none());
    assert!(disk("permission denied", false, &mut tables, &mut samples).is_none());
}

fn failed_services(output: &str, samples: &mut Samples) -> Option<String> {
    let mut lines = output.lines();
    if !lines
        .next()?
        .split_whitespace()
        .eq(["UNIT", "LOAD", "ACTIVE", "SUB", "DESCRIPTION"])
    {
        return None;
    }
    let n = re!(r"^([0-9]+) loaded units? listed\.$").captures(lines.next_back()?.trim())?[1]
        .parse::<usize>()
        .ok()?;
    let mut names = Vec::new();
    for line in lines.map(str::trim) {
        if line.is_empty()
            || re!(r"^(Legend:\s+)?(UNIT|LOAD|ACTIVE|SUB|DESCRIPTION)\s+=").is_match(line)
        {
            continue;
        }
        let row = re!(r"^(?:[●×]\s*)?(\S+\.service)\s+\S+\s+failed\s+\S+").captures(line)?;
        names.push(safe_name(row.get(1)?.as_str(), 104));
    }
    if names.len() != n {
        return None;
    }
    samples.add("service.failed", "host", "失败服务", n, "个");
    Some(samples.preview(
        format!("当前处于失败状态的服务：{n} 个"),
        &mut names,
        |name, focus| {
            !focus.iter().any(|r| {
                r.kind == "service"
                    && (r.subject == *name
                        || name.strip_suffix(".service") == Some(r.subject.as_str()))
            })
        },
        |name| name.to_string(),
    ))
}

fn login(output: &str, service: &str, tables: &mut Vec<Value>) -> Option<String> {
    let unit = service.strip_suffix(".service").unwrap_or(service);
    if !matches!(unit, "ssh" | "sshd" | "systemd-logind") {
        return None;
    }
    let mut rows = 0;
    let (mut accepted, mut failed, mut invalid, mut sessions) = (0, 0, 0, 0);
    for line in output
        .lines()
        .filter(|s| !s.is_empty() && !s.starts_with("-- "))
    {
        if re!(r"(?i)permission denied|insufficient permissions|^Hint:").is_match(line) {
            rows = 0;
            break;
        }
        rows += 1;
        let Some(m) =
            re!(r"(?:^|\s)(?:sshd(?:-session|-auth)?|systemd-logind)(?:\[[0-9]+\])?:\s+(.+)$")
                .captures(line)
        else {
            continue;
        };
        let msg = &m[1];
        if re!(r"^Accepted \S+ for ").is_match(msg) {
            accepted += 1;
        } else if re!(r"^Failed \S+ for |^pam_unix\(sshd:auth\): authentication failure")
            .is_match(msg)
        {
            failed += 1;
        } else if msg.starts_with("Invalid user ") {
            invalid += 1;
        } else if msg.starts_with("New session ") {
            sessions += 1;
        }
    }
    if rows == 0 {
        return Some(format!("{unit}：没有可用的登录日志样本，不能排除异常"));
    }
    let counts = if unit == "systemd-logind" {
        vec![("新建会话", sessions)]
    } else {
        vec![
            ("认证成功", accepted),
            ("认证失败", failed),
            ("无效用户", invalid),
        ]
    };
    tables.push(json!({
        "title": format!("{unit} · 最近可见 {rows} 行"),
        "columns":["登录事件","匹配行数"],
        "rows": counts.iter().map(|(name,n)| [name.to_string(),n.to_string()]).collect::<Vec<_>>()
    }));
    let counts = counts
        .iter()
        .map(|(name, n)| format!("{name} {n} 行"))
        .collect::<Vec<_>>()
        .join("，");
    Some(format!(
        "{unit} 最近可见日志 {rows} 行：{counts}。仅统计匹配行，可能重复。未采集起止时间，不能推断覆盖时长、合计次数或据此排除异常。"
    ))
}

// GNU du -0 keeps embedded tabs and newlines in names out of the record framing.
pub(super) fn directories(
    path: &str,
    output: &str,
    partial: bool,
) -> Option<(String, Option<String>)> {
    let prefix = format!("{}/", path.trim_end_matches('/'));
    let mut rows = Vec::new();
    let mut total = None;
    for line in output.strip_suffix('\0')?.split('\0') {
        let (size, name) = line.split_once('\t')?;
        let size = size.parse::<u64>().ok()?;
        if name == path {
            if total.replace(size).is_some() {
                return None;
            }
            continue;
        }
        let leaf = name.strip_prefix(&prefix)?;
        if leaf.is_empty() || leaf.contains('/') {
            return None;
        }
        let label = match name {
            "/usr"
            | "/var"
            | "/home"
            | "/root"
            | "/etc"
            | "/boot"
            | "/tmp"
            | "/srv"
            | "/opt"
            | "/mnt"
            | "/media"
            | "/run"
            | "/snap"
            | "/lost+found"
            | "/var/log"
            | "/var/cache"
            | "/var/lib"
            | "/var/tmp"
            | "/var/spool"
            | "/var/lib/docker"
            | "/var/lib/containerd"
            | "/var/lib/mysql"
            | "/var/lib/kubelet"
            | "/var/log/journal"
            | "/usr/local"
            | "/usr/lib"
            | "/usr/lib64"
            | "/usr/share"
            | "/usr/bin"
            | "/usr/src" => name,
            _ => "目录名已隐藏",
        };
        rows.push((size, label, name));
    }
    if (!partial && total.is_none()) || (partial && rows.is_empty()) {
        return None;
    }
    rows.sort_unstable_by_key(|row| std::cmp::Reverse(row.0));
    let mut text = format!(
        "{path} 同文件系统一级子目录占用（KiB，前 {} 项）",
        rows.len().min(10)
    );
    let mut local = Vec::new();
    for (index, (size, label, name)) in rows.into_iter().take(10).enumerate() {
        if label != name && name.len() <= 300 {
            local.push(format!(
                "{}. {}：{size} KiB",
                index + 1,
                name.escape_debug()
            ));
        }
        text.push_str(&format!("\n{label}：{size}"));
    }
    let local = (!local.is_empty()).then(|| {
        format!(
            "{path} · {}\n{}",
            if partial { "部分结果" } else { "隐藏项" },
            local.join("\n")
        )
    });
    Some((text, local))
}

fn capacity(kib: u64) -> String {
    match kib {
        0 => "0 B".into(),
        1..1024 => format!("{kib} KiB"),
        1024..1048576 => format!("{:.1} MiB", kib as f64 / 1024.0),
        _ => format!("{:.2} GiB", kib as f64 / 1048576.0),
    }
}

pub(super) fn memory(total: u64, available: u64, meters: &mut Vec<Value>) -> Option<String> {
    let used = total.checked_sub(available)?;
    if total == 0 {
        return None;
    }
    let percent = (1000.0 * used as f64 / total as f64).round() / 10.0;
    meters.retain(|m| m["label"] != "内存");
    meters.push(json!({"label":"内存","percent":percent}));
    Some(format!(
        "内存使用率 {percent}%（总量减可用量），总量 {}，已用 {}，可用 {}",
        capacity(total),
        capacity(used),
        capacity(available)
    ))
}

pub(super) fn summary(
    step: &Value,
    output: &str,
    meters: &mut Vec<Value>,
    tables: &mut Vec<Value>,
    samples: &mut Samples,
) -> Option<String> {
    if step["kind"] != "builtin" {
        return None;
    }
    let output = output.trim();
    let args = &step["arguments"];
    match step["name"].as_str()? {
        "get_cpu_usage" => cpu(output, None, meters, tables, samples),
        "get_processes" => cpu(output, Some(args), meters, tables, samples),
        "get_load" => load(output, samples),
        "get_disk_usage" => disk(output, args["metric"] == "inode", tables, samples),
        "get_containers" => containers(output, false, samples),
        "get_container_stats" => containers(output, true, samples),
        "get_failed_services" => failed_services(output, samples),
        "read_logs" => login(output, args["service"].as_str()?, tables),
        "get_system_info" => {
            let m = re!(r"^Linux ([0-9]{1,4}\.[0-9]{1,4}(?:\.[0-9]{1,4})?)\S* (x86_64|aarch64|armv[0-9]+l|i[3-6]86|riscv64|ppc64le|s390x)$").captures(output)?;
            Some(format!("Linux 内核版本 {}，架构 {}", &m[1], &m[2]))
        }
        "get_service_status" => {
            let mut fields = std::collections::HashMap::new();
            for line in output.lines() {
                let m = re!(r"^(LoadState|ActiveState|SubState|NRestarts|Result)=([a-z-]{1,40}|[0-9]{1,10})$").captures(line)?;
                if (&m[1] == "NRestarts") != m[2].as_bytes()[0].is_ascii_digit() {
                    return None;
                }
                if fields
                    .insert(m.get(1)?.as_str(), m.get(2)?.as_str())
                    .is_some()
                {
                    return None;
                }
            }
            let mut summary = format!(
                "systemd 服务 {}：加载状态 {}，活动状态 {}，子状态 {}",
                safe_name(args["service"].as_str()?, 128),
                fields.get("LoadState")?,
                fields.get("ActiveState")?,
                fields.get("SubState")?
            );
            let service = safe_name(args["service"].as_str()?, 128);
            for (field, label) in [
                ("LoadState", "加载状态"),
                ("ActiveState", "活动状态"),
                ("SubState", "子状态"),
                ("Result", "执行结果"),
            ] {
                if let Some(value) = fields.get(field) {
                    samples.add(field, service, label, *value, "");
                }
            }
            if let Some(n) = fields.get("NRestarts") {
                samples.add(
                    "NRestarts",
                    service,
                    "自动重启",
                    n.parse::<u64>().ok()?,
                    "次",
                );
                summary.push_str(&format!("，systemd 自动重启计数 {n}（非历史累计）"));
            }
            if let Some(result) = fields.get("Result") {
                summary.push_str(&format!("，Result={result}"));
            }
            Some(summary)
        }
        "get_listening_ports" => {
            let mut lines = output.lines();
            if !re!(r"^Netid\s+State\s+Recv-Q\s+Send-Q\s+Local Address:Port")
                .is_match(lines.next()?)
            {
                return None;
            }
            let mut ports = [BTreeSet::new(), BTreeSet::new()];
            for line in lines {
                let mut fields = line.split_whitespace();
                let index = match (fields.next()?, fields.next()?) {
                    ("tcp", "LISTEN") => 0,
                    ("udp", "UNCONN") => 1,
                    _ => return None,
                };
                ports[index].insert(fields.nth(2)?.rsplit_once(':')?.1.parse::<u16>().ok()?);
            }
            for (protocol, set) in ["TCP", "UDP"].into_iter().zip(&ports) {
                samples.add(
                    "ports.count",
                    protocol,
                    &format!("{protocol} 监听端口"),
                    set.len(),
                    "个",
                );
            }
            let [tcp, udp] = ports.map(|set| {
                format!(
                    "{} 个（{}）",
                    set.len(),
                    set.iter()
                        .map(u16::to_string)
                        .collect::<Vec<_>>()
                        .join("、")
                )
            });
            Some(format!(
                "监听端口：TCP {tcp}，UDP {udp}；不含监听地址，不能判断外网可达性。"
            ))
        }
        "get_memory_usage" => {
            let fields = |label: &str| {
                output
                    .lines()
                    .find_map(|s| s.strip_prefix(label))
                    .map(|s| s.split_whitespace().collect::<Vec<_>>())
            };
            let mem = fields("Mem:")?;
            let swap = fields("Swap:")?;
            if mem.len() != 6 || swap.len() != 3 {
                return None;
            }
            let swap_total = swap[0].parse::<u64>().ok()?;
            let swap_used = swap[1].parse::<u64>().ok()?;
            if swap_used > swap_total {
                return None;
            }
            let total = mem[0].parse().ok()?;
            let available = mem[5].parse().ok()?;
            let usage = memory(total, available, meters)?;
            samples.add("memory.used", "host", "已用内存", total - available, "KiB");
            samples.add(
                "memory.percent",
                "host",
                "内存使用率",
                (total - available) as f64 * 100.0 / total as f64,
                "%",
            );
            samples.add("swap.used", "host", "已用 Swap", swap_used, "KiB");
            Some(format!(
                "{usage}；Swap 总量 {}，已用 {}",
                capacity(swap_total),
                capacity(swap_used)
            ))
        }
        _ => None,
    }
}
