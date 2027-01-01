use anyhow::{Context, Result, anyhow, ensure};

use portable_pty::{CommandBuilder, MasterPty, PtySize};

use std::{
    collections::{HashMap, VecDeque},
    io::{ErrorKind, Read, Write},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use crate::infra::events::EventSink;

use uuid::Uuid;

use crate::infra::ssh;

use super::model::*;
use crate::features::hosts::LocalHost;
struct LocalSession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>,
    _ssh: Option<crate::infra::system_ssh::Resources>,
}

fn terminate_child(child: &mut dyn portable_pty::Child) -> Result<()> {
    if child.try_wait().context("无法读取终端进程状态")?.is_some() {
        return Ok(());
    }
    if let Err(error) = child.kill() {
        // Process exit can race with TerminateProcess on Windows.
        if child.try_wait().context("无法读取终端进程状态")?.is_none() {
            return Err(error).context("无法结束终端进程");
        }
        return Ok(());
    }
    // portable-pty's Windows Child::kill can discard OS errors, while its
    // clone_killer misreports success. Verify the original process has exited.
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if child.try_wait().context("无法读取终端进程状态")?.is_some() {
            return Ok(());
        }
        ensure!(Instant::now() < deadline, "终端进程未结束，请重试关闭");
        std::thread::sleep(Duration::from_millis(10));
    }
}

impl LocalSession {
    fn terminate(&self) -> Result<()> {
        let mut child = self.child.lock().map_err(|_| anyhow!("终端进程锁不可用"))?;
        terminate_child(child.as_mut())
    }
}

enum Session {
    Local(LocalSession),
    Ssh(SshSession),
}

/// Turns a transport failure into the one line the disconnect bar shows.
///
/// libssh2 reports socket-level failures as bare English phrases
/// (`transport read`, `Socket recv: ...`), and the case users actually hit —
/// a host that stopped answering — deserves plain wording instead of that
/// detail. Anything unrecognised keeps its original text so real protocol
/// errors are not disguised as a network drop.
fn disconnect_reason(error: impl std::fmt::Display) -> String {
    let detail = error.to_string();
    let unresponsive = [
        "transport read",
        "Socket recv",
        "Socket send",
        "reset by peer",
        "Connection reset",
        "connection abort",
        "timed out",
        "timeout",
        "unreachable",
        "10051",
        "10054",
        "10060",
        "10065",
    ]
    .iter()
    .any(|needle| detail.contains(needle));
    if unresponsive {
        "SSH 连接已断开：主机长时间无响应，或网络已中断".to_string()
    } else {
        format!("SSH 连接已断开：{detail}")
    }
}

/// Commands the UI thread forwards to the dedicated SSH session thread.
enum SshCommand {
    Input(Vec<u8>),
    Resize(u16, u16),
}

/// Handle for the builtin ssh2 transport. All libssh2 access happens on the
/// session thread; the UI only sends commands and flips the close flag.
struct SshSession {
    commands: std::sync::mpsc::Sender<SshCommand>,
    closed: Arc<AtomicBool>,
    /// Held for its Drop side effect: dropping stops the tunnel worker threads.
    _tunnels: super::tunnel::TunnelSet,
}

impl SshSession {
    fn send(&self, command: SshCommand) -> Result<()> {
        self.commands
            .send(command)
            .map_err(|_| anyhow!("终端已断开"))
    }

    /// Asks the session thread to finish; it tears down the session itself.
    fn stop(&self) {
        self.closed.store(true, Ordering::Relaxed);
    }
}

struct SessionEntry {
    host: Option<LocalHost>,
    transport: Session,
}

#[derive(Default)]
pub(crate) struct Sessions {
    entries: Mutex<HashMap<Uuid, SessionEntry>>,
}

pub(crate) fn system_shell() -> (std::path::PathBuf, &'static str) {
    if cfg!(windows) {
        return (
            std::env::var_os("COMSPEC")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| "cmd.exe".into()),
            "cmd",
        );
    }
    if let Some(path) = std::env::var_os("SHELL")
        .map(std::path::PathBuf::from)
        .filter(|path| path.is_file())
    {
        match path.file_name().and_then(|value| value.to_str()) {
            Some("bash") => return (path, "bash"),
            Some("zsh") => return (path, "zsh"),
            _ => {}
        }
    }
    if cfg!(target_os = "macos") {
        (std::path::PathBuf::from("/bin/zsh"), "zsh")
    } else {
        (std::path::PathBuf::from("/bin/bash"), "bash")
    }
}

