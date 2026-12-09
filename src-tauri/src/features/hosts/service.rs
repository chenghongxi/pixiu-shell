use crate::infra::{credentials, proxy};

use crate::storage;

use anyhow::{Context, Result, ensure};

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use uuid::Uuid;

use super::LocalHost;
use super::import::*;
use super::importers::template::{write_batch_import_template, write_yaml_batch_import_template};
pub(crate) struct HostService {
    pub(super) database: PathBuf,
    pub(super) known_hosts: PathBuf,
}

impl HostService {
    pub(crate) fn new(database: PathBuf, known_hosts: PathBuf) -> Self {
        Self {
            database,
            known_hosts,
        }
    }
}

pub(crate) async fn local_hosts(state: &HostService) -> Result<Vec<LocalHost>> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || super::repository::list(&storage::open(&path)?)).await?
}

pub(crate) async fn save_host(
    state: &HostService,
    mut host: LocalHost,
    password: Option<String>,
    clear_password: Option<bool>,
    proxy_password: Option<String>,
    clear_proxy_password: Option<bool>,
) -> Result<(LocalHost, Vec<Uuid>)> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<(LocalHost, Vec<Uuid>)> {
        host.validate()?;
        let db = storage::open(&path)?;
        let mut hosts = super::repository::list(&db)?;
        let existing = hosts
            .iter()
            .find(|item| item.id == host.id && host.id.is_some());
        host.has_password = existing.is_some_and(|item| item.has_password);
        let id = *host.id.get_or_insert_with(Uuid::new_v4);
        hosts.retain(|item| item.id != host.id);
        hosts.push(host.clone());
        for item in &hosts {
            super::route::resolve(item.clone(), &hosts)?;
        }
        let affected = super::route::dependents(id, &hosts);
        let password = password.map(zeroize::Zeroizing::new);
        let update = password.as_ref().is_some_and(|value| !value.is_empty())
            || clear_password == Some(true);
        let old = if update { credentials::read(id)? } else { None };
        let old_proxy = proxy::password(id)?;
        let proxy_password = proxy_password.map(zeroize::Zeroizing::new);
        let proxy_update = clear_proxy_password == Some(true)
            || proxy_password
                .as_ref()
                .is_some_and(|value| !value.is_empty());
        let saved = (|| -> Result<LocalHost> {
            if clear_password == Some(true) {
                credentials::delete(id)?;
                host.has_password = false;
            } else if let Some(password) = password.as_ref().filter(|value| !value.is_empty()) {
                credentials::write(id, password)?;
                host.has_password = true;
            }
            if clear_proxy_password == Some(true) {
                proxy::set_password(id, None)?;
            } else if let Some(value) = proxy_password.as_ref().filter(|value| !value.is_empty()) {
                proxy::set_password(id, Some(value))?;
            }
            if let Some(config) = &mut host.proxy {
                config.has_password = clear_proxy_password != Some(true)
                    && (proxy_password
                        .as_ref()
                        .is_some_and(|value| !value.is_empty())
                        || old_proxy.is_some());
            }
            super::repository::save(&db, host)
        })();
        match saved {
            Ok(host) => Ok((host, affected)),
            Err(error) => {
                if proxy_update {
                    proxy::set_password(id, old_proxy.as_deref().map(String::as_str))?;
                }
                if update {
                    match old {
                        Some(old) => credentials::write(id, &old)?,
                        None => credentials::delete(id)?,
                    }
                }
                Err(error)
            }
        }
    })
    .await?
}

pub(crate) async fn duplicate_host(
    state: &HostService,
    id: Uuid,
    name: String,
) -> Result<LocalHost> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<LocalHost> {
        let db = storage::open(&path)?;
        let mut host = super::repository::list(&db)?
            .into_iter()
            .find(|item| item.id == Some(id))
            .context("主机不存在")?;
        let password = credentials::read(id)?;
        let proxy_password = proxy::password(id)?;
        host.name = name;
        host.validate()?;
        let new_id = Uuid::new_v4();
        host.id = Some(new_id);
        host.has_password = password.as_ref().is_some_and(|value| !value.is_empty());
        if let Some(config) = &mut host.proxy {
            config.has_password = proxy_password
                .as_ref()
                .is_some_and(|value| !value.is_empty());
        }
        let saved = (|| -> Result<LocalHost> {
            if let Some(password) = password.as_ref().filter(|value| !value.is_empty()) {
                credentials::write(new_id, password)?;
            }
            if host
                .proxy
                .as_ref()
                .is_some_and(|config| config.has_password)
            {
                if let Some(value) = proxy_password.as_ref().filter(|value| !value.is_empty()) {
                    proxy::set_password(new_id, Some(value.as_str()))?;
                }
            }
            super::repository::save(&db, host)
        })();
        match saved {
            Ok(host) => Ok(host),
            Err(error) => {
                let _ = credentials::delete(new_id);
                let _ = proxy::set_password(new_id, None);
                Err(error)
            }
        }
    })
    .await?
}

pub(crate) async fn delete_host(state: &HostService, id: Uuid) -> Result<()> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<()> {
        let db = storage::open(&path)?;
        let hosts = super::repository::list(&db)?;
        ensure!(
            !hosts.iter().any(|host| host.jump_hosts.contains(&id)),
            "该主机正在被用作 SSH 跳板，请先解除引用"
        );
        if hosts
            .iter()
            .any(|host| host.id == Some(id) && host.has_password)
        {
            credentials::delete(id)?;
        }
        proxy::set_password(id, None)?;
        super::repository::delete(&db, id)?;
        Ok(())
    })
    .await?
}

