use anyhow::{Context, Result, ensure};

use std::path::Path;

use uuid::Uuid;

use serde::Deserialize;

use calamine::{Reader, open_workbook_auto};

use rust_xlsxwriter::{Format, Workbook};

use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BatchImportDocument {
    pub(in crate::features::hosts) hosts: Vec<BatchImportHost>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BatchImportHost {
    #[serde(default)]
    pub(in crate::features::hosts) name: String,
    #[serde(default)]
    pub(in crate::features::hosts) ip: String,
    #[serde(default)]
    pub(in crate::features::hosts) ssh_user: String,
    #[serde(default)]
    pub(in crate::features::hosts) ssh_port: Option<serde_yaml::Value>,
    #[serde(default)]
    pub(in crate::features::hosts) ssh_password: String,
    #[serde(default)]
    pub(in crate::features::hosts) group: String,
}

impl BatchImportHost {
    pub(crate) fn port(&self, row: usize) -> Result<u16> {
        let Some(value) = &self.ssh_port else {
            return Ok(22);
        };
        let value = match value {
            serde_yaml::Value::Number(value) => value.to_string(),
            serde_yaml::Value::String(value) => value.trim().to_string(),
            _ => anyhow::bail!("第 {row} 条记录的 SSH 端口必须是 1 到 65535 的整数"),
        };
        value
            .parse::<u16>()
            .ok()
            .filter(|port| *port > 0)
            .context(format!(
                "第 {row} 条记录的 SSH 端口必须是 1 到 65535 的整数"
            ))
    }

    pub(crate) fn local_host(&self, row: usize) -> Result<crate::features::hosts::LocalHost> {
        let host = crate::features::hosts::LocalHost {
            id: Some(Uuid::new_v4()),
            name: self.name.trim().into(),
            address: self.ip.trim().into(),
            port: self.port(row)?,
            username: self.ssh_user.trim().into(),
            group: self.group.trim().into(),
            identity_id: None,
            identity_file: String::new(),
            note: "从批量导入创建".into(),
            tags: vec!["批量导入".into()],
            tunnels: vec![],
            has_password: !self.ssh_password.is_empty(),
            proxy: None,
            jump_hosts: vec![],
            jump_chain: vec![],
        };
        host.validate()
            .with_context(|| format!("第 {row} 条记录无效"))?;
        Ok(host)
    }
}

pub(crate) fn excel_value(value: Option<&calamine::Data>) -> String {
    value
        .map(ToString::to_string)
        .unwrap_or_default()
        .trim()
        .into()
}

pub(crate) fn batch_import_column(header: &str) -> Option<&'static str> {
    match header.trim().to_ascii_lowercase().as_str() {
        "主机名称" => Some("name"),
        "ip 地址" => Some("ip"),
        "ssh 用户" => Some("ssh_user"),
        "ssh 密码" => Some("ssh_password"),
        "ssh 端口" => Some("ssh_port"),
        "分组" => Some("group"),
        _ => None,
    }
}

pub(crate) fn import_excel(path: &Path) -> Result<Vec<BatchImportHost>> {
    let mut workbook = open_workbook_auto(path).context("无法读取 Excel 文件")?;
    let range = workbook
        .worksheet_range_at(0)
        .context("Excel 中没有工作表")??;
    let mut columns = HashMap::new();
    let Some(header) = range.rows().next() else {
        anyhow::bail!("Excel 模板缺少表头");
    };
    for (index, value) in header.iter().enumerate() {
        if let Some(key) = batch_import_column(&excel_value(Some(value))) {
            columns.insert(key, index);
        }
    }
    for required in [
        "name",
        "ip",
        "ssh_user",
        "ssh_password",
        "ssh_port",
        "group",
    ] {
        ensure!(columns.contains_key(required), "Excel 缺少 {required} 列");
    }
    let value = |row: &[calamine::Data], key: &str| {
        excel_value(row.get(*columns.get(key).expect("validated column")))
    };
    let mut hosts = Vec::new();
    for row in range.rows().skip(1) {
        if row.iter().all(|cell| excel_value(Some(cell)).is_empty()) {
            continue;
        }
        let port = value(row, "ssh_port");
        hosts.push(BatchImportHost {
            name: value(row, "name"),
            ip: value(row, "ip"),
            ssh_user: value(row, "ssh_user"),
            ssh_port: (!port.is_empty()).then_some(serde_yaml::Value::String(port)),
            ssh_password: value(row, "ssh_password"),
            group: value(row, "group"),
        });
    }
    Ok(hosts)
}

pub(crate) fn import_batch_file(path: &Path) -> Result<Vec<BatchImportHost>> {
    let metadata = std::fs::metadata(path).context("无法读取导入文件")?;
    ensure!(
        metadata.len() <= 10 * 1024 * 1024,
        "导入文件不能超过 10 MiB"
    );
    match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "xlsx" | "xls" => import_excel(path),
        "yaml" | "yml" => {
            let source = std::fs::read_to_string(path).context("无法读取 YAML 文件")?;
            Ok(serde_yaml::from_str::<BatchImportDocument>(&source)
                .context("YAML 格式无效")?
                .hosts)
        }
        _ => anyhow::bail!("仅支持 .xlsx、.xls、.yaml 或 .yml 文件"),
    }
}

pub(crate) fn write_batch_import_template(path: &Path) -> Result<()> {
    let mut workbook = Workbook::new();
    let worksheet = workbook.add_worksheet();
    worksheet.set_name("Hosts")?;
    let header = Format::new().set_bold();
    for (column, name) in [
        "主机名称",
        "IP 地址",
        "SSH 用户",
        "SSH 密码",
        "SSH 端口",
        "分组",
    ]
    .iter()
    .enumerate()
    {
        worksheet.write_string_with_format(0, column as u16, *name, &header)?;
    }
    for (row, values) in [
        ["web-server-01", "10.20.30.40", "root", "", "22", "生产环境"],
        ["web-server-02", "10.20.30.41", "root", "", "22", "预发布"],
    ]
    .iter()
    .enumerate()
    {
        for (column, value) in values.iter().enumerate() {
            worksheet.write_string((row + 1) as u32, column as u16, *value)?;
        }
    }
    for column in 0..6 {
        worksheet.set_column_width(column, 22)?;
    }
    workbook.save(path).context("无法生成 Excel 模板")
}

pub(crate) fn write_yaml_batch_import_template(path: &Path) -> Result<()> {
    std::fs::write(
        path,
        r#"hosts:
  - name: web-server-01
    ip: 10.20.30.40
    ssh_user: root
    ssh_password: ""
    ssh_port: 22
    group: 生产环境

  - name: web-server-02
    ip: 10.20.30.41
    ssh_user: root
    ssh_password: ""
    ssh_port: 22
    group: 预发布
"#,
    )
    .context("无法写入 YAML 模板")
}
