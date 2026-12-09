use super::{
    operations,
    queue::{CANCEL, ConflictPolicy, Direction, PAUSE, Status, TransferQueue, Work},
};
use crate::infra::sftp::Sftp;
use anyhow::{Context, Result, bail, ensure};
use sha2::{Digest, Sha256};
use ssh2::{FileStat, OpenFlags, OpenType, RenameFlags};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU8, Ordering},
    time::UNIX_EPOCH,
};

const CHUNK: usize = 256 * 1024;
pub(super) type Collected = Vec<(PathBuf, String, bool, Option<String>)>;

fn check(control: &AtomicU8) -> Result<()> {
    match control.load(Ordering::SeqCst) {
        PAUSE => bail!("传输已暂停"),
        CANCEL => bail!("传输已取消"),
        _ => Ok(()),
    }
}

fn bounded(tasks: &Collected, depth: usize) -> Result<()> {
    ensure!(depth < 64, "目录层级超过 64 层");
    ensure!(tasks.len() < 10_000, "单次最多添加 10000 个文件或目录");
    Ok(())
}

pub(super) fn collect_upload(
    local: &Path,
    parent: &str,
    tasks: &mut Collected,
    depth: usize,
) -> Result<()> {
    bounded(tasks, depth)?;
    ensure!(local.is_absolute(), "请选择绝对本地路径");
    let name = local
        .file_name()
        .and_then(|v| v.to_str())
        .context("本地文件名无效")?;
    let remote = operations::join_name(parent, name)?;
    let result = (|| -> Result<bool> {
        let meta = fs::symlink_metadata(local)?;
        ensure!(!meta.file_type().is_symlink(), "不传输符号链接");
        ensure!(meta.is_dir() || meta.is_file(), "不传输特殊文件");
        Ok(meta.is_dir())
    })();
    match result {
        Err(error) => tasks.push((local.to_owned(), remote, false, Some(format!("{error:#}")))),
        Ok(is_dir) => {
            tasks.push((local.to_owned(), remote.clone(), is_dir, None));
            if is_dir {
                match fs::read_dir(local) {
                    Ok(entries) => {
                        for entry in entries {
                            ensure!(tasks.len() < 10_000, "单次最多添加 10000 个文件或目录");
                            match entry {
                                Ok(entry) => {
                                    if let Err(error) =
                                        collect_upload(&entry.path(), &remote, tasks, depth + 1)
                                    {
                                        tasks.push((
                                            entry.path(),
                                            remote.clone(),
                                            false,
                                            Some(format!("{error:#}")),
                                        ));
                                    }
                                }
                                Err(error) => tasks.push((
                                    local.to_owned(),
                                    remote.clone(),
                                    false,
                                    Some(error.to_string()),
                                )),
                            }
                        }
                    }
                    Err(error) => tasks.last_mut().unwrap().3 = Some(error.to_string()),
                }
            }
        }
    }
    Ok(())
}

