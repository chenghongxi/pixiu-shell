use crate::features::terminal;
use crate::features::terminal::{Event, Target};
use crate::infra::events::EventSink;

use crate::app::AppState;
use crate::ipc::{CommandResult, error};
use tauri::{State, ipc::Channel};
use uuid::Uuid;
#[tauri::command]
pub(crate) async fn terminal_open(
    state: State<'_, AppState>,
    target: Target,
    channel: Channel<Event>,
    cols: u16,
    rows: u16,
) -> CommandResult<Uuid> {
    crate::features::terminal::terminal_open(
        &state.terminal,
        target,
        EventSink::new(move |event| channel.send(event).map_err(Into::into)),
        cols,
        rows,
    )
    .await
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn terminal_input(
    state: State<'_, AppState>,
    id: Uuid,
    input: terminal::Input,
) -> CommandResult<()> {
    crate::features::terminal::terminal_input(&state.terminal, id, input)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn terminal_close(state: State<'_, AppState>, id: Uuid) -> CommandResult<()> {
    state.ai.cancel_terminal(id);
    crate::features::terminal::terminal_close(&state.terminal, id)
        .await
        .map_err(error)
}
