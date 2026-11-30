use crate::features::hosts::LocalHost;
use anyhow::{Context, Result, ensure};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};
#[derive(Clone, Default)]
pub(crate) struct OpenSshHost {
    pub(super) hostname: String,
    pub(super) user: String,
    pub(super) port: Option<u16>,
    pub(super) identity_file: String,
}

pub(crate) fn ssh_value(value: &str) -> String {
    value.trim().trim_matches(['"', '\'']).to_string()
}

pub(crate) fn resolve_identity(value: &str, config: &Path) -> String {
    let value = ssh_value(value);
    if value == "~" || value.starts_with("~/") {
        if let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
            let home = PathBuf::from(home);
            return home
                .join(value.trim_start_matches("~/"))
                .to_string_lossy()
                .into_owned();
        }
    }
    let path = PathBuf::from(&value);
    if path.is_relative() {
        config
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(path)
            .to_string_lossy()
            .into_owned()
    } else {
        value
    }
}
pub(crate) fn parse(path: &Path) -> Result<Vec<LocalHost>> {
    let source = std::fs::read_to_string(path).context("无法读取 OpenSSH 配置文件")?;
    ensure!(source.len() <= 1024 * 1024, "OpenSSH 配置文件超过 1 MiB");
    let mut defaults = OpenSshHost::default();
    let mut hosts: HashMap<String, OpenSshHost> = HashMap::new();
    let mut names: Vec<String> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    for raw in source.lines() {
        let line = raw.split_once('#').map_or(raw, |(value, _)| value).trim();
        if line.is_empty() {
            continue;
        }
        let Some((key, value)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let key = key.to_ascii_lowercase();
        let value = value.trim();
        if key == "host" {
            current = value
                .split_whitespace()
                .filter(|name| !name.contains(['*', '?', '!']))
                .map(str::to_string)
                .collect();
            for name in &current {
                if !hosts.contains_key(name) {
                    hosts.insert(name.clone(), defaults.clone());
                    names.push(name.clone());
                }
            }
            continue;
        }
        let apply = |host: &mut OpenSshHost| match key.as_str() {
            "hostname" if host.hostname.is_empty() => host.hostname = ssh_value(value),
            "user" if host.user.is_empty() => host.user = ssh_value(value),
            "port" if host.port.is_none() => {
                host.port = value.parse().ok().filter(|port: &u16| *port > 0)
            }
            "identityfile" if host.identity_file.is_empty() => {
                host.identity_file = resolve_identity(value, path)
            }
            _ => {}
        };
        if current.is_empty() {
            apply(&mut defaults);
        } else {
            for name in &current {
                if let Some(host) = hosts.get_mut(name) {
                    apply(host);
                }
            }
        }
    }
    let mut records = Vec::new();
    for name in names {
        let host = hosts.remove(&name).context("导入主机不存在")?;
        let address = if host.hostname.is_empty() {
            name.clone()
        } else {
            host.hostname
        };
        if address.contains('%') || address.starts_with('-') {
            continue;
        }
        records.push(LocalHost {
            id: None,
            name,
            address,
            port: host.port.unwrap_or(22),
            username: if host.user.is_empty() {
                "root".into()
            } else {
                host.user
            },
            group: "OpenSSH 导入".into(),
            identity_id: None,
            identity_file: host.identity_file,
            note: "从 OpenSSH config 导入".into(),
            tags: vec!["OpenSSH".into()],
            tunnels: vec![],
            has_password: false,
            proxy: None,
        });
    }
    Ok(records)
}
