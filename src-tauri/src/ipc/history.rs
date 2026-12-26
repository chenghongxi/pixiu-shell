use crate::app::AppState;
use crate::features::history::{self, CommandHistoryEntry, LibraryCommand};
use crate::ipc::{CommandResult, error};
use tauri::State;
use uuid::Uuid;

#[tauri::command]
pub(crate) async fn command_library_load(
    state: State<'_, AppState>,
) -> CommandResult<Vec<LibraryCommand>> {
    state.history.library().await.map_err(error)
}

#[tauri::command]
pub(crate) async fn command_library_save(
    state: State<'_, AppState>,
    items: Vec<LibraryCommand>,
) -> CommandResult<()> {
    state.history.save_library(items).await.map_err(error)
}

#[tauri::command]
pub(crate) async fn command_library_import() -> CommandResult<Option<Vec<LibraryCommand>>> {
    tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("导入命令库")
            .add_filter("命令库", &["json", "yaml", "yml"])
            .pick_file()
            .map(|path| history::import_library(&path))
            .transpose()
            .map_err(error)
    })
    .await
    .map_err(error)?
}

#[tauri::command]
pub(crate) async fn command_library_export(
    state: State<'_, AppState>,
    format: String,
) -> CommandResult<bool> {
    let items = state.history.library().await.map_err(error)?;
    if !matches!(format.as_str(), "json" | "yaml") {
        return Err("不支持的导出格式".into());
    }
    tokio::task::spawn_blocking(move || {
        let Some(path) = rfd::FileDialog::new()
            .set_title("导出命令库")
            .set_file_name(format!("pixiu-commands.{format}"))
            .add_filter("命令库", &[&format])
            .save_file()
        else {
            return Ok(false);
        };
        history::export_library(&path, &format, &items).map_err(error)?;
        Ok(true)
    })
    .await
    .map_err(error)?
}

#[tauri::command]
pub(crate) async fn command_history_list(
    state: State<'_, AppState>,
    scope: Option<String>,
    query: Option<String>,
    limit: Option<u32>,
) -> CommandResult<Vec<CommandHistoryEntry>> {
    crate::features::history::command_history_list(&state.history, scope, query, limit)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn command_history_record(
    state: State<'_, AppState>,
    scope: String,
    host_name: String,
    host_address: String,
    command: String,
) -> CommandResult<()> {
    crate::features::history::command_history_record(
        &state.history,
        scope,
        host_name,
        host_address,
        command,
    )
    .await
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn command_history_delete(
    state: State<'_, AppState>,
    id: Uuid,
    all_scopes: Option<bool>,
) -> CommandResult<()> {
    crate::features::history::command_history_delete(&state.history, id, all_scopes)
        .await
        .map_err(error)
}
