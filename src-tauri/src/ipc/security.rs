use crate::app::AppState;
use crate::features::security::LockStatus;
use crate::ipc::{CommandResult, error};
use tauri::State;
#[tauri::command]
pub(crate) fn lock_status(state: State<'_, AppState>) -> LockStatus {
    crate::features::security::lock_status(&state.screen_lock)
}

#[tauri::command]
pub(crate) async fn screen_lock(state: State<'_, AppState>) -> CommandResult<LockStatus> {
    state.ai.cancel_all();
    crate::features::security::screen_lock(&state.screen_lock)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn screen_unlock(
    state: State<'_, AppState>,
    password: String,
) -> CommandResult<LockStatus> {
    crate::features::security::screen_unlock(&state.screen_lock, password)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn lock_configure(
    state: State<'_, AppState>,
    current_password: String,
    new_password: String,
) -> CommandResult<LockStatus> {
    crate::features::security::lock_configure(&state.screen_lock, current_password, new_password)
        .await
        .map_err(error)
}
