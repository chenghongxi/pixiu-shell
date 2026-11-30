use crate::features::settings as preferences;

use crate::app::AppState;
use crate::ipc::{CommandResult, error};
use tauri::State;
#[tauri::command]
pub(crate) async fn preferences_load(
    state: State<'_, AppState>,
) -> CommandResult<preferences::Preferences> {
    crate::features::settings::preferences_load(&state.settings)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn preferences_save(
    state: State<'_, AppState>,
    preferences: preferences::Preferences,
) -> CommandResult<()> {
    crate::features::settings::preferences_save(&state.settings, preferences)
        .await
        .map_err(error)
}
