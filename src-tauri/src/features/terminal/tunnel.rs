//! Host port forwards implemented on the builtin ssh2 transport.
//!
//! One worker per direction: incoming remote channels must not compete with
//! outbound direct-tcpip handshakes on the same libssh2 session.

use super::Event;
use crate::features::hosts::{LocalHost, Tunnel};
use crate::infra::events::EventSink;
use crate::infra::ssh::{self, Relay};
use anyhow::{Context, Result, bail, ensure};
use ssh2::{Channel, Listener, Session};
use std::collections::VecDeque;
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Duration;

struct Request {
    stream: TcpStream,
    host: String,
    port: u16,
    origin: Option<u16>,
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_PENDING: usize = 64;

/// Guards the tunnel worker threads; dropping it stops every forward.
pub(crate) struct TunnelSet {
    stop: Arc<AtomicBool>,
}

impl Drop for TunnelSet {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

pub(crate) fn spawn(host: &LocalHost, known_hosts: &Path, events: EventSink<Event>) -> TunnelSet {
    let stop = Arc::new(AtomicBool::new(false));
    for remote in [false, true] {
        if !host.tunnels.iter().any(|t| (t.kind == "remote") == remote) {
            continue;
        }
        let worker_stop = Arc::clone(&stop);
        let mut host = host.clone();
        host.tunnels.retain(|t| (t.kind == "remote") == remote);
        let known_hosts = known_hosts.to_path_buf();
        let events = events.clone();
        std::thread::spawn(move || {
            let warn = |message| {
                if !worker_stop.load(Ordering::Relaxed) {
                    let _ = events.send(Event::TunnelError(message));
                }
            };
            if let Err(error) = run(&worker_stop, &host, &known_hosts, &warn) {
                warn(format!("SSH 隧道已退出：{error}"));
            }
        });
    }
    TunnelSet { stop }
}

fn run(
    stop: &AtomicBool,
    host: &LocalHost,
    known_hosts: &Path,
    warn: &dyn Fn(String),
) -> Result<()> {
    let session = ssh::connect_session(host, known_hosts, None, None, None)?;
    // Wait for remote listener acknowledgements before starting nonblocking I/O.
    let mut forwards = Vec::new();
    for tunnel in &host.tunnels {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        match Forward::open(&session, tunnel) {
            Ok(forward) => forwards.push(forward),
            Err(error) => warn(format!("SSH 隧道启动失败：{error}")),
        }
    }
    if forwards.is_empty() {
        return Ok(());
    }
    session.set_blocking(false);
    let mut direct = VecDeque::new();
    let mut reverse = Vec::new();
    let mut pairs = Vec::new();
    while !stop.load(Ordering::Relaxed) {
        for forward in &mut forwards {
            forward.accept(&mut direct, &mut reverse)?;
        }
        if let Some(mut request) = direct.pop_front() {
            match request.open(&session) {
                Ok(None) => direct.push_front(request),
                Ok(Some(channel)) => bridge(&mut pairs, Relay::new(request.stream, channel), warn),
                Err(error) => warn(format!("SSH 隧道连接失败：{error}")),
            }
        }
        reverse.retain_mut(|(channel, result)| {
            let stream = match result.try_recv() {
                Ok(result) => result,
                Err(mpsc::TryRecvError::Empty) => return true,
                Err(_) => return false,
            };
            bridge(
                &mut pairs,
                stream.and_then(|stream| Relay::new(stream, channel.clone())),
                warn,
            );
            false
        });
        if !pump(&mut pairs) {
            std::thread::sleep(ssh::POLL);
        }
    }
    Ok(())
}

impl Request {
    // libssh2 keeps one in-flight direct-tcpip request per session. Retry the
    // same request on the next poll while existing channels keep flowing.
    fn open(&mut self, session: &Session) -> Result<Option<Channel>> {
        let origin = self.origin.map(|port| ("127.0.0.1", port));
        let result = session.channel_direct_tcpip(&self.host, self.port, origin);
        if let Err(error) = &result
            && error.code() == ssh2::ErrorCode::Session(libssh2_sys::LIBSSH2_ERROR_EAGAIN)
        {
            return Ok(None);
        }
        if self.origin.is_none() {
            socks5_reply(&mut self.stream, if result.is_ok() { 0 } else { 1 })?;
        }
        result
            .map(Some)
            .with_context(|| format!("无法转发到 {}:{}", self.host, self.port))
    }
}

type Reverse = (Channel, mpsc::Receiver<Result<TcpStream>>);

/// One configured port forward. Every variant is polled from the single
/// session thread, which is why they can share one SSH connection.
enum Forward {
    Local {
        listener: TcpListener,
        target_host: String,
        target_port: u16,
    },
    Remote {
        listener: Listener,
        target_host: String,
        target_port: u16,
    },
    Dynamic {
        listener: TcpListener,
        sender: mpsc::SyncSender<Request>,
        requests: mpsc::Receiver<Request>,
    },
}

impl Forward {
    fn open(session: &Session, tunnel: &Tunnel) -> Result<Self> {
        let target_host = tunnel.target_host.clone();
        let target_port = tunnel.target_port;
        match tunnel.kind.as_str() {
            "local" => Ok(Self::Local {
                listener: bind(tunnel.listen_port)?,
                target_host,
                target_port,
            }),
            "remote" => {
                // Match the OpenSSH `127.0.0.1:port` spelling: loopback only
                // on the server.
                let (listener, bound) = session
                    .channel_forward_listen(tunnel.listen_port, Some("127.0.0.1"), None)
                    .with_context(|| format!("无法请求远端监听端口 {}", tunnel.listen_port))?;
                ensure!(
                    bound == tunnel.listen_port,
                    "远端实际监听端口为 {bound}（请求 {}）",
                    tunnel.listen_port
                );
                Ok(Self::Remote {
                    listener,
                    target_host,
                    target_port,
                })
            }
            "dynamic" => {
                let (sender, requests) = mpsc::sync_channel(MAX_PENDING);
                Ok(Self::Dynamic {
                    listener: bind(tunnel.listen_port)?,
                    sender,
                    requests,
                })
            }
            _ => bail!("隧道类型无效：{}", tunnel.kind),
        }
    }