pub(super) fn collect_download(
    sftp: &Sftp,
    remote: &str,
    parent: &Path,
    tasks: &mut Collected,
    depth: usize,
) -> Result<()> {
    bounded(tasks, depth)?;
    let name = super::service::download_filename(remote, None)?;
    ensure!(name != "." && name != "..", "文件名无效");
    let local = parent.join(name);
    let result = (|| -> Result<bool> {
        let stat = sftp.lstat(Path::new(remote))?;
        ensure!(!stat.file_type().is_symlink(), "不传输符号链接");
        ensure!(
            stat.is_dir() || stat.file_type().is_file(),
            "不传输特殊文件"
        );
        Ok(stat.is_dir())
    })();
    match result {
        Err(error) => tasks.push((local, remote.to_owned(), false, Some(format!("{error:#}")))),
        Ok(is_dir) => {
            tasks.push((local.clone(), remote.to_owned(), is_dir, None));
            if is_dir {
                match operations::list(sftp, remote) {
                    Ok(list) => {
                        if list.skipped > 0 {
                            tasks.last_mut().unwrap().3 =
                                Some(format!("有 {} 个文件名无法安全处理", list.skipped));
                        }
                        let mut names = std::collections::HashSet::new();
                        for item in list.items {
                            ensure!(tasks.len() < 10_000, "单次最多添加 10000 个文件或目录");
                            let name =
                                super::service::download_filename(&item.path, Some(&item.name))?;
                            // Sanitization and case folding can map different remote names to one local file.
                            if !names.insert(name.to_lowercase()) {
                                tasks.push((
                                    local.join(name),
                                    item.path,
                                    false,
                                    Some("本地文件名冲突，已停止传输该文件".into()),
                                ));
                                continue;
                            }
                            if let Err(error) =
                                collect_download(sftp, &item.path, &local, tasks, depth + 1)
                            {
                                tasks.push((
                                    local.join(name),
                                    item.path,
                                    false,
                                    Some(format!("{error:#}")),
                                ));
                            }
                        }
                    }
                    Err(error) => tasks.last_mut().unwrap().3 = Some(format!("{error:#}")),
                }
            }
        }
    }
    Ok(())
}

