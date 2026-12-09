use anyhow::{Context, Result, ensure};
use std::path::Path;

use rusqlite::{Connection, params};

use super::model::*;
use uuid::Uuid;
pub(crate) fn list(connection: &Connection) -> Result<Vec<LocalHost>> {
    let mut statement = connection.prepare("SELECT h.id,h.name,h.address,h.port,h.username,h.group_name,h.identity_id,COALESCE(i.path,h.identity_file),h.note,h.tags,h.tunnels,h.has_password,h.proxy,h.jump_hosts FROM local_hosts h LEFT JOIN ssh_identities i ON i.id=h.identity_id ORDER BY h.group_name,h.name")?;
    let hosts = statement.query_map([], |row| {
        let id: String = row.get(0)?;
        Ok((
            id,
            LocalHost {
                id: None,
                name: row.get(1)?,
                address: row.get(2)?,
                port: row.get(3)?,
                username: row.get(4)?,
                group: row.get(5)?,
                identity_id: row
                    .get::<_, Option<String>>(6)?
                    .map(|id| Uuid::parse_str(&id))
                    .transpose()
                    .map_err(|error| {
                        rusqlite::Error::FromSqlConversionFailure(
                            6,
                            rusqlite::types::Type::Text,
                            Box::new(error),
                        )
                    })?,
                identity_file: row.get(7)?,
                note: row.get(8)?,
                tags: serde_json::from_str(&row.get::<_, String>(9)?).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        9,
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })?,
                tunnels: serde_json::from_str(&row.get::<_, String>(10)?).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        10,
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })?,
                has_password: row.get(11)?,
                jump_hosts: serde_json::from_str(&row.get::<_, String>(13)?).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        13,
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })?,
                jump_chain: vec![],
                proxy: serde_json::from_str(&row.get::<_, String>(12)?).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        12,
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })?,
            },
        ))
    })?;
    hosts
        .map(|row| {
            let (id, mut host) = row?;
            host.id = Some(Uuid::parse_str(&id)?);
            Ok(host)
        })
        .collect()
}

pub(crate) fn save(connection: &Connection, host: LocalHost) -> Result<LocalHost> {
    let tx = connection.unchecked_transaction()?;
    let host = write_host(&tx, host)?;
    tx.commit()?;
    Ok(host)
}

pub(super) fn save_many(connection: &Connection, hosts: Vec<LocalHost>) -> Result<()> {
    let tx = connection.unchecked_transaction()?;
    for host in hosts {
        write_host(&tx, host)?;
    }
    tx.commit()?;
    Ok(())
}

fn write_host(connection: &Connection, mut host: LocalHost) -> Result<LocalHost> {
    if let Some(identity_id) = host.identity_id {
        host.identity_file = connection
            .query_row(
                "SELECT path FROM ssh_identities WHERE id=?1",
                [identity_id.to_string()],
                |row| row.get(0),
            )
            .context("选择的 SSH 身份不存在，请重新选择")?;
    }
    host.validate()?;
    let id = host.id.unwrap_or_else(Uuid::new_v4);
    if !host.group.is_empty() {
        connection.execute(
            "INSERT OR IGNORE INTO host_groups(name) VALUES(?1)",
            [&host.group],
        )?;
    }
    connection.execute("INSERT INTO local_hosts(id,name,address,port,username,group_name,identity_id,identity_file,note,tags,tunnels,has_password,proxy,jump_hosts) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,address=excluded.address,port=excluded.port,username=excluded.username,group_name=excluded.group_name,identity_id=excluded.identity_id,identity_file=excluded.identity_file,note=excluded.note,tags=excluded.tags,tunnels=excluded.tunnels,has_password=excluded.has_password,proxy=excluded.proxy,jump_hosts=excluded.jump_hosts",
        params![id.to_string(),host.name,host.address,host.port,host.username,host.group,host.identity_id.map(|value| value.to_string()),host.identity_file,host.note,serde_json::to_string(&host.tags)?,serde_json::to_string(&host.tunnels)?,host.has_password,serde_json::to_string(&host.proxy)?,serde_json::to_string(&host.jump_hosts)?])?;
    host.id = Some(id);
    Ok(host)
}

pub(crate) fn groups(connection: &Connection) -> Result<Vec<String>> {
    Ok(connection
        .prepare("SELECT name FROM host_groups ORDER BY name")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

/// Matches a group path and every nested child (`a`, `a/b`, `a/b/c`).
fn group_tree_sql(column: &str) -> String {
    format!(
        "substr({column}, 1, length(?1)) = ?1 AND (length({column}) = length(?1) OR substr({column}, length(?1) + 1, 1) = '/')"
    )
}

fn group_tree_exists(connection: &Connection, name: &str) -> Result<bool> {
    Ok(connection.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM host_groups WHERE {})",
            group_tree_sql("name")
        ),
        [name],
        |row| row.get(0),
    )?)
}