    fn accept(&mut self, direct: &mut VecDeque<Request>, reverse: &mut Vec<Reverse>) -> Result<()> {
        match self {
            Self::Local {
                listener,
                target_host,
                target_port,
            } => {
                if direct.len() < MAX_PENDING
                    && let Ok((stream, peer)) = listener.accept()
                {
                    direct.push_back(Request {
                        stream,
                        host: target_host.clone(),
                        port: *target_port,
                        origin: Some(peer.port()),
                    });
                }
            }
            Self::Remote {
                listener,
                target_host,
                target_port,
            } => {
                // WouldBlock is the ordinary "nothing pending" answer here,
                // and one accept per poll keeps a busy tunnel from starving.
                if reverse.len() >= MAX_PENDING {
                    return Ok(());
                }
                match listener.accept() {
                    Ok(channel) => {
                        let (tx, rx) = mpsc::channel();
                        let host = target_host.clone();
                        let port = *target_port;
                        std::thread::spawn(move || {
                            let _ = tx.send(connect_target(&host, port));
                        });
                        reverse.push((channel, rx));
                    }
                    Err(error) => {
                        let error = std::io::Error::from(error);
                        if error.kind() != ErrorKind::WouldBlock {
                            return Err(error).context("远端转发监听中断");
                        }
                    }
                }
            }
            Self::Dynamic {
                listener,
                sender,
                requests,
            } => {
                if let Ok((stream, _)) = listener.accept() {
                    let sender = sender.clone();
                    std::thread::spawn(move || {
                        if let Ok(Some(request)) = socks5_negotiate(stream) {
                            let _ = sender.try_send(request);
                        }
                    });
                }
                if direct.len() < MAX_PENDING
                    && let Ok(request) = requests.try_recv()
                {
                    direct.push_back(request);
                }
            }
        }
        Ok(())
    }
}

fn bind(port: u16) -> Result<TcpListener> {
    let listener = TcpListener::bind(("127.0.0.1", port))
        .with_context(|| format!("无法监听本地端口 {port}"))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

fn bridge(pairs: &mut Vec<Relay>, pair: Result<Relay>, warn: &dyn Fn(String)) {
    match pair {
        Ok(pair) => pairs.push(pair),
        Err(error) => warn(format!("SSH 隧道连接失败：{error}")),
    }
}

/// Returns true while at least one pair still has bytes in flight.
fn pump(pairs: &mut Vec<Relay>) -> bool {
    let mut busy = false;
    let mut index = 0;
    while index < pairs.len() {
        match pairs[index].advance() {
            Err(_) => {
                pairs.swap_remove(index);
            }
            Ok(moved) => {
                busy |= moved;
                if pairs[index].finished() {
                    pairs.swap_remove(index);
                } else {
                    index += 1;
                }
            }
        }
    }
    busy
}

fn connect_target(target_host: &str, target_port: u16) -> Result<TcpStream> {
    let mut stream = None;
    for address in (target_host, target_port).to_socket_addrs()? {
        if let Ok(candidate) = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
            stream = Some(candidate);
            break;
        }
    }
    stream.with_context(|| format!("无法连接本地目标 {target_host}:{target_port}"))
}

/// Minimal SOCKS5 server: CONNECT only, no authentication.
/// Successful negotiations hand the raw stream back for tunneling.
fn socks5_negotiate(mut stream: TcpStream) -> Result<Option<Request>> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(30)))?;
    stream.set_write_timeout(Some(Duration::from_secs(30)))?;
    let mut header = [0_u8; 2];
    stream.read_exact(&mut header)?;
    ensure!(header[0] == 5, "SOCKS5 握手版本无效");
    let mut methods = vec![0_u8; header[1] as usize];
    stream.read_exact(&mut methods)?;
    if !methods.contains(&0) {
        let _ = stream.write_all(&[5, 0xFF]);
        return Ok(None);
    }
    stream.write_all(&[5, 0])?;
    let mut request = [0_u8; 4];
    stream.read_exact(&mut request)?;
    ensure!(
        request[0] == 5 && request[1] == 1,
        "SOCKS5 仅支持 CONNECT 命令"
    );
    let target_host = match request[3] {
        1 => IpAddr::from(read_exact::<4>(&mut stream)?).to_string(),
        3 => {
            let [length] = read_exact::<1>(&mut stream)?;
            let name = read_exact_vec(&mut stream, length as usize)?;
            String::from_utf8(name).map_err(|_| anyhow::anyhow!("SOCKS5 目标域名无效"))?
        }
        4 => IpAddr::from(read_exact::<16>(&mut stream)?).to_string(),
        _ => bail!("SOCKS5 地址类型无效"),
    };
    let port = u16::from_be_bytes(read_exact::<2>(&mut stream)?);
    Ok(Some(Request {
        stream,
        host: target_host,
        port,
        origin: None,
    }))
}

