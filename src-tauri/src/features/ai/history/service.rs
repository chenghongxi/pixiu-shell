use super::{model::Conversation, repository};
use anyhow::{Result, ensure};
use std::path::PathBuf;
use uuid::Uuid;

pub(crate) struct AiHistoryService {
    database: PathBuf,
}

impl AiHistoryService {
    pub(crate) fn new(database: PathBuf) -> Self {
        Self { database }
    }
}

pub(crate) async fn ai_history_list(state: &AiHistoryService) -> Result<(u32, Vec<Conversation>)> {
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || repository::list(&crate::storage::open(&path)?)).await?
}

pub(crate) async fn ai_history_create(state: &AiHistoryService, item: Conversation) -> Result<()> {
    super::model::validate(&item)?;
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || repository::create(&crate::storage::open(&path)?, item))
        .await?
}

pub(crate) async fn ai_history_update(
    state: &AiHistoryService,
    item: Conversation,
) -> Result<bool> {
    super::model::validate(&item)?;
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || repository::update(&crate::storage::open(&path)?, item))
        .await?
}

pub(crate) async fn ai_history_delete(state: &AiHistoryService, id: Uuid) -> Result<()> {
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || repository::delete(&crate::storage::open(&path)?, id))
        .await?
}

pub(crate) async fn ai_history_retention(state: &AiHistoryService, days: u32) -> Result<()> {
    ensure!((1..=365).contains(&days), "保留期限须为 1 至 365 天");
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || {
        repository::set_retention(&mut crate::storage::open(&path)?, days)
    })
    .await?
}