pub(super) fn safe_local_directory(path: &Path) -> Result<()> {
    let mut current = PathBuf::new();
    for component in path.components() {
        ensure!(
            !matches!(component, std::path::Component::ParentDir),
            "保存路径不能包含上级目录"
        );
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(meta) => ensure!(
                meta.is_dir() && !meta.file_type().is_symlink(),
                "保存路径包含符号链接或非目录"
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if let Err(error) = fs::create_dir(&current) {
                    if error.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(error.into());
                    }
                    let meta = fs::symlink_metadata(&current)?;
                    ensure!(
                        meta.is_dir() && !meta.file_type().is_symlink(),
                        "保存路径包含符号链接或非目录"
                    );
                }
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn remote_stat(sftp: &Sftp, path: &str) -> Result<Option<FileStat>> {
    match sftp.lstat(Path::new(path)) {
        Ok(stat) => Ok(Some(stat)),
        Err(error)
            if matches!(
                error.code(),
                ssh2::ErrorCode::SFTP(2) | ssh2::ErrorCode::SFTP(10)
            ) =>
        {
            Ok(None)
        }
        Err(error) => Err(error.into()),
    }
}

fn remote_directory(sftp: &Sftp, path: &str) -> Result<()> {
    let mut current = String::new();
    for part in path.split('/').filter(|part| !part.is_empty()) {
        ensure!(part != "." && part != "..", "远程路径不能包含相对目录");
        current.push('/');
        current.push_str(part);
        match remote_stat(sftp, &current)? {
            Some(stat) => ensure!(
                stat.is_dir() && !stat.file_type().is_symlink(),
                "远程路径包含符号链接或非目录"
            ),
            None => {
                if let Err(error) = sftp.mkdir(Path::new(&current), 0o755) {
                    let stat = remote_stat(sftp, &current)?;
                    if !stat.is_some_and(|s| s.is_dir() && !s.file_type().is_symlink()) {
                        return Err(error.into());
                    }
                }
            }
        }
    }
    Ok(())
}

fn remote_parent(path: &str) -> &str {
    path.rsplit_once('/')
        .map(|(p, _)| if p.is_empty() { "/" } else { p })
        .unwrap_or("/")
}

fn file_only(stat: &FileStat) -> Result<()> {
    ensure!(
        stat.file_type().is_file() && !stat.file_type().is_symlink(),
        "目标不是普通文件，拒绝覆盖符号链接、目录或特殊文件"
    );
    Ok(())
}

fn local_file_only(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(
                meta.is_file() && !meta.file_type().is_symlink(),
                "目标不是普通文件，拒绝覆盖符号链接或目录"
            );
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn alternate_name(name: &str, attempt: u32) -> String {
    match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => format!("{stem} ({attempt}).{extension}"),
        _ => format!("{name} ({attempt})"),
    }
}

fn destination(sftp: &Sftp, work: &Work) -> Result<Option<String>> {
    let mut checkpoint = work.checkpoint.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(path) = &checkpoint.destination {
        return Ok(Some(path.clone()));
    }
    let original = if work.task.direction == Direction::Upload {
        work.task.remote_path.clone()
    } else {
        work.task
            .local_path
            .to_str()
            .context("本地路径无效")?
            .to_owned()
    };
    for attempt in 0..10_000 {
        let candidate = if attempt == 0 {
            original.clone()
        } else if work.task.direction == Direction::Upload {
            operations::join_name(
                remote_parent(&original),
                &alternate_name(original.rsplit('/').next().unwrap_or("file"), attempt),
            )?
        } else {
            let path = Path::new(&original);
            path.with_file_name(alternate_name(
                path.file_name()
                    .and_then(|v| v.to_str())
                    .context("文件名无效")?,
                attempt,
            ))
            .to_str()
            .context("本地路径无效")?
            .to_owned()
        };
        let exists = if work.task.direction == Direction::Upload {
            match remote_stat(sftp, &candidate)? {
                Some(stat) => {
                    file_only(&stat)?;
                    true
                }
                None => false,
            }
        } else {
            local_file_only(Path::new(&candidate))?
        };
        if !exists || work.task.policy == ConflictPolicy::Overwrite {
            checkpoint.destination = Some(candidate.clone());
            return Ok(Some(candidate));
        }
        if work.task.policy == ConflictPolicy::Skip {
            return Ok(None);
        }
    }
    bail!("无法找到可用的重命名文件名")
}

fn digest(reader: &mut impl Read, bytes: u64, control: &AtomicU8) -> Result<Vec<u8>> {
    let mut hash = Sha256::new();
    let mut remaining = bytes;
    let mut buffer = vec![0; CHUNK];
    while remaining > 0 {
        check(control)?;
        let count = remaining.min(CHUNK as u64) as usize;
        reader
            .read_exact(&mut buffer[..count])
            .context("文件长度发生变化，无法校验断点")?;
        hash.update(&buffer[..count]);
        remaining -= count as u64;
    }
    Ok(hash.finalize().to_vec())
}

fn verify_prefix(
    local: &mut File,
    remote: &mut crate::infra::sftp::File<'_>,
    bytes: u64,
    control: &AtomicU8,
) -> Result<()> {
    local.seek(SeekFrom::Start(0))?;
    remote.seek(SeekFrom::Start(0))?;
    ensure!(
        digest(local, bytes, control)? == digest(remote, bytes, control)?,
        "断点内容校验失败，请取消任务后重新添加"
    );
    Ok(())
}

fn identity(work: &Work, value: (u64, u64)) -> Result<()> {
    let mut checkpoint = work.checkpoint.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(previous) = checkpoint.identity {
        ensure!(previous == value, "源文件已变化，请取消任务后重新添加");
    } else {
        checkpoint.identity = Some(value);
    }
    Ok(())
}

fn local_identity(path: &Path) -> Result<(u64, u64)> {
    let stat = fs::symlink_metadata(path)?;
    ensure!(
        stat.is_file() && !stat.file_type().is_symlink(),
        "源文件不是普通文件"
    );
    Ok((
        stat.len(),
        stat.modified()?.duration_since(UNIX_EPOCH)?.as_nanos() as u64,
    ))
}

fn cleanup(queue: &TransferQueue, work: &Work) -> Result<()> {
    let mut checkpoint = work.checkpoint.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(path) = &checkpoint.local_temporary {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error).context("清理本地临时文件失败，请再次取消"),
        }
        checkpoint.local_temporary = None;
    }
    if let Some(path) = &checkpoint.remote_temporary {
        let sftp = queue
            .connection(work.task.host_id)
            .context("连接失败，临时文件待清理，请恢复网络后再次取消")?;
        if remote_stat(&sftp, path)?.is_some() {
            sftp.unlink(Path::new(path))
                .context("清理远程临时文件失败，请再次取消")?;
        }
        checkpoint.remote_temporary = None;
    }
    Ok(())
}

