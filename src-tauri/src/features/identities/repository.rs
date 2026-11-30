use anyhow::{Context, Result};

use rusqlite::{Connection, params};

use super::model::*;
use uuid::Uuid;
pub(crate) fn identities(connection: &Connection) -> Result<Vec<SshIdentity>> {
    connection
        .prepare("SELECT id,name,path,key_type,fingerprint FROM ssh_identities ORDER BY name")?
        .query_map([], |row| {
            Ok(SshIdentity {
                id: Uuid::parse_str(&row.get::<_, String>(0)?).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })?,
                name: row.get(1)?,
                path: row.get(2)?,
                key_type: row.get(3)?,
                algorithm: String::new(),
                fingerprint: row.get(4)?,
                has_passphrase: false,
            })
        })?
        .collect::<rusqlite::Result<_>>()
        .map_err(Into::into)
}

pub(crate) fn identity_exists(connection: &Connection, id: Uuid) -> Result<()> {
    connection
        .query_row(
            "SELECT 1 FROM ssh_identities WHERE id=?1",
            [id.to_string()],
            |_| Ok(()),
        )
        .context("SSH 密钥不存在，请刷新后重试")
}

pub(crate) fn save_identity(connection: &Connection, identity: SshIdentity) -> Result<SshIdentity> {
    let tx = connection.unchecked_transaction()?;
    tx.execute("INSERT INTO ssh_identities(id,name,path,key_type,fingerprint) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(id) DO UPDATE SET name=excluded.name,path=excluded.path,key_type=excluded.key_type,fingerprint=excluded.fingerprint", params![identity.id.to_string(), identity.name, identity.path, identity.key_type, identity.fingerprint])?;
    tx.commit()?;
    Ok(identity)
}

/// Removing an entry leaves every host's last resolved path intact. This only
/// removes Pixiu's reusable reference; it never touches the user's key file.
pub(crate) fn delete_identity(connection: &Connection, id: Uuid) -> Result<()> {
    let tx = connection.unchecked_transaction()?;
    tx.execute(
        "UPDATE local_hosts SET identity_file=(SELECT path FROM ssh_identities WHERE id=?1),identity_id=NULL WHERE identity_id=?2",
        params![id.to_string(), id.to_string()],
    )?;
    tx.execute("DELETE FROM ssh_identities WHERE id=?1", [id.to_string()])?;
    tx.commit()?;
    Ok(())
}
