//! 第三方 SSH 客户端会话导入：只读取连接元数据，密码一律不迁移。

mod securecrt;
mod xshell;

use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};
use uuid::Uuid;

use crate::storage;

/// 单次导入上限，避免误选整个磁盘。
const MAX_SESSIONS: usize = 500;
/// 单个目录下最多读取的会话文件数。
const MAX_FILES: usize = 4000;
/// 目录递归深度上限。
const MAX_DEPTH: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Source {
    Xshell,
    SecureCrt,
}

impl Source {
    const ALL: [Self; 2] = [Self::Xshell, Self::SecureCrt];

    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "xshell" => Some(Self::Xshell),
            "securecrt" => Some(Self::SecureCrt),
            _ => None,
        }
    }

    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Xshell => "xshell",
            Self::SecureCrt => "securecrt",
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Xshell => "Xshell",
            Self::SecureCrt => "SecureCRT",
        }
    }

    /// 按命中优先级返回各版本的默认会话目录。
    fn default_roots(self) -> Vec<PathBuf> {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from);
        let appdata = std::env::var_os("APPDATA").map(PathBuf::from);
        let mut roots = Vec::new();
        match self {
            Self::Xshell => {
                if let Some(home) = &home {
                    for documents in ["Documents", "OneDrive/Documents"] {
                        let base = home.join(documents).join("NetSarang Computer");
                        for version in ["8", "7", "6", "5"] {
                            roots.push(base.join(version).join("Xshell").join("Sessions"));
                        }
                    }
                }
                if let Some(appdata) = &appdata {
                    roots.push(appdata.join("NetSarang").join("Xshell").join("Sessions"));
                }
            }
            Self::SecureCrt => {
                if let Some(appdata) = &appdata {
                    roots.push(appdata.join("VanDyke").join("Config").join("Sessions"));
                }
                if let Some(home) = &home {
                    roots.push(
                        home.join("AppData")
                            .join("Roaming")
                            .join("VanDyke")
                            .join("Config")
                            .join("Sessions"),
                    );
                    roots.push(
                        home.join("Library")
                            .join("Application Support")
                            .join("VanDyke")
                            .join("SecureCRT")
                            .join("Config")
                            .join("Sessions"),
                    );
                    roots.push(
                        home.join(".vandyke")
                            .join("SecureCRT")
                            .join("Config")
                            .join("Sessions"),
                    );
                }
            }
        }
        roots
    }

    fn scan(self, root: &Path) -> Result<Vec<ImportedSession>> {
        match self {
            Self::Xshell => xshell::scan(root),
            Self::SecureCrt => securecrt::scan(root),
        }
    }

    fn count(self, root: &Path) -> usize {
        match self {
            Self::Xshell => collect_files(root, "xsh", 500, &[]).len(),
            Self::SecureCrt => collect_files(root, "ini", 500, &["__FolderData__"]).len(),
        }
    }
}

