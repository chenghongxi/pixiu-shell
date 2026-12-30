use crate::infra::events::EventSink;

use crate::app::AppState;
use crate::features::ai::AiRequest;
use crate::ipc::{CommandResult, error};
use serde_json::Value;
use tauri::{State, ipc::Channel};
use uuid::Uuid;
#[tauri::command]
pub(crate) async fn ai_key_configured(gateway_id: Uuid) -> CommandResult<bool> {
    crate::features::ai::ai_key_configured(gateway_id)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_key_save(
    gateway_id: Uuid,
    api_key: String,
    clear: Option<bool>,
) -> CommandResult<()> {
    crate::features::ai::ai_key_save(gateway_id, api_key, clear)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_chat(
    state: State<'_, AppState>,
    request: AiRequest,
    channel: Channel<Value>,
) -> CommandResult<()> {
    crate::features::ai::ai_chat(
        &state.ai,
        state.known_hosts.clone(),
        request,
        EventSink::new(move |event| channel.send(event).map_err(Into::into)),
    )
    .await
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_steer(
    state: State<'_, AppState>,
    request_id: Uuid,
    terminal_id: Uuid,
    text: String,
) -> CommandResult<()> {
    crate::features::ai::ai_steer(&state.ai, request_id, terminal_id, text)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) fn ai_respond(
    state: State<'_, AppState>,
    request_id: Uuid,
    ticket: Uuid,
    value: Vec<String>,
) -> CommandResult<()> {
    crate::features::ai::ai_respond(&state.ai, request_id, ticket, value).map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_mcp_discover(
    server: crate::features::settings::McpServer,
    token: Option<String>,
) -> CommandResult<Vec<String>> {
    crate::features::ai::ai_mcp_discover(server, token)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_mcp_key(
    server: crate::features::settings::McpServer,
    token: String,
) -> CommandResult<()> {
    crate::features::ai::ai_mcp_key(server, token)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_models(
    state: State<'_, AppState>,
    base_url: String,
    api_key: String,
    gateway_id: Option<Uuid>,
) -> CommandResult<Vec<String>> {
    crate::features::ai::ai_models(&state.ai, base_url, api_key, gateway_id)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn ai_cancel(state: State<'_, AppState>, request_id: Uuid) -> CommandResult<()> {
    crate::features::ai::ai_cancel(&state.ai, request_id)
        .await
        .map_err(error)
}
