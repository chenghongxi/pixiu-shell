use crate::features::security::{LockStatus, ScreenLock};
use anyhow::Result;
use std::sync::Arc;
use zeroize::Zeroizing;

pub(crate) fn lock_status(state: &Arc<ScreenLock>) -> LockStatus {
    state.status()
}

pub(crate) async fn screen_lock(state: &Arc<ScreenLock>) -> Result<LockStatus> {
    let gate = Arc::clone(state);
    let status = tokio::task::spawn_blocking(move || gate.lock()).await??;
    Ok(status)
}

pub(crate) async fn screen_unlock(state: &Arc<ScreenLock>, password: String) -> Result<LockStatus> {
    let gate = Arc::clone(state);
    let password = Zeroizing::new(password);
    tokio::task::spawn_blocking(move || gate.unlock(&password)).await?
}

pub(crate) async fn lock_configure(
    state: &Arc<ScreenLock>,
    current_password: String,
    new_password: String,
) -> Result<LockStatus> {
    let gate = Arc::clone(state);
    let current = Zeroizing::new(current_password);
    let next = Zeroizing::new(new_password);
    tokio::task::spawn_blocking(move || gate.configure(&current, &next)).await?
}