pub(crate) async fn groups_list(state: &HostService) -> Result<Vec<String>> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || super::repository::groups(&storage::open(&path)?)).await?
}

pub(crate) async fn group_save(
    state: &HostService,
    previous: Option<String>,
    name: String,
) -> Result<()> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        super::repository::save_group(&storage::open(&path)?, previous.as_deref(), name.trim())
    })
    .await?
}

pub(crate) async fn group_move(state: &HostService, source: String, target: String) -> Result<()> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        super::repository::move_group(&storage::open(&path)?, &source, &target)
    })
    .await?
}

pub(crate) async fn group_delete(state: &HostService, name: String) -> Result<()> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        super::repository::delete_group(&storage::open(&path)?, &name)
    })
    .await?
}

pub(crate) async fn openssh_config_import(
    state: &HostService,
    picked: Option<PathBuf>,
) -> Result<Value> {
    let Some(path) = picked else {
        return Ok(json!({"cancelled": true, "count": 0}));
    };
    let database = state.database.to_path_buf();
    let count =
        tokio::task::spawn_blocking(move || import_openssh_config(&path, &database)).await??;
    Ok(json!({"cancelled": false, "count": count}))
}

pub(crate) async fn batch_hosts_preview(
    state: &HostService,
    picked: Option<PathBuf>,
) -> Result<Option<BatchImportPreview>> {
    let Some(path) = picked else {
        return Ok(None);
    };
    let database = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        prepare_batch_import(&path, &database).map(|value| value.preview)
    })
    .await?
    .map(Some)
}

pub(crate) async fn batch_hosts_import(state: &HostService, path: String) -> Result<Value> {
    let database = state.database.to_path_buf();
    let count = tokio::task::spawn_blocking(move || {
        let prepared = prepare_batch_import(Path::new(&path), &database)?;
        save_batch_hosts(&database, prepared.hosts)
    })
    .await??;
    Ok(json!({"cancelled": false, "count": count}))
}

pub(crate) async fn batch_hosts_template_save(
    format: String,
    saved: Option<PathBuf>,
) -> Result<Value> {
    ensure!(
        matches!(format.as_str(), "excel" | "yaml"),
        "不支持的模板格式"
    );
    let Some(path) = saved else {
        return Ok(json!({"cancelled": true}));
    };
    tokio::task::spawn_blocking(move || match format.as_str() {
        "excel" => write_batch_import_template(&path),
        "yaml" => write_yaml_batch_import_template(&path),
        _ => unreachable!("template format is validated before saving"),
    })
    .await??;
    Ok(json!({"cancelled": false}))
}

pub(crate) async fn host_import_sources() -> Result<Value> {
    let sources = tokio::task::spawn_blocking(super::importers::probe).await?;
    Ok(json!({ "sources": sources }))
}

pub(crate) async fn host_import_scan(
    state: &HostService,
    source: String,
    dir: Option<String>,
) -> Result<super::importers::ScanResult> {
    let Some(source) = super::importers::Source::parse(&source) else {
        return Err(anyhow::anyhow!("不支持的导入来源"));
    };
    let database = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        super::importers::scan(
            &super::import::existing_keys(&storage::open(&database)?)?,
            source,
            dir.as_deref().map(Path::new),
        )
    })
    .await?
}

pub(crate) async fn host_import_commit(
    state: &HostService,
    sessions: Vec<super::importers::ImportedSession>,
) -> Result<super::import::CommitResult> {
    let database = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || super::import::commit(&database, sessions)).await?
}

/// 解析用户上传的会话文件，只读不落库。
pub(crate) async fn host_import_scan_files(
    state: &HostService,
    paths: Vec<String>,
) -> Result<super::importers::ScanResult> {
    let database = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let paths: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
        super::importers::scan_files(
            &super::import::existing_keys(&storage::open(&database)?)?,
            &paths,
        )
    })
    .await?
}

pub(crate) async fn local_connectivity_test(
    state: &HostService,
    mut host: LocalHost,
    password: Option<String>,
    proxy_password: Option<String>,
) -> Result<Value> {
    let known = state.known_hosts.to_path_buf();
    let database = state.database.to_path_buf();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    tokio::task::spawn_blocking(move || {
        if host.name.trim().is_empty() {
            host.name = "连接检测".into();
        }
        let password = password.map(zeroize::Zeroizing::new);
        let proxy_password = proxy_password.map(zeroize::Zeroizing::new);
        let result = super::list(&database)
            .and_then(|hosts| super::route::resolve(host, &hosts))
            .and_then(|host| {
                crate::infra::ssh::connect_session_with_timeouts(
                    &host,
                    &known,
                    password.as_deref().map(String::as_str),
                    proxy_password.as_deref().map(String::as_str),
                    None,
                    crate::infra::proxy::ConnectionTimeouts {
                        resolve: Some(std::time::Duration::from_secs(2)),
                        connect: std::time::Duration::from_secs(2),
                        io: std::time::Duration::from_secs(8),
                    },
                )
            });
        report_connectivity_result(sender, result);
    });
    receiver.await??;
    Ok(json!({"status":"success","message":"SSH 连通正常"}))
}

pub(super) fn report_connectivity_result<T>(
    sender: tokio::sync::oneshot::Sender<Result<()>>,
    result: Result<T>,
) {
    match result {
        Ok(connection) => {
            let _ = sender.send(Ok(()));
            drop(connection);
        }
        Err(error) => {
            let _ = sender.send(Err(error));
        }
    }
}
