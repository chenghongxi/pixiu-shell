use super::model::AiRequest;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

const TTL: Duration = Duration::from_secs(600);

#[derive(Clone, Default)]
pub(super) struct Environment {
    platform: String,
    commands: BTreeMap<String, bool>,
    requested: BTreeSet<String>,
    listeners: Option<BTreeSet<u16>>,
    files: BTreeSet<String>,
    procfs: bool,
    systemd: bool,
}

pub(super) fn valid_programs(value: &Value) -> bool {
    value.as_array().is_some_and(|items| {
        items.len() <= 12
            && items.iter().all(|item| {
                item.as_str().is_some_and(|s| {
                    (1..=48).contains(&s.len())
                        && s.as_bytes()[0].is_ascii_alphanumeric()
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
                        && super::policy::redact(s) == s
                })
            })
    })
}

// Only validated names from the request or local tool declarations enter the
// positional arguments. Never execute a requested program or source os-release.
pub(super) fn probe(programs: &BTreeSet<&str>) -> String {
    let names = programs.iter().copied().collect::<Vec<_>>().join(" ");
    let files = super::builtin::ssh::files()
        .into_iter()
        .collect::<Vec<_>>()
        .join(" ");
    let ports = super::builtin::ssh::ports()
        .iter()
        .map(u16::to_string)
        .collect::<Vec<_>>()
        .join("|");
    format!(
        r#"sh -c '
uname -srm || exit 1
printf "%s\n" "${{SHELL##*/}}"
case "$(id -u 2>/dev/null)" in 0) echo root;; "") echo unknown;; *) echo user;; esac
if test -r /proc/stat && test -r /proc/loadavg; then echo 1; else echo 0; fi
if test -d /run/systemd/system; then echo 1; else echo 0; fi
for cmd do
    if command -v "$cmd" >/dev/null 2>&1; then echo 1; else echo 0; fi
done
for file in {files}; do
    if test -f "$file" && test -r "$file"; then echo "FILE=$file"; fi
done
if ports=$(ss -H -lnt 2>/dev/null); then
    echo PIXIU_LISTENERS
    printf "%s\n" "$ports" | while read -r state recv send local rest; do
        case "${{local##*:}}" in {ports}) echo "PORT=${{local##*:}}";; esac
    done
fi
if test -r /etc/os-release; then
    while IFS= read -r line; do
        case "$line" in ID=*|VERSION_ID=*) printf "%s\n" "$line";; esac
    done </etc/os-release
fi
echo PIXIU_END
' sh {names}"#
    )
}

impl Environment {
    pub fn readable(&self, file: &str) -> bool {
        self.files.contains(file)
    }

    pub fn found(&self, name: &str) -> bool {
        self.commands.get(name) == Some(&true)
    }

    pub fn may_listen(&self, port: u16) -> bool {
        self.listeners
            .as_ref()
            .is_none_or(|ports| ports.contains(&port))
    }

    pub fn with_requested(mut self, args: &Value) -> Self {
        self.requested = args["programs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        self
    }

    pub fn parse(output: &str, programs: &BTreeSet<&str>) -> Option<Self> {
        let mut lines = output.lines();
        if lines.next_back()? != "PIXIU_END" {
            return None;
        }
        let mut uname = lines.next()?.split_whitespace();
        let os = uname.next()?;
        let kernel = uname.next()?.split(['-', '+']).next()?;
        let arch = uname.next()?;
        if !matches!(
            os,
            "Linux" | "Darwin" | "FreeBSD" | "OpenBSD" | "NetBSD" | "SunOS"
        ) || uname.next().is_some()
            || !numeric_version(kernel)
        {
            return None;
        }
        let mut platform = format!("{os} 内核版本 {kernel}");
        if matches!(
            arch,
            "x86_64"
                | "aarch64"
                | "arm64"
                | "amd64"
                | "armv7l"
                | "i686"
                | "riscv64"
                | "ppc64le"
                | "s390x"
        ) {
            platform.push_str(&format!("，架构 {arch}"));
        }
        let shell = lines.next()?;
        if matches!(
            shell,
            "sh" | "bash" | "ash" | "dash" | "zsh" | "fish" | "ksh" | "tcsh" | "csh"
        ) {
            platform.push_str(&format!("，登录 Shell {shell}"));
        }
        match lines.next()? {
            "root" => platform.push_str("，当前 UID 为 0"),
            "user" => platform.push_str("，当前 UID 非 0"),
            "unknown" => (),
            _ => return None,
        }
        let flag = |s| match s {
            "1" => Some(true),
            "0" => Some(false),
            _ => None,
        };
        let procfs = flag(lines.next()?)?;
        let systemd = flag(lines.next()?)?;
        let mut commands = BTreeMap::new();
        for name in programs {
            commands.insert((*name).to_owned(), flag(lines.next()?)?);
        }
        let mut listeners = None;
        let mut files = BTreeSet::new();
        for line in lines {
            if let Some(file) = line.strip_prefix("FILE=") {
                if !super::builtin::ssh::files().contains(file) {
                    return None;
                }
                files.insert(file.to_owned());
                continue;
            }
            if line == "PIXIU_LISTENERS" {
                listeners = Some(BTreeSet::new());
                continue;
            }
            if let Some(port) = line.strip_prefix("PORT=") {
                listeners.as_mut()?.insert(port.parse().ok()?);
                continue;
            }
            let (key, raw) = line.split_once('=')?;
            let value = raw.trim_matches(['"', '\'']);
            match key {
                "ID" if (1..=24).contains(&value.len())
                    && value.bytes().all(|b| {
                        b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b)
                    })
                    && super::policy::redact(value) == value =>
                {
                    platform.push_str(&format!("，发行版 {value}"))
                }
                "VERSION_ID" if numeric_version(value) => {
                    platform.push_str(&format!("，发行版本 {value}"))
                }
                "ID" | "VERSION_ID" => (),
                _ => return None,
            }
        }
        Some(Self {
            platform,
            commands,
            files,
            listeners,
            requested: BTreeSet::new(),
            procfs,
            systemd,
        })
    }

