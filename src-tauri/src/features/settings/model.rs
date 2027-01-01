use anyhow::{Result, ensure};

use serde::{Deserialize, Serialize};

use uuid::Uuid;
pub(crate) const TERMINAL_THEME: &str = "pixiu-shell";

pub(crate) const MIN_WINDOW_OPACITY: u8 = 20;

/// 终端配色白名单。不在名单里的值（含历史版本写入的旧标识）一律回退到默认配色。
pub(crate) const TERMINAL_THEMES: [&str; 7] = [
    TERMINAL_THEME,
    "windterm",
    "catppuccin",
    "dracula",
    "nord",
    "solarized",
    "paper",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiGateway {
    pub id: Uuid,
    pub name: String,
    pub base_url: String,
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpServer {
    pub id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin: Option<String>,
    pub name: String,
    pub transport: String,
    pub target: String,
    pub args: Vec<String>,
    pub enabled: bool,
    pub tools: Vec<String>,
    #[serde(default)]
    pub bearer: bool,
}

impl McpServer {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.name.trim().is_empty()
                && self.name.len() <= 100
                && !self.name.chars().any(char::is_control),
            "MCP 服务名称无效"
        );
        ensure!(
            !self.target.trim().is_empty()
                && self.target.len() <= 2048
                && !self.target.chars().any(char::is_control),
            "MCP 目标无效"
        );
        ensure!(
            self.tools.len() <= 64
                && self.tools.iter().all(|name| !name.is_empty()
                    && name.len() <= 128
                    && !name.chars().any(char::is_control)),
            "MCP 工具列表无效"
        );
        ensure!(
            self.builtin.is_some() == (self.transport == "builtin"),
            "MCP 服务类型不匹配"
        );
        match self.transport.as_str() {
            "builtin" => crate::features::ai::validate_builtin(self)?,
            "stdio" => {
                ensure!(
                    std::path::Path::new(&self.target).is_absolute() && !self.bearer,
                    "请选择本机程序的绝对路径"
                );
                ensure!(
                    self.args.len() <= 64
                        && self
                            .args
                            .iter()
                            .all(|a| a.len() <= 2048 && !a.chars().any(char::is_control)),
                    "MCP 程序参数无效"
                );
            }
            "http" | "sse" => {
                let url = url::Url::parse(&self.target)?;
                ensure!(
                    self.args.is_empty()
                        && url.host().is_some()
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.fragment().is_none()
                        && url.query().is_none(),
                    "MCP 地址不能包含凭据、查询参数或片段"
                );
                ensure!(
                    url.scheme() == "https"
                        || (url.scheme() == "http"
                            && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))),
                    "远程 MCP 服务需要 HTTPS"
                );
            }
            _ => anyhow::bail!("未知 MCP 传输方式"),
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UserShortcut {
    pub id: Uuid,
    pub name: String,
    pub binding: String,
    pub kind: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HighlightRule {
    pub id: String,
    pub name: String,
    pub pattern: String,
    pub regex: bool,
    pub case_sensitive: bool,
    pub color: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct LogSettings {
    pub directory: String,
    pub max_mb: u16,
    pub retention_days: u16,
    pub auto_hosts: Vec<Uuid>,
}

impl Default for LogSettings {
    fn default() -> Self {
        Self {
            directory: String::new(),
            max_mb: 10,
            retention_days: 30,
            auto_hosts: Vec::new(),
        }
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Workspace {
    pub id: String,
    pub name: String,
    pub layout: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Preferences {
    pub session_logs: LogSettings,
    pub shortcuts: std::collections::BTreeMap<String, String>,
    pub upload_command: String,
    pub download_command: String,
    pub ai_panel_width: u16,
    pub sidebar_hidden: bool,
    pub sidebar_width: u16,
    pub theme: String,
    pub terminal_theme: String,
    pub terminal_highlight: bool,
    pub command_blocks: bool,
    pub notify_long_commands: bool,
    pub terminal_highlight_rules: Option<Vec<HighlightRule>>,
    pub font_size: u16,
    pub scrollback: u32,
    #[serde(alias = "panelOpacity")]
    pub window_opacity: u8,
    pub group_by: String,
    /// Escape hatch: fall back to the system OpenSSH client for every host.
    pub ssh_engine: String,
    pub ai_name: String,
    pub ai_base_url: String,
    pub ai_model: String,
    pub ai_gateways: Vec<AiGateway>,
    pub active_ai_gateway_id: Option<Uuid>,
    pub ai_agent_enabled: bool,
    pub ai_agent_auto_run: bool,
    pub ai_agent_commands: bool,
    pub ai_agent_auto_commands: bool,
    pub ai_agent_review_commands: bool,
    pub ai_agent_compatibility: bool,
    pub ai_agent_text: bool,
    pub ai_agent_limit: u8,
    pub ai_mcp_servers: Vec<McpServer>,
    pub ai_mysql_explain: bool,
    pub user_shortcuts: Vec<UserShortcut>,
    pub capture_interface: String,
    pub capture_packet_limit: u32,
    pub capture_duration_secs: u32,
    pub capture_snaplen: u32,
    pub capture_use_sudo: bool,
    pub capture_default_filter: String,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            session_logs: LogSettings::default(),
            shortcuts: std::collections::BTreeMap::new(),
            upload_command: "cl-u".into(),
            download_command: "cl-d".into(),
            ai_panel_width: 400,
            sidebar_hidden: false,
            sidebar_width: 214,
            theme: "dark".into(),
            terminal_theme: TERMINAL_THEME.into(),
            terminal_highlight: true,
            command_blocks: false,
            notify_long_commands: false,
            terminal_highlight_rules: None,
            font_size: 13,
            scrollback: 10000,
            window_opacity: 100,
            group_by: "group".into(),
            ssh_engine: "builtin".into(),
            ai_name: String::new(),
            ai_base_url: String::new(),
            ai_model: String::new(),
            ai_gateways: Vec::new(),
            active_ai_gateway_id: None,
            ai_agent_enabled: true,
            ai_agent_auto_run: false,
            ai_agent_commands: false,
            ai_agent_auto_commands: false,
            ai_agent_review_commands: false,
            ai_agent_compatibility: false,
            ai_agent_text: true,
            ai_agent_limit: 12,
            ai_mcp_servers: Vec::new(),
            ai_mysql_explain: true,
            user_shortcuts: Vec::new(),
            capture_interface: "any".into(),
            capture_packet_limit: 200,
            capture_duration_secs: 30,
            capture_snaplen: 1500,
            capture_use_sudo: false,
            capture_default_filter: String::new(),
        }
    }
}

impl Preferences {
    /// True when every local host should connect through the system ssh client.
    pub fn system_engine(&self) -> bool {
        self.ssh_engine == "system"
    }

    pub fn validate(&self) -> Result<()> {
        let logs = &self.session_logs;
        ensure!(
            (1..=256).contains(&logs.max_mb) && (1..=3650).contains(&logs.retention_days),
            "日志大小应为 1 至 256 MB，保留期限应为 1 至 3650 天"
        );
        ensure!(
            logs.directory.is_empty() || std::path::Path::new(&logs.directory).is_absolute(),
            "请选择有效的日志目录"
        );
        for (key, value) in &self.shortcuts {
            ensure!(
                [
                    "search",
                    "commandLibrary",
                    "newShell",
                    "splitRight",
                    "splitDown",
                    "closeTab",
                    "nextTab",
                    "previousTab",
                    "settings",
                    "lock",
                    "terminalCopy",
                    "terminalPaste",
                    "zoomIn",
                    "zoomOut",
                    "zoomReset",
                    "fullscreen"
                ]
                .contains(&key.as_str())
                    && value.len() <= 64
                    && !value.chars().any(char::is_control),
                "快捷键配置无效"
            );
        }

        for name in [&self.upload_command, &self.download_command] {
            ensure!(
                !name.is_empty()
                    && name.len() <= 32
                    && name.starts_with(|c: char| c.is_ascii_alphabetic())
                    && name
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || "_-".contains(c)),
                "传输命令名须为字母开头的 1–32 位字母、数字、下划线或连字符"
            );
        }
        ensure!(
            self.upload_command != self.download_command,
            "上传和下载命令不能同名"
        );

        ensure!(
            (280..=1000).contains(&self.ai_panel_width),
            "AI 面板宽度应在 280–1000 像素之间"
        );
        ensure!(
            (188..=520).contains(&self.sidebar_width),
            "侧栏宽度应在 188–520 像素之间"
        );
        ensure!(
            ["dark", "light", "system"].contains(&self.theme.as_str()),
            "主题无效"
        );
        ensure!(
            TERMINAL_THEMES.contains(&self.terminal_theme.as_str()),
            "终端配色无效"
        );
        if let Some(rules) = &self.terminal_highlight_rules {
            ensure!(rules.len() <= 64, "终端高亮规则最多 64 条");
            let mut rule_ids = std::collections::HashSet::new();
            for rule in rules {
                ensure!(
                    !rule.id.trim().is_empty()
                        && rule.id.encode_utf16().count() <= 80
                        && !rule.id.chars().any(char::is_control)
                        && rule_ids.insert(&rule.id),
                    "终端高亮规则标识无效或重复"
                );
                ensure!(
                    !rule.name.trim().is_empty()
                        && rule.name.encode_utf16().count() <= 80
                        && !rule.name.chars().any(char::is_control),
                    "终端高亮规则名称无效"
                );
                ensure!(
                    rule.pattern.encode_utf16().count() <= 256,
                    "终端高亮匹配内容不能超过 256 个字符"
                );
                ensure!(
                    ["red", "yellow", "green", "blue", "magenta", "cyan"]
                        .contains(&rule.color.as_str())
                        || rule.color.strip_prefix('#').is_some_and(|hex| {
                            hex.len() == 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
                        }),
                    "终端高亮规则颜色无效"
                );
            }
        }
        ensure!(
            (10..=24).contains(&self.font_size) && (1000..=100000).contains(&self.scrollback),
            "终端字号或历史行数超出范围"
        );
        ensure!(
            (MIN_WINDOW_OPACITY..=100).contains(&self.window_opacity),
            "界面透明度应在 20–100 之间"
        );
        ensure!(
            ["group", "tag"].contains(&self.group_by.as_str()),
            "分组方式无效"
        );
        ensure!(
            ["builtin", "system"].contains(&self.ssh_engine.as_str()),
            "SSH 引擎无效"
        );
        ensure!(
            self.ai_name.len() <= 256
                && !self.ai_name.chars().any(char::is_control)
                && self.ai_base_url.len() <= 2048
                && self.ai_model.len() <= 256,
            "AI 配置过长"
        );
        if !self.ai_base_url.is_empty() {
            let url = url::Url::parse(&self.ai_base_url)?;
            ensure!(
                matches!(url.scheme(), "https" | "http") && url.host().is_some(),
                "AI 网关地址无效"
            );
        }
        ensure!(
            (1..=24).contains(&self.ai_agent_limit),
            "工具调用上限应为 1 至 24"
        );
        ensure!(self.ai_mcp_servers.len() <= 16, "最多配置 16 个 MCP 服务");
        let mut servers = std::collections::HashSet::new();
        for server in &self.ai_mcp_servers {
            server.validate()?;
            ensure!(servers.insert(server.id), "MCP 服务重复");
        }
        ensure!(self.ai_gateways.len() <= 100, "AI 网关数量过多");
        let mut ids = std::collections::HashSet::new();
        for gateway in &self.ai_gateways {
            ensure!(
                ids.insert(gateway.id)
                    && gateway.name.len() <= 256
                    && !gateway.name.chars().any(char::is_control)
                    && gateway.base_url.len() <= 2048
                    && gateway.model.len() <= 256,
                "AI 网关配置无效"
            );
            let url = url::Url::parse(&gateway.base_url)?;
            ensure!(
                matches!(url.scheme(), "https" | "http") && url.host().is_some(),
                "AI 网关地址无效"
            );
        }
        ensure!(
            self.active_ai_gateway_id.is_none_or(|id| ids.contains(&id)),
            "当前 AI 网关不存在"
        );
        ensure!(self.user_shortcuts.len() <= 30, "用户按键最多 30 条");
        let mut shortcut_ids = std::collections::BTreeSet::new();
        let mut shortcut_bindings = std::collections::BTreeSet::new();
        for item in &self.user_shortcuts {
            ensure!(
                shortcut_ids.insert(item.id)
                    && !item.name.trim().is_empty()
                    && item.name.chars().count() <= 40
                    && !item.name.chars().any(char::is_control),
                "用户按键名称无效"
            );
            ensure!(
                !item.binding.is_empty()
                    && item.binding.len() <= 64
                    && !item.binding.chars().any(char::is_control)
                    && shortcut_bindings.insert(item.binding.clone())
                    && !self.shortcuts.values().any(|value| value == &item.binding),
                "用户按键快捷键无效"
            );
            ensure!(
                item.kind == "send" || item.kind == "sendEnter",
                "用户按键类型无效"
            );
            ensure!(
                !item.text.is_empty()
                    && item.text.chars().count() <= 2000
                    && !item.text.chars().any(char::is_control),
                "用户按键字符串无效"
            );
        }
        let iface = self.capture_interface.trim();
        ensure!(
            !iface.is_empty()
                && iface.len() <= 64
                && iface
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._:-".contains(c)),
            "默认抓包网卡名称无效"
        );
        ensure!(
            (10..=5000).contains(&self.capture_packet_limit),
            "默认抓包上限应在 10–5000 之间"
        );
        ensure!(
            (5..=300).contains(&self.capture_duration_secs),
            "默认抓包时长应在 5–300 秒之间"
        );
        ensure!(
            self.capture_snaplen == 0 || (64..=65535).contains(&self.capture_snaplen),
            "默认抓包截断长度应为 0（完整）或 64–65535 字节"
        );
        ensure!(
            self.capture_default_filter.chars().count() <= 512
                && !self.capture_default_filter.chars().any(char::is_control),
            "默认抓包过滤表达式无效"
        );
        Ok(())
    }
}
