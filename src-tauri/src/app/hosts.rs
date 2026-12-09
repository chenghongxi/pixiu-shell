use super::AppState;
use crate::features::hosts::{self, LocalHost};
use anyhow::Result;
use uuid::Uuid;

pub(crate) async fn save(
    state: &AppState,
    host: LocalHost,
    password: Option<String>,
    clear_password: Option<bool>,
    proxy_password: Option<String>,
    clear_proxy_password: Option<bool>,
) -> Result<LocalHost> {
    let (saved, affected) = hosts::save_host(
        &state.hosts,
        host,
        password,
        clear_password,
        proxy_password,
        clear_proxy_password,
    )
    .await?;
    for id in affected {
        invalidate(state, id);
    }
    Ok(saved)
}

pub(crate) async fn delete(state: &AppState, id: Uuid) -> Result<()> {
    hosts::delete_host(&state.hosts, id).await?;
    invalidate(state, id);
    Ok(())
}

fn invalidate(state: &AppState, id: Uuid) {
    state.files.invalidate_host(id);
    state.monitor.invalidate_host(id);
}
