use super::operations as files;
use crate::features::terminal::Target;
use crate::infra::events::EventSink;

use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc};
use uuid::Uuid;

pub(crate) struct FilesService {
    database: PathBuf,
    known_hosts: PathBuf,
    transfers: super::transfers::Transfers,
    pool: Arc<super::pool::SftpPool>,
    pub(crate) queue: Arc<super::TransferQueue>,
}
impl FilesService {
    pub(crate) fn new(database: PathBuf, known_hosts: PathBuf) -> Self {
        Self {
            queue: super::queue::TransferQueue::new(database.clone(), known_hosts.clone()),
            database,
            known_hosts,
            transfers: Default::default(),
            pool: Default::default(),
        }
    }
}

pub(crate) async fn file_list(state: &FilesService, target: Target, path: String) -> Result<Value> {
    files::validate_path(&path)?;
    match target {
        Target::Shell => Err(anyhow::anyhow!("本机 Shell 请使用系统文件管理器")),
        Target::Local { id } => {
            let database = state.database.to_path_buf();
            let known = state.known_hosts.to_path_buf();
            let pool = Arc::clone(&state.pool);
            tokio::task::spawn_blocking(move || -> Result<Value> {
                pool.with_sftp(id, &database, &known, |sftp| {
                    Ok(serde_json::to_value(files::list(sftp, &path)?)?)
                })
            })
            .await?
        }
    }
}

pub(crate) async fn file_upload(
    state: &FilesService,
    target: Target,
    directory: String,
    picked: Option<PathBuf>,
) -> Result<Value> {
    files::validate_path(&directory)?;

    let Some(source) = picked else {
        return Ok(json!({"cancelled":true}));
    };
    let name = source
        .file_name()
        .and_then(|value| value.to_str())
        .context("本地文件名无效")?;
    let remote = format!("{}/{}", directory.trim_end_matches('/'), name);
    files::validate_path(&remote)?;
    let database = state.database.to_path_buf();
    let known = state.known_hosts.to_path_buf();
    let pool = Arc::clone(&state.pool);
    match target {
        Target::Shell => return Err(anyhow::anyhow!("本机 Shell 请使用系统文件管理器")),
        Target::Local { id } => {
            tokio::task::spawn_blocking(move || -> Result<()> {
                pool.with_sftp(id, &database, &known, |sftp| {
                    files::upload(sftp, &remote, &source)
                })
            })
            .await??;
        }
    }
    Ok(json!({"cancelled":false}))
}

pub(crate) async fn file_download(
    state: &FilesService,
    target: Target,
    path: String,
    picked: Option<PathBuf>,
) -> Result<Value> {
    files::validate_path(&path)?;

    let Some(destination) = picked else {
        return Ok(json!({"cancelled":true}));
    };
    let bytes = match target {
        Target::Shell => return Err(anyhow::anyhow!("本机 Shell 请使用系统文件管理器")),
        Target::Local { id } => {
            let database = state.database.to_path_buf();
            let known = state.known_hosts.to_path_buf();
            let pool = Arc::clone(&state.pool);
            tokio::task::spawn_blocking(move || -> Result<Vec<u8>> {
                pool.with_sftp(id, &database, &known, |sftp| files::download(sftp, &path))
            })
            .await??
        }
    };
    tokio::task::spawn_blocking(move || {
        crate::infra::filesystem::write_download(&destination, &bytes)
    })
    .await??;
    Ok(json!({"cancelled":false}))
}

pub(crate) async fn file_transfer_cancel(state: &FilesService, id: uuid::Uuid) -> Result<()> {
    state.transfers.cancel(id);
    Ok(())
}

pub(crate) async fn file_upload_progress(
    state: &FilesService,
    target: Target,
    directory: String,
    id: uuid::Uuid,
    channel: EventSink<Value>,
    picked: Option<PathBuf>,
) -> Result<Value> {
    files::validate_path(&directory)?;

    let Some(source) = picked else {
        return Ok(json!({"cancelled":true}));
    };
    let name = source
        .file_name()
        .and_then(|value| value.to_str())
        .context("本地文件名无效")?;
    let remote = format!("{}/{}", directory.trim_end_matches('/'), name);
    files::validate_path(&remote)?;
    let Target::Local { id: host } = target else {
        return Err(anyhow::anyhow!("此传输模式仅适用于离线 SFTP 主机"));
    };
    let transfer = state.transfers.register(id)?;
    let cancelled = Arc::clone(&transfer.cancelled);
    let database = state.database.to_path_buf();
    let known = state.known_hosts.to_path_buf();
    let pool = Arc::clone(&state.pool);
    let event_channel = channel.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<()> {
        pool.with_sftp(host, &database, &known, |sftp| {
            files::upload_with_progress(sftp, &remote, &source, &cancelled, |transferred, total| {
                event_channel.send(
                    json!({"eventType":"progress","payload":{"transferred":transferred,"total":total}}),
                )?;
                Ok(())
            })
        })
    })
    .await
    ?;
    drop(transfer);
    result?;
    channel.send(json!({"eventType":"completed"}))?;
    Ok(json!({"cancelled":false}))
}

