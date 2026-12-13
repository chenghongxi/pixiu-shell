//! 在线编辑的安全读写：打开时记录内容基线，保存时先校验基线，再同目录写临时文件、校验后原子替换。
//!
//! 设计边界（issue #47）：
//! - 保存前的两次校验只能缩小并发窗口，不能消除竞争；最后一次校验与 rename 之间远端仍可能变化。
//! - `posix-rename@openssh.com` 会替换 inode：硬链接的其它路径不会看到新内容；SFTP v3 属性里没有
//!   nlink/ino，客户端无法检测硬链接，只能在此说明。
//! - SFTP 无法 chown：属主或属组会因替换而改变时直接拒绝保存，不静默放宽或收窄访问。
use super::operations::{join_name, validate_path};
use crate::infra::sftp::Sftp;
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use sha2::{Digest, Sha256};
use ssh2::{FileStat, OpenFlags, OpenType};
use std::{
    io::{Read, Write},
    path::Path,
};
use uuid::Uuid;

/// 与前端 `canEdit` 的上限保持一致。
const EDIT_MAX: u64 = 512 * 1024;
/// libssh2 单个 SFTP 包的上限，避免再次分包。
const CHUNK: usize = 256 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TextFile {
    pub(super) content: String,
    /// 内容基线，保存时回传以检测远端是否被其它进程修改。
    pub(super) revision: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub(super) enum SaveOutcome {
    Saved {
        revision: String,
    },
    /// 远端内容与基线不一致，未写入任何内容；`content` 是远端最新文本，供对比或重新加载。
    Conflict {
        revision: String,
        content: String,
    },
}

fn hex(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        text.push(char::from_digit((byte >> 4) as u32, 16).unwrap_or('0'));
        text.push(char::from_digit((byte & 0x0f) as u32, 16).unwrap_or('0'));
    }
    text
}

