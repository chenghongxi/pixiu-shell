use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DatabaseEngine {
    #[default]
    Mysql,
    Postgresql,
    Dameng,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionConfig {
    pub id: Uuid,
    #[serde(default)]
    pub engine: DatabaseEngine,
    pub name: String,
    pub address: String,
    pub port: u16,
    #[serde(default = "default_connect_timeout")]
    pub connect_timeout_seconds: u32,
    #[serde(default)]
    pub io_timeout_seconds: u32,
    pub username: String,
    #[serde(default)]
    pub database: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub note: String,
    pub tls: bool,
    #[serde(default)]
    pub tls_ca: String,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub tags: Vec<String>,
}

fn default_connect_timeout() -> u32 {
    10
}

impl ConnectionConfig {
    pub(super) fn validate(&mut self) -> Result<()> {
        ensure!(self.engine != DatabaseEngine::Dameng, "数据库驱动尚未接入");
        self.name = self.name.trim().into();
        self.address = self.address.trim().into();
        self.username = self.username.trim().into();
        self.database = self.database.trim().into();
        if self.engine == DatabaseEngine::Postgresql && self.database.is_empty() {
            self.database = "postgres".into();
        }
        self.group = self
            .group
            .split('/')
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("/");
        self.tls_ca = self.tls_ca.trim().into();
        self.tags = self
            .tags
            .iter()
            .map(|tag| tag.trim())
            .filter(|tag| !tag.is_empty())
            .map(str::to_string)
            .collect();
        self.tags.sort();
        self.tags.dedup();
        ensure!(!self.id.is_nil(), "连接 ID 无效");
        ensure!(
            !self.name.is_empty() && self.name.len() <= 240,
            "请输入连接名称（最多 240 字节）"
        );
        ensure!(
            !self.address.is_empty() && self.address.len() <= 255,
            "请输入有效的主机地址"
        );
        ensure!(self.port > 0, "端口必须在 1 到 65535 之间");
        ensure!(self.connect_timeout_seconds > 0, "连接超时至少为 1 秒");
        ensure!(
            !self.username.is_empty() && self.username.len() <= 256,
            "请输入有效的用户名"
        );
        ensure!(
            self.database.len() <= 256 && self.group.len() <= 240 && self.note.len() <= 4000,
            "连接配置过长"
        );
        ensure!(
            self.tags.len() <= 32 && self.tags.iter().all(|tag| tag.len() <= 64),
            "标签过多或过长"
        );
        ensure!(
            !self.address.contains(['\0', '/', '\\', '\n', '\r']),
            "主机地址不能包含路径或控制字符"
        );
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InspectRequest {
    pub kind: InspectKind,
    #[serde(default)]
    pub sql: String,
    #[serde(default)]
    pub database: String,
    #[serde(default)]
    pub table: String,
    #[serde(default)]
    pub page: u32,
    #[serde(default = "default_page_size")]
    pub page_size: u32,
    #[serde(default)]
    pub where_clause: String,
    #[serde(default)]
    pub order_by: String,
}

fn default_page_size() -> u32 {
    100
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum InspectKind {
    Explain,
    Databases,
    Tables,
    Objects,
    Data,
    Count,
    Columns,
    Indexes,
    ForeignKeys,
    TableTriggers,
    Partitions,
    TableStatus,
    Ddl,
    ProcedureDdl,
    FunctionDdl,
    TriggerDdl,
    EventDdl,
    Overview,
    GlobalStatus,
    Sessions,
    Variables,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryResult {
    pub columns: Vec<String>,
    pub column_metadata: Vec<ColumnMetadata>,
    pub rows: Vec<Vec<Option<String>>>,
    pub affected_rows: String,
    pub last_insert_id: Option<String>,
    pub elapsed_ms: u128,
    pub truncated: bool,
    pub has_more: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ColumnMetadata {
    pub database: String,
    pub table: String,
    pub name: String,
    pub original_name: String,
    pub column_type: String,
}

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct ExecuteOptions {
    pub execution_id: Option<Uuid>,
    pub max_rows: usize,
}

impl Default for ExecuteOptions {
    fn default() -> Self {
        Self {
            execution_id: None,
            max_rows: 500,
        }
    }
}
