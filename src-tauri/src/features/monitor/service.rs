use super::probe as monitor;

use anyhow::{Context, Result};
use std::path::PathBuf;
use uuid::Uuid;

pub(crate) struct MonitorService {
    database: PathBuf,
    known_hosts: PathBuf,
    sessions: super::sessions::MonitorSessions<ssh2::Session>,
}
impl MonitorService {
    pub(crate) fn new(database: PathBuf, known_hosts: PathBuf) -> Self {
        Self {
            database,
            known_hosts,
            sessions: Default::default(),
        }
    }
}

pub(crate) async fn host_metrics_probe(
    state: &MonitorService,
    host_id: Uuid,
    monitor_id: Uuid,
) -> Result<monitor::HostMetrics> {
    let database = state.database.to_path_buf();
    let known = state.known_hosts.to_path_buf();
    let key = (host_id, monitor_id);
    let (probe, cached) = state.sessions.begin(key);
    let (metrics, session) =
        tokio::task::spawn_blocking(move || -> Result<(monitor::HostMetrics, ssh2::Session)> {
            let hosts = crate::features::hosts::list(&database)?;
            let host = hosts
                .into_iter()
                .find(|host| host.id == Some(host_id))
                .context("主机不存在或已删除")?;
            let probe = monitor::probe(cached, &host, &known)?;
            Ok((probe.metrics, probe.session))
        })
        .await??;
    probe.finish(session);
    Ok(metrics)
}

pub(crate) async fn host_metrics_stop(
    state: &MonitorService,
    host_id: Uuid,
    monitor_id: Uuid,
) -> Result<()> {
    state.sessions.stop((host_id, monitor_id));
    Ok(())
}

impl MonitorService {
    pub(crate) fn reset(&self) {
        self.sessions.reset();
    }
    pub(crate) fn invalidate_host(&self, id: Uuid) {
        self.sessions.invalidate_host(id);
    }
}
