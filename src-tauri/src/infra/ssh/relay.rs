use super::{Connection, POLL};
use anyhow::{Context, Result, ensure};
use ssh2::Channel;
use std::{
    collections::VecDeque,
    io::{self, ErrorKind, Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread::JoinHandle,
};

const BUFFER_LIMIT: usize = 512 * 1024;

/// Nonblocking, bounded duplex relay shared by jump hosts and port forwards.
pub(crate) struct Relay {
    stream: TcpStream,
    channel: Channel,
    upstream: VecDeque<u8>,
    downstream: VecDeque<u8>,
    local_eof: bool,
    remote_eof: bool,
    sent_eof: bool,
    sent_shutdown: bool,
}

impl Relay {
    pub(crate) fn new(stream: TcpStream, channel: Channel) -> Result<Self> {
        stream.set_nonblocking(true)?;
        stream.set_nodelay(true)?;
        Ok(Self {
            stream,
            channel,
            upstream: VecDeque::new(),
            downstream: VecDeque::new(),
            local_eof: false,
            remote_eof: false,
            sent_eof: false,
            sent_shutdown: false,
        })
    }

    pub(crate) fn finished(&self) -> bool {
        self.sent_eof && self.sent_shutdown
    }

    pub(crate) fn advance(&mut self) -> io::Result<bool> {
        let mut moved = receive(&mut self.stream, &mut self.upstream, &mut self.local_eof)?;
        moved |= flush(&mut self.upstream, &mut self.channel)?;
        if self.local_eof && self.upstream.is_empty() && !self.sent_eof {
            match self.channel.send_eof().map_err(io::Error::from) {
                Ok(()) => self.sent_eof = true,
                Err(error) if error.kind() == ErrorKind::WouldBlock => {}
                Err(error) => return Err(error),
            }
        }
        moved |= receive(
            &mut self.channel,
            &mut self.downstream,
            &mut self.remote_eof,
        )?;
        moved |= flush(&mut self.downstream, &mut self.stream)?;
        if self.remote_eof && self.downstream.is_empty() && !self.sent_shutdown {
            self.stream.shutdown(Shutdown::Write)?;
            self.sent_shutdown = true;
        }
        Ok(moved)
    }
}

fn receive(source: &mut dyn Read, queue: &mut VecDeque<u8>, eof: &mut bool) -> io::Result<bool> {
    if *eof || queue.len() >= BUFFER_LIMIT {
        return Ok(false);
    }
    let mut bytes = [0; 16384];
    let limit = bytes.len().min(BUFFER_LIMIT - queue.len());
    match source.read(&mut bytes[..limit]) {
        Ok(0) => {
            *eof = true;
            Ok(true)
        }
        Ok(count) => {
            queue.extend(&bytes[..count]);
            Ok(true)
        }
        Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {
            Ok(false)
        }
        Err(error) => Err(error),
    }
}

fn flush(queue: &mut VecDeque<u8>, sink: &mut dyn Write) -> io::Result<bool> {
    let before = queue.len();
    if !queue.is_empty() {
        let (front, back) = queue.as_slices();
        match sink.write(if front.is_empty() { back } else { front }) {
            Ok(0) => return Err(ErrorKind::WriteZero.into()),
            Ok(count) => {
                queue.drain(..count);
            }
            Err(error)
                if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(before != queue.len())
}

pub(super) struct Bridge {
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl Bridge {
    pub(super) fn open(
        previous: Connection,
        address: &str,
        port: u16,
    ) -> Result<(TcpStream, Self)> {
        let channel = previous
            .channel_direct_tcpip(address, port, None)
            .with_context(|| format!("跳板无法连接 {address}:{port}"))?;
        // Keep only the verified socket pair; never expose a forwarding listener.
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let socket = TcpStream::connect(listener.local_addr()?)?;
        let (peer, origin) = listener.accept()?;
        ensure!(origin == socket.local_addr()?, "SSH 跳板本地通道校验失败");
        drop(listener);
        socket.set_nodelay(true)?;
        let mut relay = Relay::new(peer, channel)?;
        previous.set_blocking(false);
        let stop = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::clone(&stop);
        let worker = std::thread::spawn(move || {
            while !cancelled.load(Ordering::Relaxed) && !relay.finished() {
                match relay.advance() {
                    Ok(true) => {}
                    Ok(false) => std::thread::sleep(POLL),
                    Err(_) => break,
                }
            }
            drop(relay);
            drop(previous);
        });
        Ok((
            socket,
            Self {
                stop,
                worker: Some(worker),
            },
        ))
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