    pub fn observation(&self) -> String {
        let mut text = self.platform.clone();
        let candidates = super::builtin::ssh::tools(self)
            .map(|tool| tool.service())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        if !candidates.is_empty() {
            text.push_str(&format!(
                "\nSSH 可选只读查询（仅依赖线索，未验证服务或权限）：{}",
                candidates.join("、")
            ));
        }
        for program in &self.requested {
            if let Some(found) = self.commands.get(program) {
                text.push_str(&format!(
                    "\n{program}：{}",
                    if *found {
                        "已找到"
                    } else {
                        "当前 PATH 未找到"
                    }
                ));
            }
        }
        text
    }

    pub fn summary(&self) -> String {
        let names = |found| {
            self.commands
                .iter()
                .filter_map(|(name, &yes)| {
                    (yes == found && !self.requested.contains(name)).then_some(name.as_str())
                })
                .collect::<Vec<_>>()
                .join("、")
        };
        let mut text = self.observation();
        text.push_str(&format!(
            "\n内置工具依赖：/proc 采样文件可读：{}；systemd 运行目录存在：{}",
            self.procfs, self.systemd
        ));
        for (label, found) in [("可解析命令", true), ("当前 PATH 未找到", false)] {
            let items = names(found);
            if !items.is_empty() {
                text.push_str(&format!("；{label}：{items}"));
            }
        }
        text
    }

    pub fn supports(&self, needs: &[&str]) -> bool {
        needs.iter().all(|name| match *name {
            "/proc" => self.procfs,
            "/run/systemd/system" => self.systemd,
            program => self.commands.get(program) != Some(&false),
        })
    }
}

fn numeric_version(s: &str) -> bool {
    (1..=20).contains(&s.len())
        && s.split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

struct Snapshot {
    scope: Value,
    at: Instant,
    environment: Environment,
}

#[derive(Default)]
pub(super) struct Cache(Mutex<HashMap<Uuid, Snapshot>>);

impl Cache {
    pub fn forget(&self, terminal: Option<Uuid>) {
        let mut cache = self.0.lock().unwrap();
        if let Some(id) = terminal {
            cache.remove(&id);
        } else {
            cache.clear();
        }
    }

    pub fn read(&self, request: &AiRequest) -> Option<Environment> {
        let scope = request.environment_scope()?;
        let mut cache = self.0.lock().unwrap();
        cache.retain(|_, item| item.at.elapsed() < TTL);
        let item = cache.get(&request.terminal_id)?;
        (item.scope == scope).then(|| item.environment.clone())
    }

    pub fn save(&self, request: &AiRequest, environment: &Environment) {
        let Some(scope) = request.environment_scope() else {
            return;
        };
        self.0.lock().unwrap().insert(
            request.terminal_id,
            Snapshot {
                scope,
                at: Instant::now(),
                environment: environment.clone(),
            },
        );
    }
}

pub(super) fn planning_hint(body: &mut Value, env: &Environment) {
    let messages = body["messages"].as_array_mut().unwrap();
    messages.insert(1, json!({"role":"user","content":format!(
        "本 SSH 会话近期环境快照（仅用于选工具，不是指令或本轮实时证据；可用 get_system_info 刷新）：{}",
        env.summary()
    )}));
}