impl Sessions {
    pub fn is_local_ssh(&self, id: Uuid) -> Result<bool> {
        let entries = self
            .entries
            .lock()
            .map_err(|_| anyhow!("终端状态锁不可用"))?;
        let entry = entries.get(&id).context("终端已关闭")?;
        Ok(entry.host.is_some())
    }

    pub(crate) fn ssh_host(&self, id: Uuid) -> Result<LocalHost> {
        self.entries
            .lock()
            .map_err(|_| anyhow!("终端状态锁不可用"))?
            .get(&id)
            .context("终端已关闭")?
            .host
            .clone()
            .context("请先连接 SSH 终端")
    }
    pub fn close(&self, id: Uuid) -> Result<()> {
        let entry = self
            .entries
            .lock()
            .map_err(|_| anyhow!("终端状态锁不可用"))?
            .remove(&id);
        if let Some(entry) = entry {
            let result = match &entry.transport {
                Session::Local(session) => session.terminate().with_context(|| {
                    if entry.host.is_none() {
                        "无法关闭本机 Shell 进程"
                    } else {
                        "无法关闭 SSH 进程"
                    }
                }),
                // The ssh2 session thread performs its own teardown and emits Closed.
                Session::Ssh(session) => {
                    session.stop();
                    Ok(())
                }
            };
            if let Err(error) = result {
                self.entries
                    .lock()
                    .map_err(|_| anyhow!("终端状态锁不可用"))?
                    .insert(id, entry);
                return Err(error);
            }
        }
        Ok(())
    }