pub(crate) async fn file_download_progress(
    state: &FilesService,
    target: Target,
    path: String,
    id: uuid::Uuid,
    channel: EventSink<Value>,
    picked: Option<PathBuf>,
) -> Result<Value> {
    files::validate_path(&path)?;

    let Some(destination) = picked else {
        return Ok(json!({"cancelled":true}));
    };
    let Target::Local { id: host } = target else {
        return Err(anyhow::anyhow!("此传输模式仅适用于离线 SFTP 主机"));
    };
    let transfer = state.transfers.register(id)?;
    let cancelled = Arc::clone(&transfer.cancelled);
    let database = state.database.to_path_buf();
    let known = state.known_hosts.to_path_buf();
    let pool = Arc::clone(&state.pool);
    let event_channel = channel.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<()> {
        pool.with_sftp(host, &database, &known, |sftp| {
            files::download_to_with_progress(sftp, &path, &destination, &cancelled, |transferred, total| {
                event_channel.send(json!({"eventType":"progress","payload":{"transferred":transferred,"total":total}}))?;
                Ok(())
            })
        })
    }).await?;
    drop(transfer);
    result?;
    channel.send(json!({"eventType":"completed"}))?;
    Ok(json!({"cancelled":false}))
}

pub(crate) async fn file_delete(state: &FilesService, target: Target, path: String) -> Result<()> {
    files::validate_path(&path)?;
    match target {
        Target::Shell => Err(anyhow::anyhow!("本机 Shell 请使用系统文件管理器")),
        Target::Local { id } => {
            let database = state.database.to_path_buf();
            let known = state.known_hosts.to_path_buf();
            let pool = Arc::clone(&state.pool);
            tokio::task::spawn_blocking(move || -> Result<()> {
                pool.with_sftp(id, &database, &known, |sftp| files::delete(sftp, &path))
            })
            .await?
        }
    }
}

pub(crate) async fn file_home(state: &FilesService, target: Target) -> Result<Value> {
    match target {
        Target::Local { .. } => {
            let path = with_local_sftp(state, target, files::home).await?;
            Ok(json!({ "displayPath": files::display_path(&path), "path": path }))
        }
        Target::Shell => Err(anyhow::anyhow!("本机 Shell 请使用系统文件管理器")),
    }
}

pub(crate) async fn file_mkdir(
    state: &FilesService,
    target: Target,
    directory: String,
    name: String,
) -> Result<()> {
    let path = files::join_name(&directory, &name)?;
    with_local_sftp(state, target, move |sftp| files::mkdir(sftp, &path)).await
}

pub(crate) async fn file_rename(
    state: &FilesService,
    target: Target,
    path: String,
    name: String,
) -> Result<()> {
    files::validate_path(&path)?;
    let parent = path
        .rsplit_once('/')
        .map(|(directory, _)| if directory.is_empty() { "/" } else { directory })
        .unwrap_or("/");
    let to = files::join_name(parent, &name)?;
    with_local_sftp(state, target, move |sftp| files::rename(sftp, &path, &to)).await
}

pub(crate) async fn file_chmod(
    state: &FilesService,
    target: Target,
    path: String,
    mode: String,
) -> Result<()> {
    files::validate_path(&path)?;
    let mode = files::parse_mode(&mode)?;
    with_local_sftp(state, target, move |sftp| files::chmod(sftp, &path, mode)).await
}

pub(crate) async fn file_read(
    state: &FilesService,
    target: Target,
    path: String,
) -> Result<Value> {
    files::validate_path(&path)?;
    with_local_sftp(state, target, move |sftp| {
        Ok(serde_json::to_value(super::edit::open(sftp, &path)?)?)
    })
    .await
}

pub(crate) async fn file_write(
    state: &FilesService,
    target: Target,
    path: String,
    content: String,
    expected_revision: String,
) -> Result<Value> {
    files::validate_path(&path)?;
    with_local_sftp(state, target, move |sftp| {
        Ok(serde_json::to_value(super::edit::save(
            sftp,
            &path,
            content.as_bytes(),
            &expected_revision,
        )?)?)
    })
    .await
}

pub(crate) async fn file_close(state: &FilesService, target: Target) -> Result<()> {
    if let Target::Local { id } = target {
        state.invalidate_host(id);
    }
    Ok(())
}

pub(crate) fn download_filename(path: &str, display_name: Option<&str>) -> Result<String> {
    let visible_path = files::display_path(path);
    let fallback = visible_path
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .context("文件名无效")?;
    let name: String = display_name
        .unwrap_or(fallback)
        .chars()
        .map(|ch| {
            if ch.is_control() || "<>:\"/\\|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let name = name.trim_end_matches([' ', '.']);
    Ok(if name.is_empty() { "download" } else { name }.to_owned())
}

fn local_sftp_target(target: &Target) -> Result<uuid::Uuid> {
    match target {
        Target::Local { id } => Ok(*id),
        Target::Shell => Err(anyhow::anyhow!("本机 Shell 请使用系统文件管理器")),
    }
}

async fn with_local_sftp<T: Send + 'static>(
    state: &FilesService,
    target: Target,
    operation: impl Fn(&crate::infra::sftp::Sftp) -> Result<T> + Send + 'static,
) -> Result<T> {
    let id = local_sftp_target(&target)?;
    let database = state.database.to_path_buf();
    let known = state.known_hosts.to_path_buf();
    let pool = Arc::clone(&state.pool);
    tokio::task::spawn_blocking(move || -> Result<T> {
        pool.with_sftp(id, &database, &known, |sftp| operation(sftp))
    })
    .await?
}

impl FilesService {
    pub(crate) fn invalidate_host(&self, id: Uuid) {
        self.pool.invalidate(Some(id));
    }
    pub(crate) fn reset(&self) {
        self.transfers.reset();
        self.queue.reset();
        self.pool.invalidate(None);
    }
}
