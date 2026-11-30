use anyhow::{Context, Result};
use std::{io::Write, path::Path};
pub(crate) fn write_download(destination: &Path, bytes: &[u8]) -> Result<()> {
    let parent = destination.parent().context("保存路径无效")?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(bytes)?;
    temporary.as_file().sync_all()?;
    temporary.persist(destination).context("保存下载文件失败")?;
    Ok(())
}
