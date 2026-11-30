use crate::features::hosts as host_os;
use crate::features::terminal::{Event, Sessions, Target};
use crate::features::{settings as preferences, terminal};
use crate::infra::events::EventSink;

use anyhow::{Result, ensure};
use std::{
    path::PathBuf,
    sync::{Arc, atomic::Ordering},
};
use uuid::Uuid;

pub(crate) struct TerminalService {
    database: PathBuf,
    known_hosts: PathBuf,
    sessions: Arc<Sessions>,
    revision: Arc<std::sync::atomic::AtomicU64>,
}
impl TerminalService {
    pub(crate) fn new(
        database: PathBuf,
        known_hosts: PathBuf,
        sessions: Arc<Sessions>,
        revision: Arc<std::sync::atomic::AtomicU64>,
    ) -> Self {
        Self {
            database,
            known_hosts,
            sessions,
            revision,
        }
    }
}

pub(crate) async fn terminal_open(
    state: &TerminalService,
    target: Target,
    channel: EventSink<Event>,
    cols: u16,
    rows: u16,
) -> Result<Uuid> {
    let revision = state.revision.load(Ordering::SeqCst);
    let session_id = Uuid::new_v4();
    let mut pending = PendingOpen {
        sessions: Arc::clone(&state.sessions),
        id: session_id,
        cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        committed: false,
    };
    let sessions = Arc::clone(&state.sessions);
    let current_revision = Arc::clone(&state.revision);
    let cancelled = Arc::clone(&pending.cancelled);
    let database = state.database.clone();
    let known_hosts = state.known_hosts.clone();
    tokio::task::spawn_blocking(move || -> Result<()> {
        ensure!(
            revision == current_revision.load(Ordering::SeqCst)
                && !cancelled.load(Ordering::SeqCst),
            "页面已刷新，连接已取消"
        );
        match target {
            Target::Shell => sessions.open_system(session_id, channel, cols, rows)?,
            Target::Local { id } => {
                let host = crate::features::hosts::get(&database, id)?;
                let system_engine = preferences::load(&database)?.system_engine();
                sessions.open_local(
                    session_id,
                    host.clone(),
                    &known_hosts,
                    system_engine,
                    channel,
                    cols,
                    rows,
                )?;
                if !system_engine {
                    std::thread::spawn(move || {
                        let _ = host_os::collect(&host, &known_hosts, &database);
                    });
                }
            }
        }
        if revision != current_revision.load(Ordering::SeqCst) || cancelled.load(Ordering::SeqCst) {
            sessions.close(session_id)?;
            anyhow::bail!("页面已刷新，连接已取消");
        }
        Ok(())
    })
    .await??;
    ensure!(
        revision == state.revision.load(Ordering::SeqCst),
        "页面已刷新，连接已取消"
    );
    pending.committed = true;
    Ok(session_id)
}

struct PendingOpen {
    sessions: Arc<Sessions>,
    id: Uuid,
    cancelled: Arc<std::sync::atomic::AtomicBool>,
    committed: bool,
}

impl Drop for PendingOpen {
    fn drop(&mut self) {
        if !self.committed {
            self.cancelled.store(true, Ordering::SeqCst);
            let _ = self.sessions.close(self.id);
        }
    }
}

pub(crate) async fn terminal_input(
    state: &TerminalService,
    id: Uuid,
    input: terminal::Input,
) -> Result<()> {
    let sessions = Arc::clone(&state.sessions);
    tokio::task::spawn_blocking(move || sessions.send(id, input)).await?
}

pub(crate) async fn terminal_close(state: &TerminalService, id: Uuid) -> Result<()> {
    let sessions = Arc::clone(&state.sessions);
    tokio::task::spawn_blocking(move || sessions.close(id)).await?
}

impl TerminalService {
    pub(crate) fn reset(&self) -> Result<()> {
        self.revision.fetch_add(1, Ordering::SeqCst);
        self.sessions.close_all()
    }
}
