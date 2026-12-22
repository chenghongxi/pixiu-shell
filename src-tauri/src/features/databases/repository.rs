use super::ConnectionConfig;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;

pub(super) fn open(path: &std::path::Path) -> Result<Connection> {
    let db = crate::storage::open(path)?;
    // Optional module tables do not change the shared schema version.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS mysql_connections (
            id TEXT PRIMARY KEY, config TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mysql_groups (
            name TEXT PRIMARY KEY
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

fn group_tree_sql(column: &str) -> String {
    format!(
        "substr({column}, 1, length(?1)) = ?1 AND (length({column}) = length(?1) OR substr({column}, length(?1) + 1, 1) = '/')"
    )
}

fn group_tree_exists(db: &Connection, name: &str) -> Result<bool> {
    Ok(db.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM mysql_groups WHERE {})",
            group_tree_sql("name")
        ),
        [name],
        |row| row.get(0),
    )?)
}

fn rewrite_connection_groups(
    db: &Connection,
    source: &str,
    destination: Option<&str>,
) -> Result<()> {
    let prefix = format!("{source}/");
    for mut connection in list(db)? {
        let next = if connection.group == source {
            destination.unwrap_or("").to_string()
        } else if connection.group.starts_with(&prefix) {
            match destination {
                Some(dest) => format!("{dest}{}", &connection.group[source.len()..]),
                None => String::new(),
            }
        } else {
            continue;
        };
        if next == connection.group {
            continue;
        }
        connection.group = next;
        save(db, &connection)?;
    }
    Ok(())
}

fn retarget_group_tree(db: &Connection, source: &str, destination: &str) -> Result<()> {
    rewrite_connection_groups(db, source, Some(destination))?;
    db.execute(
        &format!(
            "UPDATE mysql_groups SET name = ?2 || substr(name, length(?1) + 1) WHERE {}",
            group_tree_sql("name")
        ),
        params![source, destination],
    )?;
    Ok(())
}

pub(super) fn groups(db: &Connection) -> Result<Vec<String>> {
    Ok(db
        .prepare("SELECT name FROM mysql_groups ORDER BY name")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) fn save_group(
    db: &Connection,
    previous: Option<&str>,
    name: &str,
) -> Result<()> {
    let name = name.trim();
    ensure!(
        !name.is_empty() && name.len() <= 120,
        "分组名称不能为空且不能超过 120 字节"
    );
    let tx = db.unchecked_transaction()?;
    if let Some(previous) = previous.map(str::trim).filter(|value| !value.is_empty()) {
        if previous != name {
            ensure!(group_tree_exists(&tx, previous)?, "要重命名的文件夹不存在");
            ensure!(
                !name.starts_with(&format!("{previous}/")),
                "不能把文件夹重命名到自身的子路径"
            );
            ensure!(!group_tree_exists(&tx, name)?, "已存在同名文件夹");
            retarget_group_tree(&tx, previous, name)?;
        }
    } else {
        tx.execute("INSERT INTO mysql_groups(name) VALUES(?1)", [name])?;
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn delete_group(db: &Connection, name: &str) -> Result<()> {
    let name = name.trim();
    ensure!(!name.is_empty(), "请选择要删除的文件夹");
    let tx = db.unchecked_transaction()?;
    ensure!(group_tree_exists(&tx, name)?, "要删除的文件夹不存在");
    rewrite_connection_groups(&tx, name, None)?;
    tx.execute(
        &format!("DELETE FROM mysql_groups WHERE {}", group_tree_sql("name")),
        [name],
    )?;
    tx.commit()?;
    Ok(())
}
