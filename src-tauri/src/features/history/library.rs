use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    sync::LazyLock,
};

const MAX_BYTES: usize = 4 * 1024 * 1024;

// Only templates cross the persistence boundary, never the parameter form.
#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct LibraryCommand {
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub defaults: BTreeMap<String, String>,
}

pub(super) fn validate(items: &[LibraryCommand]) -> Result<()> {
    static PARAMETER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\$\{([a-zA-Z_][a-zA-Z_0-9]*)\}").unwrap());
    static SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?i)pass|secret|token|key|credential|auth|pwd|cookie|session").unwrap()
    });
    static SENSITIVE_VALUE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(?:(?:password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|authorization|cookie|bearer)\b[\s:=]*|-[ap]\s*|://[^\s/]*:)["']?\$\{([a-z_]\w*)\}"#).unwrap()
    });
    ensure!(items.len() <= 2000, "命令库最多保存 2000 条命令");
    let mut names = HashSet::new();
    for (index, item) in items.iter().enumerate() {
        let row = index + 1;
        let name = item.name.trim();
        ensure!(
            !name.is_empty() && name.chars().count() <= 100,
            "第 {row} 条命令名称为空或过长"
        );
        ensure!(
            names.insert(name.to_lowercase()),
            "第 {row} 条命令重名：{name}"
        );
        ensure!(
            !item.command.trim().is_empty() && item.command.len() <= 60 * 1024,
            "第 {row} 条命令内容为空或超过 60 KiB"
        );
        if !item.defaults.is_empty() {
            let mut parameters: HashSet<_> = PARAMETER
                .captures_iter(&item.command)
                .map(|capture| capture.get(1).unwrap().as_str())
                .collect();
            for capture in SENSITIVE_VALUE.captures_iter(&item.command) {
                parameters.remove(&capture[1]);
            }
            for (key, value) in &item.defaults {
                ensure!(
                    parameters.contains(key.as_str())
                        && !SECRET.is_match(key)
                        && !value.trim().is_empty()
                        && value.chars().count() <= 500
                        && !value.chars().any(char::is_control)
                        && crate::features::security::redact(value) == *value,
                    "第 {row} 条命令含无效或敏感的参数默认值"
                );
            }
        }
        ensure!(
            !item
                .command
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r')),
            "第 {row} 条命令含有不支持的控制符"
        );
        ensure!(
            item.tags.len() <= 32
                && item
                    .tags
                    .iter()
                    .chain([&item.group, &item.name])
                    .all(|s| s.chars().count() <= 100 && !s.chars().any(char::is_control)),
            "第 {row} 条命令的名称、分组或标签格式不正确"
        );
    }
    Ok(())
}

pub(super) fn encode(items: &[LibraryCommand]) -> Result<String> {
    validate(items)?;
    let json = serde_json::to_string(items)?;
    ensure!(json.len() <= MAX_BYTES, "命令库超过 4 MiB");
    Ok(json)
}

pub(crate) fn import_library(path: &Path) -> Result<Vec<LibraryCommand>> {
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= MAX_BYTES, "导入文件超过 4 MiB");
    let content = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    let extension = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_lowercase();
    let items: Vec<LibraryCommand> =
        match extension.as_str() {
            "json" => serde_json::from_slice(content)
                .context("JSON 格式错误，请检查命令数组和字段类型")?,
            "yaml" | "yml" => serde_yaml::from_slice(content)
                .context("YAML 格式错误，请检查命令列表和字段类型")?,
            _ => anyhow::bail!("请选择 JSON 或 YAML 文件"),
        };
    ensure!(!items.is_empty(), "文件中没有命令");
    validate(&items)?;
    Ok(items)
}

pub(crate) fn export_library(path: &Path, format: &str, items: &[LibraryCommand]) -> Result<()> {
    validate(items)?;
    let content = match format {
        "json" => serde_json::to_string_pretty(items)?,
        "yaml" => serde_yaml::to_string(items)?,
        _ => anyhow::bail!("不支持的导出格式"),
    };
    ensure!(content.len() <= MAX_BYTES, "导出文件超过 4 MiB");
    std::fs::write(path, content)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::repository::{load_library, save_library};
    use super::*;
    use crate::storage;

    #[test]
    fn templates_round_trip_without_runtime_parameters() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("library.db");
        let items = vec![LibraryCommand {
            name: "查看日志".into(),
            command: "echo ${pod}\nkubectl logs ${pod}".into(),
            group: "巡检".into(),
            tags: vec!["K8s".into()],
            favorite: true,
            defaults: BTreeMap::from([("pod".into(), "app".into())]),
        }];
        save_library(&storage::open(&path)?, &items)?;
        assert_eq!(load_library(&storage::open(&path)?)?, items);
        for format in ["json", "yaml"] {
            let file = dir.path().join(format!("commands.{format}"));
            export_library(&file, format, &items)?;
            assert_eq!(import_library(&file)?, items);
        }
        let invalid = dir.path().join("invalid.json");
        for raw in [
            r#"[{"name":"a","command":"ls"},{"name":" A ","command":"pwd"}]"#,
            r#"[{"name":"a","command":"ls","values":{"token":"secret"}}]"#,
            r#"[{"name":"a","command":"echo ${token}","defaults":{"token":"secret"}}]"#,
            r#"[{"name":"a","command":"ls","defaults":{"pod":"app"}}]"#,
            r#"[{"name":"a","command":"TOKEN=${value}","defaults":{"value":"secret"}}]"#,
            r#"[{"name":"a","command":"\u001b[201~"}]"#,
            r#"[{"name":"a"}]"#,
        ] {
            std::fs::write(&invalid, raw)?;
            assert!(import_library(&invalid).is_err());
        }
        assert_eq!(load_library(&storage::open(&path)?)?, items);
        Ok(())
    }
}
