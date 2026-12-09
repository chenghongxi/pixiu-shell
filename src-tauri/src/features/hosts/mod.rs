mod import;
mod importers;
mod model;
mod os;
mod repository;
mod route;
mod service;
pub(crate) use import::{BatchImportPreview, CommitResult};
pub(crate) use importers::{ImportedSession, ScanResult};
pub(crate) use model::{LocalHost, Tunnel};
pub(crate) use os::{collect, host_os_get};
pub(crate) use service::{
    HostService, batch_hosts_import, batch_hosts_preview, batch_hosts_template_save, delete_host,
    duplicate_host, group_delete, group_move, group_save, groups_list, host_import_commit,
    host_import_scan, host_import_scan_files, host_import_sources, local_connectivity_test,
    local_hosts, openssh_config_import, save_host,
};
pub(crate) fn list(database: &std::path::Path) -> anyhow::Result<Vec<LocalHost>> {
    repository::list(&crate::storage::open(database)?)
}
pub(crate) fn get(database: &std::path::Path, id: uuid::Uuid) -> anyhow::Result<LocalHost> {
    use anyhow::Context;
    let hosts = list(database)?;
    let host = hosts
        .iter()
        .find(|host| host.id == Some(id))
        .context("本地主机不存在或已删除")?;
    route::resolve(host.clone(), &hosts)
}
