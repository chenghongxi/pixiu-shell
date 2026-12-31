mod model;
mod repository;
mod service;
pub(crate) use model::{LogSettings, McpServer, Preferences, Workspace};
pub(crate) use service::{SettingsService, preferences_load, preferences_save};
pub(crate) fn load(database: &std::path::Path) -> anyhow::Result<Preferences> {
    repository::load(&crate::storage::open(database)?)
}
