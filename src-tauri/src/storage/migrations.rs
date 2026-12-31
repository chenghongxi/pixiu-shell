use anyhow::{Result, ensure};

use rusqlite::{Connection, TransactionBehavior};

static MIGRATION_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

const SCHEMA_VERSION: u32 = 8;
pub(super) fn run(connection: &mut Connection) -> Result<()> {
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    ensure!(
        version <= SCHEMA_VERSION,
        "数据库版本较新，请升级 Pixiu Shell"
    );
    if version == SCHEMA_VERSION {
        return Ok(());
    }
    let _migration = MIGRATION_LOCK
        .lock()
        .map_err(|_| anyhow::anyhow!("数据库初始化锁不可用"))?;
    // Another startup command may have completed migration while we waited.
    let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == SCHEMA_VERSION {
        return Ok(());
    }
    connection.pragma_update(None, "journal_mode", "WAL")?;
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS local_hosts (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, address TEXT NOT NULL,
            port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535), username TEXT NOT NULL,
            group_name TEXT NOT NULL, identity_file TEXT NOT NULL, note TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS workspaces (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, layout TEXT NOT NULL,
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ai_conversations (
            id TEXT PRIMARY KEY, target TEXT, host_name TEXT NOT NULL,
            title TEXT NOT NULL, messages TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ai_conversations_updated_at ON ai_conversations(updated_at);
        CREATE TABLE IF NOT EXISTS host_groups(name TEXT PRIMARY KEY CHECK(length(name)>0));
        CREATE TABLE IF NOT EXISTS ssh_identities (
            id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, path TEXT NOT NULL UNIQUE,
            key_type TEXT NOT NULL, fingerprint TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS command_history (
            id TEXT PRIMARY KEY,
            scope TEXT NOT NULL,
            host_name TEXT NOT NULL,
            host_address TEXT NOT NULL,
            command TEXT NOT NULL,
            use_count INTEGER NOT NULL DEFAULT 1,
            last_used_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS command_history_scope_command ON command_history(scope, command);
        CREATE INDEX IF NOT EXISTS command_history_last_used ON command_history(last_used_at DESC);",
    )?;
    let columns: Vec<String> = {
        let mut statement = tx.prepare("PRAGMA table_info(local_hosts)")?;
        statement
            .query_map([], |row| row.get(1))?
            .collect::<rusqlite::Result<_>>()?
    };
    for (name, definition) in [
        ("proxy", "TEXT NOT NULL DEFAULT 'null'"),
        ("tags", "TEXT NOT NULL DEFAULT '[]'"),
        ("tunnels", "TEXT NOT NULL DEFAULT '[]'"),
        ("has_password", "INTEGER NOT NULL DEFAULT 0"),
        ("identity_id", "TEXT"),
        ("jump_hosts", "TEXT NOT NULL DEFAULT '[]'"),
    ] {
        if !columns.iter().any(|column| column == name) {
            tx.execute_batch(&format!(
                "ALTER TABLE local_hosts ADD COLUMN {name} {definition}"
            ))?;
        }
    }
    tx.execute_batch("INSERT OR IGNORE INTO host_groups(name) SELECT DISTINCT group_name FROM local_hosts WHERE group_name<>'';")?;
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    tx.commit()?;
    Ok(())
}
