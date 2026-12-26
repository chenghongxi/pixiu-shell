use crate::app::AppState;
use crate::ipc::{CommandResult, error};
use serde_json::{Value, json};
use tauri::State;
#[tauri::command]
pub(crate) async fn workspace_restore(state: State<'_, AppState>) -> CommandResult<Value> {
    // Reloading the webview cannot orphan SSH processes or forwarding ports.
    state.reset_workspace().map_err(error)?;
    // 只剩本地主机：重新加载页面后没有需要恢复的远程身份。
    Ok(Value::Null)
}

#[tauri::command]
pub(crate) fn system_shell_info() -> Value {
    let (_, name) = crate::features::terminal::system_shell();
    let username = std::env::var(if cfg!(windows) { "USERNAME" } else { "USER" }).ok();
    json!({"name": name, "username": username})
}
