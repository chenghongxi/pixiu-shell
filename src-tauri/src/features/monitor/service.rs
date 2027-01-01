use super::probe as monitor;
use crate::{features::terminal::Sessions, infra::ssh::Connection};
use anyhow::Result;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

#[derive(Clone)]
pub(crate) struct Snapshot {
    host: Uuid,
    captured: Instant,
    pub at: u64,
    pub values: serde_json::Value,
}

impl Snapshot {
    pub fn fresh(&self) -> bool {
        self.captured.elapsed() < Duration::from_secs(20)
    }
}

#[derive(Default, Clone)]
pub(crate) struct Samples(Arc<Mutex<HashMap<Uuid, Snapshot>>>);

impl Samples {
    pub fn read(&self, terminal: Uuid, host: Uuid) -> Option<Snapshot> {
        let mut entries = self.0.lock().ok()?;
        entries.retain(|_, s| s.fresh());
        entries.get(&terminal).filter(|s| s.host == host).cloned()
    }
    pub fn forget(&self, terminal: Uuid) {
        self.0.lock().unwrap().remove(&terminal);
    }
}

pub(crate) struct MonitorService {
    database: PathBuf,
    known_hosts: PathBuf,
    sessions: super::sessions::MonitorSessions<Connection>,
    pub samples: Samples,
    terminals: Arc<Sessions>,
}
impl MonitorService {
    pub(crate) fn new(database: PathBuf, known_hosts: PathBuf, terminals: Arc<Sessions>) -> Self {
        Self {
            database,
            known_hosts,
            sessions: Default::default(),
            samples: Default::default(),
            terminals,
        }
    }
}

pub(crate) async fn host_metrics_probe(
    state: &MonitorService,
    host_id: Uuid,
    monitor_id: Uuid,
    terminal_id: Option<Uuid>,
    thread_pid: Option<u32>,
    history_seconds: u32,
) -> Result<monitor::HostMetrics> {
    let database = state.database.to_path_buf();
    let known = state.known_hosts.to_path_buf();
    let key = (host_id, monitor_id);
    let binding =
        terminal_id.and_then(|id| state.terminals.ssh_host(id).ok().map(|host| (id, host)));
    let (probe, cached) = state.sessions.begin(key);
    let (metrics, session, terminal) = tokio::task::spawn_blocking(move || -> Result<_> {
        let host = crate::features::hosts::get(&database, host_id)?;
        let terminal = binding.and_then(|(id, source)| {
            (source.id == Some(host_id)
                && serde_json::to_value(&source).ok()? == serde_json::to_value(&host).ok()?)
            .then_some(id)
        });
        let probe = monitor::probe(cached, &host, &known, thread_pid, history_seconds)?;
        Ok((probe.metrics, probe.session, terminal))
    })
    .await??;
    if probe.finish(session)
        && let Some(terminal) = terminal
    {
        let mut entries = state.samples.0.lock().unwrap();
        entries.retain(|_, s| s.fresh());
        entries.insert(
            terminal,
            Snapshot {
                host: host_id,
                captured: Instant::now(),
                at: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64,
                values: metrics.snapshot(),
            },
        );
    }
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
        self.samples.0.lock().unwrap().clear();
    }
    pub(crate) fn invalidate_host(&self, id: Uuid) {
        self.sessions.invalidate_host(id);
        self.samples.0.lock().unwrap().retain(|_, s| s.host != id);
    }
}