fn digest(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn parent_of(remote: &str) -> &str {
    remote
        .rsplit_once('/')
        .map(|(parent, _)| if parent.is_empty() { "/" } else { parent })
        .unwrap_or("/")
}

fn not_found(error: &ssh2::Error) -> bool {
    matches!(
        error.code(),
        ssh2::ErrorCode::SFTP(2) | ssh2::ErrorCode::SFTP(10)
    )
}

fn temp_name() -> String {
    format!(".pixiu-edit-{}.tmp", Uuid::new_v4().simple())
}

/// 只允许普通文件：目录、符号链接、设备等一律拒绝，避免替换了意料之外的对象。
fn unreadable_reason(sftp: &Sftp, path: &Path) -> Option<String> {
    if let Ok(meta) = sftp.lstat(path).or_else(|_| sftp.stat(path)) {
        if meta.file_type().is_symlink() {
            return Some("这是符号链接，无法在线编辑".into());
        }
        if meta.is_dir() {
            return Some("这是目录，无法在线编辑".into());
        }
        if !meta.file_type().is_file() {
            return Some("该文件不是普通文件，无法在线编辑".into());
        }
    }
    None
}

fn read_bounded(sftp: &Sftp, path: &Path) -> Result<String> {
    let file = sftp.open(path)?;
    let mut data = Vec::new();
    file.take(EDIT_MAX + 1).read_to_end(&mut data)?;
    ensure!(
        data.len() as u64 <= EDIT_MAX,
        "远端文件超过 512 KiB，无法在线编辑；请下载后修改并上传"
    );
    ensure!(
        !data.contains(&0),
        "远端文件包含二进制内容，无法在线编辑"
    );
    String::from_utf8(data).context("远端文件不是 UTF-8 文本，无法在线编辑")
}

fn read_with_revision(sftp: &Sftp, path: &Path) -> Result<(String, String)> {
    let content = read_bounded(sftp, path)?;
    let revision = digest(content.as_bytes());
    Ok((content, revision))
}

pub(super) fn open(sftp: &Sftp, remote: &str) -> Result<TextFile> {
    validate_path(remote)?;
    let path = Path::new(remote);
    if let Some(reason) = unreadable_reason(sftp, path) {
        bail!("{reason}");
    }
    let content = match read_bounded(sftp, path) {
        Ok(content) => content,
        Err(error) => {
            if let Some(reason) = unreadable_reason(sftp, path) {
                bail!("{reason}");
            }
            return Err(error.context("无法打开远程文件"));
        }
    };
    Ok(TextFile {
        revision: digest(content.as_bytes()),
        content,
    })
}

pub(super) fn save(sftp: &Sftp, remote: &str, bytes: &[u8], expected: &str) -> Result<SaveOutcome> {
    validate_path(remote)?;
    ensure!(
        bytes.len() as u64 <= EDIT_MAX,
        "内容超过 512 KiB，无法在线保存"
    );
    let path = Path::new(remote);
    let original = match sftp.lstat(path) {
        Ok(stat) => stat,
        Err(error) if not_found(&error) => {
            bail!("远端文件已被删除，无法保存；请取消编辑后重新上传")
        }
        Err(error) => return Err(anyhow::Error::new(error).context("无法读取远程文件属性")),
    };
    ensure!(
        original.file_type().is_file() && !original.file_type().is_symlink(),
        "目标不是普通文件，已停止保存"
    );
    // 第一次校验：远端自打开后未被改动才继续，避免无谓地写临时文件。
    let (current, revision) = read_with_revision(sftp, path)?;
    if revision != expected {
        return Ok(SaveOutcome::Conflict {
            revision,
            content: current,
        });
    }

    let temporary = join_name(parent_of(remote), &temp_name())?;
    let temp_path = Path::new(&temporary);
    let outcome = publish(sftp, path, temp_path, bytes, expected, &original);
    // 重命名成功后临时文件已被消费；其余路径都必须清理，失败也不能留下碎片。
    if !matches!(outcome, Ok(SaveOutcome::Saved { .. })) {
        let _ = sftp.unlink(temp_path);
    }
    outcome
}

fn publish(
    sftp: &Sftp,
    path: &Path,
    temporary: &Path,
    bytes: &[u8],
    expected: &str,
    original: &FileStat,
) -> Result<SaveOutcome> {
    let mut file = sftp
        .open_mode(
            temporary,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUSIVE,
            0o600,
            OpenType::File,
        )
        .context("无法在同目录创建临时文件，已停止保存")?;
    let created = file.stat().context("无法读取临时文件属性")?;
    keep_ownership(original, &created)?;
    for chunk in bytes.chunks(CHUNK) {
        file.write_all(chunk)?;
    }
    file.close()?;

    let written = sftp
        .lstat(temporary)
        .context("无法校验临时文件，已停止保存")?;
    ensure!(
        written.size == Some(bytes.len() as u64),
        "临时文件大小校验失败，已停止保存"
    );
    let mut verifier = sftp.open(temporary)?;
    let mut stored = Vec::with_capacity(bytes.len());
    (&mut verifier)
        .take(bytes.len() as u64 + 1)
        .read_to_end(&mut stored)?;
    verifier.close()?;
    ensure!(
        stored == bytes,
        "临时文件内容校验失败，已停止保存，原文件未改动"
    );

    keep_permissions(sftp, temporary, original)?;

    // 第二次校验：写临时文件期间远端仍可能被改，提交前再确认一次。
    let (current, revision) = read_with_revision(sftp, path)?;
    if revision != expected {
        return Ok(SaveOutcome::Conflict {
            revision,
            content: current,
        });
    }

    sftp.atomic_replace(temporary, path)
        .context("无法原子替换远程文件，为避免截断原文件已停止保存")?;
    Ok(SaveOutcome::Saved {
        revision: digest(bytes),
    })
}

/// 已存在文件的属主/属组无法通过 SFTP 保持，替换后会变成当前登录用户，必须显式拒绝。
fn keep_ownership(original: &FileStat, created: &FileStat) -> Result<()> {
    if let (Some(wanted), Some(actual)) = (original.uid, created.uid) {
        ensure!(
            wanted == actual,
            "文件属主不是当前登录用户，替换会改变属主，已拒绝保存"
        );
    }
    if let (Some(wanted), Some(actual)) = (original.gid, created.gid) {
        ensure!(
            wanted == actual,
            "文件所属组与当前登录用户不同，替换会改变属组，已拒绝保存"
        );
    }
    Ok(())
}

fn mode_of(stat: &FileStat) -> u32 {
    stat.perm.unwrap_or(0) & 0o7777
}

/// 先设置再复核：服务器忽略 setstat 时不能带着 0600 去替换原文件。
fn keep_permissions(sftp: &Sftp, temporary: &Path, original: &FileStat) -> Result<()> {
    let wanted = mode_of(original);
    let updated = sftp
        .lstat(temporary)
        .context("无法读取临时文件权限，已停止保存")?;
    if mode_of(&updated) != wanted {
        sftp.setstat(
            temporary,
            FileStat {
                size: None,
                uid: None,
                gid: None,
                perm: Some(wanted),
                atime: None,
                mtime: None,
            },
        )
        .context("无法保持原文件权限，已停止保存")?;
        let verified = sftp
            .lstat(temporary)
            .context("无法复核临时文件权限，已停止保存")?;
        ensure!(
            mode_of(&verified) == wanted,
            "服务器未能保持原文件权限，已停止保存"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ssh2::FileStat;

    #[test]
    fn digests_match_known_sha256() {
        assert_eq!(
            digest(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_ne!(digest(b"a"), digest(b"a\n"));
    }

    #[test]
    fn derives_parent_directory() {
        assert_eq!(parent_of("/etc/nginx/nginx.conf"), "/etc/nginx");
        assert_eq!(parent_of("/passwd"), "/");
        assert_eq!(parent_of("/"), "/");
    }

    #[test]
    fn temporary_names_are_hidden_short_and_unique() {
        let name = temp_name();
        assert!(name.starts_with(".pixiu-edit-"));
        assert!(name.ends_with(".tmp"));
        assert!(name.len() <= 255);
        assert!(!name.contains('/'));
        assert_ne!(temp_name(), name);
    }

    #[test]
    fn rejects_ownership_that_replacement_would_change() {
        let stat = |uid, gid| FileStat {
            size: Some(0),
            uid,
            gid,
            perm: Some(0o644),
            atime: None,
            mtime: None,
        };
        assert!(keep_ownership(&stat(Some(0), Some(0)), &stat(Some(0), Some(0))).is_ok());
        assert!(keep_ownership(&stat(Some(0), Some(0)), &stat(Some(1000), Some(1000))).is_err());
        assert!(keep_ownership(&stat(Some(0), Some(0)), &stat(Some(0), Some(1000))).is_err());
        // 服务器不返回 uid/gid 时无法比较，交给后续权限复核。
        assert!(keep_ownership(&stat(None, None), &stat(Some(1000), Some(1000))).is_ok());
    }
}
