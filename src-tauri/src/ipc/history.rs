use crate::app::AppState;
use crate::features::history::CommandHistoryEntry;
use crate::ipc::{CommandResult, error};
use tauri::State;
use uuid::Uuid;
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
