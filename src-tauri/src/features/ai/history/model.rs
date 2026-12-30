use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationSummary {
    pub(super) id: Uuid,
    pub(super) sequence: i64,
    pub(super) target: Option<Value>,
    pub(super) host_name: String,
    pub(super) title: String,
    pub(super) updated_at: i64,
}

#[derive(Serialize)]
pub(crate) struct HistoryPage {
    pub(super) days: u32,
    pub(super) items: Vec<ConversationSummary>,
    pub(super) total: usize,
    pub(super) page: usize,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Conversation {
    pub(super) id: Uuid,
    pub(super) target: Option<Value>,
    pub(super) host_name: String,
    pub(super) title: String,
    pub(super) messages: Value,
    pub(super) updated_at: i64,
}

pub(super) fn validate(item: &Conversation) -> Result<()> {
    ensure!(
        !item.title.trim().is_empty() && item.title.len() <= 512,
        "会话标题无效"
    );
    ensure!(item.host_name.len() <= 512, "主机名称过长");
    ensure!(item.messages.is_array(), "会话内容无效");
    ensure!(
        serde_json::to_vec(&item.messages)?.len() <= 4 * 1024 * 1024,
        "会话内容超过 4 MB"
    );
    ensure!(
        item.target.as_ref().is_none_or(Value::is_object),
        "会话主机无效"
    );
    Ok(())
}
