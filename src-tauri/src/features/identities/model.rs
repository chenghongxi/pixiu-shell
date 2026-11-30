use serde::{Deserialize, Serialize};

use uuid::Uuid;
/// A reusable SSH private-key reference. The private key remains at its
/// original filesystem path; Pixiu only stores metadata and the path.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SshIdentity {
    pub id: Uuid,
    pub name: String,
    pub path: String,
    pub key_type: String,
    #[serde(default)]
    pub algorithm: String,
    pub fingerprint: String,
    #[serde(default)]
    pub has_passphrase: bool,
}
