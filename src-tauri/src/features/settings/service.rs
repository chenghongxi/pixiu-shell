use super::{Preferences, Workspace, repository};
use crate::storage;

use anyhow::Result;
use rusqlite::Connection;
use std::path::PathBuf;

pub(crate) struct SettingsService {
    database: PathBuf,
}
impl SettingsService {
    pub(crate) fn new(database: PathBuf) -> Self {
        Self { database }
    }

    async fn with_db<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let path = self.database.clone();
        tokio::task::spawn_blocking(move || operation(&mut storage::open(&path)?)).await?
    }

    pub(crate) async fn workspaces(&self) -> Result<Vec<Workspace>> {
        self.with_db(|db| repository::workspaces(db)).await
    }

    pub(crate) async fn save_workspace(&self, item: Workspace) -> Result<()> {
        self.with_db(move |db| repository::save_workspace(db, item))
            .await
    }

    pub(crate) async fn delete_workspace(&self, id: String) -> Result<()> {
        self.with_db(move |db| repository::delete_workspace(db, id))
            .await
    }
}

pub(crate) async fn preferences_load(state: &SettingsService) -> Result<Preferences> {
    state.with_db(|db| repository::load(db)).await
}

pub(crate) async fn preferences_save(
    state: &SettingsService,
    preferences: Preferences,
) -> Result<()> {
    state
        .with_db(move |db| repository::save(db, &preferences))
        .await
}
