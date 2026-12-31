use crate::{
    app::AppState,
    features::databases::{self, ConnectionConfig, ExecuteOptions, InspectRequest, QueryResult},
    ipc::{CommandResult, error},
};
use tauri::State;
use uuid::Uuid;

#[tauri::command]
pub(crate) async fn mysql_connections(
    state: State<'_, AppState>,
) -> CommandResult<Vec<ConnectionConfig>> {
    databases::connections(&state.databases)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn mysql_connection_save(
    state: State<'_, AppState>,
    connection: ConnectionConfig,
    password: Option<String>,
    clear_password: bool,
) -> CommandResult<ConnectionConfig> {
    databases::save(&state.databases, connection, password, clear_password)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn mysql_connection_delete(
    state: State<'_, AppState>,
    id: Uuid,
) -> CommandResult<()> {
    databases::delete(&state.databases, id).await.map_err(error)
}

#[tauri::command]
pub(crate) async fn mysql_connection_test(
    state: State<'_, AppState>,
    connection: ConnectionConfig,
    password: Option<String>,
    clear_password: bool,
) -> CommandResult<QueryResult> {
    databases::test_connection(&state.databases, connection, password, clear_password)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn mysql_inspect(
    state: State<'_, AppState>,
    id: Uuid,
    request: InspectRequest,
) -> CommandResult<QueryResult> {
    databases::inspect(&state.databases, id, request)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn mysql_execute(
    state: State<'_, AppState>,
    id: Uuid,
    database: String,
    sql: String,
    confirmed: bool,
    options: Option<ExecuteOptions>,
) -> CommandResult<Vec<QueryResult>> {
    databases::execute(&state.databases, id, database, sql, confirmed, options)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn mysql_stop(
    state: State<'_, AppState>,
    execution_id: Uuid,
) -> CommandResult<()> {
    databases::stop(&state.databases, execution_id)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn mysql_groups(state: State<'_, AppState>) -> CommandResult<Vec<String>> {
    databases::groups(&state.databases).await.map_err(error)
}

#[tauri::command]
pub(crate) async fn mysql_group_save(
    state: State<'_, AppState>,
    previous: Option<String>,
    name: String,
) -> CommandResult<()> {
    databases::save_group(&state.databases, previous, name)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn mysql_group_delete(
    state: State<'_, AppState>,
    name: String,
) -> CommandResult<()> {
    databases::delete_group(&state.databases, name)
        .await
        .map_err(error)
}
