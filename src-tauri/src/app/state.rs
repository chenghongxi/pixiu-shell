use crate::features::{
    ai::{AiService, history::AiHistoryService},
    capture::CaptureService,
    databases::DatabaseService,
    files::FilesService,
    history::HistoryService,
    hosts::HostService,
    identities::IdentityService,
    monitor::MonitorService,
    security::ScreenLock,
    settings::SettingsService,
    terminal::{Sessions, TerminalService},
};
use anyhow::Result;
use std::{
    path::PathBuf,
    sync::{Arc, atomic::AtomicU64},
};
pub(crate) struct AppState {
    pub(crate) hosts: HostService,
    pub(crate) terminal: TerminalService,
    pub(crate) files: FilesService,
    pub(crate) monitor: MonitorService,
    pub(crate) capture: CaptureService,
    pub(crate) databases: DatabaseService,
    pub(crate) identities: IdentityService,
    pub(crate) settings: SettingsService,
    pub(crate) ai: AiService,
    pub(crate) ai_history: AiHistoryService,
    pub(crate) history: HistoryService,
    pub(crate) screen_lock: Arc<ScreenLock>,
    pub(crate) known_hosts: PathBuf,
}
impl AppState {
    pub(crate) fn new(database: PathBuf, known_hosts: PathBuf) -> Result<Self> {
        let sessions = Arc::new(Sessions::default());
        let monitor = MonitorService::new(database.clone(), known_hosts.clone(), sessions.clone());
        let ai = AiService::new(database.clone(), sessions.clone(), monitor.samples.clone());
        let revision = Arc::new(AtomicU64::new(0));
        Ok(Self {
            hosts: HostService::new(database.clone(), known_hosts.clone()),
            terminal: TerminalService::new(
                database.clone(),
                known_hosts.clone(),
                Arc::clone(&sessions),
                revision,
            ),
            files: FilesService::new(database.clone(), known_hosts.clone()),
            monitor,
            capture: CaptureService::new(database.clone(), known_hosts.clone()),
            databases: DatabaseService::new(database.clone()),
            identities: IdentityService::new(database.clone()),
            settings: SettingsService::new(database.clone()),
            ai,
            ai_history: AiHistoryService::new(database.clone()),
            history: HistoryService::new(database.clone()),
            screen_lock: Arc::new(ScreenLock::new(&database)?),
            known_hosts,
        })
    }
    pub(crate) fn reset_workspace(&self) -> Result<()> {
        self.ai.cancel_all();
        self.files.reset();
        self.monitor.reset();
        self.capture.reset();
        self.terminal.reset()
    }
    pub(crate) async fn shutdown(&self) {
        if let Err(error) = self.reset_workspace() {
            eprintln!("[pixiu-shell] workspace cleanup failed: {error}");
        }
    }
}
