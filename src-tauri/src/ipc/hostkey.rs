use crate::{
    app::AppState,
    infra::{events::EventSink, hostkey},
    ipc::{CommandResult, error},
};
use tauri::{AppHandle, Emitter, Manager, State};
pub(crate) fn attach(handle: AppHandle) {
    let prompt_handle = handle.clone();
    hostkey::attach(hostkey::HostKeyEvents {
        prompt: EventSink::new(move |request| {
            if let Some(window) = prompt_handle.get_webview_window("main") {
                if !window.is_focused().unwrap_or(true) {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            prompt_handle
                .emit(hostkey::PROMPT_EVENT, request)
                .map_err(Into::into)
        }),
        resolved: EventSink::new(move |resolved| {
            handle
                .emit(hostkey::RESOLVED_EVENT, resolved)
                .map_err(Into::into)
        }),
    });
}
#[tauri::command]
pub(crate) fn host_key_answer(id: String, accept: bool, remember: bool) {
    hostkey::answer(&id, accept, remember);
}
#[tauri::command]
pub(crate) async fn host_key_stored(
    state: State<'_, AppState>,
    address: String,
    port: u16,
) -> CommandResult<Vec<hostkey::StoredHostKey>> {
    let path = state.known_hosts.clone();
    tokio::task::spawn_blocking(move || hostkey::stored(&path, &address, port))
        .await
        .map_err(error)?
        .map_err(error)
}
