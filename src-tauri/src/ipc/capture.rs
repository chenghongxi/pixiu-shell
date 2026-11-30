use crate::features::capture;
use crate::infra::events::EventSink;

use crate::app::AppState;
use crate::ipc::{CommandResult, error};
use serde_json::Value;
use tauri::{State, ipc::Channel};
use uuid::Uuid;
#[tauri::command]
pub(crate) async fn host_capture_interfaces(
    state: State<'_, AppState>,
    host_id: Uuid,
) -> CommandResult<Vec<String>> {
    crate::features::capture::host_capture_interfaces(&state.capture, host_id)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn host_capture_start(
    state: State<'_, AppState>,
    host_id: Uuid,
    capture_id: Uuid,
    options: capture::CaptureOptions,
    channel: Channel<capture::CaptureEvent>,
) -> CommandResult<()> {
    crate::features::capture::host_capture_start(
        &state.capture,
        host_id,
        capture_id,
        options,
        EventSink::new(move |event| channel.send(event).map_err(Into::into)),
    )
    .await
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn host_capture_stop(
    state: State<'_, AppState>,
    capture_id: Uuid,
) -> CommandResult<()> {
    crate::features::capture::host_capture_stop(&state.capture, capture_id)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn host_capture_clear(
    state: State<'_, AppState>,
    capture_id: Uuid,
) -> CommandResult<()> {
    crate::features::capture::host_capture_clear(&state.capture, capture_id)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn host_capture_export(
    state: State<'_, AppState>,
    capture_id: Uuid,
    suggested_name: Option<String>,
) -> CommandResult<Value> {
    let bytes =
        crate::features::capture::capture_export_data(&state.capture, capture_id).map_err(error)?;
    let picked = super::dialogs::capture(suggested_name).await?;
    crate::features::capture::host_capture_export(bytes, picked)
        .await
        .map_err(error)
}
