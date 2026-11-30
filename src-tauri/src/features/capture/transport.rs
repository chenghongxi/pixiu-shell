use crate::features::hosts::LocalHost;

use anyhow::{Context, Result};

use std::{
    collections::HashSet,
    io::{ErrorKind, Read, Write},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use super::{model::*, parser::*};
use crate::infra::events::EventSink;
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
    let session = crate::infra::ssh::connect_session(host, known_hosts, None, None, None)?;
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
    channel_tx: &EventSink<CaptureEvent>,
) -> CaptureOutcome {
    if let Err(err) = options.validate() {
        let _ = channel_tx.send(CaptureEvent::Error {
            message: err.to_string(),
        });
        return CaptureOutcome {
            raw_pcap: Vec::new(),
        };
    }

    let session = match crate::infra::ssh::connect_session(host, known_hosts, None, None, None) {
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
    })() {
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

pub(super) fn detect_fatal_stderr(stderr: &str) -> Option<String> {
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

pub(super) fn friendly_capture_error(stderr: &str, exit_status: Option<i32>) -> String {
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

pub(super) fn extract_stderr_summary(stderr: &str) -> Option<String> {
    for line in stderr.lines() {
        let trimmed = line.trim();
        if trimmed.contains("packets captured") || trimmed.contains("packets dropped") {
            return Some(trimmed.to_owned());
        }
    }
    None
}