fn retarget_group_tree(connection: &Connection, source: &str, destination: &str) -> Result<()> {
    connection.execute(
        &format!(
            "UPDATE local_hosts SET group_name = ?2 || substr(group_name, length(?1) + 1) WHERE {}",
            group_tree_sql("group_name")
        ),
        params![source, destination],
    )?;
    connection.execute(
        &format!(
            "UPDATE host_groups SET name = ?2 || substr(name, length(?1) + 1) WHERE {}",
            group_tree_sql("name")
        ),
        params![source, destination],
    )?;
    Ok(())
}

pub(crate) fn save_group(
    connection: &Connection,
    previous: Option<&str>,
    name: &str,
) -> Result<()> {
    let name = name.trim();
    ensure!(
        !name.is_empty() && name.len() <= 120,
        "分组名称不能为空且不能超过 120 字节"
    );
    let tx = connection.unchecked_transaction()?;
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
        tx.execute("INSERT INTO host_groups(name) VALUES(?1)", [name])?;
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn move_group(connection: &Connection, source: &str, target: &str) -> Result<()> {
    let source = source.trim();
    let target = target.trim();
    ensure!(
        !source.is_empty() && !target.is_empty(),
        "请选择有效的目标文件夹"
    );
    ensure!(
        source != target && !target.starts_with(&format!("{source}/")),
        "不能移动到当前文件夹或其子文件夹"
    );
    let name = source.rsplit('/').next().unwrap_or(source);
    let destination = format!("{target}/{name}");
    ensure!(destination != source, "文件夹已位于该目录下");
    ensure!(
        destination.len() <= 120,
        "移动后的分组路径不能超过 120 字节"
    );

    let tx = connection.unchecked_transaction()?;
    ensure!(group_tree_exists(&tx, source)?, "要移动的文件夹不存在");
    ensure!(
        !group_tree_exists(&tx, &destination)?,
        "目标文件夹中已存在同名目录"
    );
    retarget_group_tree(&tx, source, &destination)?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn delete_group(connection: &Connection, name: &str) -> Result<()> {
    let name = name.trim();
    ensure!(!name.is_empty(), "请选择要删除的文件夹");
    let tx = connection.unchecked_transaction()?;
    ensure!(group_tree_exists(&tx, name)?, "要删除的文件夹不存在");
    tx.execute(
        &format!(
            "UPDATE local_hosts SET group_name='' WHERE {}",
            group_tree_sql("group_name")
        ),
        [name],
    )?;
    tx.execute(
        &format!("DELETE FROM host_groups WHERE {}", group_tree_sql("name")),
        [name],
    )?;
    tx.commit()?;
    Ok(())
}

pub(super) fn delete(connection: &Connection, id: Uuid) -> Result<()> {
    connection.execute("DELETE FROM local_hosts WHERE id=?1", [id.to_string()])?;
    Ok(())
}

pub(super) fn os_observation(
    database: &Path,
    id: Uuid,
) -> Result<Option<(String, String, u16, String)>> {
    use rusqlite::OptionalExtension;
    Ok(crate::storage::open(database)?.query_row(
        "SELECT s.value,h.address,h.port,h.username FROM settings s JOIN local_hosts h ON h.id=?1 WHERE s.key=?2",
        params![id.to_string(),format!("host_os:{id}")],
        |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)),
    ).optional()?)
}
pub(super) fn save_os_observation(database: &Path, host: &LocalHost, value: &str) -> Result<()> {
    let id = host.id.context("主机缺少 ID")?;
    crate::storage::open(database)?.execute(
        "INSERT INTO settings(key,value) SELECT ?1,?2 WHERE EXISTS (SELECT 1 FROM local_hosts WHERE id=?3 AND address=?4 AND port=?5 AND username=?6) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![format!("host_os:{id}"),value,id.to_string(),host.address,host.port,host.username],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::identities::{self, SshIdentity};
    use crate::storage::open;

    fn host() -> LocalHost {
        LocalHost {
            id: None,
            name: "开发机".into(),
            address: "127.0.0.1".into(),
            port: 22,
            username: "ops".into(),
            group: "本地".into(),
            identity_id: None,
            identity_file: String::new(),
            note: String::new(),
            tags: vec![],
            tunnels: vec![],
            has_password: false,
            proxy: None,
            jump_hosts: vec![],
            jump_chain: vec![],
        }
    }

    #[test]
    fn read_connections_do_not_require_a_writer_lock() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("readers.db");
        let writer = open(&path)?;
        writer.execute_batch(
            "BEGIN IMMEDIATE; INSERT INTO settings(key,value) VALUES('pending','uncommitted');",
        )?;
        let (sender, receiver) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            let result = open(&path).and_then(|connection| {
                list(&connection)?;
                groups(&connection)?;
                Ok(())
            });
            let _ = sender.send(result);
        });
        let result = receiver.recv_timeout(std::time::Duration::from_millis(500));
        writer.execute_batch("ROLLBACK;")?;
        reader
            .join()
            .map_err(|_| anyhow::anyhow!("reader panicked"))?;
        result.context("opening a read connection incorrectly waits for a writer")??;
        Ok(())
    }

    #[test]
    fn concurrent_startup_and_reads_keep_all_host_writes() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("startup.db");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(12));
        let workers: Vec<_> = (0..12)
            .map(|index| {
                let path = path.to_path_buf();
                let barrier = std::sync::Arc::clone(&barrier);
                std::thread::spawn(move || -> Result<()> {
                    barrier.wait();
                    let db = open(&path)?;
                    let mut value = host();
                    value.name = format!("host-{index}");
                    save(&db, value)?;
                    for _ in 0..10 {
                        let reader = open(&path)?;
                        list(&reader)?;
                        groups(&reader)?;
                        crate::features::settings::load(&path)?;
                    }
                    Ok(())
                })
            })
            .collect();
        for worker in workers {
            worker
                .join()
                .map_err(|_| anyhow::anyhow!("worker panicked"))??;
        }
        assert_eq!(list(&open(&path)?)?.len(), 12);
        Ok(())
    }

    #[test]
    fn persists_and_updates_without_duplication() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("hosts.db");
        let mut saved = save(&open(&path)?, host())?;
        saved.name = "修改后的名称".into();
        save(&open(&path)?, saved)?;
        let result = list(&open(&path)?)?;
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].name, "修改后的名称");
        Ok(())
    }

    #[tokio::test]
    async fn identity_references_resolve_and_delete_keeps_the_key_path() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let db = open(&directory.path().join("identities.db"))?;
        let path = directory.path().join("id_ed25519");
        std::fs::write(
            &path,
            "-----BEGIN OPENSSH PRIVATE KEY-----\nkey\n-----END OPENSSH PRIVATE KEY-----\n",
        )?;
        let identity = identities::identity_save(
            &identities::IdentityService::new(directory.path().join("identities.db")),
            SshIdentity {
                id: Uuid::new_v4(),
                name: "production".into(),
                path: path.to_string_lossy().into_owned(),
                key_type: String::new(),
                algorithm: String::new(),
                fingerprint: String::new(),
                has_passphrase: false,
            },
        )
        .await?;
        let mut record = host();
        record.identity_id = Some(identity.id);
        let saved = save(&db, record)?;
        assert_eq!(saved.identity_file, identity.path);
        assert_eq!(list(&db)?[0].identity_id, Some(identity.id));
        identities::identity_delete(
            &identities::IdentityService::new(directory.path().join("identities.db")),
            identity.id,
        )
        .await?;
        let restored = list(&db)?.remove(0);
        assert_eq!(restored.identity_id, None);
        assert_eq!(restored.identity_file, identity.path);
        Ok(())
    }

    #[test]
    fn rejects_ssh_option_and_control_character_injection() {
        for address in [
            "-oProxyCommand=touch /tmp/x",
            "host\nother",
            "host;cmd",
            "user@host",
            "",
        ] {
            let mut value = host();
            value.address = address.into();
            assert!(value.validate().is_err());
        }
        let mut value = host();
        value.address = "2001:db8::1".into();
        assert!(value.validate().is_ok());
        value.port = 0;
        assert!(value.validate().is_err());
    }
    #[test]
    fn v1_migration_preserves_hosts_and_group_operations() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("legacy.db");
        let id = Uuid::new_v4().to_string();
        let legacy = Connection::open(&path)?;
        legacy.execute_batch("CREATE TABLE local_hosts(id TEXT PRIMARY KEY,name TEXT,address TEXT,port INTEGER,username TEXT,group_name TEXT,identity_file TEXT,note TEXT); PRAGMA user_version=1;")?;
        legacy.execute(
            "INSERT INTO local_hosts VALUES(?1,'legacy','127.0.0.1',22,'ops','old','','note')",
            [&id],
        )?;
        drop(legacy);
        let db = open(&path)?;
        let mut records = list(&db)?;
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].name, "legacy");
        assert_eq!(groups(&db)?, ["old"]);
        save_group(&db, Some("old"), "production")?;
        assert_eq!(list(&db)?[0].group, "production");
        let mut host = records.remove(0);
        host.group = "production".into();
        host.tags = vec!["Linux".into(), "API".into()];
        host.tunnels = vec![Tunnel {
            kind: "local".into(),
            listen_port: 8080,
            target_host: "127.0.0.1".into(),
            target_port: 80,
        }];
        host.proxy = Some(crate::infra::proxy::Proxy {
            kind: "socks5".into(),
            address: "127.0.0.1".into(),
            port: 1080,
            username: "proxy-user".into(),
            has_password: true,
        });
        save(&db, host)?;
        drop(db);
        let db = open(&path)?;
        assert_eq!(list(&db)?[0].tags, ["Linux", "API"]);
        assert_eq!(list(&db)?[0].tunnels[0].listen_port, 8080);
        let restored = list(&db)?;
        let proxy = restored[0].proxy.as_ref().context("proxy not persisted")?;
        assert_eq!(proxy.address, "127.0.0.1");
        assert_eq!(proxy.port, 1080);
        assert!(proxy.has_password);
        delete_group(&db, "production")?;
        assert_eq!(list(&db)?[0].group, "");
        assert_eq!(list(&db)?.len(), 1);
        save_group(&db, None, "empty")?;
        assert!(groups(&open(&path)?)?.contains(&"empty".into()));
        Ok(())
    }

    #[test]
    fn renaming_a_folder_moves_nested_groups_and_hosts() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let db = open(&directory.path().join("nested-groups.db"))?;
        save_group(&db, None, "prod")?;
        save_group(&db, None, "prod/db")?;
        let mut record = host();
        record.group = "prod/db".into();
        save(&db, record)?;
        save_group(&db, Some("prod"), "online")?;
        assert_eq!(groups(&db)?, ["online", "online/db"]);
        assert_eq!(list(&db)?[0].group, "online/db");
        delete_group(&db, "online")?;
        assert!(groups(&db)?.is_empty());
        assert_eq!(list(&db)?[0].group, "");
        Ok(())
    }

    #[test]
    fn folder_tree_operations_do_not_match_a_shared_prefix() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let db = open(&directory.path().join("group-prefixes.db"))?;
        save_group(&db, None, "prod")?;
        save_group(&db, None, "prod/api")?;
        save_group(&db, None, "production")?;
        let mut prod_host = host();
        prod_host.group = "prod/api".into();
        save(&db, prod_host)?;
        let mut production_host = host();
        production_host.name = "production-host".into();
        production_host.group = "production".into();
        save(&db, production_host)?;

        save_group(&db, Some("prod"), "online")?;
        assert_eq!(groups(&db)?, ["online", "online/api", "production"]);
        assert_eq!(list(&db)?[0].group, "online/api");
        assert_eq!(list(&db)?[1].group, "production");

        delete_group(&db, "online")?;
        assert_eq!(groups(&db)?, ["production"]);
        assert_eq!(list(&db)?[0].group, "");
        assert_eq!(list(&db)?[1].group, "production");
        Ok(())
    }

    #[test]
    fn folder_rename_rejects_missing_or_conflicting_targets() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let db = open(&directory.path().join("group-conflicts.db"))?;
        save_group(&db, None, "prod")?;
        save_group(&db, None, "staging")?;

        assert!(save_group(&db, Some("missing"), "online").is_err());
        assert!(save_group(&db, Some("prod"), "staging").is_err());
        assert_eq!(groups(&db)?, ["prod", "staging"]);
        Ok(())
    }

    #[test]
    fn folder_move_rejects_a_missing_source() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let db = open(&directory.path().join("group-missing-source.db"))?;
        save_group(&db, None, "target")?;

        assert!(move_group(&db, "missing", "target").is_err());
        assert_eq!(groups(&db)?, ["target"]);
        Ok(())
    }

    #[test]
    fn folder_delete_rejects_a_missing_source() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let db = open(&directory.path().join("group-missing-delete.db"))?;
        save_group(&db, None, "existing")?;

        assert!(delete_group(&db, "missing").is_err());
        assert_eq!(groups(&db)?, ["existing"]);
        Ok(())
    }

    #[test]
    fn tunnel_arguments_bind_loopback_and_reject_injection() -> Result<()> {
        let mut tunnel = Tunnel {
            kind: "local".into(),
            listen_port: 8080,
            target_host: "localhost".into(),
            target_port: 80,
        };
        assert_eq!(
            tunnel.arguments()?,
            ("-L", "127.0.0.1:8080:localhost:80".into())
        );
        tunnel.kind = "remote".into();
        assert_eq!(tunnel.arguments()?.0, "-R");
        tunnel.kind = "dynamic".into();
        assert_eq!(tunnel.arguments()?, ("-D", "127.0.0.1:8080".into()));
        tunnel.kind = "local".into();
        tunnel.target_host = "host -oProxyCommand=cmd".into();
        assert!(tunnel.arguments().is_err());
        Ok(())
    }
}
