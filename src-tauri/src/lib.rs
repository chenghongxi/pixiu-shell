//! Local desktop application. IPC is the only Tauri-facing feature boundary.
mod app;
mod features;
mod infra;
mod ipc;
mod storage;

pub use app::run;

/// OpenSSH password helper for the child SSH process.
pub fn askpass() -> Result<(), Box<dyn std::error::Error>> {
    infra::credentials::askpass().map_err(Into::into)
}
/// OpenSSH proxy helper for the child SSH process.
pub fn proxy_helper() -> Result<(), Box<dyn std::error::Error>> {
    infra::proxy::helper().map_err(Into::into)
}