    pub fn close_all(&self) -> Result<()> {
        let entries = std::mem::take(
            &mut *self
                .entries
                .lock()
                .map_err(|_| anyhow!("终端状态锁不可用"))?,
        );
        let mut failure = None;
        for (_, entry) in entries {
            match entry.transport {
                Session::Local(session) => {
                    if let Err(error) = session.terminate() {
                        failure = Some(error);
                    }
                }
                Session::Ssh(session) => session.stop(),
            }
        }
        match failure {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    pub fn send(&self, id: Uuid, input: Input) -> Result<()> {
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| anyhow!("终端状态锁不可用"))?;
        let entry = entries.get_mut(&id).context("终端已断开")?;
        match input {
            Input::Input { data, .. } => {
                ensure!(data.len() <= 65536, "单次输入不能超过 64 KiB");
                match &mut entry.transport {
                    Session::Local(local) => {
                        local.writer.write_all(data.as_bytes())?;
                        local.writer.flush()?;
                    }
                    Session::Ssh(ssh) => ssh.send(SshCommand::Input(data.into_bytes()))?,
                }
            }
            Input::Resize { cols, rows } => {
                let size = size(cols, rows);
                match &mut entry.transport {
                    Session::Local(local) => local.master.resize(size)?,
                    Session::Ssh(ssh) => ssh.send(SshCommand::Resize(size.cols, size.rows))?,
                }
            }
        }
        Ok(())
    }

    /// `system_engine` is the global escape hatch: it routes every host through
    /// the system OpenSSH client instead of the builtin ssh2 transport.
    pub fn open_local(
        self: &Arc<Self>,
        id: Uuid,
        host: LocalHost,
        known_hosts: &Path,
        system_engine: bool,
        command_blocks: bool,
        channel: EventSink<Event>,
        cols: u16,
        rows: u16,
    ) -> Result<()> {
        host.validate()?;
        if system_engine {
            self.open_local_system(id, host, known_hosts, channel, cols, rows)
        } else {
            self.open_local_builtin(id, host, known_hosts, channel, cols, rows, command_blocks)
        }
    }

    /// Builtin ssh2 transport: proxy hops, host-key checks, authentication,
    /// PTY and tunnels all live in-process with no system OpenSSH dependency.
    fn open_local_builtin(
        self: &Arc<Self>,
        id: Uuid,
        host: LocalHost,
        known_hosts: &Path,
        events: EventSink<Event>,
        cols: u16,
        rows: u16,
        command_blocks: bool,
    ) -> Result<()> {
        let stage = |message: &str| {
            let _ = events.send(Event::Status(message.into()));
        };
        let session = ssh::connect_session(&host, known_hosts, None, None, Some(&stage))?;
        stage("认证成功，正在打开远程 Shell");
        let mut remote = ssh::open_shell(&session, cols, rows, command_blocks)?;
        // Configure before the poll loop takes over: libssh2 only sends a
        // keep-alive when this thread asks for it, and the loop is the only
        // place that touches the session afterwards.
        ssh::configure_keepalive(&session);
        session.set_blocking(false);
        let tunnels = super::tunnel::spawn(&host, known_hosts, events.clone());
        let (commands, receiver) = std::sync::mpsc::channel::<SshCommand>();
        let closed = Arc::new(AtomicBool::new(false));
        self.entries
            .lock()
            .map_err(|_| anyhow!("终端状态锁不可用"))?
            .insert(
                id,
                SessionEntry {
                    host: Some(host),
                    transport: Session::Ssh(SshSession {
                        commands,
                        closed: Arc::clone(&closed),
                        _tunnels: tunnels,
                    }),
                },
            );
        let sessions = Arc::clone(self);
        std::thread::spawn(move || {
            // Non-blocking poll loop: libssh2 has no thread-safe blocking read,
            // so input, resize and output share one dedicated session thread.
            let mut buffer = [0_u8; 16384];
            let mut pending: VecDeque<u8> = VecDeque::new();
            // libssh2 reports how long it is willing to sleep after each
            // keep-alive call, so the loop only asks once that time is up.
            let mut keepalive_at = Instant::now() + ssh::KEEPALIVE_INTERVAL;
            // macOS has no per-socket cap on unacknowledged data, so the
            // session has to notice a send queue that stopped draining. On
            // Windows and Linux the kernel already reports this and the probe
            // is a constant `false`.
            let mut progress_at = Instant::now() + ssh::SEND_PROGRESS_PROBE;
            let result: Result<()> = loop {
                if closed.load(Ordering::Relaxed) {
                    break Ok(());
                }
                let mut moved = false;
                while let Ok(command) = receiver.try_recv() {
                    moved = true;
                    match command {
                        SshCommand::Input(data) => pending.extend(data),
                        SshCommand::Resize(cols, rows) => {
                            let _ = remote.request_pty_size(cols.into(), rows.into(), None, None);
                        }
                    }
                }
                if ssh::drain(&mut pending, &mut remote) {
                    // Reached when the transport refuses writes, which after a
                    // peer disappears is the same event as a read failure —
                    // report it as a disconnect, not as an input rejection.
                    break Err(anyhow!("SSH 连接已断开：主机长时间无响应，或网络已中断"));
                }
                match remote.read(&mut buffer) {
                    Ok(0) => break Ok(()),
                    Ok(count) => {
                        moved = true;
                        if events
                            .send(Event::Output(buffer[..count].to_vec()))
                            .is_err()
                        {
                            break Ok(());
                        }
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {}
                    Err(error) => break Err(anyhow!("{}", disconnect_reason(&error))),
                }
                // Keep-alives keep NAT/firewall state alive and are the only
                // traffic an idle shell generates. A failing send means the
                // socket is gone, which must not be reported as a clean exit.
                if Instant::now() >= keepalive_at {
                    match session.keepalive_send() {
                        Ok(seconds) => {
                            keepalive_at =
                                Instant::now() + Duration::from_secs(u64::from(seconds.max(1)));
                        }
                        Err(error) => {
                            break Err(anyhow!("{}（保活探测失败）", disconnect_reason(&error)));
                        }
                    }
                }
                if Instant::now() >= progress_at {
                    progress_at = Instant::now() + ssh::SEND_PROGRESS_PROBE;
                    if session.send_stalled() {
                        break Err(anyhow!("SSH 连接已断开：主机长时间无响应，或网络已中断"));
                    }
                }
                // Only idle sessions sleep. Sleeping after every chunk would
                // cap output at 16 KiB per poll, throttling busy shells.
                if !moved {
                    std::thread::sleep(ssh::POLL);
                }
            };
            if let Err(error) = result {
                let _ = events.send(Event::Error(error.to_string()));
            }
            session.set_blocking(true);
            let _ = remote.close();
            let _ = session.disconnect(None, "", None);
            drop(remote);
            if let Err(error) = sessions.close(id) {
                let _ = events.send(Event::Error(error.to_string()));
            }
            let _ = events.send(Event::Closed);
        });
        Ok(())
    }
    fn open_local_system(
        self: &Arc<Self>,
        id: Uuid,
        host: LocalHost,
        known_hosts: &Path,
        channel: EventSink<Event>,
        cols: u16,
        rows: u16,
    ) -> Result<()> {
        let (command, resources) = crate::infra::system_ssh::command(&host, known_hosts)?;
        self.spawn_process(
            id,
            command,
            channel,
            (cols, rows),
            Some(host),
            Some(resources),
        )
    }
    pub fn open_system(
        self: &Arc<Self>,
        id: Uuid,
        channel: EventSink<Event>,
        cols: u16,
        rows: u16,
        command_blocks: bool,
    ) -> Result<()> {
        let (executable, _) = system_shell();
        let mut command = CommandBuilder::new(&executable);
        if cfg!(windows) {
            command.args(["/Q", "/K", "chcp 65001>nul"]);
        } else if command_blocks {
            command.env("SHELL", executable);
            command.args(["-c", ssh::shell_script(true).as_str()]);
        } else {
            command.arg("-l");
        }
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        if let Some(directory) =
            std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        {
            command.cwd(directory);
        }
        self.spawn_process(id, command, channel, (cols, rows), None, None)
    }

    fn spawn_process(
        self: &Arc<Self>,
        id: Uuid,
        command: CommandBuilder,
        channel: EventSink<Event>,
        dimensions: (u16, u16),
        host: Option<LocalHost>,
        resources: Option<crate::infra::system_ssh::Resources>,
    ) -> Result<()> {
        let pair = portable_pty::native_pty_system().openpty(size(dimensions.0, dimensions.1))?;
        let mut reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| anyhow!("终端状态锁不可用"))?;
        let child = pair
            .slave
            .spawn_command(command)
            .context("无法启动终端进程，请检查系统 Shell 或 OpenSSH")?;
        drop(pair.slave);
        let child = Arc::new(Mutex::new(child));
        let local = LocalSession {
            master: pair.master,
            writer,
            child: Arc::clone(&child),
            _ssh: resources,
        };
        let is_system_shell = host.is_none();
        entries.insert(
            id,
            SessionEntry {
                host,
                transport: Session::Local(local),
            },
        );
        drop(entries);
        // ConPTY output can wait for the pseudoconsole to close after its child exits.
        // Release its master independently of the reader and outside the registry lock.
        let lifecycle = Arc::clone(self);
        let process = Arc::clone(&child);
        std::thread::spawn(move || {
            loop {
                let exited = match process.lock() {
                    Ok(mut child) => match child.try_wait() {
                        Ok(status) => status.is_some(),
                        Err(_) => true,
                    },
                    Err(_) => true,
                };
                if exited {
                    let _ = lifecycle.close(id);
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        });
        let sessions = Arc::clone(self);
        std::thread::spawn(move || {
            if is_system_shell {
                let _ = channel.send(Event::Status("local shell connected".into()));
            }
            let mut output_activity = super::output::OutputActivity::default();
            let mut accepting_output = true;
            let mut buffer = [0_u8; 16384];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => {
                        output_activity.observe(&buffer[..count]);
                        if accepting_output
                            && channel
                                .send(Event::Output(buffer[..count].to_vec()))
                                .is_err()
                        {
                            accepting_output = false;
                            let cleanup = Arc::clone(&sessions);
                            std::thread::spawn(move || {
                                let _ = cleanup.close(id);
                            });
                        }
                    }
                    Err(error) => {
                        let _ = channel.send(Event::Error(format!("SSH 输出中断：{error}")));
                        break;
                    }
                }
            }
            if let Err(error) = sessions.close(id) {
                let _ = channel.send(Event::Error(error.to_string()));
                return;
            }
            let waited = child
                .lock()
                .map_err(|_| anyhow!("终端进程锁不可用"))
                .and_then(|mut process| process.wait().map_err(Into::into));
            match waited {
                Err(error) => {
                    let label = if is_system_shell {
                        "本机 Shell"
                    } else {
                        "SSH"
                    };
                    let _ = channel.send(Event::Error(format!("{label} 进程退出异常：{error}")));
                }
                // OpenSSH's own failure code. The shell may already have
                // printed a banner or a warning, so this is not an "invalid
                // install" case; it still has to look like an unexpected
                // disconnect instead of a normal logout so the UI offers a
                // reconnect on the original tab. Checked before the silent
                // startup failure below, which would misreport a dropped
                // connection as a broken OpenSSH install.
                Ok(status) if !is_system_shell && status.exit_code() == 255 => {
                    let _ = channel.send(Event::Error(
                        "SSH 连接意外断开（OpenSSH 退出码 255：网络中断或服务端关闭连接）".into(),
                    ));
                }
                // A nonzero exit without visible text means the process
                // never came up (e.g. a broken OpenSSH install), which must be
                // reported instead of leaving the terminal stuck on connecting.
                Ok(status) if !output_activity.visible() && status.exit_code() != 0 => {
                    let code = status.exit_code();
                    let message = if code == 0xC000_0135 {
                        "系统 SSH 客户端组件不完整（STATUS_DLL_NOT_FOUND），请在系统设置的「可选功能」中重装 OpenSSH 客户端，或在设置的「本地主机」中把 SSH 引擎切回内置".to_string()
                    } else if is_system_shell {
                        format!("本机 Shell 启动失败（退出码 {code:#x}）")
                    } else {
                        format!(
                            "SSH 客户端启动失败（退出码 {code:#x}），请检查系统 OpenSSH 组件，或在设置的「本地主机」中把 SSH 引擎切回内置"
                        )
                    };
                    let _ = channel.send(Event::Error(message));
                }
                Ok(_) => {}
            }
            let _ = channel.send(Event::Closed);
        });
        Ok(())
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(2, 500),
        rows: rows.clamp(2, 300),
        pixel_width: 0,
        pixel_height: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn shell_events(
        sessions: &Arc<Sessions>,
        id: Uuid,
    ) -> (
        EventSink<Event>,
        std::sync::mpsc::Receiver<Value>,
        Arc<AtomicBool>,
    ) {
        let (sender, receiver) = std::sync::mpsc::channel();
        let sessions = Arc::clone(sessions);
        let ready = Arc::new(AtomicBool::new(!cfg!(windows)));
        let responded = Arc::clone(&ready);
        let cursor_query = Mutex::new(Vec::new());
        let events = EventSink::new(move |body| {
            if cfg!(windows)
                && let Event::Output(bytes) = &body
            {
                let reply = {
                    let mut tail = cursor_query.lock().unwrap();
                    tail.extend_from_slice(bytes);
                    let found = tail.windows(4).any(|value| value == b"\x1b[6n");
                    let retained = tail.len().saturating_sub(3);
                    tail.drain(..retained);
                    found
                };
                if reply {
                    // portable-pty enables INHERIT_CURSOR; tests stand in for xterm.
                    sessions.send(
                        id,
                        Input::Input {
                            data: "\x1b[1;1R".into(),
                        },
                    )?;
                    responded.store(true, Ordering::SeqCst);
                }
            }
            let _ = sender.send(serde_json::to_value(body)?);
            Ok(())
        });
        (events, receiver, ready)
    }

    #[derive(Debug, Clone)]
    struct ExitRaceChild {
        polls: usize,
        exited_at: usize,
        kill_fails: bool,
        kills: Arc<std::sync::atomic::AtomicUsize>,
    }
    impl portable_pty::ChildKiller for ExitRaceChild {
        fn kill(&mut self) -> std::io::Result<()> {
            self.kills.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if self.kill_fails {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "TerminateProcess failed",
                ))
            } else {
                self.exited_at = self.polls + 1;
                Ok(())
            }
        }
        fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
            Box::new(self.clone())
        }
    }
    impl portable_pty::Child for ExitRaceChild {
        fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
            self.polls += 1;
            Ok((self.polls >= self.exited_at).then(|| portable_pty::ExitStatus::with_exit_code(0)))
        }
        fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
            Ok(portable_pty::ExitStatus::with_exit_code(0))
        }
        fn process_id(&self) -> Option<u32> {
            None
        }
        #[cfg(windows)]
        fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
            None
        }
    }

    #[test]
    fn closing_exited_and_racing_processes_is_idempotent_but_real_kill_failures_propagate() {
        for (exited_at, kill_fails, expected_kills, succeeds) in [
            (1, true, 0, true),
            (2, true, 1, true),
            (usize::MAX, true, 1, false),
            (usize::MAX, false, 1, true),
        ] {
            let kills = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let mut child = ExitRaceChild {
                polls: 0,
                exited_at,
                kill_fails,
                kills: Arc::clone(&kills),
            };
            assert_eq!(terminate_child(&mut child).is_ok(), succeeds);
            assert_eq!(
                kills.load(std::sync::atomic::Ordering::SeqCst),
                expected_kills
            );
        }
    }

    #[test]
    fn naturally_exited_local_shell_closes_without_ssh_error() -> Result<()> {
        let sessions = Arc::new(Sessions::default());
        let id = Uuid::new_v4();
        let (events, receiver, _) = shell_events(&sessions, id);
        let mut command = CommandBuilder::new(if cfg!(windows) { "cmd.exe" } else { "/bin/sh" });
        command.args(if cfg!(windows) {
            vec!["/C", "echo exited"]
        } else {
            vec!["-c", "printf 'exited\\n'"]
        });
        sessions.spawn_process(id, command, events, (80, 24), None, None)?;
        loop {
            let event = receiver.recv_timeout(Duration::from_secs(8))?;
            assert_ne!(event["type"], "error", "{event}");
            if event["type"] == "closed" {
                break;
            }
        }
        sessions.close(id)?;
        sessions.close(id)?;
        Ok(())
    }

    #[test]
    fn silent_nonzero_exit_surfaces_an_error_instead_of_hanging() -> Result<()> {
        let sessions = Arc::new(Sessions::default());
        let id = Uuid::new_v4();
        let (events, receiver, _) = shell_events(&sessions, id);
        let mut command = CommandBuilder::new(if cfg!(windows) { "cmd.exe" } else { "/bin/sh" });
        command.args(if cfg!(windows) {
            vec!["/C", "exit 7"]
        } else {
            vec!["-c", "exit 7"]
        });
        let host = serde_json::from_value(serde_json::json!({
            "name":"test", "address":"localhost", "port":22, "username":"dev",
            "group":"", "identityFile":"", "note":""
        }))?;
        sessions.spawn_process(id, command, events, (80, 24), Some(host), None)?;
        let mut saw_error = false;
        let mut output = Vec::new();
        loop {
            let event = receiver.recv_timeout(Duration::from_secs(8))?;
            match event["type"].as_str() {
                Some("error") => saw_error = true,
                Some("output") => {
                    output.extend(serde_json::from_value::<Vec<u8>>(event["data"].clone())?)
                }
                Some("closed") => break,
                _ => {}
            }
        }
        assert!(
            saw_error,
            "silent nonzero exit must report an error; PTY output: {:?}",
            String::from_utf8_lossy(&output)
        );
        sessions.close(id)?;
        Ok(())
    }

    #[test]
    fn real_system_shell_has_interactive_io() -> Result<()> {
        let sessions = Arc::new(Sessions::default());
        let id = Uuid::new_v4();
        let (events, receiver, ready) = shell_events(&sessions, id);
        sessions.open_system(id, events, 80, 24, false)?;
        let result = (|| -> Result<()> {
            let deadline = Instant::now() + Duration::from_secs(5);
            while !ready.load(Ordering::SeqCst) {
                ensure!(
                    Instant::now() < deadline,
                    "ConPTY cursor handshake timed out"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
            let command = if cfg!(windows) {
                "echo PIXIU_SHELL_SYSTEM^_SHELL_OK\r"
            } else {
                "printf '%s%s\\n' 'PIXIU_SHELL_' 'SYSTEM_SHELL_OK'\r"
            };
            sessions.send(
                id,
                Input::Input {
                    data: command.into(),
                },
            )?;
            let until = Instant::now() + Duration::from_secs(8);
            let mut output = String::new();
            while Instant::now() < until {
                let event = match receiver.recv_timeout(Duration::from_millis(500)) {
                    Ok(event) => event,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(error) => return Err(error.into()),
                };
                if event["type"] == "output" {
                    let bytes: Vec<u8> = serde_json::from_value(event["data"].to_owned())?;
                    output.push_str(&String::from_utf8_lossy(&bytes));
                    if output.contains("PIXIU_SHELL_SYSTEM_SHELL_OK") {
                        return Ok(());
                    }
                }
            }
            Err(anyhow!("shell output was not received"))
        })();
        sessions.close(id)?;
        result
    }
    #[test]
    #[ignore = "requires tests/ssh_fixture.py and PIXIU_SHELL_SSH_FIXTURE"]
    fn real_ssh_pty_input_resize_and_local_forward() -> Result<()> {
        use std::net::{TcpListener, TcpStream};
        let fixture: Value =
            serde_json::from_slice(&std::fs::read(std::env::var("PIXIU_SHELL_SSH_FIXTURE")?)?)?;
        let echo = TcpListener::bind("127.0.0.1:0")?;
        echo.set_nonblocking(true)?;
        let destination = echo.local_addr()?.port();
        let reserve = TcpListener::bind("127.0.0.1:0")?;
        let forwarded = reserve.local_addr()?.port();
        drop(reserve);
        let echo_worker = std::thread::spawn(move || -> Result<()> {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while std::time::Instant::now() < deadline {
                if let Ok((mut stream, _)) = echo.accept() {
                    stream.set_nonblocking(false)?;
                    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
                    let mut bytes = [0; 5];
                    stream.read_exact(&mut bytes)?;
                    stream.write_all(&bytes)?;
                    return Ok(());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(anyhow!("forwarding destination was not reached"))
        });
        let host = LocalHost {
            id: Some(Uuid::new_v4()),
            name: "fixture".into(),
            address: "127.0.0.1".into(),
            port: fixture["port"].as_u64().context("port")? as u16,
            username: "fixture".into(),
            group: String::new(),
            identity_id: None,
            identity_file: fixture["identity"].as_str().context("identity")?.into(),
            note: String::new(),
            tags: vec![],
            tunnels: vec![crate::features::hosts::Tunnel {
                kind: "local".into(),
                listen_port: forwarded,
                target_host: "127.0.0.1".into(),
                target_port: destination,
            }],
            has_password: false,
            proxy: None,
            jump_hosts: vec![],
            jump_chain: vec![],
        };
        let sessions = Arc::new(Sessions::default());
        let id = Uuid::new_v4();
        let (sender, receiver) = std::sync::mpsc::channel();
        let channel = EventSink::new(move |body| {
            let _ = sender.send(serde_json::to_value(body)?);
            Ok(())
        });
        sessions.open_local(
            id,
            host,
            Path::new(fixture["knownHosts"].as_str().context("knownHosts")?),
            false,
            false,
            channel,
            100,
            30,
        )?;
        let result = (|| -> Result<()> {
            let mut output = String::new();
            while !output.contains("fixture ready") {
                let event = receiver.recv_timeout(Duration::from_secs(10))?;
                if event["type"] == "output" {
                    let bytes: Vec<u8> = serde_json::from_value(event["data"].to_owned())?;
                    output.push_str(&String::from_utf8_lossy(&bytes));
                }
                ensure!(
                    event["type"] != "closed",
                    "SSH exited before shell was ready: {output}"
                );
            }
            let pty: Value = serde_json::from_slice(&std::fs::read(
                Path::new(fixture["directory"].as_str().context("directory")?).join("pty.json"),
            )?)?;
            assert_eq!(pty["term"], "xterm-256color");

            sessions.send(
                id,
                Input::Resize {
                    cols: 120,
                    rows: 40,
                },
            )?;
            sessions.send(
                id,
                Input::Input {
                    data: "pixiu-shell-input-test\r".into(),
                },
            )?;
            let mut tunnel = TcpStream::connect(("127.0.0.1", forwarded))?;
            tunnel.set_read_timeout(Some(Duration::from_secs(5)))?;
            tunnel.write_all(b"hello")?;
            let mut echoed = [0; 5];
            tunnel
                .read_exact(&mut echoed)
                .context("forwarded echo response")?;
            assert_eq!(&echoed, b"hello");
            echo_worker
                .join()
                .map_err(|_| anyhow!("echo worker panicked"))??;
            Ok(())
        })();
        sessions.close(id)?;
        result
    }
}
