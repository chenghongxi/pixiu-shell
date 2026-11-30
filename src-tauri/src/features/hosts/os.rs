use anyhow::{Context, Result};

use std::path::Path;

use uuid::Uuid;

use serde::{Deserialize, Serialize};

use crate::features::hosts::model::*;

use super::service::HostService;
use std::io::Read;
pub(crate) async fn host_os_get(state: &HostService, id: Uuid) -> Result<Option<String>> {
    let database = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<Option<String>> {
        let row = super::repository::os_observation(&database, id)?;
        Ok(row.and_then(|(value, address, port, username)| {
            let observation: Observation = serde_json::from_str(&value).ok()?;
            (observation.address == address
                && observation.port == port
                && observation.username == username)
                .then_some(observation.os)
        }))
    })
    .await?
}

#[derive(Serialize, Deserialize)]
struct Observation {
    address: String,
    port: u16,
    username: String,
    os: String,
}

fn parse_os(output: &str) -> Option<String> {
    let mut lines = output.lines();
    let uname = lines.next()?.trim();
    let system = uname.split_whitespace().next()?;
    if !["Linux", "Darwin", "FreeBSD", "OpenBSD", "NetBSD", "SunOS"].contains(&system) {
        return None;
    }
    let pretty = lines.find_map(|line| {
        let value = line.strip_prefix("PRETTY_NAME=")?.trim();
        if value.starts_with('"') {
            serde_json::from_str::<String>(value).ok()
        } else {
            Some(value.trim_matches('\'').to_owned())
        }
    });
    let name = pretty
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| uname.to_owned());
    let clean: String = name
        .chars()
        .filter(|ch| !ch.is_control())
        .take(160)
        .collect();
    (!clean.trim().is_empty()).then_some(clean)
}

pub(crate) fn collect(host: &LocalHost, known_hosts: &Path, database: &Path) -> Result<()> {
    let session = crate::infra::ssh::connect_session_silent(host, known_hosts)?;
    let mut channel = session.channel_session()?;
    channel.exec("uname -srm; cat /etc/os-release 2>/dev/null")?;
    let mut output = String::new();
    channel.by_ref().take(8192).read_to_string(&mut output)?;
    let os = parse_os(&output).context("远程主机未返回可识别的操作系统")?;
    let _id = host.id.context("主机缺少 ID")?;
    let observation = Observation {
        address: host.address.clone(),
        port: host.port,
        username: host.username.clone(),
        os,
    };
    super::repository::save_os_observation(database, host, &serde_json::to_string(&observation)?)?;
    Ok(())
}