pub(super) fn run(
    queue: &TransferQueue,
    work: &Work,
    mut progress: impl FnMut(u64, u64),
) -> Result<Status> {
    if work.control.load(Ordering::SeqCst) == CANCEL {
        cleanup(queue, work)?;
        return Ok(Status::Cancelled);
    }
    if work.control.load(Ordering::SeqCst) == PAUSE {
        return Ok(Status::Paused);
    }
    let result = (|| {
        let sftp = queue.connection(work.task.host_id)?;
        check(&work.control)?;
        if work.task.is_directory {
            if work.task.direction == Direction::Upload {
                remote_directory(&sftp, &work.task.remote_path)?;
            } else {
                safe_local_directory(&work.task.local_path)?;
            }
            return Ok(Status::Completed);
        }
        if work.task.direction == Direction::Upload {
            upload(&sftp, work, &mut progress)
        } else {
            download(&sftp, work, &mut progress)
        }
    })();
    // Once the final rename has succeeded it is too late to cancel the completed file.
    if matches!(result, Ok(Status::Completed | Status::Skipped)) {
        return result;
    }
    if work.control.load(Ordering::SeqCst) == CANCEL {
        cleanup(queue, work)?;
        return Ok(Status::Cancelled);
    }
    if work.control.load(Ordering::SeqCst) == PAUSE {
        return Ok(Status::Paused);
    }
    result
}

fn upload(sftp: &Sftp, work: &Work, progress: &mut impl FnMut(u64, u64)) -> Result<Status> {
    let initial = local_identity(&work.task.local_path)?;
    identity(work, initial)?;
    remote_directory(sftp, remote_parent(&work.task.remote_path))?;
    let Some(target) = destination(sftp, work)? else {
        return Ok(Status::Skipped);
    };
    let mut local = File::open(&work.task.local_path)?;
    let scratch = {
        let mut checkpoint = work.checkpoint.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(path) = &checkpoint.remote_temporary {
            path.clone()
        } else {
            let path = operations::join_name(
                remote_parent(&work.task.remote_path),
                &format!(".pixiu-{}.part", work.task.id),
            )?;
            let mut created = sftp.open_mode(
                Path::new(&path),
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUSIVE,
                0o600,
                OpenType::File,
            )?;
            checkpoint.remote_temporary = Some(path.clone());
            created.close()?;
            path
        }
    };
    let stat = remote_stat(sftp, &scratch)?.context("上传临时文件已丢失，请取消后重新添加")?;
    file_only(&stat)?;
    let offset = stat.size.context("无法读取断点大小")?;
    ensure!(offset <= initial.0, "断点大于源文件，请取消后重新添加");
    let mut verifier = sftp.open(Path::new(&scratch))?;
    verify_prefix(&mut local, &mut verifier, offset, &work.control)?;
    verifier.close()?;
    let mut remote =
        sftp.open_mode(Path::new(&scratch), OpenFlags::WRITE, 0o600, OpenType::File)?;
    remote.seek(SeekFrom::Start(offset))?;
    local.seek(SeekFrom::Start(offset))?;
    let mut bytes = offset;
    progress(bytes, initial.0);
    let mut buffer = vec![0; CHUNK];
    while bytes < initial.0 {
        check(&work.control)?;
        let limit = (initial.0 - bytes).min(CHUNK as u64) as usize;
        local.read_exact(&mut buffer[..limit])?;
        remote.write_all(&buffer[..limit])?;
        bytes += limit as u64;
        progress(bytes, initial.0);
    }
    remote.close()?;
    check(&work.control)?;
    let mut verifier = sftp.open(Path::new(&scratch))?;
    ensure!(
        verifier.stat()?.size == Some(initial.0),
        "上传文件大小校验失败"
    );
    verify_prefix(&mut local, &mut verifier, initial.0, &work.control)?;
    verifier.close()?;
    ensure!(
        local_identity(&work.task.local_path)? == initial,
        "上传期间源文件发生变化"
    );
    remote_directory(sftp, remote_parent(&target))?;
    check(&work.control)?;
    let existing = remote_stat(sftp, &target)?;
    if let Some(stat) = &existing {
        file_only(&stat)?;
        ensure!(
            work.task.policy == ConflictPolicy::Overwrite,
            "目标在传输期间已创建，请取消后重新添加"
        );
        if let Some(mode) = stat.perm {
            sftp.setstat(
                Path::new(&scratch),
                FileStat {
                    perm: Some(mode & 0o7777),
                    size: None,
                    uid: None,
                    gid: None,
                    atime: None,
                    mtime: None,
                },
            )?;
        }
    }
    if existing.is_some() {
        sftp.atomic_replace(Path::new(&scratch), Path::new(&target))
            .context("原子替换失败，服务器需支持 posix-rename；原文件未被主动删除")?;
    } else {
        sftp.rename(
            Path::new(&scratch),
            Path::new(&target),
            Some(RenameFlags::empty()),
        )
        .context("保存远程文件失败，目标可能已存在")?;
    }
    work.checkpoint
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remote_temporary = None;
    Ok(Status::Completed)
}

