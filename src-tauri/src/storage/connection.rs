use anyhow::{Context, Result};

use rusqlite::Connection;

use std::path::Path;

pub(crate) fn open(path: &Path) -> Result<Connection> {
    let mut connection = Connection::open(path).context("无法打开 Pixiu Shell SQLite 数据库")?;
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    super::migrations::run(&mut connection)?;
    Ok(connection)
}
