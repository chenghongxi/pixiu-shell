use crate::storage;

use anyhow::{Context, Result, ensure};
use std::path::{Path, PathBuf};
use uuid::Uuid;
pub(crate) struct IdentityService {
    database: PathBuf,
}
impl IdentityService {
    pub(crate) fn new(database: PathBuf) -> Self {
        Self { database }
    }
}

pub(crate) async fn identity_public_key(
    state: &IdentityService,
    id: Uuid,
) -> Result<crate::features::identities::PublicKey> {
    let database = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let identity = super::repository::identities(&storage::open(&database)?)?
            .into_iter()
            .find(|identity| identity.id == id)
            .context("SSH 密钥不存在，请刷新后重试")?;
        super::keys::read_public_key(Path::new(&identity.path))
    })
    .await?
}

pub(crate) async fn identity_reveal_path(
    state: &IdentityService,
    id: Uuid,
    public_key: Option<bool>,
) -> Result<PathBuf> {
    let database = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let identity = super::repository::identities(&storage::open(&database)?)?
            .into_iter()
            .find(|identity| identity.id == id)
            .context("SSH 密钥不存在，请刷新后重试")?;
        let private = PathBuf::from(identity.path);
        let path = if public_key == Some(true) {
            super::keys::public_key_path(&private)?
        } else {
            private
        };
        ensure!(path.is_file(), "密钥文件不存在，无法在文件管理器中定位");
        Ok(path)
    })
    .await?
}

pub(crate) async fn identities_list(
    state: &IdentityService,
) -> Result<Vec<crate::features::identities::SshIdentity>> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(
        move || -> Result<Vec<crate::features::identities::SshIdentity>> {
            let mut identities = super::repository::identities(&storage::open(&path)?)?;
            for identity in &mut identities {
                identity.algorithm = super::keys::algorithm(std::path::Path::new(&identity.path));
                identity.has_passphrase =
                    crate::infra::credentials::identity_passphrase_configured(identity.id)?;
            }
            Ok(identities)
        },
    )
    .await?
}

pub(crate) async fn identity_save(
    state: &IdentityService,
    mut identity: crate::features::identities::SshIdentity,
) -> Result<crate::features::identities::SshIdentity> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let db = storage::open(&path)?;
        super::keys::inspect(&mut identity)?;
        super::repository::save_identity(&db, identity)
    })
    .await?
}

pub(crate) async fn identity_passphrase_save(
    state: &IdentityService,
    id: Uuid,
    passphrase: Option<String>,
    clear: Option<bool>,
) -> Result<()> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let db = storage::open(&path)?;
        super::repository::identity_exists(&db, id)?;
        if clear == Some(true) {
            crate::infra::credentials::delete_identity_passphrase(id)
        } else if let Some(passphrase) = passphrase.filter(|value| !value.is_empty()) {
            crate::infra::credentials::write_identity_passphrase(id, &passphrase)
        } else {
            Ok(())
        }
    })
    .await?
}

pub(crate) async fn identity_generate(
    state: &IdentityService,
    request: crate::features::identities::GenerateRequest,
) -> Result<crate::features::identities::SshIdentity> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let passphrase = request.passphrase.clone().filter(|value| !value.is_empty());
        let identity = super::keys::generate(request)?;
        let private_path = std::path::PathBuf::from(&identity.path);
        let public_path = private_path.with_file_name(format!(
            "{}.pub",
            private_path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
        ));
        let result = (|| -> Result<_> {
            let db = storage::open(&path)?;
            if let Some(passphrase) = passphrase.as_deref() {
                crate::infra::credentials::write_identity_passphrase(identity.id, passphrase)?;
            }
            match super::repository::save_identity(&db, identity.clone()) {
                Ok(saved) => Ok(saved),
                Err(error) => {
                    if passphrase.is_some() {
                        let _ = crate::infra::credentials::delete_identity_passphrase(identity.id);
                    }
                    Err(error)
                }
            }
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(private_path);
            let _ = std::fs::remove_file(public_path);
        }
        result
    })
    .await?
}

pub(crate) async fn identity_delete(state: &IdentityService, id: Uuid) -> Result<()> {
    let path = state.database.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<()> {
        super::repository::delete_identity(&storage::open(&path)?, id)?;
        credentials::delete_identity_passphrase(id)
    })
    .await?
}
use crate::infra::credentials;