fn download(sftp: &Sftp, work: &Work, progress: &mut impl FnMut(u64, u64)) -> Result<Status> {
    let stat = sftp.lstat(Path::new(&work.task.remote_path))?;
    file_only(&stat)?;
    let initial = (
        stat.size.context("无法读取远程大小")?,
        stat.mtime.context("无法读取远程修改时间")?,
    );
    identity(work, initial)?;
    let parent = work.task.local_path.parent().context("保存路径无效")?;
    safe_local_directory(parent)?;
    let Some(target) = destination(sftp, work)? else {
        return Ok(Status::Skipped);
    };
    let scratch = {
        let mut checkpoint = work.checkpoint.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(path) = &checkpoint.local_temporary {
            path.clone()
        } else {
            let (file, path) = tempfile::Builder::new()
                .prefix(".pixiu-")
                .suffix(".part")
                .tempfile_in(parent)?
                .keep()?;
            drop(file);
            checkpoint.local_temporary = Some(path.clone());
            path
        }
    };
    local_file_only(&scratch)?;
    let mut local = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&scratch)?;
    let offset = local.metadata()?.len();
    ensure!(offset <= initial.0, "断点大于源文件，请取消后重新添加");
    let mut remote = sftp.open(Path::new(&work.task.remote_path))?;
    verify_prefix(&mut local, &mut remote, offset, &work.control)?;
    let mut bytes = offset;
    progress(bytes, initial.0);
    let mut buffer = vec![0; CHUNK];
    while bytes < initial.0 {
        check(&work.control)?;
        let limit = (initial.0 - bytes).min(CHUNK as u64) as usize;
        remote.read_exact(&mut buffer[..limit])?;
        local.write_all(&buffer[..limit])?;
        bytes += limit as u64;
        progress(bytes, initial.0);
    }
    local.sync_all()?;
    verify_prefix(&mut local, &mut remote, initial.0, &work.control)?;
    let final_stat = sftp.lstat(Path::new(&work.task.remote_path))?;
    file_only(&final_stat)?;
    ensure!(
        (final_stat.size, final_stat.mtime) == (Some(initial.0), Some(initial.1)),
        "下载期间源文件发生变化"
    );
    remote.close()?;
    drop(local);
    safe_local_directory(parent)?;
    local_file_only(Path::new(&target))?;
    check(&work.control)?;
    let temporary = tempfile::TempPath::try_from_path(&scratch)?;
    let persist = if work.task.policy == ConflictPolicy::Overwrite {
        temporary.persist(&target)
    } else {
        temporary.persist_noclobber(&target)
    };
    if let Err(error) = persist {
        // Keep the partial file for retry even if final publication failed.
        let (error, path) = (error.error, error.path);
        path.keep()?;
        return Err(error).context("保存下载文件失败");
    }
    work.checkpoint
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .local_temporary = None;
    Ok(Status::Completed)
}
