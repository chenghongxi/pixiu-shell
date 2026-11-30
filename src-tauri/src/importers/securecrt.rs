//! SecureCRT 会话（`.ini`）：端口是 8 位十六进制，文件常见 ANSI/GBK 编码。

use anyhow::Result;
use std::path::Path;

use super::{
    ImportedSession, MAX_FILES, MAX_SESSIONS, collect_files, decode_text, group_of, relative_note,
    session_name,
};

pub(super) fn scan(root: &Path) -> Result<Vec<ImportedSession>> {
    let mut sessions = Vec::new();
    for path in collect_files(root, "ini", MAX_FILES, &["__FolderData__"]) {
        if sessions.len() >= MAX_SESSIONS {
            break;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        if let Some(session) = parse(root, &path, &bytes) {
            sessions.push(session);
        }
    }
    Ok(sessions)
}

/// 解析用户从 SecureCRT 导出的单个 `.ini` 会话文件，`root` 用于还原分组。
pub(super) fn parse_file(root: &Path, path: &Path, bytes: &[u8]) -> Option<ImportedSession> {
    parse(root, path, bytes)
}

/// 解析「Export Settings」导出的 XML：按 `<Session>` 分块，块内标签名与 .ini 键名一致。
pub(super) fn parse_export_xml(path: &Path, bytes: &[u8]) -> Vec<ImportedSession> {
    let text = decode_text(bytes);
    let mut sessions = Vec::new();
    for block in session_blocks(&text) {
        if let Some(session) = parse_xml_block(path, &block) {
            sessions.push(session);
        }
    }
    if sessions.is_empty() {
        // 导出结构不认识时退化成「每个 Hostname 一条」，至少保住地址与账号。
        for block in hostname_blocks(&text) {
            if let Some(session) = parse_xml_block(path, &block) {
                sessions.push(session);
            }
        }
    }
    sessions
}

/// 按 `<Session ...>` … `</Session>` 切块；带空格的写法可避免误伤 `<Sessions>` 容器。
fn session_blocks(text: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut rest = text;
    while let Some(start) = ["<Session ", "<Session>"]
        .iter()
        .filter_map(|needle| rest.find(*needle))
        .min()
    {
        let body = &rest[start..];
        match body.find("</Session>") {
            Some(end) => {
                blocks.push(body[..end].to_string());
                rest = &body[end..];
            }
            None => {
                blocks.push(body.to_string());
                break;
            }
        }
    }
    blocks
}

fn hostname_blocks(text: &str) -> Vec<String> {
    let mut starts = Vec::new();
    for needle in ["<Hostname>", " Hostname=\""] {
        let mut cursor = 0;
        while let Some(offset) = text[cursor..].find(needle) {
            let at = cursor + offset;
            starts.push(at);
            cursor = at + needle.len();
        }
    }
    starts.sort_unstable();
    starts.dedup();
    let mut blocks = Vec::new();
    for (index, start) in starts.iter().enumerate() {
        let end = starts.get(index + 1).copied().unwrap_or(text.len());
        blocks.push(text[*start..end].to_string());
    }
    blocks
}

fn parse_xml_block(path: &Path, block: &str) -> Option<ImportedSession> {
    let host = xml_value(block, &["Hostname", "Host", "Address"])
        .or_else(|| xml_attr(block, "Hostname"))
        .or_else(|| xml_attr(block, "Host"))?;
    if host.trim().is_empty() {
        return None;
    }
    let protocol = xml_value(block, &["Protocol"])
        .or_else(|| xml_attr(block, "Protocol"))
        .unwrap_or_default();
    if !protocol.is_empty() && !protocol.to_ascii_lowercase().starts_with("ssh") {
        return None;
    }
    let mut warnings = Vec::new();
    if block.contains("<Password V2>") || block.contains("<Password>") {
        warnings.push("SecureCRT 保存的密码为加密格式，未导入，请在 Pixiu 中重新录入".to_string());
    }
    let username = xml_value(block, &["Username", "UserName", "User"]).unwrap_or_default();
    let username = if username.trim().is_empty() {
        warnings.push("会话未设置用户名，已按 root 导入".to_string());
        "root".to_string()
    } else {
        username
    };
    let identity_file = xml_value(
        block,
        &[
            "IdentityFilename",
            "Identity Filename V2",
            "IdentityFilenameV2",
            "PublicKeyFile",
        ],
    )
    .map(|value| expand_env(&value))
    .unwrap_or_default();
    if !identity_file.is_empty() && !Path::new(&identity_file).is_file() {
        warnings.push(format!("密钥文件不存在：{identity_file}"));
    }
    let file_name = session_name(path);
    Some(ImportedSession {
        name: xml_attr(block, "Name")
            .or_else(|| xml_value(block, &["SessionName", "Name"]))
            .unwrap_or_else(|| file_name.clone()),
        address: host.trim().to_string(),
        port: xml_value(block, &["Port"])
            .and_then(|value| parse_port(&value))
            .unwrap_or(22),
        username,
        group: String::new(),
        identity_file,
        note: format!("从 SecureCRT 导出文件导入（{file_name}）"),
        source: "securecrt".into(),
        warnings,
    })
}

fn xml_value(block: &str, tags: &[&str]) -> Option<String> {
    for tag in tags {
        let open = format!("<{tag}>");
        let Some(start) = block.find(&open) else {
            continue;
        };
        let rest = &block[start + open.len()..];
        let close = format!("</{tag}>");
        let Some(end) = rest.find(&close) else {
            continue;
        };
        let value = rest[..end].trim();
        if !value.is_empty() {
            return Some(value.to_string());
        }
    }
    None
}

/// 取 ` Name="..."` 形式的属性，前缀空格可避开 `SessionName="..."` 这类键名。
fn xml_attr(block: &str, name: &str) -> Option<String> {
    let needle = format!(" {name}=\"");
    let start = block.find(&needle)? + needle.len();
    let rest = &block[start..];
    let end = rest.find('"')?;
    let value = rest[..end].trim();
    (!value.is_empty()).then(|| value.to_string())
}

fn parse(root: &Path, path: &Path, bytes: &[u8]) -> Option<ImportedSession> {
    let text = decode_text(bytes);
    let mut host = String::new();
    let mut port = None;
    let mut username = String::new();
    let mut protocol = String::new();
    let mut identity_file = String::new();
    for raw in text.lines() {
        let line = raw.trim_start_matches('\u{feff}').trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = normalize_key(key);
        let value = value.trim().trim_matches('"');
        match key.as_str() {
            "hostname" if host.is_empty() => host = value.to_string(),
            "username" if username.is_empty() => username = value.to_string(),
            "[ssh2] port" | "[ssh2] 端口" | "[ssh1] port" | "[ssh1] 端口" if port.is_none() => {
                port = parse_port(value)
            }
            "protocol name" if protocol.is_empty() => protocol = value.to_string(),
            "identity filename v2" | "identity filename" | "public key file"
                if identity_file.is_empty() =>
            {
                identity_file = expand_env(value)
            }
            _ => {}
        }
    }
    if host.trim().is_empty() {
        return None;
    }
    if !protocol.is_empty() && !protocol.to_ascii_lowercase().starts_with("ssh") {
        return None;
    }
    let mut warnings = Vec::new();
    let username = if username.trim().is_empty() {
        warnings.push("会话未设置用户名，已按 root 导入".to_string());
        "root".to_string()
    } else {
        username
    };
    if !identity_file.is_empty() && !Path::new(&identity_file).is_file() {
        warnings.push(format!("密钥文件不存在：{identity_file}"));
    }
    Some(ImportedSession {
        name: session_name(path),
        address: host.trim().to_string(),
        port: port.unwrap_or(22),
        username,
        group: group_of(root, path),
        identity_file,
        note: format!("从 SecureCRT 导入（{}）", relative_note(root, path)),
        source: "securecrt".into(),
        warnings,
    })
}

/// `S:"Hostname"` / `D:"[SSH2] Port"` 统一成小写裸键名。
fn normalize_key(raw: &str) -> String {
    let raw = raw.trim();
    let raw = raw
        .strip_prefix("S:")
        .or_else(|| raw.strip_prefix("D:"))
        .unwrap_or(raw);
    raw.trim().trim_matches('"').to_ascii_lowercase()
}

/// SecureCRT 统一写 8 位十六进制（22 → 00000016），短值仍按十进制兜底。
fn parse_port(value: &str) -> Option<u16> {
    let value = value.trim();
    if value.len() == 8 && value.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return u16::from_str_radix(value, 16).ok().filter(|port| *port > 0);
    }
    value.parse::<u16>().ok().filter(|port| *port > 0)
}

/// 密钥路径里可能带 `%APPDATA%` 这类环境变量。
fn expand_env(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(end) = after.find('%') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let name = &after[..end];
        match std::env::var(name) {
            Ok(resolved) if !name.is_empty() => out.push_str(&resolved),
            _ => {
                out.push('%');
                out.push_str(name);
                out.push('%');
            }
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}
