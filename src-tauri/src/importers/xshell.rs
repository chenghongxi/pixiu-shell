//! Xshell 会话（`.xsh`）：INI 风格，7.x 起文件是 UTF-16LE 编码。

use anyhow::Result;
use std::{
    io::Read,
    path::{Path, PathBuf},
};

use super::{
    ImportedSession, MAX_FILES, MAX_SESSIONS, collect_files, decode_text, group_of, relative_note,
    session_name,
};

pub(super) fn scan(root: &Path) -> Result<Vec<ImportedSession>> {
    let mut sessions = Vec::new();
    for path in collect_files(root, "xsh", MAX_FILES, &[]) {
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

/// 解析用户从 Xshell 导出的单个 `.xsh` 文件，`root` 用于还原分组。
pub(super) fn parse_file(root: &Path, path: &Path, bytes: &[u8]) -> Option<ImportedSession> {
    parse(root, path, bytes)
}

/// 解析「文件 → 导出」生成的 `.xts` 会话包：本质是 ZIP，
/// 内部按文件夹存放 `.xsh`，文件夹路径直接当作分组。
pub(super) fn parse_xts(bytes: &[u8]) -> Vec<ImportedSession> {
    let Ok(mut archive) = zip::ZipArchive::new(std::io::Cursor::new(bytes)) else {
        return Vec::new();
    };
    let mut sessions = Vec::new();
    for index in 0..archive.len() {
        if sessions.len() >= MAX_SESSIONS {
            break;
        }
        let Ok(mut entry) = archive.by_index(index) else {
            continue;
        };
        if entry.is_dir() {
            continue;
        }
        // 条目名没有 UTF-8 标记时是 GBK，取原始字节自己解码。
        let name = decode_entry_name(entry.name_raw());
        let Some((group, file)) = xts_parts(&name) else {
            continue;
        };
        let mut buffer = Vec::new();
        if entry.read_to_end(&mut buffer).is_err() {
            continue;
        }
        // 用相对路径还原分组与备注，root 传空目录即可。
        let path = PathBuf::from(&group).join(&file);
        if let Some(session) = parse(Path::new(""), &path, &buffer) {
            sessions.push(session);
        }
    }
    sessions
}

/// 取 `Xshell/分组/会话.xsh` 的分组与会话文件名；Xftp、xmg、xsl 等目录直接忽略。
fn xts_parts(name: &str) -> Option<(String, String)> {
    let normalized = name.replace('\\', "/");
    let mut parts = normalized.split('/').filter(|part| !part.is_empty());
    if !parts.next()?.eq_ignore_ascii_case("Xshell") {
        return None;
    }
    let mut segments: Vec<&str> = parts.collect();
    let file = segments.pop()?;
    if !file.to_ascii_lowercase().ends_with(".xsh") {
        return None;
    }
    Some((segments.join("/"), file.to_string()))
}

fn decode_entry_name(raw: &[u8]) -> String {
    match std::str::from_utf8(raw) {
        Ok(text) => text.to_string(),
        Err(_) => encoding_rs::GBK.decode(raw).0.into_owned(),
    }
}

fn parse(root: &Path, path: &Path, bytes: &[u8]) -> Option<ImportedSession> {
    let text = decode_text(bytes);
    let mut host = String::new();
    let mut port = None;
    let mut username = String::new();
    let mut protocol = String::new();
    let mut user_key = String::new();
    let mut encrypted_password = false;
    for raw in text.lines() {
        let line = raw.trim_start_matches('\u{feff}').trim();
        if line.is_empty()
            || line.starts_with('#')
            || line.starts_with(';')
            || line.starts_with('[')
        {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim().to_ascii_lowercase();
        let value = value.trim().trim_matches('"');
        match key.as_str() {
            "host" | "address" if host.is_empty() => host = value.to_string(),
            "port" if port.is_none() => port = value.parse::<u16>().ok().filter(|port| *port > 0),
            "username" | "user" if username.is_empty() => username = value.to_string(),
            "protocol" if protocol.is_empty() => protocol = value.to_string(),
            "userkey" if user_key.is_empty() => user_key = value.to_string(),
            "password" => encrypted_password = !value.is_empty(),
            _ => {}
        }
    }
    if host.trim().is_empty() {
        host = xml_tag(&text, &["Host", "Address"]).unwrap_or_default();
    }
    if host.trim().is_empty() {
        return None;
    }
    if port.is_none() {
        port = xml_tag(&text, &["Port"])
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|port| *port > 0);
    }
    if username.is_empty() {
        username = xml_tag(&text, &["UserName", "Username", "User"]).unwrap_or_default();
    }
    // 同一个目录里还混着 Telnet/RDP/串口会话，只排除明确不属于 SSH 的协议。
    let protocol_is_not_ssh = ["telnet", "rlogin", "serial", "local", "rdp"]
        .contains(&protocol.to_ascii_lowercase().as_str());
    if protocol_is_not_ssh {
        return None;
    }
    let mut warnings = Vec::new();
    if !encrypted_password {
        encrypted_password = text.contains("<Password>");
    }
    if encrypted_password {
        warnings.push("Xshell 保存的密码为加密格式，未导入，请在 Pixiu 中重新录入".to_string());
    }
    if !user_key.is_empty() {
        warnings.push(format!(
            "Xshell 密钥「{user_key}」是客户端内部引用，未映射为密钥文件"
        ));
    }
    let username = if username.trim().is_empty() {
        warnings.push("会话未设置用户名，已按 root 导入".to_string());
        "root".to_string()
    } else {
        username
    };
    Some(ImportedSession {
        name: session_name(path),
        address: host.trim().to_string(),
        port: port.unwrap_or(22),
        username,
        group: group_of(root, path),
        identity_file: String::new(),
        note: format!("从 Xshell 导入（{}）", relative_note(root, path)),
        source: "xshell".into(),
        warnings,
    })
}

/// 少数版本把 `.xsh` 写成 XML，按标签文本兜底取值。
fn xml_tag(text: &str, tags: &[&str]) -> Option<String> {
    for tag in tags {
        let open = format!("<{tag}>");
        let Some(start) = text.find(&open) else {
            continue;
        };
        let rest = &text[start + open.len()..];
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

#[cfg(test)]
mod tests {
    use super::xts_parts;

    #[test]
    fn splits_xts_entry_into_group_and_file() {
        assert_eq!(
            xts_parts("Xshell/生产/核心/web-01.xsh"),
            Some(("生产/核心".to_string(), "web-01.xsh".to_string()))
        );
        assert_eq!(
            xts_parts("Xshell/default.xsh"),
            Some((String::new(), "default.xsh".to_string()))
        );
        assert_eq!(xts_parts("Xftp/web-01.xsh"), None);
        assert_eq!(xts_parts("Xshell/default.xshf.xfs"), None);
    }
}
