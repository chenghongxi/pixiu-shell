use crate::features::settings as preferences;
use crate::storage;

use anyhow::Result;
use std::path::PathBuf;

pub(crate) struct SettingsService {
    database: PathBuf,
}
impl SettingsService {
    pub(crate) fn new(database: PathBuf) -> Self {
        Self { database }
    }
}

pub(crate) async fn preferences_load(state: &SettingsService) -> Result<preferences::Preferences> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || super::repository::load(&storage::open(&path)?)).await?
}

pub(crate) async fn preferences_save(
    state: &SettingsService,
    preferences: preferences::Preferences,
) -> Result<()> {
    preferences.validate()?;
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<()> {
        super::repository::save(&mut storage::open(&path)?, &preferences)
    })
    .await?
}
