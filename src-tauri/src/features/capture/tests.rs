use super::parser::*;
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
    assert!(cmd.contains("'tcp port 443 and host '\"'\"'10.0.0.1'\"'\"''"));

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
        0x45, 0x00, 0x00, 0x28, 0x00, 0x01, 0x40, 0x00, 0x40, 0x06, 0x00, 0x00, 10, 0, 0, 2, 10, 0,
        0, 1,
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
        0x45, 0x00, 0x00, 0x1c, 0x00, 0x02, 0x00, 0x00, 0x40, 0x11, 0x00, 0x00, 192, 168, 1, 10, 8,
        8, 8, 8,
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
use anyhow::Result;
