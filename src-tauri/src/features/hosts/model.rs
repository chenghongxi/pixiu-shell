use anyhow::{Result, ensure};

use serde::{Deserialize, Serialize};

use uuid::Uuid;
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LocalHost {
    pub id: Option<Uuid>,
    pub name: String,
    pub address: String,
    pub port: u16,
    pub username: String,
    pub group: String,
    #[serde(default)]
    pub identity_id: Option<Uuid>,
    pub identity_file: String,
    pub note: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub tunnels: Vec<Tunnel>,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub proxy: Option<crate::infra::proxy::Proxy>,
    #[serde(default)]
    pub jump_hosts: Vec<Uuid>,
    #[serde(skip)]
    pub jump_chain: Vec<LocalHost>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Tunnel {
    pub kind: String,
    pub listen_port: u16,
    pub target_host: String,
    pub target_port: u16,
}

impl LocalHost {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.name.trim().is_empty() && self.name.len() <= 120,
            "主机名称不能为空，且不能超过 120 字节"
        );
        ensure!(
            !self.address.is_empty()
                && self.address.len() <= 253
                && !self.address.starts_with('-')
                && self
                    .address
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || ".-:_".contains(c)),
            "请输入有效的 IP 地址或主机名"
        );
        ensure!(self.port > 0, "端口范围为 1–65535");
        ensure!(
            !self.username.is_empty()
                && self.username.len() <= 64
                && !self.username.starts_with('-')
                && self
                    .username
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._-@\\".contains(c)),
            "SSH 用户名无效"
        );
        ensure!(
            self.group.len() <= 120
                && self.note.len() <= 2000
                && self.identity_file.len() <= 4096
                && !self.identity_file.contains(['\0', '\n', '\r']),
            "主机配置过长或含非法字符"
        );
        ensure!(
            self.tags.len() <= 32
                && self
                    .tags
                    .iter()
                    .all(|tag| !tag.trim().is_empty() && tag.len() <= 80),
            "标签最多 32 个，每个不超过 80 字节"
        );
        ensure!(self.tunnels.len() <= 16, "每台主机最多配置 16 条隧道");
        for tunnel in &self.tunnels {
            tunnel.validate()?;
        }
        if let Some(proxy) = &self.proxy {
            proxy.validate()?;
        }
        ensure!(self.jump_hosts.len() <= 8, "SSH 跳板最多配置 8 跳");
        let mut seen = std::collections::HashSet::new();
        for id in &self.jump_hosts {
            ensure!(Some(*id) != self.id, "不能将主机自身作为跳板");
            ensure!(seen.insert(id), "不能重复选择同一跳板");
        }
        Ok(())
    }
}

impl Tunnel {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            ["local", "remote", "dynamic"].contains(&self.kind.as_str()) && self.listen_port > 0,
            "隧道类型或监听端口无效"
        );
        if self.kind != "dynamic" {
            ensure!(
                self.target_port > 0
                    && !self.target_host.is_empty()
                    && self
                        .target_host
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c))
                    && !self.target_host.starts_with('-'),
                "隧道目标地址或端口无效（IPv6 可使用对应域名）"
            );
        }
        Ok(())
    }
    pub fn arguments(&self) -> Result<(&'static str, String)> {
        self.validate()?;
        Ok(match self.kind.as_str() {
            "local" => (
                "-L",
                format!(
                    "127.0.0.1:{}:{}:{}",
                    self.listen_port, self.target_host, self.target_port
                ),
            ),
            "remote" => (
                "-R",
                format!(
                    "127.0.0.1:{}:{}:{}",
                    self.listen_port, self.target_host, self.target_port
                ),
            ),
            _ => ("-D", format!("127.0.0.1:{}", self.listen_port)),
        })
    }
}