/// 解析出来的一条会话，落库前还要经过 `LocalHost::validate`。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportedSession {
    pub name: String,
    pub address: String,
    pub port: u16,
    pub username: String,
    pub group: String,
    #[serde(default)]
    pub identity_file: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceStatus {
    id: &'static str,
    label: &'static str,
    detected: bool,
    /// 首选目录，即 `paths` 的第一项，保留给只认单一路径的调用方。
    path: Option<String>,
    /// 所有命中的会话目录，前端下拉候选。
    paths: Vec<String>,
    count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScanItem {
    #[serde(flatten)]
    session: ImportedSession,
    /// new / duplicate / invalid
    status: &'static str,
    reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScanResult {
    source: String,
    path: String,
    scanned: usize,
    items: Vec<ScanItem>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommitResult {
    imported: usize,
    skipped: usize,
    /// 会话里带密码但未迁移的主机数，前端据此提示补录。
    needs_password: usize,
}

/// 探测本机已安装客户端的默认会话目录，只计数不解析。
pub(crate) fn probe() -> Vec<SourceStatus> {
    let mut statuses = Vec::with_capacity(Source::ALL.len());
    for source in Source::ALL {
        let mut hits: Vec<(PathBuf, usize)> = Vec::new();
        let mut empties: Vec<(PathBuf, usize)> = Vec::new();
        // %APPDATA% 与 %USERPROFILE%\AppData\Roaming 常指向同一目录，用规范路径去重。
        let mut seen = HashSet::new();
        for root in source.default_roots() {
            if !root.is_dir() {
                continue;
            }
            let canonical = root.canonicalize().unwrap_or_else(|_| root.clone());
            if !seen.insert(canonical) {
                continue;
            }
            let count = source.count(&root);
            if count > 0 {
                hits.push((root, count));
            } else {
                empties.push((root, count));
            }
        }
        // 有会话的目录优先；都没有会话时也列出来，方便用户直接切换。
        let candidates = if hits.is_empty() { empties } else { hits };
        let count = candidates.first().map(|(_, count)| *count).unwrap_or(0);
        let paths: Vec<String> = candidates
            .iter()
            .map(|(path, _)| path.to_string_lossy().into_owned())
            .collect();
        statuses.push(SourceStatus {
            id: source.id(),
            label: source.label(),
            detected: count > 0,
            path: paths.first().cloned(),
            paths,
            count,
        });
    }
    statuses
}

/// 扫描会话目录并标出重复/无效项；不写库。
pub(crate) fn scan(database: &Path, source: Source, dir: Option<&Path>) -> Result<ScanResult> {
    let root = match dir {
        Some(dir) => dir.to_path_buf(),
        None => source
            .default_roots()
            .into_iter()
            .find(|root| root.is_dir())
            .context("未找到默认会话目录，请手动选择")?,
    };
    ensure!(root.is_dir(), "会话目录不存在");
    let mut sessions = source.scan(&root)?;
    sessions.truncate(MAX_SESSIONS);
    annotate(
        database,
        sessions,
        source.id(),
        root.to_string_lossy().into_owned(),
    )
}

/// 解析用户从客户端导出的会话文件：不依赖本机会话目录。
/// 传入目录时递归收集目录下的会话文件，方便直接拖入导出的整个文件夹。
pub(crate) fn scan_files(database: &Path, paths: &[PathBuf]) -> Result<ScanResult> {
    ensure!(!paths.is_empty(), "没有选择会话文件");
    // (会话根目录, 会话文件)：根目录用于把子文件夹还原成分组。
    let mut files: Vec<(PathBuf, PathBuf)> = Vec::new();
    for path in paths {
        if path.is_dir() {
            for ext in ["xsh", "xts", "ini", "xml"] {
                for file in collect_files(path, ext, MAX_FILES, &["__FolderData__"]) {
                    files.push((path.clone(), file));
                }
            }
        } else {
            let root = path
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(PathBuf::new);
            files.push((root, path.clone()));
        }
    }
    ensure!(
        !files.is_empty(),
        "没有找到 .xsh / .xts / .ini / .xml 会话文件，请确认导出的是会话配置"
    );
    let mut sessions = Vec::new();
    let mut parsed_files = 0usize;
    for (root, path) in &files {
        let ext = path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let Ok(bytes) = std::fs::read(path) else {
            continue;
        };
        match ext.as_str() {
            "xsh" => {
                if let Some(session) = xshell::parse_file(root, path, &bytes) {
                    sessions.push(session);
                    parsed_files += 1;
                }
            }
            // Xshell「文件 → 导出」的会话包，一个文件里含全部会话。
            "xts" => {
                let parsed = xshell::parse_xts(&bytes);
                if !parsed.is_empty() {
                    parsed_files += 1;
                }
                sessions.extend(parsed);
            }
            "ini" => {
                if let Some(session) = securecrt::parse_file(root, path, &bytes) {
                    sessions.push(session);
                    parsed_files += 1;
                }
            }
            "xml" => {
                let parsed = securecrt::parse_export_xml(path, &bytes);
                if !parsed.is_empty() {
                    parsed_files += 1;
                }
                sessions.extend(parsed);
            }
            _ => continue,
        }
        if sessions.len() >= MAX_SESSIONS {
            break;
        }
    }
    ensure!(
        parsed_files > 0,
        "没有解析到会话，请确认文件为 Xshell 导出的 .xsh/.xts 或 SecureCRT 导出的 .ini/.xml"
    );
    sessions.truncate(MAX_SESSIONS);
    annotate(database, sessions, "file", format!("{parsed_files} 个文件"))
}

/// 统一标注可导入状态：主机列表已存在 / 本次结果内重复 / 字段无效。
fn annotate(
    database: &Path,
    sessions: Vec<ImportedSession>,
    source: &str,
    path: String,
) -> Result<ScanResult> {
    let scanned = sessions.len();
    let existing = existing_keys(&storage::open(database)?)?;
    let mut seen = HashSet::new();
    let mut items = Vec::with_capacity(sessions.len());
    for session in sessions {
        let (status, reason) = match to_local_host(&session) {
            Err(error) => ("invalid", error.to_string()),
            Ok(_) => {
                let key = session_key(&session.address, session.port, &session.username);
                if existing.contains(&key) {
                    (
                        "duplicate",
                        "主机列表中已存在相同地址、端口与用户".to_string(),
                    )
                } else if !seen.insert(key) {
                    ("duplicate", "本次扫描结果内重复".to_string())
                } else {
                    ("new", String::new())
                }
            }
        };
        items.push(ScanItem {
            session,
            status,
            reason,
        });
    }
    Ok(ScanResult {
        source: source.to_string(),
        path,
        scanned,
        items,
    })
}

/// 把前端勾选的会话写入主机列表，已存在的按三元组跳过。
pub(crate) fn commit(database: &Path, sessions: Vec<ImportedSession>) -> Result<CommitResult> {
    ensure!(!sessions.is_empty(), "没有选择要导入的主机");
    ensure!(
        sessions.len() <= MAX_SESSIONS,
        "一次最多导入 {MAX_SESSIONS} 台主机"
    );
    let db = storage::open(database)?;
    let mut seen = existing_keys(&db)?;
    let mut imported = 0;
    let mut skipped = 0;
    let mut needs_password = 0;
    let mut saved: Vec<Uuid> = Vec::new();
    let result = (|| -> Result<()> {
        for session in &sessions {
            if !seen.insert(session_key(
                &session.address,
                session.port,
                &session.username,
            )) {
                skipped += 1;
                continue;
            }
            let host = to_local_host(session)?;
            let id = host.id.context("导入主机缺少 ID")?;
            storage::save(&db, host)?;
            saved.push(id);
            imported += 1;
            if session
                .warnings
                .iter()
                .any(|warning| warning.contains("密码"))
            {
                needs_password += 1;
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        for id in saved {
            let _ = db.execute("DELETE FROM local_hosts WHERE id=?1", [id.to_string()]);
        }
        return Err(error);
    }
    Ok(CommitResult {
        imported,
        skipped,
        needs_password,
    })
}

fn to_local_host(session: &ImportedSession) -> Result<storage::LocalHost> {
    let label = Source::parse(&session.source)
        .map(Source::label)
        .unwrap_or("SSH 客户端");
    let host = storage::LocalHost {
        id: Some(Uuid::new_v4()),
        name: session.name.trim().into(),
        address: session.address.trim().into(),
        port: session.port,
        username: session.username.trim().into(),
        group: session.group.trim().into(),
        identity_id: None,
        identity_file: session.identity_file.trim().into(),
        note: if session.note.trim().is_empty() {
            format!("从 {label} 导入")
        } else {
            session.note.trim().into()
        },
        tags: vec![label.into(), "导入".into()],
        tunnels: vec![],
        has_password: false,
        proxy: None,
    };
    host.validate()?;
    Ok(host)
}

fn session_key(address: &str, port: u16, username: &str) -> String {
    format!(
        "{}:{}:{}",
        address.trim().to_ascii_lowercase(),
        port,
        username.trim().to_ascii_lowercase()
    )
}

fn existing_keys(connection: &Connection) -> Result<HashSet<String>> {
    Ok(storage::list(connection)?
        .into_iter()
        .map(|host| session_key(&host.address, host.port, &host.username))
        .collect())
}

/// 递归收集指定扩展名的文件；`skip` 用于跳过客户端自己的元数据目录。
pub(super) fn collect_files(
    root: &Path,
    extension: &str,
    cap: usize,
    skip: &[&str],
) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if files.len() >= cap || depth > MAX_DEPTH {
            break;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                let skipped = skip.iter().any(|name| {
                    path.file_name()
                        .and_then(|value| value.to_str())
                        .is_some_and(|value| value.eq_ignore_ascii_case(name))
                });
                if !skipped {
                    stack.push((path, depth + 1));
                }
            } else if kind.is_file()
                && path
                    .extension()
                    .and_then(|value| value.to_str())
                    .is_some_and(|value| value.eq_ignore_ascii_case(extension))
            {
                files.push(path);
                if files.len() >= cap {
                    break;
                }
            }
        }
    }
    files.sort();
    files
}

/// 会话文件相对根目录的父级路径，直接当作 pixiu 的层级分组。
pub(super) fn group_of(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .ok()
        .and_then(|relative| relative.parent())
        .map(|parent| {
            parent
                .iter()
                .filter_map(|value| value.to_str())
                .collect::<Vec<_>>()
                .join("/")
        })
        .unwrap_or_default()
}

/// 会话名缺省取文件名，超长按字符边界截断。
pub(super) fn session_name(path: &Path) -> String {
    let name = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("未命名会话");
    clip(name, 120)
}

/// 相对路径用于备注，便于回溯来源文件。
pub(super) fn relative_note(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

pub(super) fn clip(value: &str, max: usize) -> String {
    if value.len() <= max {
        return value.to_string();
    }
    let mut out = String::new();
    for ch in value.chars() {
        if out.len() + ch.len_utf8() > max {
            break;
        }
        out.push(ch);
    }
    out
}

/// 客户端会话文件编码混杂：UTF-16（Xshell 7）、UTF-8、GBK 都要能读。
pub(super) fn decode_text(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return encoding_rs::UTF_16BE.decode(bytes).0.into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) || looks_utf16le(bytes) {
        return encoding_rs::UTF_16LE.decode(bytes).0.into_owned();
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_string(),
        Err(_) => encoding_rs::GBK.decode(bytes).0.into_owned(),
    }
}

/// 无 BOM 的 UTF-16LE 靠「奇数位大量 NUL」识别。
fn looks_utf16le(bytes: &[u8]) -> bool {
    if bytes.len() < 8 {
        return false;
    }
    let pairs = bytes.len() / 2;
    let odd_nul = bytes
        .iter()
        .skip(1)
        .step_by(2)
        .filter(|value| **value == 0)
        .count();
    odd_nul * 3 > pairs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_utf16le_without_bom() {
        let text = "[CONNECTION]\r\nHost=10.0.0.1\r\n";
        let bytes: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert!(decode_text(&bytes).contains("Host=10.0.0.1"));
    }

    #[test]
    fn decodes_gbk_fallback() {
        let (bytes, _, _) = encoding_rs::GBK.encode("[会话]\r\n主机=10.0.0.1\r\n");
        assert!(decode_text(&bytes).contains("10.0.0.1"));
    }

    #[test]
    fn derives_nested_group_from_relative_folder() {
        let root = Path::new("/sessions");
        let path = Path::new("/sessions/生产/核心/web-01.xsh");
        assert_eq!(group_of(root, path), "生产/核心");
        assert_eq!(group_of(root, Path::new("/sessions/web-02.xsh")), "");
    }
}
