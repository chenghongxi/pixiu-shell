use anyhow::{Result, ensure};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptureOptions {
    pub interface_name: String,
    #[serde(default)]
    pub filter: String,
    pub packet_limit: u32,
    pub duration_secs: u32,
    pub snaplen: u32,
    #[serde(default)]
    pub use_sudo: bool,
}

impl CaptureOptions {
    pub fn validate(&self) -> Result<()> {
        let iface = self.interface_name.trim();
        ensure!(
            !iface.is_empty()
                && iface.len() <= 64
                && iface
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._:-".contains(c)),
            "抓包网卡名称无效"
        );
        ensure!(
            (1..=5000).contains(&self.packet_limit),
            "抓包数量上限应在 1–5000 之间"
        );
        ensure!(
            (1..=300).contains(&self.duration_secs),
            "抓包时长应在 1–300 秒之间"
        );
        ensure!(
            self.snaplen == 0 || (64..=65535).contains(&self.snaplen),
            "截断长度应为 0（完整）或 64–65535 字节"
        );
        ensure!(
            self.filter.chars().count() <= 512 && !self.filter.chars().any(char::is_control),
            "BPF 过滤表达式不能超过 512 个字符或包含控制符"
        );
        Ok(())
    }

    pub fn display_command(&self) -> String {
        let mut parts = Vec::new();
        if self.use_sudo {
            parts.push("sudo -n".to_owned());
        }
        parts.push("tcpdump".to_owned());
        parts.push("-i".to_owned());
        parts.push(shell_quote(self.interface_name.trim()));
        parts.push("-U".to_owned());
        parts.push("-s".to_owned());
        parts.push(self.snaplen.to_string());
        parts.push("-c".to_owned());
        parts.push(self.packet_limit.to_string());
        parts.push("-w".to_owned());
        parts.push("-".to_owned());
        let filter = self.filter.trim();
        if !filter.is_empty() {
            parts.push(shell_quote(filter));
        }
        parts.join(" ")
    }

    pub(super) fn remote_script(&self) -> String {
        let iface = shell_quote(self.interface_name.trim());
        let filter = self.filter.trim();
        let filter_arg = if filter.is_empty() {
            String::new()
        } else {
            format!(" {}", shell_quote(filter))
        };
        let prefix = if self.use_sudo { "sudo -n " } else { "" };
        let sudo_check = if self.use_sudo {
            "if ! command -v sudo >/dev/null 2>&1; then echo '__PIXIU_NO_SUDO__' >&2; exit 126; fi\n"
        } else {
            ""
        };
        format!(
            "PATH=\"$PATH:/usr/sbin:/sbin:/usr/local/sbin\"\n\
             TCPDUMP=$(command -v tcpdump 2>/dev/null || true)\n\
             if [ -z \"$TCPDUMP\" ]; then echo '__PIXIU_NO_TCPDUMP__' >&2; exit 127; fi\n\
             {sudo_check}\
             if command -v timeout >/dev/null 2>&1; then\n\
               exec timeout -s INT {duration} {prefix}\"$TCPDUMP\" -i {iface} -U -s {snaplen} -c {limit} -w -{filter_arg}\n\
             else\n\
               exec {prefix}\"$TCPDUMP\" -i {iface} -U -s {snaplen} -c {limit} -w -{filter_arg}\n\
             fi\n",
            duration = self.duration_secs,
            snaplen = self.snaplen,
            limit = self.packet_limit,
        )
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CapturedPacket {
    pub index: u32,
    pub timestamp_ms: f64,
    pub relative_ms: f64,
    pub protocol: String,
    pub src: String,
    pub dst: String,
    pub src_port: Option<u16>,
    pub dst_port: Option<u16>,
    pub length: u32,
    pub captured_length: u32,
    pub flags: Option<String>,
    pub info: String,
    pub hex_dump: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub(crate) enum CaptureEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        interface_name: String,
        command: String,
    },
    Packet {
        packet: CapturedPacket,
    },
    #[serde(rename_all = "camelCase")]
    Completed {
        captured_count: u32,
        dropped_notice: Option<String>,
    },
    Error {
        message: String,
    },
}
