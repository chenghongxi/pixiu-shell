use crate::app::AppState;
use crate::features::hosts::BatchImportPreview;
use crate::ipc::{CommandResult, error};
use serde_json::Value;
use std::path::PathBuf;
use tauri::State;
use uuid::Uuid;
#[tauri::command]
pub(crate) async fn local_hosts(
    state: State<'_, AppState>,
) -> CommandResult<Vec<crate::features::hosts::LocalHost>> {
    crate::features::hosts::local_hosts(&state.hosts)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn save_host(
    state: State<'_, AppState>,
    host: crate::features::hosts::LocalHost,
    password: Option<String>,
    clear_password: Option<bool>,
    proxy_password: Option<String>,
    clear_proxy_password: Option<bool>,
) -> CommandResult<crate::features::hosts::LocalHost> {
    crate::app::hosts::save(
        &state,
        host,
        password,
        clear_password,
        proxy_password,
        clear_proxy_password,
    )
    .await
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn duplicate_host(
    state: State<'_, AppState>,
    id: Uuid,
    name: String,
) -> CommandResult<crate::features::hosts::LocalHost> {
    crate::features::hosts::duplicate_host(&state.hosts, id, name)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn delete_host(state: State<'_, AppState>, id: Uuid) -> CommandResult<()> {
    crate::app::hosts::delete(&state, id).await.map_err(error)
}

#[tauri::command]
pub(crate) async fn groups_list(state: State<'_, AppState>) -> CommandResult<Vec<String>> {
    crate::features::hosts::groups_list(&state.hosts)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn group_save(
    state: State<'_, AppState>,
    previous: Option<String>,
    name: String,
) -> CommandResult<()> {
    crate::features::hosts::group_save(&state.hosts, previous, name)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn group_move(
    state: State<'_, AppState>,
    source: String,
    target: String,
) -> CommandResult<()> {
    crate::features::hosts::group_move(&state.hosts, source, target)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn group_delete(state: State<'_, AppState>, name: String) -> CommandResult<()> {
    crate::features::hosts::group_delete(&state.hosts, name)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn openssh_config_import(state: State<'_, AppState>) -> CommandResult<Value> {
    let picked = super::dialogs::openssh().await?;
    crate::features::hosts::openssh_config_import(&state.hosts, picked)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn batch_hosts_preview(
    state: State<'_, AppState>,
    path: Option<String>,
) -> CommandResult<Option<BatchImportPreview>> {
    let picked = match path {
        Some(path) => Some(PathBuf::from(path)),
        None => super::dialogs::batch_preview().await?,
    };
    crate::features::hosts::batch_hosts_preview(&state.hosts, picked)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn batch_hosts_import(
    state: State<'_, AppState>,
    path: String,
) -> CommandResult<Value> {
    crate::features::hosts::batch_hosts_import(&state.hosts, path)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn batch_hosts_template_save(format: String) -> CommandResult<Value> {
    let saved = super::dialogs::template(&format).await?;
    crate::features::hosts::batch_hosts_template_save(format, saved)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn host_import_sources() -> CommandResult<Value> {
    crate::features::hosts::host_import_sources()
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn host_import_scan(
    state: State<'_, AppState>,
    source: String,
    dir: Option<String>,
) -> CommandResult<crate::features::hosts::ScanResult> {
    crate::features::hosts::host_import_scan(&state.hosts, source, dir)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn host_import_commit(
    state: State<'_, AppState>,
    sessions: Vec<crate::features::hosts::ImportedSession>,
) -> CommandResult<crate::features::hosts::CommitResult> {
    crate::features::hosts::host_import_commit(&state.hosts, sessions)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn host_import_pick_dir() -> CommandResult<Option<String>> {
    tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("选择 SSH 客户端会话目录")
            .pick_folder()
            .map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(error)
}

/// 让用户挑选客户端导出的会话文件，支持多选。
#[tauri::command]
pub(crate) async fn host_import_pick_files() -> CommandResult<Vec<String>> {
    tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("选择客户端导出的会话文件")
            .add_filter("会话文件", &["xsh", "xts", "ini", "xml"])
            .pick_files()
            .map(|paths| {
                paths
                    .into_iter()
                    .map(|path| path.to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default()
    })
    .await
    .map_err(error)
}

/// 解析用户上传的会话文件，只读不落库。
#[tauri::command]
pub(crate) async fn host_import_scan_files(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> CommandResult<crate::features::hosts::ScanResult> {
    crate::features::hosts::host_import_scan_files(&state.hosts, paths)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn local_connectivity_test(
    state: State<'_, AppState>,
    host: crate::features::hosts::LocalHost,
    password: Option<String>,
    proxy_password: Option<String>,
) -> CommandResult<Value> {
    crate::features::hosts::local_connectivity_test(&state.hosts, host, password, proxy_password)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn host_os_get(
    state: State<'_, AppState>,
    id: Uuid,
) -> CommandResult<Option<String>> {
    crate::features::hosts::host_os_get(&state.hosts, id)
        .await
        .map_err(error)
}
