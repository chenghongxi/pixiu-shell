use crate::app::AppState;
use crate::features::settings::Workspace;
use crate::ipc::{CommandResult, error};
use serde_json::{Value, json};
use tauri::State;
#[tauri::command]
pub(crate) async fn workspace_restore(state: State<'_, AppState>) -> CommandResult<Value> {
    // Reloading the webview cannot orphan SSH processes or forwarding ports.
    state.reset_workspace().map_err(error)?;
    Ok(Value::Null)
}

#[tauri::command]
pub(crate) async fn workspace_list(state: State<'_, AppState>) -> CommandResult<Vec<Workspace>> {
    state.settings.workspaces().await.map_err(error)
}

#[tauri::command]
pub(crate) async fn workspace_save(
    state: State<'_, AppState>,
    item: Workspace,
) -> CommandResult<()> {
    state.settings.save_workspace(item).await.map_err(error)
}

#[tauri::command]
pub(crate) async fn workspace_delete(state: State<'_, AppState>, id: String) -> CommandResult<()> {
    state.settings.delete_workspace(id).await.map_err(error)
}

#[tauri::command]
pub(crate) fn system_shell_info() -> Value {
    let (_, name) = crate::features::terminal::system_shell();
    let username = std::env::var(if cfg!(windows) { "USERNAME" } else { "USER" }).ok();
    json!({"name": name, "username": username})
}
