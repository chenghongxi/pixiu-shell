use anyhow::{Result, ensure};

use std::{
    collections::HashMap,
    path::Path,
    sync::{LazyLock, Mutex},
};

use uuid::Uuid;
pub(crate) const RAW_PREFIX: &str = ".pixiu-raw-";

#[derive(Default)]
pub(crate) struct RawNames {
    pub(super) by_token: HashMap<String, Vec<u8>>,
    pub(super) by_name: HashMap<Vec<u8>, String>,
}

static RAW_NAMES: LazyLock<Mutex<RawNames>> = LazyLock::new(Default::default);

pub(crate) fn raw_token(name: &[u8]) -> Result<String> {
    let mut names = RAW_NAMES
        .lock()
        .map_err(|_| anyhow::anyhow!("文件名缓存不可用"))?;
    if let Some(token) = names.by_name.get(name) {
        return Ok(token.clone());
    }
    ensure!(names.by_token.len() < 100_000, "文件名缓存已满，请重启应用");
    let token = format!("{RAW_PREFIX}{}", Uuid::new_v4().simple());
    names.by_token.insert(token.clone(), name.to_vec());
    names.by_name.insert(name.to_vec(), token.clone());
    Ok(token)
}

pub(crate) fn resolve_sftp_path(path: &Path) -> std::result::Result<Option<Vec<u8>>, ssh2::Error> {
    let Some(path) = path.to_str() else {
        return Ok(None);
    };
    if !path.contains(RAW_PREFIX) {
        return Ok(None);
    }
    let names = RAW_NAMES
        .lock()
        .map_err(|_| ssh2::Error::new(ssh2::ErrorCode::Session(-1), "文件名缓存不可用"))?;
    let normalized = path.replace('\\', "/");
    let mut result = Vec::new();
    for (index, part) in normalized.split('/').enumerate() {
        if index > 0 {
            result.push(b'/');
        }
        if part.starts_with(RAW_PREFIX) {
            let bytes = names.by_token.get(part).ok_or_else(|| {
                ssh2::Error::new(ssh2::ErrorCode::Session(-1), "文件名标识已失效")
            })?;
            result.extend_from_slice(bytes);
        } else {
            result.extend_from_slice(part.as_bytes());
        }
    }
    if result.len() > 4096 {
        return Err(ssh2::Error::new(
            ssh2::ErrorCode::Session(-1),
            "远程路径过长",
        ));
    }
    Ok(Some(result))
}

pub(crate) fn display_name(bytes: &[u8]) -> String {
    let decoded = std::str::from_utf8(bytes)
        .ok()
        .map(str::to_owned)
        .or_else(|| {
            let (text, _, had_errors) = encoding_rs::GBK.decode(bytes);
            (!had_errors).then(|| text.into_owned())
        });
    decoded
        .filter(|value| !value.chars().any(char::is_control))
        .unwrap_or_else(|| bytes.iter().map(|b| format!("\\x{b:02X}")).collect())
}

pub(crate) fn display_path(path: &str) -> String {
    let Ok(names) = RAW_NAMES.lock() else {
        return path.to_owned();
    };
    path.split('/')
        .map(|part| {
            names
                .by_token
                .get(part)
                .map(|bytes| display_name(bytes))
                .unwrap_or_else(|| part.to_owned())
        })
        .collect::<Vec<_>>()
        .join("/")
}
