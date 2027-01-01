use crate::features::monitor;

use crate::app::AppState;
use crate::ipc::{CommandResult, error};
use tauri::State;
use uuid::Uuid;
#[tauri::command]
pub(crate) async fn host_metrics_probe(
    state: State<'_, AppState>,
    host_id: Uuid,
    monitor_id: Uuid,
    terminal_id: Option<Uuid>,
    thread_pid: Option<u32>,
    history_seconds: u32,
) -> CommandResult<monitor::HostMetrics> {
    monitor::host_metrics_probe(
        &state.monitor,
        host_id,
        monitor_id,
        terminal_id,
        thread_pid,
        history_seconds,
    )
    .await
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn host_metrics_stop(
    state: State<'_, AppState>,
    host_id: Uuid,
    monitor_id: Uuid,
) -> CommandResult<()> {
    crate::features::monitor::host_metrics_stop(&state.monitor, host_id, monitor_id)
        .await
        .map_err(error)
}
