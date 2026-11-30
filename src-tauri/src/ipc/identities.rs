use crate::app::AppState;
use crate::ipc::{CommandResult, error};
use tauri::State;
use uuid::Uuid;
#[tauri::command]
pub(crate) async fn identity_file_pick() -> CommandResult<Option<String>> {
    tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("选择 SSH 私钥")
            .pick_file()
            .map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn identity_file_save_pick(algorithm: String) -> CommandResult<Option<String>> {
    let default_name = match algorithm.as_str() {
        "ed25519" => "id_ed25519",
        "rsa" => "id_rsa",
        _ => return Err("不支持的 SSH 密钥算法".into()),
    };
    tokio::task::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("保存 SSH 私钥")
            .set_file_name(default_name)
            .save_file()
            .map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(error)
}

#[tauri::command]
pub(crate) async fn identity_public_key(
    state: State<'_, AppState>,
    id: Uuid,
) -> CommandResult<crate::features::identities::PublicKey> {
    crate::features::identities::identity_public_key(&state.identities, id)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn identity_reveal(
    state: State<'_, AppState>,
    id: Uuid,
    public_key: Option<bool>,
) -> CommandResult<()> {
    let path = crate::features::identities::identity_reveal_path(&state.identities, id, public_key)
        .await
        .map_err(error)?;
    tokio::task::spawn_blocking(move || crate::infra::platform::reveal_in_file_manager(&path))
        .await
        .map_err(error)?
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn identities_list(
    state: State<'_, AppState>,
) -> CommandResult<Vec<crate::features::identities::SshIdentity>> {
    crate::features::identities::identities_list(&state.identities)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn identity_save(
    state: State<'_, AppState>,
    identity: crate::features::identities::SshIdentity,
) -> CommandResult<crate::features::identities::SshIdentity> {
    crate::features::identities::identity_save(&state.identities, identity)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn identity_passphrase_save(
    state: State<'_, AppState>,
    id: Uuid,
    passphrase: Option<String>,
    clear: Option<bool>,
) -> CommandResult<()> {
    crate::features::identities::identity_passphrase_save(&state.identities, id, passphrase, clear)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn identity_generate(
    state: State<'_, AppState>,
    request: crate::features::identities::GenerateRequest,
) -> CommandResult<crate::features::identities::SshIdentity> {
    crate::features::identities::identity_generate(&state.identities, request)
        .await
        .map_err(error)
}

#[tauri::command]
pub(crate) async fn identity_delete(state: State<'_, AppState>, id: Uuid) -> CommandResult<()> {
    crate::features::identities::identity_delete(&state.identities, id)
        .await
        .map_err(error)
}
