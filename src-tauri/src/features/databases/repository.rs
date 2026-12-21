use super::ConnectionConfig;
use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;

pub(super) fn open(path: &std::path::Path) -> Result<Connection> {
    let db = crate::storage::open(path)?;
    // Optional module tables do not change the shared schema version.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS mysql_connections (
            id TEXT PRIMARY KEY, config TEXT NOT NULL
        );",
    )?;
    Ok(db)
}

pub(super) fn list(db: &Connection) -> Result<Vec<ConnectionConfig>> {
    let mut statement = db.prepare("SELECT config FROM mysql_connections ORDER BY json_extract(config, '$.group'), json_extract(config, '$.name')")?;
    statement
        .query_map([], |row| row.get::<_, String>(0))?
        .map(|row| Ok(serde_json::from_str(&row?)?))
        .collect()
}

pub(super) fn get(db: &Connection, id: Uuid) -> Result<ConnectionConfig> {
    let config: Option<String> = db
        .query_row(
            "SELECT config FROM mysql_connections WHERE id = ?1",
            [id.to_string()],
            |row| row.get(0),
        )
        .optional()?;
    Ok(serde_json::from_str(&config.context("MySQL 连接不存在")?)?)
}

pub(super) fn exists(db: &Connection, id: Uuid) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM mysql_connections WHERE id = ?1)",
        [id.to_string()],
        |row| row.get(0),
    )?)
}

pub(super) fn save(db: &Connection, config: &ConnectionConfig) -> Result<()> {
    db.execute(
        "INSERT INTO mysql_connections(id, config) VALUES(?1, ?2) ON CONFLICT(id) DO UPDATE SET config=excluded.config",
        params![config.id.to_string(), serde_json::to_string(config)?],
    )?;
    Ok(())
}

pub(super) fn delete(db: &Connection, id: Uuid) -> Result<()> {
    db.execute(
        "DELETE FROM mysql_connections WHERE id = ?1",
        [id.to_string()],
    )?;
    Ok(())
}
