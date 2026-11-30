use anyhow::{Context, Result, bail, ensure};

use std::net::{Ipv4Addr, Ipv6Addr};

use super::model::*;
pub(crate) const MAX_RAW_PCAP_BYTES: usize = 32 * 1024 * 1024;

pub(crate) const MAX_PACKET_RECORD_BYTES: usize = 262_144;

pub(crate) const MAX_HEX_DUMP_BYTES: usize = 2048;
#[derive(Debug, Clone, Copy)]
pub(crate) enum Endian {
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
pub(crate) struct GlobalHeader {
    pub(super) endian: Endian,
    pub(super) nanosec: bool,
    pub(super) linktype: u32,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct PacketRecordHeader {
    pub(super) ts_sec: u32,
    pub(super) ts_subsec: u32,
    pub(super) incl_len: u32,
    pub(super) orig_len: u32,
}

pub(crate) enum ParserState {
    GlobalHeader,
    PacketHeader,
    PacketData(PacketRecordHeader, [u8; 16]),
}

pub(crate) struct PcapStreamParser {
    pub(super) buf: Vec<u8>,
    pub(super) state: ParserState,
    pub(super) global: Option<GlobalHeader>,
    pub(super) first_ts_ms: Option<f64>,
    pub packet_count: u32,
    pub(super) raw_pcap: Vec<u8>,
    pub(super) raw_overflow: bool,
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
                    if !self.raw_overflow && self.raw_pcap.len() + 16 + len <= MAX_RAW_PCAP_BYTES {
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

pub(crate) fn decode_packet(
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

pub(crate) fn decode_ethernet(data: &[u8]) -> Option<(u16, &[u8])> {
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
pub(crate) fn decode_ipv4(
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
        proto, &src_ip, &dst_ip, l4, protocol, src, dst, src_port, dst_port, flags, info,
    );
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn decode_ipv6(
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
        next_hdr, &src_ip, &dst_ip, l4, protocol, src, dst, src_port, dst_port, flags, info,
    );
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn decode_transport(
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

pub(crate) fn format_endpoint(ip: &str, port: u16) -> String {
    if ip.contains(':') {
        format!("[{ip}]:{port}")
    } else {
        format!("{ip}:{port}")
    }
}

pub(crate) fn port_hint(src_port: u16, dst_port: u16) -> Option<&'static str> {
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

pub(crate) fn format_hex_dump(data: &[u8]) -> String {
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
