use crate::features::hosts::LocalHost;
use anyhow::{Context, Result, bail, ensure};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Clone, Default)]
struct OpenSshHost {
    hostname: String,
    user: String,
    port: Option<u16>,
    identity_file: String,
    jumps: Option<Vec<String>>,
}

fn resolve_identity(value: &str, config: &Path) -> String {
    let value = value.trim().trim_matches(['"', '\'']);
    if value == "~" || value.starts_with("~/") {
        if let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
            return PathBuf::from(home)
                .join(value.trim_start_matches("~/"))
                .to_string_lossy()
                .into_owned();
        }
    }
    let path = PathBuf::from(value);
    if path.is_relative() {
        config
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(path)
            .to_string_lossy()
            .into_owned()
    } else {
        value.to_string()
    }
}

pub(crate) fn parse(path: &Path) -> Result<Vec<LocalHost>> {
    let source = std::fs::read_to_string(path).context("无法读取 OpenSSH 配置文件")?;
    ensure!(source.len() <= 1024 * 1024, "OpenSSH 配置文件超过 1 MiB");
    let mut names = Vec::new();
    let mut directives = Vec::new();
    let mut patterns = vec!["*".to_string()];
    for (index, raw) in source.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once(|c: char| c.is_whitespace() || c == '=') else {
            continue;
        };
        let key = key.to_ascii_lowercase();
        let value = value.trim_start_matches(|c: char| c.is_whitespace() || c == '=');
        if key == "host" {
            patterns = shell_words::split(value).context("OpenSSH Host 配置无效")?;
            for name in &patterns {
                if !name.contains(['*', '?', '!']) && !names.contains(name) {
                    names.push(name.clone());
                }
            }
        } else {
            ensure!(
                !matches!(key.as_str(), "include" | "match"),
                "第 {} 行包含暂不支持的 {}，请先展开配置再导入",
                index + 1,
                key
            );
            directives.push((patterns.clone(), key, value.to_string()));
        }
    }
    let config_for = |name: &str| -> Result<OpenSshHost> {
        let mut host = OpenSshHost::default();
        for (patterns, key, value) in &directives {
            if matches_host(patterns, name)? {
                apply(&mut host, key, value, path)
                    .with_context(|| format!("主机 {name} 的 {key} 配置无法导入"))?;
            }
        }
        Ok(host)
    };
    let mut configs = Vec::new();
    let mut records = Vec::new();
    let mut variants = HashMap::new();
    for name in &names {
        let config = config_for(name)?;
        let host = record(name, &config);
        variants.insert(
            (name.clone(), host.username.clone(), host.port),
            records.len(),
        );
        records.push(host);
        configs.push(config);
    }
    let mut index = 0;
    while index < records.len() {
        ensure!(records.len() <= 10_000, "OpenSSH 导入主机数量过多");
        let mut jumps = Vec::new();
        for destination in configs[index].jumps.clone().unwrap_or_default() {
            let (alias, user, port) = destination_parts(&destination)?;
            let config = config_for(&alias)?;
            let mut hop = record(&alias, &config);
            if let Some(user) = user {
                hop.username = user;
            }
            if let Some(port) = port {
                hop.port = port;
            }
            let key = (alias, hop.username.clone(), hop.port);
            let hop_index = if let Some(index) = variants.get(&key) {
                *index
            } else {
                let index = records.len();
                hop.name = destination;
                variants.insert(key, index);
                records.push(hop);
                configs.push(config);
                index
            };
            jumps.push(records[hop_index].id.context("导入跳板缺少 ID")?);
        }
        records[index].jump_hosts = jumps;
        index += 1;
    }
    for host in &records {
        host.validate()?;
    }
    Ok(records)
}

fn record(name: &str, config: &OpenSshHost) -> LocalHost {
    LocalHost {
        id: Some(Uuid::new_v4()),
        name: name.into(),
        address: if config.hostname.is_empty() {
            name.into()
        } else {
            config.hostname.clone()
        },
        port: config.port.unwrap_or(22),
        username: if config.user.is_empty() {
            "root".into()
        } else {
            config.user.clone()
        },
        group: "OpenSSH 导入".into(),
        identity_id: None,
        identity_file: config.identity_file.clone(),
        note: "从 OpenSSH config 导入".into(),
        tags: vec!["OpenSSH".into()],
        tunnels: vec![],
        has_password: false,
        proxy: None,
        jump_hosts: vec![],
        jump_chain: vec![],
    }
}

fn matches_host(patterns: &[String], name: &str) -> Result<bool> {
    let mut matched = false;
    for pattern in patterns {
        let negative = pattern.starts_with('!');
        let pattern = glob::Pattern::new(pattern.trim_start_matches('!'))?;
        if pattern.matches_with(
            name,
            glob::MatchOptions {
                case_sensitive: false,
                ..Default::default()
            },
        ) {
            if negative {
                return Ok(false);
            }
            matched = true;
        }
    }
    Ok(matched)
}

