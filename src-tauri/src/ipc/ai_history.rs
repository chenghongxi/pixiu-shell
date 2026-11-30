use crate::app::AppState;
use crate::features::ai::history::Conversation;
use crate::ipc::{CommandResult, error};
use tauri::State;
use uuid::Uuid;
#[tauri::command]
pub(crate) async fn ai_history_list(
    state: State<'_, AppState>,
) -> CommandResult<(u32, Vec<Conversation>)> {
    crate::features::ai::history::ai_history_list(&state.ai_history)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_history_create(
    state: State<'_, AppState>,
    item: Conversation,
) -> CommandResult<()> {
    crate::features::ai::history::ai_history_create(&state.ai_history, item)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_history_update(
    state: State<'_, AppState>,
    item: Conversation,
) -> CommandResult<bool> {
    crate::features::ai::history::ai_history_update(&state.ai_history, item)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_history_delete(state: State<'_, AppState>, id: Uuid) -> CommandResult<()> {
    crate::features::ai::history::ai_history_delete(&state.ai_history, id)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_history_retention(
    state: State<'_, AppState>,
    days: u32,
) -> CommandResult<()> {
    crate::features::ai::history::ai_history_retention(&state.ai_history, days)
        .await
        .map_err(error)
}
