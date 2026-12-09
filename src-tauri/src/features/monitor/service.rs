use super::probe as monitor;
use crate::infra::ssh::Connection;

use anyhow::Result;
use std::path::PathBuf;
use uuid::Uuid;

pub(crate) struct MonitorService {
    database: PathBuf,
    known_hosts: PathBuf,
    sessions: super::sessions::MonitorSessions<Connection>,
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
        tokio::task::spawn_blocking(move || -> Result<(monitor::HostMetrics, Connection)> {
            let host = crate::features::hosts::get(&database, host_id)?;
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
