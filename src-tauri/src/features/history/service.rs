use crate::storage;

use anyhow::Result;

use std::path::PathBuf;

use uuid::Uuid;

use super::library::LibraryCommand;
use super::{model::*, repository::*};
pub(crate) struct HistoryService {
    database: PathBuf,
}

impl HistoryService {
    pub(crate) fn new(database: PathBuf) -> Self {
        Self { database }
    }

    pub(crate) async fn library(&self) -> Result<Vec<LibraryCommand>> {
        let path = self.database.clone();
        tokio::task::spawn_blocking(move || load_library(&storage::open(&path)?)).await?
    }

    pub(crate) async fn save_library(&self, items: Vec<LibraryCommand>) -> Result<()> {
        let path = self.database.clone();
        tokio::task::spawn_blocking(move || save_library(&storage::open(&path)?, &items)).await?
    }
}

pub(crate) async fn command_history_list(
    state: &HistoryService,
    scope: Option<String>,
    query: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<CommandHistoryEntry>> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<_> {
        let db = storage::open(&path)?;
        list_entries(&db, scope.as_deref(), query.as_deref(), limit)
    })
    .await?
}

pub(crate) async fn command_history_record(
    state: &HistoryService,
    scope: String,
    host_name: String,
    host_address: String,
    command: String,
) -> Result<()> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<()> {
        let db = storage::open(&path)?;
        record_entry(&db, &scope, &host_name, &host_address, &command)
    })
    .await?
}

pub(crate) async fn command_history_delete(
    state: &HistoryService,
    id: Uuid,
    all_scopes: Option<bool>,
) -> Result<()> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<()> {
        let db = storage::open(&path)?;
        delete_entry(&db, id, all_scopes.unwrap_or(false))
    })
    .await?
}
