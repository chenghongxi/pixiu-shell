use uuid::Uuid;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommandHistoryEntry {
    pub id: Uuid,
    pub scope: String,
    pub host_name: String,
    pub host_address: String,
    pub command: String,
    pub use_count: i64,
    pub last_used_at: i64,
}
