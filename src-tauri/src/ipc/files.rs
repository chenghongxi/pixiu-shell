use crate::features::terminal::Target;
use crate::infra::events::EventSink;

use crate::app::AppState;
use crate::features::files::{ConflictPolicy, Direction, TransferAction, TransferTask};
use crate::ipc::{CommandResult, error};
use serde_json::Value;
use std::path::PathBuf;
use tauri::{State, ipc::Channel};

#[tauri::command]
pub(crate) async fn file_transfer_enqueue(
    state: State<'_, AppState>,
    target: Target,
    direction: Direction,
    directory: String,
    paths: Option<Vec<PathBuf>>,
    remote_paths: Option<Vec<String>>,
    policy: ConflictPolicy,
    pick_directory: Option<bool>,
) -> CommandResult<Vec<uuid::Uuid>> {
    let Target::Local { id } = target else {
        return Err("本机 Shell 请使用系统文件管理器".into());
    };
    let paths = match direction {
        Direction::Upload => match paths {
            Some(paths) => paths,
            None => super::dialogs::transfer_sources(pick_directory.unwrap_or(false)).await?,
        },
        Direction::Download => super::dialogs::transfer_destination()
            .await?
            .into_iter()
            .collect(),
    };
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let queue = state.files.queue.clone();
    tokio::task::spawn_blocking(move || {
        queue.enqueue(
            id,
            direction,
            directory,
            paths,
            remote_paths.unwrap_or_default(),
            policy,
        )
    })
    .await
    .map_err(error)?
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_transfer_list(
    state: State<'_, AppState>,
) -> CommandResult<Vec<TransferTask>> {
    Ok(state.files.queue.list())
}

#[tauri::command]
pub(crate) async fn file_transfer_action(
    state: State<'_, AppState>,
    id: uuid::Uuid,
    action: TransferAction,
) -> CommandResult<()> {
    let queue = state.files.queue.clone();
    tokio::task::spawn_blocking(move || queue.action(id, action))
        .await
        .map_err(error)?
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_list(
    state: State<'_, AppState>,
    target: Target,
    path: String,
) -> CommandResult<Value> {
    crate::features::files::file_list(&state.files, target, path)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_upload(
    state: State<'_, AppState>,
    target: Target,
    directory: String,
) -> CommandResult<Value> {
    crate::features::files::validate_path(&directory).map_err(error)?;
    let picked = super::dialogs::upload().await?;
    crate::features::files::file_upload(&state.files, target, directory, picked)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_download(
    state: State<'_, AppState>,
    target: Target,
    path: String,
) -> CommandResult<Value> {
    crate::features::files::validate_path(&path).map_err(error)?;
    let name = crate::features::files::download_filename(&path, None).map_err(error)?;
    let picked = super::dialogs::download(name).await?;
    crate::features::files::file_download(&state.files, target, path, picked)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_transfer_cancel(
    state: State<'_, AppState>,
    id: uuid::Uuid,
) -> CommandResult<()> {
    crate::features::files::file_transfer_cancel(&state.files, id)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_upload_progress(
    state: State<'_, AppState>,
    target: Target,
    directory: String,
    id: uuid::Uuid,
    channel: Channel<Value>,
) -> CommandResult<Value> {
    crate::features::files::validate_path(&directory).map_err(error)?;
    let picked = super::dialogs::upload().await?;
    crate::features::files::file_upload_progress(
        &state.files,
        target,
        directory,
        id,
        EventSink::new(move |event| channel.send(event).map_err(Into::into)),
        picked,
    )
    .await
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_download_progress(
    state: State<'_, AppState>,
    target: Target,
    path: String,
    display_name: Option<String>,
    id: uuid::Uuid,
    channel: Channel<Value>,
) -> CommandResult<Value> {
    crate::features::files::validate_path(&path).map_err(error)?;
    let name =
        crate::features::files::download_filename(&path, display_name.as_deref()).map_err(error)?;
    let picked = super::dialogs::download(name).await?;
    crate::features::files::file_download_progress(
        &state.files,
        target,
        path,
        id,
        EventSink::new(move |event| channel.send(event).map_err(Into::into)),
        picked,
    )
    .await
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_delete(
    state: State<'_, AppState>,
    target: Target,
    path: String,
) -> CommandResult<()> {
    crate::features::files::file_delete(&state.files, target, path)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_home(state: State<'_, AppState>, target: Target) -> CommandResult<Value> {
    crate::features::files::file_home(&state.files, target)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_mkdir(
    state: State<'_, AppState>,
    target: Target,
    directory: String,
    name: String,
) -> CommandResult<()> {
    crate::features::files::file_mkdir(&state.files, target, directory, name)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_rename(
    state: State<'_, AppState>,
    target: Target,
    path: String,
    name: String,
) -> CommandResult<()> {
    crate::features::files::file_rename(&state.files, target, path, name)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_chmod(
    state: State<'_, AppState>,
    target: Target,
    path: String,
    mode: String,
) -> CommandResult<()> {
    crate::features::files::file_chmod(&state.files, target, path, mode)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_read(
    state: State<'_, AppState>,
    target: Target,
    path: String,
) -> CommandResult<Value> {
    crate::features::files::file_read(&state.files, target, path)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_write(
    state: State<'_, AppState>,
    target: Target,
    path: String,
    content: String,
    expected_revision: String,
) -> CommandResult<Value> {
    crate::features::files::file_write(&state.files, target, path, content, expected_revision)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn file_close(state: State<'_, AppState>, target: Target) -> CommandResult<()> {
    crate::features::files::file_close(&state.files, target)
        .await
        .map_err(error)
}
