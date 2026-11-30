#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub(crate) enum Target {
    Shell,
    Local { id: Uuid },
}

use serde::{Deserialize, Serialize};

use uuid::Uuid;

#[derive(Debug, Serialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub(crate) enum Event {
    Output(Vec<u8>),
    Status(String),
    Error(String),
    Closed,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Input {
    Input { data: String },
    Resize { cols: u16, rows: u16 },
}