fn apply(host: &mut OpenSshHost, key: &str, value: &str, path: &Path) -> Result<()> {
    let scalar = || -> Result<String> {
        let words = shell_words::split(value)?;
        words.first().cloned().context("配置值不能为空")
    };
    match key {
        "hostname" if host.hostname.is_empty() => host.hostname = scalar()?,
        "user" if host.user.is_empty() => host.user = scalar()?,
        "port" if host.port.is_none() => {
            let port = scalar()?.parse::<u16>().context("端口无效")?;
            ensure!(port > 0, "端口无效");
            host.port = Some(port);
        }
        "identityfile" if host.identity_file.is_empty() => {
            // Preserve Windows backslashes in identity paths.
            host.identity_file = resolve_identity(value.split(" #").next().unwrap_or(value), path);
        }
        "proxyjump" if host.jumps.is_none() => {
            let value = scalar()?;
            host.jumps = Some(if value.eq_ignore_ascii_case("none") {
                vec![]
            } else {
                value.split(',').map(str::to_string).collect()
            });
        }
        "proxycommand" if host.jumps.is_none() => host.jumps = Some(proxy_command(value)?),
        _ => {}
    }
    Ok(())
}

/// Recognize SSH forwarding syntax only. Imported commands are never executed.
fn proxy_command(value: &str) -> Result<Vec<String>> {
    if value.trim().eq_ignore_ascii_case("none") {
        return Ok(vec![]);
    }
    let words = shell_words::split(value)?;
    let executable = words.first().context("ProxyCommand 不能为空")?;
    ensure!(
        matches!(executable.as_str(), "ssh" | "ssh.exe"),
        "仅支持 ssh -W 形式的 ProxyCommand"
    );
    let mut destination = None;
    let mut user = None;
    let mut port = None;
    let mut jumps = Vec::new();
    let mut forwarding = false;
    let mut index = 1;
    while index < words.len() {
        match words[index].as_str() {
            "-W" | "-p" | "-l" | "-J" => {
                let flag = &words[index];
                index += 1;
                let value = words.get(index).context("ProxyCommand 缺少选项参数")?;
                match flag.as_str() {
                    "-W" => {
                        ensure!(
                            matches!(value.as_str(), "%h:%p" | "[%h]:%p"),
                            "不支持固定目标的 ProxyCommand"
                        );
                        forwarding = true;
                    }
                    "-p" => port = Some(value.clone()),
                    "-l" => user = Some(value.clone()),
                    "-J" => jumps.extend(value.split(',').map(str::to_string)),
                    _ => unreachable!(),
                }
            }
            "-q" => {}
            word if !word.starts_with('-') && destination.is_none() => {
                destination = Some(word.to_string())
            }
            _ => bail!("ProxyCommand 包含不支持的选项或命令，请改用 ProxyJump"),
        }
        index += 1;
    }
    ensure!(forwarding, "ProxyCommand 必须使用 ssh -W %h:%p");
    let destination = destination.context("ProxyCommand 缺少跳板地址")?;
    let (alias, existing_user, existing_port) = destination_parts(&destination)?;
    let user = user.or(existing_user);
    let port = port
        .map(|value| value.parse::<u16>())
        .transpose()?
        .or(existing_port);
    let alias = if alias.contains(':') {
        format!("[{alias}]")
    } else {
        alias
    };
    jumps.push(format!(
        "{}{}{}",
        user.map(|user| format!("{user}@")).unwrap_or_default(),
        alias,
        port.map(|port| format!(":{port}")).unwrap_or_default()
    ));
    Ok(jumps)
}

fn destination_parts(value: &str) -> Result<(String, Option<String>, Option<u16>)> {
    let (user, endpoint) = value
        .rsplit_once('@')
        .map_or((None, value), |(user, host)| (Some(user.to_string()), host));
    let (host, port) = if let Some(endpoint) = endpoint.strip_prefix('[') {
        let (host, tail) = endpoint.split_once(']').context("跳板 IPv6 地址缺少 ]")?;
        let port = if tail.is_empty() {
            None
        } else {
            Some(
                tail.strip_prefix(':')
                    .context("跳板地址格式无效")?
                    .parse::<u16>()?,
            )
        };
        (host.to_string(), port)
    } else {
        ensure!(
            endpoint.matches(':').count() <= 1,
            "IPv6 跳板地址请使用 [地址]:端口"
        );
        match endpoint.rsplit_once(':') {
            Some((host, port)) => (host.to_string(), Some(port.parse::<u16>()?)),
            None => (endpoint.to_string(), None),
        }
    };
    ensure!(!host.is_empty() && port != Some(0), "跳板地址或端口无效");
    Ok((host, user, port))
}
