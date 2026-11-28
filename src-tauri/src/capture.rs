use crate::storage::LocalHost;
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    io::{ErrorKind, Read, Write},
    net::{Ipv4Addr, Ipv6Addr},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::ipc::Channel;

const MAX_RAW_PCAP_BYTES: usize = 32 * 1024 * 1024;
const MAX_PACKET_RECORD_BYTES: usize = 262_144;
const MAX_HEX_DUMP_BYTES: usize = 2048;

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

    fn remote_script(&self) -> String {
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

const INTERFACE_PROBE_SCRIPT: &str = r#"
PATH="$PATH:/usr/sbin:/sbin:/usr/local/sbin"
if command -v ip >/dev/null 2>&1; then
  ip -o link show 2>/dev/null | awk -F': ' '{sub(/@.*/, "", $2); if ($2 != "") print $2}'
elif [ -d /sys/class/net ]; then
  ls -1 /sys/class/net 2>/dev/null
elif command -v ifconfig >/dev/null 2>&1; then
  ifconfig -l 2>/dev/null | tr ' ' '\n'
fi
"#;

pub(crate) fn probe_interfaces(host: &LocalHost, known_hosts: &Path) -> Result<Vec<String>> {
    let session = crate::ssh::connect_session(host, known_hosts, None, None, None)?;
    let mut channel = session.channel_session().context("无法打开 SSH 通道")?;
    channel.exec("sh").context("无法执行远程网卡探测命令")?;
    channel.write_all(INTERFACE_PROBE_SCRIPT.as_bytes())?;
    channel.send_eof()?;
    let mut stdout = String::new();
    channel.read_to_string(&mut stdout)?;
    let _ = channel.wait_close();

    let mut seen = HashSet::new();
    let mut result = vec!["any".to_owned()];
    seen.insert("any".to_owned());
    for line in stdout.lines() {
        let name = line.trim();
        if !name.is_empty()
            && name.len() <= 64
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._:-".contains(c))
            && seen.insert(name.to_owned())
        {
            result.push(name.to_owned());
        }
    }
    Ok(result)
}

pub(crate) struct CaptureOutcome {
    pub raw_pcap: Vec<u8>,
}

pub(crate) fn run_capture(
    host: &LocalHost,
    known_hosts: &Path,
    options: &CaptureOptions,
    stop: &Arc<AtomicBool>,
    channel_tx: &Channel<CaptureEvent>,
) -> CaptureOutcome {
    if let Err(err) = options.validate() {
        let _ = channel_tx.send(CaptureEvent::Error {
            message: err.to_string(),
        });
        return CaptureOutcome {
            raw_pcap: Vec::new(),
        };
    }

    let session = match crate::ssh::connect_session(host, known_hosts, None, None, None) {
        Ok(session) => session,
        Err(err) => {
            let _ = channel_tx.send(CaptureEvent::Error {
                message: format!("SSH 连接失败：{err}"),
            });
            return CaptureOutcome {
                raw_pcap: Vec::new(),
            };
        }
    };

    let mut channel = match session.channel_session() {
        Ok(ch) => ch,
        Err(err) => {
            let _ = channel_tx.send(CaptureEvent::Error {
                message: format!("无法打开 SSH 通道：{err}"),
            });
            return CaptureOutcome {
                raw_pcap: Vec::new(),
            };
        }
    };

    if let Err(err) = channel.exec("sh") {
        let _ = channel_tx.send(CaptureEvent::Error {
            message: format!("无法启动远程抓包进程：{err}"),
        });
        return CaptureOutcome {
            raw_pcap: Vec::new(),
        };
    }

    let script = options.remote_script();
    if let Err(err) = (|| -> Result<()> {
        channel.write_all(script.as_bytes())?;
        channel.send_eof()?;
        Ok(())
    })()
    {
        let _ = channel_tx.send(CaptureEvent::Error {
            message: format!("发送抓包命令失败：{err}"),
        });
        return CaptureOutcome {
            raw_pcap: Vec::new(),
        };
    }

    let _ = channel_tx.send(CaptureEvent::Started {
        interface_name: options.interface_name.trim().to_owned(),
        command: options.display_command(),
    });

    session.set_blocking(false);
    let deadline = Instant::now() + Duration::from_secs(u64::from(options.duration_secs) + 4);
    let mut parser = PcapStreamParser::new();
    let mut stdout_buf = [0u8; 16 * 1024];
    let mut stderr_buf = [0u8; 4096];
    let mut stderr_text = String::new();
    let mut stream_error: Option<String> = None;
    let mut stopped_by_user = false;
    let mut timed_out = false;
    let mut eof_reached = false;

    loop {
        if stop.load(Ordering::SeqCst) {
            stopped_by_user = true;
            break;
        }
        if Instant::now() >= deadline {
            timed_out = true;
            break;
        }

        let mut progressed = false;

        loop {
            match channel.read(&mut stdout_buf) {
                Ok(0) => {
                    eof_reached = true;
                    break;
                }
                Ok(count) => {
                    progressed = true;
                    match parser.feed(&stdout_buf[..count]) {
                        Ok(packets) => {
                            for packet in packets {
                                let _ = channel_tx.send(CaptureEvent::Packet { packet });
                            }
                        }
                        Err(err) => {
                            stream_error = Some(err.to_string());
                            break;
                        }
                    }
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => break,
                Err(err) => {
                    stream_error = Some(format!("读取抓包输出失败：{err}"));
                    break;
                }
            }
        }

        loop {
            match channel.stderr().read(&mut stderr_buf) {
                Ok(0) => break,
                Ok(count) => {
                    progressed = true;
                    let chunk = String::from_utf8_lossy(&stderr_buf[..count]);
                    if stderr_text.len() < 8192 {
                        stderr_text.push_str(&chunk);
                    }
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => break,
                Err(_) => break,
            }
        }

        if stream_error.is_some() || eof_reached {
            break;
        }
        if !progressed {
            std::thread::sleep(Duration::from_millis(15));
        }
    }

    session.set_blocking(true);
    let _ = channel.close();
    if eof_reached {
        let _ = channel.wait_close();
    }
    let exit_status = if eof_reached {
        channel.exit_status().ok()
    } else {
        None
    };

    let count = parser.packet_count;
    let raw_pcap = parser.take_raw_pcap();

    if let Some(err) = stream_error {
        let msg = if !stderr_text.trim().is_empty() {
            friendly_capture_error(&stderr_text, exit_status)
        } else {
            err
        };
        let _ = channel_tx.send(CaptureEvent::Error { message: msg });
        return CaptureOutcome { raw_pcap };
    }

    if count == 0 && !stopped_by_user {
        if let Some(code) = exit_status {
            // `timeout -s INT` returns 124 (or 130 for SIGINT) when duration expires cleanly with 0 packets.
            if code != 0 && code != 124 && code != 130 {
                let _ = channel_tx.send(CaptureEvent::Error {
                    message: friendly_capture_error(&stderr_text, Some(code)),
                });
                return CaptureOutcome { raw_pcap };
            }
        }
        if let Some(err) = detect_fatal_stderr(&stderr_text) {
            let _ = channel_tx.send(CaptureEvent::Error { message: err });
            return CaptureOutcome { raw_pcap };
        }
    }

    let dropped_notice = if stopped_by_user {
        Some("已手动停止抓包".to_owned())
    } else if timed_out {
        Some("达到超时时间，已停止抓包".to_owned())
    } else {
        extract_stderr_summary(&stderr_text)
    };

    let _ = channel_tx.send(CaptureEvent::Completed {
        captured_count: count,
        dropped_notice,
    });
    CaptureOutcome { raw_pcap }
}

fn detect_fatal_stderr(stderr: &str) -> Option<String> {
    let lower = stderr.to_ascii_lowercase();
    if stderr.contains("__PIXIU_NO_TCPDUMP__")
        || lower.contains("tcpdump: command not found")
        || (lower.contains("not found") && lower.contains("tcpdump"))
    {
        return Some("远程主机未安装 tcpdump（或不在 PATH 中）".to_owned());
    }
    if stderr.contains("__PIXIU_NO_SUDO__") {
        return Some("远程主机未安装 sudo，请关闭 sudo 抓包或使用 root 登录".to_owned());
    }
    if lower.contains("a password is required") || lower.contains("no tty present") {
        return Some(
            "sudo 免密抓包失败：当前用户需要 NOPASSWD 权限，或请使用 root 账户连接".to_owned(),
        );
    }
    if lower.contains("operation not permitted")
        || lower.contains("permission denied")
        || lower.contains("you don't have permission to capture")
    {
        return Some(
            "抓包权限不足：请开启「使用 sudo -n」，或使用 root 登录 / 为 tcpdump 授予 cap_net_raw 权限"
                .to_owned(),
        );
    }
    if lower.contains("no such device") || lower.contains("that device doesn't exist") {
        return Some("指定的网卡不存在，请刷新网卡列表后重试".to_owned());
    }
    if lower.contains("syntax error") || lower.contains("parse error") {
        return Some(format!("BPF 过滤表达式语法错误：{}", stderr.trim()));
    }
    None
}

fn friendly_capture_error(stderr: &str, exit_status: Option<i32>) -> String {
    if let Some(msg) = detect_fatal_stderr(stderr) {
        return msg;
    }
    let trimmed = stderr.trim();
    if !trimmed.is_empty() {
        return format!("抓包失败：{trimmed}");
    }
    match exit_status {
        Some(code) => format!("抓包进程异常退出（退出码 {code}）"),
        None => "抓包连接中断".to_owned(),
    }
}

fn extract_stderr_summary(stderr: &str) -> Option<String> {
    for line in stderr.lines() {
        let trimmed = line.trim();
        if trimmed.contains("packets captured") || trimmed.contains("packets dropped") {
            return Some(trimmed.to_owned());
        }
    }
    None
}

#[derive(Debug, Clone, Copy)]
enum Endian {
    Little,
    Big,
}

impl Endian {
    fn u32(self, bytes: &[u8]) -> u32 {
        match self {
            Endian::Little => u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
            Endian::Big => u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct GlobalHeader {
    endian: Endian,
    nanosec: bool,
    linktype: u32,
}

#[derive(Debug, Clone, Copy)]
struct PacketRecordHeader {
    ts_sec: u32,
    ts_subsec: u32,
    incl_len: u32,
    orig_len: u32,
}

enum ParserState {
    GlobalHeader,
    PacketHeader,
    PacketData(PacketRecordHeader, [u8; 16]),
}

pub(crate) struct PcapStreamParser {
    buf: Vec<u8>,
    state: ParserState,
    global: Option<GlobalHeader>,
    first_ts_ms: Option<f64>,
    pub packet_count: u32,
    raw_pcap: Vec<u8>,
    raw_overflow: bool,
}

impl PcapStreamParser {
    pub fn new() -> Self {
        Self {
            buf: Vec::new(),
            state: ParserState::GlobalHeader,
            global: None,
            first_ts_ms: None,
            packet_count: 0,
            raw_pcap: Vec::new(),
            raw_overflow: false,
        }
    }

    pub fn take_raw_pcap(self) -> Vec<u8> {
        if self.packet_count == 0 {
            Vec::new()
        } else {
            self.raw_pcap
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) -> Result<Vec<CapturedPacket>> {
        self.buf.extend_from_slice(chunk);
        let mut packets = Vec::new();
        loop {
            match self.state {
                ParserState::GlobalHeader => {
                    if self.buf.len() < 24 {
                        break;
                    }
                    let hdr: [u8; 24] = self.buf[..24].try_into().unwrap();
                    let (endian, nanosec) = match [hdr[0], hdr[1], hdr[2], hdr[3]] {
                        [0xd4, 0xc3, 0xb2, 0xa1] => (Endian::Little, false),
                        [0xa1, 0xb2, 0xc3, 0xd4] => (Endian::Big, false),
                        [0x4d, 0x3c, 0xb2, 0xa1] => (Endian::Little, true),
                        [0xa1, 0xb2, 0x3c, 0x4d] => (Endian::Big, true),
                        _ => bail!("远程输出不是有效的 libpcap 抓包流"),
                    };
                    let linktype = endian.u32(&hdr[20..24]);
                    self.global = Some(GlobalHeader {
                        endian,
                        nanosec,
                        linktype,
                    });
                    if self.raw_pcap.len() + 24 <= MAX_RAW_PCAP_BYTES {
                        self.raw_pcap.extend_from_slice(&hdr);
                    }
                    self.buf.drain(..24);
                    self.state = ParserState::PacketHeader;
                }
                ParserState::PacketHeader => {
                    if self.buf.len() < 16 {
                        break;
                    }
                    let global = self.global.context("缺少 pcap 全局头")?;
                    let raw_hdr: [u8; 16] = self.buf[..16].try_into().unwrap();
                    let rec = PacketRecordHeader {
                        ts_sec: global.endian.u32(&raw_hdr[0..4]),
                        ts_subsec: global.endian.u32(&raw_hdr[4..8]),
                        incl_len: global.endian.u32(&raw_hdr[8..12]),
                        orig_len: global.endian.u32(&raw_hdr[12..16]),
                    };
                    ensure!(
                        (rec.incl_len as usize) <= MAX_PACKET_RECORD_BYTES,
                        "数据包长度异常（{} 字节）",
                        rec.incl_len
                    );
                    self.buf.drain(..16);
                    self.state = ParserState::PacketData(rec, raw_hdr);
                }
                ParserState::PacketData(rec, raw_hdr) => {
                    let len = rec.incl_len as usize;
                    if self.buf.len() < len {
                        break;
                    }
                    let global = self.global.context("缺少 pcap 全局头")?;
                    let data: Vec<u8> = self.buf.drain(..len).collect();
                    if !self.raw_overflow && self.raw_pcap.len() + 16 + len <= MAX_RAW_PCAP_BYTES
                    {
                        self.raw_pcap.extend_from_slice(&raw_hdr);
                        self.raw_pcap.extend_from_slice(&data);
                    } else {
                        self.raw_overflow = true;
                    }
                    self.packet_count += 1;
                    let sub_ms = if global.nanosec {
                        f64::from(rec.ts_subsec) / 1_000_000.0
                    } else {
                        f64::from(rec.ts_subsec) / 1_000.0
                    };
                    let timestamp_ms = f64::from(rec.ts_sec) * 1000.0 + sub_ms;
                    let first = *self.first_ts_ms.get_or_insert(timestamp_ms);
                    let relative_ms = (timestamp_ms - first).max(0.0);
                    packets.push(decode_packet(
                        self.packet_count,
                        timestamp_ms,
                        relative_ms,
                        rec.orig_len,
                        global.linktype,
                        &data,
                    ));
                    self.state = ParserState::PacketHeader;
                }
            }
        }
        Ok(packets)
    }
}

fn decode_packet(
    index: u32,
    timestamp_ms: f64,
    relative_ms: f64,
    orig_len: u32,
    linktype: u32,
    data: &[u8],
) -> CapturedPacket {
    let mut protocol = "OTHER".to_owned();
    let mut src = String::from("—");
    let mut dst = String::from("—");
    let mut src_port = None;
    let mut dst_port = None;
    let mut flags = None;
    let mut info = format!("LinkType={linktype} Len={orig_len}");

    let network = match linktype {
        // LINKTYPE_ETHERNET
        1 => decode_ethernet(data),
        // LINKTYPE_LINUX_SLL
        113 => {
            if data.len() >= 16 {
                Some((u16::from_be_bytes([data[14], data[15]]), &data[16..]))
            } else {
                None
            }
        }
        // LINKTYPE_LINUX_SLL2
        276 => {
            if data.len() >= 20 {
                Some((u16::from_be_bytes([data[0], data[1]]), &data[20..]))
            } else {
                None
            }
        }
        // LINKTYPE_RAW / BSD RAW
        101 | 12 => {
            if let Some(first) = data.first() {
                match first >> 4 {
                    4 => Some((0x0800u16, data)),
                    6 => Some((0x86ddu16, data)),
                    _ => None,
                }
            } else {
                None
            }
        }
        // LINKTYPE_NULL (BSD loopback)
        0 | 108 => {
            if data.len() >= 4 {
                let family = u32::from_ne_bytes([data[0], data[1], data[2], data[3]]);
                let family_be = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
                let af = if family <= 64 { family } else { family_be };
                match af {
                    2 => Some((0x0800u16, &data[4..])),
                    24 | 28 | 30 | 10 => Some((0x86ddu16, &data[4..])),
                    _ => None,
                }
            } else {
                None
            }
        }
        _ => None,
    };

    if let Some((ethertype, payload)) = network {
        match ethertype {
            0x0800 => {
                decode_ipv4(
                    payload,
                    &mut protocol,
                    &mut src,
                    &mut dst,
                    &mut src_port,
                    &mut dst_port,
                    &mut flags,
                    &mut info,
                );
            }
            0x86dd => {
                decode_ipv6(
                    payload,
                    &mut protocol,
                    &mut src,
                    &mut dst,
                    &mut src_port,
                    &mut dst_port,
                    &mut flags,
                    &mut info,
                );
            }
            0x0806 => {
                protocol = "ARP".to_owned();
                if payload.len() >= 28 {
                    let op = u16::from_be_bytes([payload[6], payload[7]]);
                    let spa = Ipv4Addr::new(payload[14], payload[15], payload[16], payload[17]);
                    let tpa = Ipv4Addr::new(payload[24], payload[25], payload[26], payload[27]);
                    src = spa.to_string();
                    dst = tpa.to_string();
                    info = match op {
                        1 => format!("Who has {tpa}? Tell {spa}"),
                        2 => format!(
                            "{spa} is at {:02x}:{:02x}:{:02x}:{:02x}:{:02x}:{:02x}",
                            payload[8],
                            payload[9],
                            payload[10],
                            payload[11],
                            payload[12],
                            payload[13]
                        ),
                        _ => format!("ARP op={op}"),
                    };
                } else {
                    info = "ARP".to_owned();
                }
            }
            other => {
                protocol = format!("0x{other:04x}");
                info = format!("EtherType 0x{other:04x} Len={}", payload.len());
            }
        }
    }

    CapturedPacket {
        index,
        timestamp_ms,
        relative_ms,
        protocol,
        src,
        dst,
        src_port,
        dst_port,
        length: orig_len,
        captured_length: data.len() as u32,
        flags,
        info,
        hex_dump: format_hex_dump(data),
    }
}

fn decode_ethernet(data: &[u8]) -> Option<(u16, &[u8])> {
    if data.len() < 14 {
        return None;
    }
    let mut offset = 14usize;
    let mut ethertype = u16::from_be_bytes([data[12], data[13]]);
    // Peel 802.1Q / QinQ VLAN tags.
    while matches!(ethertype, 0x8100 | 0x88a8) {
        if data.len() < offset + 4 {
            return None;
        }
        ethertype = u16::from_be_bytes([data[offset + 2], data[offset + 3]]);
        offset += 4;
    }
    Some((ethertype, &data[offset..]))
}

#[allow(clippy::too_many_arguments)]
fn decode_ipv4(
    payload: &[u8],
    protocol: &mut String,
    src: &mut String,
    dst: &mut String,
    src_port: &mut Option<u16>,
    dst_port: &mut Option<u16>,
    flags: &mut Option<String>,
    info: &mut String,
) {
    if payload.len() < 20 {
        *protocol = "IPv4".to_owned();
        *info = "截断的 IPv4 报文".to_owned();
        return;
    }
    let ihl = usize::from(payload[0] & 0x0f) * 4;
    if ihl < 20 || payload.len() < ihl {
        *protocol = "IPv4".to_owned();
        *info = "无效的 IPv4 首部长度".to_owned();
        return;
    }
    let total_len = usize::from(u16::from_be_bytes([payload[2], payload[3]]));
    let ip_end = total_len.clamp(ihl, payload.len());
    let l4 = &payload[ihl..ip_end];
    let proto = payload[9];
    let src_ip = Ipv4Addr::new(payload[12], payload[13], payload[14], payload[15]).to_string();
    let dst_ip = Ipv4Addr::new(payload[16], payload[17], payload[18], payload[19]).to_string();
    decode_transport(
        proto,
        &src_ip,
        &dst_ip,
        l4,
        protocol,
        src,
        dst,
        src_port,
        dst_port,
        flags,
        info,
    );
}

#[allow(clippy::too_many_arguments)]
fn decode_ipv6(
    payload: &[u8],
    protocol: &mut String,
    src: &mut String,
    dst: &mut String,
    src_port: &mut Option<u16>,
    dst_port: &mut Option<u16>,
    flags: &mut Option<String>,
    info: &mut String,
) {
    if payload.len() < 40 {
        *protocol = "IPv6".to_owned();
        *info = "截断的 IPv6 报文".to_owned();
        return;
    }
    let next_hdr = payload[6];
    let src_bytes: [u8; 16] = payload[8..24].try_into().unwrap();
    let dst_bytes: [u8; 16] = payload[24..40].try_into().unwrap();
    let src_ip = Ipv6Addr::from(src_bytes).to_string();
    let dst_ip = Ipv6Addr::from(dst_bytes).to_string();
    let l4 = &payload[40..];
    decode_transport(
        next_hdr,
        &src_ip,
        &dst_ip,
        l4,
        protocol,
        src,
        dst,
        src_port,
        dst_port,
        flags,
        info,
    );
}

#[allow(clippy::too_many_arguments)]
fn decode_transport(
    proto: u8,
    src_ip: &str,
    dst_ip: &str,
    l4: &[u8],
    protocol: &mut String,
    src: &mut String,
    dst: &mut String,
    src_port: &mut Option<u16>,
    dst_port: &mut Option<u16>,
    flags: &mut Option<String>,
    info: &mut String,
) {
    match proto {
        6 => {
            *protocol = "TCP".to_owned();
            if l4.len() >= 20 {
                let sp = u16::from_be_bytes([l4[0], l4[1]]);
                let dp = u16::from_be_bytes([l4[2], l4[3]]);
                let seq = u32::from_be_bytes([l4[4], l4[5], l4[6], l4[7]]);
                let ack = u32::from_be_bytes([l4[8], l4[9], l4[10], l4[11]]);
                let hdr_len = usize::from(l4[12] >> 4) * 4;
                let flag_bits = l4[13];
                let win = u16::from_be_bytes([l4[14], l4[15]]);
                let payload_len = l4.len().saturating_sub(hdr_len.max(20));

                let mut flag_names = Vec::new();
                if flag_bits & 0x02 != 0 {
                    flag_names.push("SYN");
                }
                if flag_bits & 0x10 != 0 {
                    flag_names.push("ACK");
                }
                if flag_bits & 0x01 != 0 {
                    flag_names.push("FIN");
                }
                if flag_bits & 0x04 != 0 {
                    flag_names.push("RST");
                }
                if flag_bits & 0x08 != 0 {
                    flag_names.push("PSH");
                }
                if flag_bits & 0x20 != 0 {
                    flag_names.push("URG");
                }
                let flag_str = if flag_names.is_empty() {
                    "NONE".to_owned()
                } else {
                    flag_names.join(", ")
                };

                *src_port = Some(sp);
                *dst_port = Some(dp);
                *src = format_endpoint(src_ip, sp);
                *dst = format_endpoint(dst_ip, dp);
                *flags = Some(flag_str.clone());
                let svc = port_hint(sp, dp)
                    .map(|name| format!(" ({name})"))
                    .unwrap_or_default();
                *info = format!(
                    "{sp} → {dp}{svc} [{flag_str}] Seq={seq} Ack={ack} Win={win} Len={payload_len}"
                );
            } else {
                *src = src_ip.to_owned();
                *dst = dst_ip.to_owned();
                *info = format!("TCP 报文过短（{} 字节）", l4.len());
            }
        }
        17 => {
            *protocol = "UDP".to_owned();
            if l4.len() >= 8 {
                let sp = u16::from_be_bytes([l4[0], l4[1]]);
                let dp = u16::from_be_bytes([l4[2], l4[3]]);
                let udp_len = u16::from_be_bytes([l4[4], l4[5]]);
                let payload_len = usize::from(udp_len).saturating_sub(8);
                *src_port = Some(sp);
                *dst_port = Some(dp);
                *src = format_endpoint(src_ip, sp);
                *dst = format_endpoint(dst_ip, dp);
                let svc = port_hint(sp, dp)
                    .map(|name| format!(" ({name})"))
                    .unwrap_or_default();
                *info = format!("{sp} → {dp}{svc} Len={payload_len}");
            } else {
                *src = src_ip.to_owned();
                *dst = dst_ip.to_owned();
                *info = format!("UDP 报文过短（{} 字节）", l4.len());
            }
        }
        1 => {
            *protocol = "ICMP".to_owned();
            *src = src_ip.to_owned();
            *dst = dst_ip.to_owned();
            if l4.len() >= 2 {
                let kind = l4[0];
                let code = l4[1];
                *info = match kind {
                    8 => "Echo (ping) request".to_owned(),
                    0 => "Echo (ping) reply".to_owned(),
                    3 => format!("Destination unreachable (code={code})"),
                    11 => format!("Time exceeded (code={code})"),
                    _ => format!("ICMP type={kind} code={code}"),
                };
            } else {
                *info = "ICMP".to_owned();
            }
        }
        58 => {
            *protocol = "ICMPv6".to_owned();
            *src = src_ip.to_owned();
            *dst = dst_ip.to_owned();
            if l4.len() >= 2 {
                let kind = l4[0];
                let code = l4[1];
                *info = match kind {
                    128 => "Echo (ping) request".to_owned(),
                    129 => "Echo (ping) reply".to_owned(),
                    135 => "Neighbor Solicitation".to_owned(),
                    136 => "Neighbor Advertisement".to_owned(),
                    _ => format!("ICMPv6 type={kind} code={code}"),
                };
            } else {
                *info = "ICMPv6".to_owned();
            }
        }
        other => {
            *protocol = format!("IP/{other}");
            *src = src_ip.to_owned();
            *dst = dst_ip.to_owned();
            *info = format!("IP protocol={other} Len={}", l4.len());
        }
    }
}

fn format_endpoint(ip: &str, port: u16) -> String {
    if ip.contains(':') {
        format!("[{ip}]:{port}")
    } else {
        format!("{ip}:{port}")
    }
}

fn port_hint(src_port: u16, dst_port: u16) -> Option<&'static str> {
    for port in [dst_port, src_port] {
        let hint = match port {
            22 => Some("SSH"),
            53 => Some("DNS"),
            80 | 8080 => Some("HTTP"),
            443 | 8443 => Some("HTTPS/TLS"),
            3306 => Some("MySQL"),
            5432 => Some("PostgreSQL"),
            6379 => Some("Redis"),
            27017 => Some("MongoDB"),
            _ => None,
        };
        if hint.is_some() {
            return hint;
        }
    }
    None
}

fn format_hex_dump(data: &[u8]) -> String {
    let slice = &data[..data.len().min(MAX_HEX_DUMP_BYTES)];
    let mut out = String::new();
    for (line_idx, chunk) in slice.chunks(16).enumerate() {
        if line_idx > 0 {
            out.push('\n');
        }
        let offset = line_idx * 16;
        out.push_str(&format!("{offset:04x}  "));
        for i in 0..16 {
            if i == 8 {
                out.push(' ');
            }
            if let Some(byte) = chunk.get(i) {
                out.push_str(&format!("{byte:02x} "));
            } else {
                out.push_str("   ");
            }
        }
        out.push(' ');
        for byte in chunk {
            if byte.is_ascii_graphic() || *byte == b' ' {
                out.push(*byte as char);
            } else {
                out.push('.');
            }
        }
    }
    if data.len() > MAX_HEX_DUMP_BYTES {
        out.push_str(&format!(
            "\n...（仅预览前 {MAX_HEX_DUMP_BYTES} 字节，共 {} 字节，导出 .pcap 可查看完整报文）",
            data.len()
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_quotes_capture_options() {
        let opts = CaptureOptions {
            interface_name: "eth0".into(),
            filter: "tcp port 443 and host '10.0.0.1'".into(),
            packet_limit: 200,
            duration_secs: 30,
            snaplen: 1500,
            use_sudo: true,
        };
        assert!(opts.validate().is_ok());
        let cmd = opts.display_command();
        assert!(cmd.starts_with("sudo -n tcpdump -i 'eth0' -U -s 1500 -c 200 -w -"));
        assert!(cmd.contains("'tcp port 443 and host '\\''10.0.0.1'\\'''"));

        let bad_iface = CaptureOptions {
            interface_name: "eth0; id".into(),
            ..opts.clone()
        };
        assert!(bad_iface.validate().is_err());

        let bad_filter = CaptureOptions {
            filter: "tcp\nrm -rf /".into(),
            ..opts
        };
        assert!(bad_filter.validate().is_err());
    }

    #[test]
    fn parses_incremental_libpcap_ethernet_tcp_packet() -> Result<()> {
        let mut frame = Vec::new();
        frame.extend_from_slice(&[0x00, 0x11, 0x22, 0x33, 0x44, 0x55]);
        frame.extend_from_slice(&[0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
        frame.extend_from_slice(&[0x08, 0x00]);
        frame.extend_from_slice(&[
            0x45, 0x00, 0x00, 0x28, 0x00, 0x01, 0x40, 0x00, 0x40, 0x06, 0x00, 0x00, 10, 0, 0, 2,
            10, 0, 0, 1,
        ]);
        frame.extend_from_slice(&51234u16.to_be_bytes());
        frame.extend_from_slice(&443u16.to_be_bytes());
        frame.extend_from_slice(&1u32.to_be_bytes());
        frame.extend_from_slice(&0u32.to_be_bytes());
        frame.extend_from_slice(&[0x50, 0x02, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00]);
        assert_eq!(frame.len(), 54);

        let mut pcap = Vec::new();
        pcap.extend_from_slice(&[0xd4, 0xc3, 0xb2, 0xa1]);
        pcap.extend_from_slice(&2u16.to_le_bytes());
        pcap.extend_from_slice(&4u16.to_le_bytes());
        pcap.extend_from_slice(&0i32.to_le_bytes());
        pcap.extend_from_slice(&0u32.to_le_bytes());
        pcap.extend_from_slice(&65535u32.to_le_bytes());
        pcap.extend_from_slice(&1u32.to_le_bytes());
        pcap.extend_from_slice(&1700000000u32.to_le_bytes());
        pcap.extend_from_slice(&500000u32.to_le_bytes());
        pcap.extend_from_slice(&(frame.len() as u32).to_le_bytes());
        pcap.extend_from_slice(&(frame.len() as u32).to_le_bytes());
        pcap.extend_from_slice(&frame);

        let mut parser = PcapStreamParser::new();
        let mut decoded = Vec::new();
        for chunk in pcap.chunks(7) {
            decoded.extend(parser.feed(chunk)?);
        }
        assert_eq!(decoded.len(), 1);
        let pkt = &decoded[0];
        assert_eq!(pkt.index, 1);
        assert_eq!(pkt.protocol, "TCP");
        assert_eq!(pkt.src, "10.0.0.2:51234");
        assert_eq!(pkt.dst, "10.0.0.1:443");
        assert_eq!(pkt.flags.as_deref(), Some("SYN"));
        assert!(pkt.info.contains("HTTPS/TLS"));
        assert_eq!(pkt.length, 54);

        let raw = parser.take_raw_pcap();
        assert_eq!(raw, pcap);
        Ok(())
    }

    #[test]
    fn parses_linux_sll_udp_dns_packet() -> Result<()> {
        let mut frame = Vec::new();
        frame.extend_from_slice(&[0u8; 14]);
        frame.extend_from_slice(&[0x08, 0x00]);
        frame.extend_from_slice(&[
            0x45, 0x00, 0x00, 0x1c, 0x00, 0x02, 0x00, 0x00, 0x40, 0x11, 0x00, 0x00, 192, 168, 1,
            10, 8, 8, 8, 8,
        ]);
        frame.extend_from_slice(&54321u16.to_be_bytes());
        frame.extend_from_slice(&53u16.to_be_bytes());
        frame.extend_from_slice(&8u16.to_be_bytes());
        frame.extend_from_slice(&0u16.to_be_bytes());

        let mut pcap = Vec::new();
        pcap.extend_from_slice(&[0xa1, 0xb2, 0xc3, 0xd4]);
        pcap.extend_from_slice(&2u16.to_be_bytes());
        pcap.extend_from_slice(&4u16.to_be_bytes());
        pcap.extend_from_slice(&0i32.to_be_bytes());
        pcap.extend_from_slice(&0u32.to_be_bytes());
        pcap.extend_from_slice(&65535u32.to_be_bytes());
        pcap.extend_from_slice(&113u32.to_be_bytes());
        pcap.extend_from_slice(&1700000001u32.to_be_bytes());
        pcap.extend_from_slice(&1000u32.to_be_bytes());
        pcap.extend_from_slice(&(frame.len() as u32).to_be_bytes());
        pcap.extend_from_slice(&(frame.len() as u32).to_be_bytes());
        pcap.extend_from_slice(&frame);

        let mut parser = PcapStreamParser::new();
        let decoded = parser.feed(&pcap)?;
        assert_eq!(decoded.len(), 1);
        assert_eq!(decoded[0].protocol, "UDP");
        assert_eq!(decoded[0].src, "192.168.1.10:54321");
        assert_eq!(decoded[0].dst, "8.8.8.8:53");
        assert!(decoded[0].info.contains("DNS"));
        Ok(())
    }
}
