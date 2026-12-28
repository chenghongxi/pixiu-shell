//! Workload hints for planning, never a substitute for a targeted health check.
use super::policy;
use serde_json::Value;
use std::collections::BTreeMap;

const MAX_GROUPS: usize = 48;

pub(super) fn valid_prefix(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 48
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        && policy::redact(s) == s
}

// Only the registry supplies the command and projection. Require the producer's
// success marker: an empty pipe after a failed ps/systemctl is not an empty host.
fn query(args: &Value, command: &str, projection: &str) -> String {
    let prefix = args["prefix"].as_str().unwrap_or_default();
    format!(
        "sh -c '{command} && echo PIXIU_END' | awk -v prefix='{prefix}' '\n\
         $0 == \"PIXIU_END\" {{ ok=1; next }}\n\
         {projection}\n\
         END {{ if (!ok) exit 1; print \"PIXIU_END\" }}'"
    )
}

pub(super) fn services(args: &Value) -> String {
    query(
        args,
        "systemctl list-units --type=service --state=running,failed,activating,reloading --no-pager --no-legend --plain --full",
        r#"$1 !~ /\.service$/ || NF<4 { exit 1 }
        prefix=="" || index($1,prefix)==1 { print $1,$3,$4 }"#,
    )
}

pub(super) fn processes(args: &Value) -> String {
    query(
        args,
        "ps -e -o state=,rss=,comm=",
        r#"$2 !~ /^[0-9]+$/ || NF<3 { exit 1 }
        (prefix=="" || index($3,prefix)==1) && ($2>0 || $1=="Z" || $1=="D") {
            if (NF!=3 && !(NF==4 && $4=="<defunct>")) { print "hidden"; next }
            print $3,$1,$2
        }"#,
    )
}

fn public_name(name: &str) -> bool {
    valid_prefix(name) && name.parse::<std::net::Ipv4Addr>().is_err()
}

#[derive(Default)]
struct Group {
    count: usize,
    blocked: usize,
    zombies: usize,
    rss: u64,
}

pub(super) fn summary(step: &Value, raw: &str) -> Option<String> {
    let services = step["name"] == "get_service_inventory";
    let prefix = step["arguments"]["prefix"].as_str().unwrap_or_default();
    let mut lines = raw.lines();
    if lines.next_back()? != "PIXIU_END" {
        return None;
    }
    let mut rows = Vec::new();
    let mut groups = BTreeMap::<&str, Group>::new();
    let mut hidden = 0;
    for line in lines {
        if line == "hidden" {
            hidden += 1;
            continue;
        }
        let mut fields = line.split_ascii_whitespace();
        let (name, state, value) = (fields.next()?, fields.next()?, fields.next()?);
        if fields.next().is_some() || !name.starts_with(prefix) {
            return None;
        }
        if services {
            let name = name.strip_suffix(".service")?;
            if !public_name(name) {
                hidden += 1;
                continue;
            }
            let status = match (state, value) {
                ("active", "running") => "运行",
                ("failed", _) => "失败",
                ("activating", "auto-restart") => "自动重启中",
                ("activating", _) => "启动中",
                ("reloading", _) => "重载中",
                _ => return None,
            };
            rows.push((status == "运行", 0, format!("{name}:{status}")));
        } else {
            if !public_name(name) {
                hidden += 1;
                continue;
            }
            if !matches!(state, "R" | "S" | "D" | "T" | "t" | "Z" | "I" | "X" | "W") {
                return None;
            }
            let group = groups.entry(name).or_default();
            group.count += 1;
            group.blocked += usize::from(state == "D");
            group.zombies += usize::from(state == "Z");
            group.rss = group.rss.checked_add(value.parse().ok()?)?;
        }
    }
    for (name, g) in groups {
        let mut row = format!("{name}×{}:{}KiB", g.count, g.rss);
        if g.blocked + g.zombies > 0 {
            row.push_str(&format!("(D={},Z={})", g.blocked, g.zombies));
        }
        rows.push((g.blocked + g.zombies == 0, u64::MAX - g.rss, row));
    }
    rows.sort_unstable();
    let total = rows.len();
    let list = rows
        .into_iter()
        .take(MAX_GROUPS)
        .map(|(_, _, line)| line)
        .collect::<Vec<_>>();
    let title = if services {
        "systemd 运行、失败及过渡状态服务（省略 .service）"
    } else {
        "可见进程短名×数量:RSS合计（可能截名或重复计算共享内存；D 不可中断，Z 僵尸）"
    };
    let filter = if prefix.is_empty() {
        String::new()
    } else {
        format!("，前缀 {prefix}")
    };
    Some(format!(
        "{title}{filter}，展示 {}/{total} 组，隐藏 {hidden} 条。仅用于发现线索，未列出不代表不存在：{}",
        list.len(),
        list.join("、")
    ))
}
