//! Rebuild a pipeline from validated tokens. No shell expansion or quoting syntax.
use anyhow::{Result, ensure};

fn count(s: &str) -> bool {
    !s.starts_with('0')
        && s.bytes().all(|b| b.is_ascii_digit())
        && s.parse::<u8>().is_ok_and(|n| n <= 100)
}

fn word(s: &str, max: usize, extra: &[u8]) -> bool {
    !s.is_empty()
        && s.len() <= max
        && !s.starts_with('-')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
}

fn flag(s: &str, allowed: &[u8]) -> bool {
    s.strip_prefix('-').is_some_and(|flags| {
        !flags.is_empty() && flags.len() <= 16 && flags.bytes().all(|b| allowed.contains(&b))
    })
}

fn source(tokens: &[&str]) -> bool {
    match tokens {
        [
            "hostname" | "whoami" | "uptime" | "uname" | "free" | "df" | "lsblk" | "ss" | "lscpu"
            | "nproc",
        ]
        | ["uptime", "-p"]
        | ["date", "-u"]
        | ["vmstat", "1", "2"]
        | ["ps", "aux" | "-ef"]
        | ["docker", "ps"]
        | ["docker", "ps", "-a" | "--all"]
        | ["docker", "stats", "--no-stream"]
        | ["docker", "container", "ls"]
        | ["docker", "container", "ls", "-a" | "--all"] => true,
        ["uname", f] => flag(f, b"asnrvmo"),
        ["free", f] => flag(f, b"hbmkg"),
        ["df", f] => flag(f, b"hTi"),
        ["lsblk", f] => flag(f, b"abdfilmnPrst"),
        ["ss", f] => flag(f, b"tulnpanroes46"),
        ["ip", rest @ ..] => matches!(
            rest.strip_prefix(&["-br"]).unwrap_or(rest),
            ["addr" | "address" | "link" | "route"]
                | ["addr" | "address" | "link" | "route", "show"]
        ),
        ["systemctl", "is-active" | "is-failed", unit]
        | ["systemctl", "status", "--no-pager", unit]
        | ["systemctl", "status", "--no-pager", "--lines=0", unit] => word(unit, 128, b"_.@-"),
        ["journalctl", "--no-pager", "-n", n, "-u", unit] => count(n) && word(unit, 128, b"_.@-"),
        ["docker", "port", container] | ["docker", "stats", "--no-stream", container] => {
            word(container, 96, b"_.-") && container.as_bytes()[0].is_ascii_alphanumeric()
        }
        ["ps", "-eo", fields] => {
            fields.split(',').count() <= 10
                && fields.split(',').all(|s| {
                    matches!(
                        s,
                        "pid"
                            | "ppid"
                            | "comm"
                            | "stat"
                            | "state"
                            | "rss"
                            | "vsz"
                            | "pcpu"
                            | "pmem"
                            | "etime"
                            | "nlwp"
                    )
                })
        }
        _ => false,
    }
}

fn filter(tokens: &[&str]) -> bool {
    match tokens {
        ["head" | "tail" | "sort" | "uniq"] | ["uniq", "-c"] | ["wc", "-l"] => true,
        ["head" | "tail", "-n", n] => count(n),
        ["grep", s] => word(s, 128, b"_.:/@-"),
        ["grep", opts, s] => (flag(opts, b"iv") || *opts == "-F") && word(s, 128, b"_.:/@-"),
        ["sort", key] => key.strip_prefix("-k").is_some_and(|k| {
            let n = k.trim_end_matches(['n', 'r']);
            count(n) && n.len() <= 2 && k.len() - n.len() <= 2
        }),
        _ => false,
    }
}

// This only checks transport syntax. A program's effects require human review.
pub(super) fn review(line: &str) -> Result<String> {
    let mut tokens = line.split(' ');
    let program = tokens.next().unwrap_or_default();
    ensure!(
        line.len() <= 2000
            && program
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && word(program, 64, b"_.+-")
            && tokens.all(|arg| !arg.is_empty()
                && arg
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.,:/@%+=-".contains(&b)))
            && super::policy::redact(line) == line,
        "只接受单个程序名和简单参数，禁止特殊字符或敏感内容"
    );
    Ok(line.to_owned())
}

pub(super) fn compile(line: &str) -> Result<String> {
    ensure!(
        line.len() <= 2000 && line.is_ascii() && !line.bytes().any(|b| b.is_ascii_control()),
        "只读查询包含无效字符"
    );
    let mut stages = Vec::new();
    for (i, stage) in line.split('|').enumerate() {
        let tokens = stage.split_ascii_whitespace().collect::<Vec<_>>();
        ensure!(
            i <= 4
                && if i == 0 {
                    source(&tokens)
                } else {
                    filter(&tokens)
                },
            "排查命令不符合只读规则"
        );
        stages.push(tokens.join(" "));
    }
    Ok(stages.join(" | "))
}
