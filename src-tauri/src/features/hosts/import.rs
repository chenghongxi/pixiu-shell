use crate::storage;
use std::collections::HashSet;

use anyhow::{Context, Result, ensure};

use std::path::Path;

use serde::Serialize;

use zeroize::Zeroizing;

use super::importers::template::*;
use super::importers::{ImportedSession, MAX_SESSIONS, session_key, to_local_host};
use rusqlite::Connection;
/// 模板导入的单次行数上限：仅用于挡住误传的超大文件，正常模板远小于此值。
pub(crate) const MAX_IMPORT_ROWS: usize = 10_000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BatchImportPreview {
    pub(super) path: String,
    pub(super) valid: Vec<BatchImportPreviewRow>,
    pub(super) skipped: Vec<BatchImportSkippedRow>,
    pub(super) invalid: Vec<BatchImportInvalidRow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BatchImportPreviewRow {
    pub(super) row: usize,
    pub(super) name: String,
    pub(super) address: String,
    pub(super) username: String,
    pub(super) port: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BatchImportSkippedRow {
    pub(super) row: usize,
    pub(super) name: String,
    pub(super) address: String,
    pub(super) reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BatchImportInvalidRow {
    pub(super) row: usize,
    pub(super) name: String,
    pub(super) address: String,
    pub(super) reason: String,
}

pub(crate) struct PreparedBatchImport {
    pub(super) preview: BatchImportPreview,
    pub(super) hosts: Vec<BatchImportHost>,
}

pub(crate) fn prepare_batch_import(path: &Path, database: &Path) -> Result<PreparedBatchImport> {
    let hosts = import_batch_file(path)?;
    ensure!(!hosts.is_empty(), "导入文件中没有主机记录");
    ensure!(
        hosts.len() <= MAX_IMPORT_ROWS,
        "单次最多导入 {MAX_IMPORT_ROWS} 台主机"
    );

    let existing_addresses: std::collections::HashSet<_> =
        super::repository::list(&storage::open(database)?)?
            .into_iter()
            .map(|host| host.address.trim().to_ascii_lowercase())
            .collect();
    let mut addresses = std::collections::HashSet::new();
    let mut valid = Vec::new();
    let mut preview = BatchImportPreview {
        path: path.to_string_lossy().into_owned(),
        valid: Vec::new(),
        skipped: Vec::new(),
        invalid: Vec::new(),
    };

    for (index, input) in hosts.into_iter().enumerate() {
        let row = index + 2;
        let host = match input.local_host(row) {
            Ok(host) => host,
            Err(error) => {
                preview.invalid.push(BatchImportInvalidRow {
                    row,
                    name: input.name.trim().into(),
                    address: input.ip.trim().into(),
                    reason: error.to_string(),
                });
                continue;
            }
        };
        let address_key = host.address.to_ascii_lowercase();
        let reason = if existing_addresses.contains(&address_key) {
            Some("主机列表中 IP 已存在")
        } else if !addresses.insert(address_key) {
            Some("文件内 IP 重复")
        } else {
            None
        };
        if let Some(reason) = reason {
            preview.skipped.push(BatchImportSkippedRow {
                row,
                name: host.name,
                address: host.address,
                reason: reason.into(),
            });
            continue;
        }
        preview.valid.push(BatchImportPreviewRow {
            row,
            name: host.name,
            address: host.address,
            username: host.username,
            port: host.port,
        });
        valid.push(input);
    }
    Ok(PreparedBatchImport {
        preview,
        hosts: valid,
    })
}

pub(crate) fn save_batch_hosts(path: &Path, mut hosts: Vec<BatchImportHost>) -> Result<usize> {
    ensure!(!hosts.is_empty(), "导入文件中没有主机记录");
    ensure!(
        hosts.len() <= MAX_IMPORT_ROWS,
        "单次最多导入 {MAX_IMPORT_ROWS} 台主机"
    );
    let prepared: Vec<_> = hosts
        .iter()
        .enumerate()
        .map(|(index, host)| host.local_host(index + 2))
        .collect::<Result<_>>()?;
    let db = storage::open(path)?;
    let mut saved = Vec::new();
    let result = (|| -> Result<()> {
        for (host, input) in prepared.into_iter().zip(hosts.iter_mut()) {
            let id = host.id.context("导入主机缺少 ID")?;
            let password = Zeroizing::new(std::mem::take(&mut input.ssh_password));
            if !password.is_empty() {
                crate::infra::credentials::write(id, &password)?;
            }
            if let Err(error) = super::repository::save(&db, host) {
                if !password.is_empty() {
                    let _ = crate::infra::credentials::delete(id);
                }
                return Err(error);
            }
            saved.push(id);
        }
        Ok(())
    })();
    if let Err(error) = result {
        for id in saved {
            let _ = crate::infra::credentials::delete(id);
            let _ = super::repository::delete(&db, id);
        }
        return Err(error);
    }
    Ok(hosts.len())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommitResult {
    pub(super) imported: usize,
    pub(super) skipped: usize,
    /// 会话里带密码但未迁移的主机数，前端据此提示补录。
    pub(super) needs_password: usize,
}

/// 把前端勾选的会话写入主机列表，已存在的按三元组跳过。
pub(crate) fn commit(database: &Path, sessions: Vec<ImportedSession>) -> Result<CommitResult> {
    ensure!(!sessions.is_empty(), "没有选择要导入的主机");
    ensure!(
        sessions.len() <= MAX_SESSIONS,
        "一次最多导入 {MAX_SESSIONS} 台主机"
    );
    let db = storage::open(database)?;
    let mut seen = existing_keys(&db)?;
    let mut imported = 0;
    let mut skipped = 0;
    let mut needs_password = 0;
    let mut saved: Vec<Uuid> = Vec::new();
    let result = (|| -> Result<()> {
        for session in &sessions {
            if !seen.insert(session_key(
                &session.address,
                session.port,
                &session.username,
            )) {
                skipped += 1;
                continue;
            }
            let host = to_local_host(session)?;
            let id = host.id.context("导入主机缺少 ID")?;
            super::repository::save(&db, host)?;
            saved.push(id);
            imported += 1;
            if session
                .warnings
                .iter()
                .any(|warning| warning.contains("密码"))
            {
                needs_password += 1;
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        for id in saved {
            let _ = super::repository::delete(&db, id);
        }
        return Err(error);
    }
    Ok(CommitResult {
        imported,
        skipped,
        needs_password,
    })
}

pub(super) fn existing_keys(connection: &Connection) -> Result<HashSet<String>> {
    Ok(super::repository::list(connection)?
        .into_iter()
        .map(|host| session_key(&host.address, host.port, &host.username))
        .collect())
}

pub(super) fn import_openssh_config(path: &Path, database: &Path) -> Result<usize> {
    let hosts = super::importers::openssh::parse(path)?;
    let db = storage::open(database)?;
    let count = hosts.len();
    for host in &hosts {
        super::route::resolve(host.clone(), &hosts)?;
    }
    super::repository::save_many(&db, hosts)?;
    Ok(count)
}
use uuid::Uuid;

#[cfg(test)]
mod tests {
    use super::super::service::report_connectivity_result;
    use super::*;

    #[test]
    fn connectivity_result_is_sent_before_connection_cleanup() {
        struct Connection {
            receiver: tokio::sync::oneshot::Receiver<Result<()>>,
            reported: std::sync::Arc<std::sync::atomic::AtomicBool>,
        }

        impl Drop for Connection {
            fn drop(&mut self) {
                self.reported.store(
                    matches!(self.receiver.try_recv(), Ok(Ok(()))),
                    std::sync::atomic::Ordering::SeqCst,
                );
            }
        }

        let (sender, receiver) = tokio::sync::oneshot::channel();
        let reported = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        report_connectivity_result(
            sender,
            Ok(Connection {
                receiver,
                reported: reported.clone(),
            }),
        );
        assert!(reported.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn connectivity_failure_is_reported() {
        let (sender, mut receiver) = tokio::sync::oneshot::channel();
        report_connectivity_result::<()>(sender, Err(anyhow::anyhow!("认证失败")));
        assert_eq!(
            receiver.try_recv().unwrap().unwrap_err().to_string(),
            "认证失败"
        );
    }

    #[test]
    fn parses_yaml_batch_import_records() -> Result<()> {
        let document: BatchImportDocument = serde_yaml::from_str(
            r#"hosts:
  - name: app-prod
    ip: 10.20.30.40
    ssh_user: deploy
    ssh_port: 2222
    ssh_password: secret
    group: production"#,
        )?;
        assert_eq!(document.hosts.len(), 1);
        let host = document.hosts[0].local_host(2)?;
        assert_eq!(host.name, "app-prod");
        assert_eq!(host.address, "10.20.30.40");
        assert_eq!(host.port, 2222);
        assert_eq!(host.group, "production");
        assert!(host.has_password);
        Ok(())
    }

    #[test]
    fn defaults_batch_import_port_to_ssh_default() -> Result<()> {
        let host = BatchImportHost {
            name: "app-dev".into(),
            ip: "10.20.30.40".into(),
            ssh_user: "ops".into(),
            ..Default::default()
        }
        .local_host(2)?;
        assert_eq!(host.port, 22);
        assert!(!host.has_password);
        Ok(())
    }

    #[test]
    fn writes_an_importable_excel_template() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("hosts.xlsx");
        write_batch_import_template(&path)?;
        let hosts = import_excel(&path)?;
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].name, "web-server-01");
        assert_eq!(hosts[1].group, "预发布");
        Ok(())
    }

    #[test]
    fn writes_an_importable_yaml_template() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("hosts.yaml");
        write_yaml_batch_import_template(&path)?;
        let hosts = import_batch_file(&path)?;
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].name, "web-server-01");
        assert_eq!(hosts[1].group, "预发布");
        Ok(())
    }

    #[test]
    fn rejects_legacy_yaml_batch_import_fields() {
        let result = serde_yaml::from_str::<BatchImportDocument>(
            r#"hosts:
  - Host: app-prod
    HostName: 10.20.30.40
    User: deploy"#,
        );
        assert!(result.is_err());
    }
}
