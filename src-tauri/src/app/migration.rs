//! 一次性迁移：把旧版本数据搬到新的应用目录。
//!
//! 改 bundle identifier 会同时移动应用数据目录和系统凭据库的服务名，两者都在
//! 首次启动新版本时复制过去。旧目录与旧凭据只读不动，迁移失败只打印日志，
//! 不阻塞启动。

use crate::infra::auth_store::{AI_ACCOUNT, AI_SERVICE, LOCK_SERVICE, PROXY_SERVICE, SSH_SERVICE};
use anyhow::{Context, Result};
use rusqlite::OptionalExtension;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

/// 历史标识，从新到旧排列；迁移时逐个尝试，先命中的优先。
const LEGACY_IDENTIFIERS: [&str; 3] = [
    "com.xiaobai.pixiushell",
    "com.lbemi.pixiu-shell",
    "com.pixiu.shell",
];
/// 最早那版把锁屏哈希放在平台服务下，账户名也不一样。
const LEGACY_SCREEN_LOCK_ACCOUNT: &str = "__pixiu_shell_screen_lock";
const DATABASE: &str = "pixiu-shell.sqlite3";
const KNOWN_HOSTS: &str = "known_hosts";
const MIGRATION_KEY: &str = "migrated_from_legacy_identifier";
/// AI 网关密钥单独记标记：已经迁移过旧目录的用户也要能补搬。
const AI_MIGRATION_KEY: &str = "migrated_ai_gateway_keys";

pub(crate) fn run(directory: &Path, database: &Path, known_hosts: &Path) -> Result<()> {
    let Some(parent) = directory.parent() else {
        return Ok(());
    };
    let Some(legacy) = legacy_directory(parent) else {
        return Ok(());
    };
    let legacy_database = legacy.join(DATABASE);
    if !database.exists() {
        copy_database(&legacy_database, database)?;
    }
    if !known_hosts.exists() {
        if let Some(source) = legacy_known_hosts(parent) {
            std::fs::copy(&source, known_hosts).context("复制 known_hosts 失败")?;
        }
    }
    if !flag(database, MIGRATION_KEY)? {
        migrate_secrets(&legacy_database);
        mark(database, MIGRATION_KEY)?;
    }
    // 网关密钥按 `gateway:{id}` 存放，和 SSH 口令不是同一批，单独补搬。
    if !flag(database, AI_MIGRATION_KEY)? {
        migrate_ai_gateway_keys(&legacy_database);
        mark(database, AI_MIGRATION_KEY)?;
    }
    Ok(())
}

fn legacy_directory(parent: &Path) -> Option<PathBuf> {
    LEGACY_IDENTIFIERS
        .iter()
        .map(|identifier| parent.join(identifier))
        .find(|directory| directory.join(DATABASE).is_file())
}

fn legacy_known_hosts(parent: &Path) -> Option<PathBuf> {
    LEGACY_IDENTIFIERS
        .iter()
        .map(|identifier| parent.join(identifier).join(KNOWN_HOSTS))
        .find(|path| path.is_file())
}

fn copy_database(source: &Path, target: &Path) -> Result<()> {
    // 先 checkpoint：只拷主库文件会丢掉还没落盘的 WAL 事务。
    let connection = rusqlite::Connection::open(source).context("打开旧数据库失败")?;
    let _ = connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    drop(connection);
    std::fs::copy(source, target).context("复制旧数据库失败")?;
    Ok(())
}

fn flag(database: &Path, key: &str) -> Result<bool> {
    let value: Option<String> = crate::storage::open(database)?
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |row| {
            row.get(0)
        })
        .optional()?;
    Ok(value.as_deref() == Some("true"))
}

fn mark(database: &Path, key: &str) -> Result<()> {
    crate::storage::open(database)?.execute(
        "INSERT INTO settings(key,value) VALUES(?1,'true') ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [key],
    )?;
    Ok(())
}

