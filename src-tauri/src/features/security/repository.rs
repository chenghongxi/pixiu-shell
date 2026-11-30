use anyhow::Result;
use rusqlite::OptionalExtension;
use std::path::Path;

pub(super) fn read(database: &Path, key: &str) -> Result<bool> {
    Ok(crate::storage::open(database)?
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |row| {
            row.get::<_, String>(0)
        })
        .optional()?
        .as_deref()
        == Some("true"))
}

pub(super) fn persist(database: &Path, key: &str, value: bool) -> Result<()> {
    crate::storage::open(database)?.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [key, if value { "true" } else { "false" }],
    )?;
    Ok(())
}
