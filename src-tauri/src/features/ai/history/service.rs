use super::{
    model::{Conversation, HistoryPage},
    repository,
};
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

pub(crate) async fn ai_history_list(
    state: &AiHistoryService,
    page: Option<usize>,
) -> Result<HistoryPage> {
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || repository::list(&mut crate::storage::open(&path)?, page))
        .await?
}

pub(crate) async fn ai_history_messages(
    state: &AiHistoryService,
    id: Uuid,
) -> Result<serde_json::Value> {
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || repository::messages(&crate::storage::open(&path)?, id))
        .await?
}

fn sanitize(item: &mut Conversation) {
    use super::super::policy::redact;
    item.title = redact(&item.title);
    fn scrub(value: &mut serde_json::Value) {
        match value {
            serde_json::Value::String(text) => *text = redact(text),
            serde_json::Value::Array(values) => values.iter_mut().for_each(scrub),
            serde_json::Value::Object(fields) => fields.values_mut().for_each(scrub),
            _ => {}
        }
    }
    scrub(&mut item.messages);
}

pub(crate) async fn ai_history_create(
    state: &AiHistoryService,
    mut item: Conversation,
) -> Result<()> {
    sanitize(&mut item);
    super::model::validate(&item)?;
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || repository::create(&crate::storage::open(&path)?, item))
        .await?
}

pub(crate) async fn ai_history_update(
    state: &AiHistoryService,
    mut item: Conversation,
) -> Result<bool> {
    sanitize(&mut item);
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