fn socks5_reply(stream: &mut TcpStream, status: u8) -> Result<()> {
    stream.write_all(&[5, status, 0, 1, 0, 0, 0, 0, 0, 0])?;
    Ok(())
}

fn read_exact<const N: usize>(stream: &mut TcpStream) -> Result<[u8; N]> {
    let mut buffer = [0_u8; N];
    stream.read_exact(&mut buffer)?;
    Ok(buffer)
}

fn read_exact_vec(stream: &mut TcpStream, length: usize) -> Result<Vec<u8>> {
    let mut buffer = vec![0_u8; length];
    stream.read_exact(&mut buffer)?;
    Ok(buffer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    #[test]
    fn socks5_rejects_clients_without_no_auth() -> Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let address = listener.local_addr()?;
        let worker = std::thread::spawn(move || {
            let (stream, _) = listener.accept()?;
            socks5_negotiate(stream)
        });
        let mut client = TcpStream::connect(address)?;
        // Offer only username/password auth; the server must refuse.
        client.write_all(&[5, 1, 2])?;
        let mut reply = [0_u8; 2];
        client.read_exact(&mut reply)?;
        assert_eq!(reply, [5, 0xFF]);
        assert!(
            worker
                .join()
                .map_err(|_| anyhow::anyhow!("panicked"))??
                .is_none()
        );
        Ok(())
    }

    #[test]
    fn socks5_negotiates_connect_and_returns_target() -> Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let address = listener.local_addr()?;
        let worker = std::thread::spawn(move || {
            let (stream, _) = listener.accept()?;
            socks5_negotiate(stream)
        });
        let mut client = TcpStream::connect(address)?;
        client.write_all(&[5, 1, 0])?;
        let mut reply = [0_u8; 2];
        client.read_exact(&mut reply)?;
        assert_eq!(reply, [5, 0]);
        // CONNECT example.org:443 via a domain-name address.
        client.write_all(&[5, 1, 0, 3, 11])?;
        client.write_all(b"example.org")?;
        client.write_all(&443_u16.to_be_bytes())?;
        let mut request = worker
            .join()
            .map_err(|_| anyhow::anyhow!("panicked"))??
            .context("negotiated")?;
        assert_eq!(request.host, "example.org");
        assert_eq!(request.port, 443);
        socks5_reply(&mut request.stream, 1)?;
        let mut status = [0_u8; 10];
        client.read_exact(&mut status)?;
        assert_eq!(&status[..2], &[5, 1]);
        Ok(())
    }

    #[test]
    fn drain_flushes_wrapped_queues_without_losing_bytes() -> Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let address = listener.local_addr()?;
        let worker = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept()?;
            let mut received = vec![0_u8; 5];
            stream.read_exact(&mut received)?;
            Ok::<_, std::io::Error>(received)
        });
        let mut client = TcpStream::connect(address)?;
        let mut queue: VecDeque<u8> = [1, 2, 3].into_iter().collect();
        queue.extend([4, 5]);
        assert!(!ssh::drain(&mut queue, &mut client));
        assert!(queue.is_empty());
        assert_eq!(
            worker.join().map_err(|_| anyhow::anyhow!("panicked"))??,
            [1, 2, 3, 4, 5]
        );
        Ok(())
    }
}