fn migrate_secrets(legacy_database: &Path) {
    let db = match crate::storage::open(legacy_database) {
        Ok(db) => db,
        Err(error) => {
            eprintln!("[pixiu-shell] 跳过旧凭据迁移：{error}");
            return;
        }
    };
    let hosts = host_ids(&db);
    for identifier in LEGACY_IDENTIFIERS {
        // 锁屏哈希：上一版在 `.lock`，最早那版在 `.platform` 下换了账户名。
        let lock = format!("{identifier}.lock");
        report(migrate_entry(
            &lock,
            LOCK_SERVICE,
            crate::features::security::ACCOUNT,
            crate::features::security::ACCOUNT,
        ));
        let platform = format!("{identifier}.platform");
        report(migrate_entry(
            &platform,
            LOCK_SERVICE,
            LEGACY_SCREEN_LOCK_ACCOUNT,
            crate::features::security::ACCOUNT,
        ));
        // AI：老版本单网关的固定账户。
        let ai = format!("{identifier}.ai");
        report(migrate_entry(&ai, AI_SERVICE, AI_ACCOUNT, AI_ACCOUNT));
        let ssh = format!("{identifier}.ssh");
        let proxy = format!("{identifier}.proxy");
        for id in &hosts {
            report(migrate_entry(&ssh, SSH_SERVICE, id, id));
            report(migrate_entry(&proxy, PROXY_SERVICE, id, id));
        }
    }
}

fn host_ids(db: &rusqlite::Connection) -> Vec<String> {
    match db.prepare("SELECT id FROM local_hosts") {
        Ok(mut statement) => statement
            .query_map([], |row| row.get(0))
            .and_then(|rows| rows.collect())
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

/// 旧版把每个 AI 网关的密钥存在 `gateway:{id}` 这个账户名下。
fn migrate_ai_gateway_keys(legacy_database: &Path) {
    let db = match crate::storage::open(legacy_database) {
        Ok(db) => db,
        Err(error) => {
            eprintln!("[pixiu-shell] 跳过旧 AI 密钥迁移：{error}");
            return;
        }
    };
    let gateways = legacy_gateway_ids(&db);
    if gateways.is_empty() {
        return;
    }
    for identifier in LEGACY_IDENTIFIERS {
        let service = format!("{identifier}.ai");
        for gateway in &gateways {
            let account = format!("gateway:{gateway}");
            report(migrate_entry(&service, AI_SERVICE, &account, &account));
        }
    }
}

/// 从旧库的偏好设置里取出网关 id；结构不合预期就当没有网关，不阻塞启动。
fn legacy_gateway_ids(db: &rusqlite::Connection) -> Vec<uuid::Uuid> {
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key='preferences'",
            [],
            |row| row.get(0),
        )
        .optional()
        .unwrap_or(None);
    let Some(raw) = raw else {
        return Vec::new();
    };
    // 只取 id：旧 blob 里其它字段的类型变了也不影响这一步。
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    value
        .get("aiGateways")
        .and_then(|gateways| gateways.as_array())
        .map(|gateways| {
            gateways
                .iter()
                .filter_map(|gateway| gateway.get("id").and_then(|id| id.as_str()))
                .filter_map(|id| uuid::Uuid::parse_str(id).ok())
                .collect::<Vec<uuid::Uuid>>()
        })
        .unwrap_or_default()
}

fn report(result: Result<()>) {
    if let Err(error) = result {
        eprintln!("[pixiu-shell] 迁移旧系统凭据失败：{error}");
    }
}

fn migrate_entry(
    legacy_service: &str,
    service: &str,
    legacy_account: &str,
    account: &str,
) -> Result<()> {
    let source = keyring::Entry::new(legacy_service, legacy_account)?;
    let value = match source.get_password() {
        Ok(value) if !value.is_empty() => Zeroizing::new(value),
        Ok(_) | Err(keyring::Error::NoEntry) => return Ok(()),
        Err(error) => return Err(error).context("读取旧系统凭据失败"),
    };
    // 只拷贝不删除：新版本读不出来时还能回退到旧版本。
    let target = keyring::Entry::new(service, account)?;
    if target.get_password().is_ok() {
        return Ok(());
    }
    target
        .set_password(value.as_str())
        .context("写入新系统凭据失败")
}
