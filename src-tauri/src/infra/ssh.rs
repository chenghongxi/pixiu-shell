use crate::features::hosts::LocalHost;
use crate::infra::hostkey;
use anyhow::{Context, Result, bail, ensure};
use ssh2::{MethodType, Session};
use std::collections::VecDeque;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
// Only the macOS send-queue guard (and its tests) needs a clock: Windows and
// Linux sessions get the equivalent bound from the kernel.
#[cfg(any(target_vendor = "apple", test))]
use std::time::Instant;

mod relay;
pub(crate) use relay::Relay;

pub(crate) struct Connection {
    session: Session,
    _bridge: Option<relay::Bridge>,
    /// Watches whether our writes still reach the peer. Only macOS needs it;
    /// see `SendQueueGuard`.
    guard: SendQueueGuard,
}

impl Connection {
    /// True when our own writes have stopped being acknowledged for long
    /// enough that the peer must be considered gone. Always false where the
    /// kernel already enforces that bound itself.
    pub(crate) fn send_stalled(&self) -> bool {
        self.guard.stalled()
    }
}

impl std::ops::Deref for Connection {
    type Target = Session;

    fn deref(&self) -> &Self::Target {
        &self.session
    }
}

/// Advertised to remote shells; matches the TERM the previous OpenSSH
/// invocation set, so prompt detection and colors keep working unchanged.
pub(crate) const TERM: &str = "xterm-256color";

/// Algorithm preferences, fastest first. libssh2 silently skips anything the
/// crypto backend or the server does not offer, so this never narrows what a
/// connection can negotiate — it only reorders it: curve25519 replaces slow
/// modular exponentiation during the handshake, chacha20 is much faster than
/// AES on CPUs without AES-NI, and ed25519 host keys avoid RSA signing cost.
const PREFERRED_KEX: &str = "curve25519-sha256,curve25519-sha256@libssh.org,diffie-hellman-group16-sha512,diffie-hellman-group-exchange-sha256,diffie-hellman-group14-sha256";
const PREFERRED_HOST_KEY: &str =
    "ssh-ed25519,ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,rsa-sha2-512,rsa-sha2-256,ssh-rsa";
const PREFERRED_CIPHER: &str = "chacha20-poly1305@openssh.com,aes128-gcm@openssh.com,aes256-gcm@openssh.com,aes128-ctr,aes256-ctr,aes192-ctr";
const PREFERRED_MAC: &str = "hmac-sha2-256-etm@openssh.com,hmac-sha2-512-etm@openssh.com,hmac-sha2-256,hmac-sha2-512,hmac-sha1";

fn prefer(session: &Session, method: MethodType, algorithms: &str) {
    if let Err(error) = session.method_pref(method, algorithms) {
        eprintln!("[pixiu-shell] 无法设置 SSH 算法偏好：{error}");
    }
}

/// Sleep between non-blocking polls. libssh2 has no thread-safe blocking
/// read, so every session drives its channels from its own poll loop.
pub(crate) const POLL: Duration = Duration::from_millis(5);

/// Idle keep-alive interval for the builtin transport. Matches
/// `ServerAliveInterval 30` in the generated OpenSSH config, so switching
/// engines does not change how often an idle session touches the wire.
///
/// Keep-alives go out as `keepalive@libssh2.org` global requests with a reply
/// request, so both directions get traffic and NAT/firewall idle timers stay
/// open. libssh2 does not expose the reply itself: a dead peer is detected
/// when the periodic send can no longer reach the socket, which is where the
/// OS reports the failure (the same place OpenSSH gives up after
/// `ServerAliveCountMax 3`).
///
/// That only works while the socket still refuses writes, so this interval is
/// not the detection window. A powered-off host black-holes packets instead:
/// the write is buffered and the OS retransmits for over a minute before it
/// gives up, which is what `configure_socket_liveness` bounds — on Windows
/// that lands at roughly 4–5 s, well ahead of this interval.
pub(crate) const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(30);

pub(crate) fn configure_keepalive(session: &Session) {
    session.set_keepalive(true, KEEPALIVE_INTERVAL.as_secs() as u32);
}

/// Bounds how long a vanished peer (powered-off VM, dropped Wi-Fi, killed NAT
/// entry) can keep a session looking alive.
///
/// libssh2 cannot answer this question: `libssh2_keepalive_send` writes a
/// `keepalive@libssh2.org` global request and then only remembers *when* it
/// was sent (`keepalive.c` never looks at the reply), so the reply itself is
/// invisible to us. What is visible is the socket: a peer that is gone never
/// acknowledges anything, and the two knobs below turn that silence into an
/// error the poll loop can report.
///
/// * `TCP_KEEP*` make the kernel probe a quiet connection and then fail it —
///   this covers an idle shell that nobody is typing into.
/// * `TCP_MAXRTMS` caps how long an unacknowledged segment is retransmitted
///   before the connection is torn down — this covers the "I pressed Enter
///   and nothing happened" case, where the bytes sit in the send buffer and
///   Windows would otherwise retransmit for a minute or more.
///
/// Windows only as far as the options go; the unix branch below does the same
/// thing with `TCP_USER_TIMEOUT`, and the reasoning is shared.
#[cfg(windows)]
fn configure_socket_liveness(socket: &std::net::TcpStream) {
    use std::os::windows::io::AsRawSocket;

    // Idle window before the first probe, then one probe per interval, and
    // the socket is declared dead after `KEEP_COUNT` unanswered probes:
    // 3 s + 2 x 1 s ≈ 5 s. These are the values the kernel actually honours,
    // so they are short on purpose — an operator staring at a shell counts
    // seconds, and a probe costs one 1-byte segment.
    const KEEP_IDLE: u32 = 3;
    const KEEP_INTERVAL: u32 = 1;
    const KEEP_COUNT: u32 = 2;

    // Longest a segment may stay unacknowledged before the connection is
    // reset. 4 s is several retransmissions on a LAN (sub-millisecond RTT)
    // and still survives ordinary jitter on a WAN or VPN hop, while keeping
    // the worst case for keystrokes well under the "is this thing frozen?"
    // threshold.
    const MAX_RT_MS: u32 = 4_000;

    const SOL_SOCKET: i32 = 0xffff;
    const SO_KEEPALIVE: i32 = 0x0008;
    const IPPROTO_TCP: i32 = 6;
    // Values from ws2ipdef.h. Note TCP_KEEPCNT is 16 on Windows; Linux uses
    // a different number for the same name, so do not copy from there.
    const TCP_MAXRT: i32 = 5;
    const TCP_MAXRTMS: i32 = 14;
    const TCP_KEEPCNT: i32 = 16;
    const TCP_KEEPIDLE: i32 = 3;
    const TCP_KEEPINTVL: i32 = 17;

    // ws2_32 is linked by std on Windows; declaring it here avoids pulling in
    // a winsock binding crate for five calls.
    #[link(name = "ws2_32")]
    unsafe extern "system" {
        fn setsockopt(socket: usize, level: i32, name: i32, value: *const u8, size: i32) -> i32;
    }

    let raw = socket.as_raw_socket() as usize;
    // Every option here is best-effort: an unsupported one (TCP_KEEP* needs
    // Windows 10 1703/1709, TCP_MAXRTMS needs 1709) leaves the previous
    // default in place, and the connect path must never fail over a missing
    // tuning knob.
    let set = |level: i32, name: i32, value: u32| -> bool {
        (unsafe {
            setsockopt(
                raw,
                level,
                name,
                &value as *const u32 as *const u8,
                std::mem::size_of::<u32>() as i32,
            )
        }) == 0
    };

    set(SOL_SOCKET, SO_KEEPALIVE, 1);
    set(IPPROTO_TCP, TCP_KEEPIDLE, KEEP_IDLE);
    set(IPPROTO_TCP, TCP_KEEPINTVL, KEEP_INTERVAL);
    set(IPPROTO_TCP, TCP_KEEPCNT, KEEP_COUNT);
    if !set(IPPROTO_TCP, TCP_MAXRTMS, MAX_RT_MS) {
        // Older than 1709: fall back to the whole-second knob, rounding up so
        // the bound is never tighter than intended.
        set(IPPROTO_TCP, TCP_MAXRT, MAX_RT_MS.div_ceil(1000));
    }
}

/// Same tuning for the unix build, so switching between Windows, macOS and
/// Linux does not change how fast a dead host is reported.
///
/// `TCP_USER_TIMEOUT` is the direct counterpart of `TCP_MAXRTMS`: it caps how
/// long unacknowledged data may be retransmitted before the kernel closes the
/// connection. macOS has no equivalent (its retransmission limits are not
/// settable per socket), so there the keep-alive timer is the only witness of
/// a vanished peer — the "I pressed Enter and nothing happened" case falls back
/// to BSD's own retransmission budget.
///
/// Option names come from libc rather than from memory: macOS spells the idle
/// knob `TCP_KEEPALIVE` where Linux says `TCP_KEEPIDLE`, and both differ in
/// numeric value, which is exactly the kind of guess that silently turns into
/// a no-op.
#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
fn configure_socket_liveness(socket: &std::net::TcpStream) {
    use std::os::unix::io::AsRawFd;

    // Same numbers as the Windows branch: ~5 s for an idle shell, and the
    // retransmission cap covering keystrokes typed into a dead session.
    const KEEP_IDLE: u32 = 3;
    const KEEP_INTERVAL: u32 = 1;
    const KEEP_COUNT: u32 = 2;
    #[cfg(not(target_vendor = "apple"))]
    const MAX_RT_MS: u32 = 4_000;

    #[cfg(target_vendor = "apple")]
    const KEEP_IDLE_OPT: libc::c_int = libc::TCP_KEEPALIVE;
    #[cfg(not(target_vendor = "apple"))]
    const KEEP_IDLE_OPT: libc::c_int = libc::TCP_KEEPIDLE;

    let fd = socket.as_raw_fd();
    let set = |name: libc::c_int, value: u32| -> bool {
        (unsafe {
            libc::setsockopt(
                fd,
                libc::IPPROTO_TCP,
                name,
                &value as *const u32 as *const libc::c_void,
                std::mem::size_of::<u32>() as libc::socklen_t,
            )
        }) == 0
    };

    let keepalive: libc::c_int = 1;
    unsafe {
        libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_KEEPALIVE,
            &keepalive as *const libc::c_int as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        );
    }
    set(KEEP_IDLE_OPT, KEEP_IDLE);
    set(libc::TCP_KEEPINTVL, KEEP_INTERVAL);
    set(libc::TCP_KEEPCNT, KEEP_COUNT);
    #[cfg(not(target_vendor = "apple"))]
    set(libc::TCP_USER_TIMEOUT, MAX_RT_MS);
}

#[cfg(not(any(
    windows,
    target_os = "linux",
    target_os = "android",
    target_vendor = "apple"
)))]
fn configure_socket_liveness(_socket: &std::net::TcpStream) {}

/// How often the terminal poll loop asks whether its writes are still being
/// acknowledged. One `getsockopt` per tick, so this is a timer, not a cost.
pub(crate) const SEND_PROGRESS_PROBE: Duration = Duration::from_millis(250);

/// Notices that a sampled quantity has stopped moving in the right direction.
///
/// The low-water-mark rule is here, apart from the socket, so it can be tested
/// on any platform: `observe` takes the sample *and* the clock, so the tests
/// drive it with synthetic instants instead of sleeping. Used by the macOS
/// guard below; compiled elsewhere only for those tests.
///
/// Rule: a sample below the previous minimum (or any empty sample) counts as
/// progress and restarts the clock; anything else means the oldest queued byte
/// still has not been dealt with, however much new data piled up behind it.
#[cfg(any(target_vendor = "apple", test))]
#[derive(Clone, Copy)]
struct ProgressWatch {
    /// Smallest sample seen since the value last returned to zero.
    floor: i64,
    /// When that floor was last lowered.
    floor_at: Instant,
    /// Silence longer than this means the peer is gone.
    limit: Duration,
}

#[cfg(any(target_vendor = "apple", test))]
impl ProgressWatch {
    fn new(limit: Duration, now: Instant) -> Self {
        Self {
            floor: i64::MAX,
            floor_at: now,
            limit,
        }
    }

    fn observe(&mut self, depth: i64, now: Instant) -> bool {
        if depth <= 0 {
            // Everything acknowledged: nothing is in flight, so there is
            // nothing that could be stuck. The keep-alive covers this state.
            self.floor = i64::MAX;
            self.floor_at = now;
            return false;
        }
        if depth < self.floor {
            self.floor = depth;
            self.floor_at = now;
            return false;
        }
        now.saturating_duration_since(self.floor_at) >= self.limit
    }
}

/// Userspace stand-in for `TCP_USER_TIMEOUT` on platforms whose kernel has no
/// per-socket cap on unacknowledged data.
///
/// macOS is the only one that needs it: XNU accepts the keep-alive knobs but
/// nothing equivalent to `TCP_MAXRTMS`/`TCP_USER_TIMEOUT`, so after a host is
/// powered off keystrokes sit in the send buffer while BSD retransmits on its
/// own schedule — slow, and not settable per socket. Windows and Linux get the
/// bound from the kernel, which is more accurate than any sampling loop, so
/// there the guard is a no-op.
///
/// The signal is `SO_NWRITE`: bytes in the send queue the peer has not
/// acknowledged yet. A live peer drains it, a vanished peer leaves it frozen.
/// Any new low-water mark counts as progress, so a slow but working link (a big
/// paste over a thin pipe) never trips it — only a queue that stops draining.
#[cfg(target_vendor = "apple")]
pub(crate) struct SendQueueGuard {
    /// Duplicate of the transport socket. Probing must never be able to fail
    /// the connect path, so a failed `try_clone` leaves `None` and disables the
    /// guard rather than returning an error.
    socket: Option<std::net::TcpStream>,
    /// `Cell` because the probe runs while the caller only holds `&self`: the
    /// channel it reads from borrows the session immutably for its whole life,
    /// so a `&mut` accessor is impossible there.
    watch: std::cell::Cell<ProgressWatch>,
}

#[cfg(target_vendor = "apple")]
impl SendQueueGuard {
    pub(crate) fn attach(socket: &std::net::TcpStream) -> Self {
        Self {
            socket: socket.try_clone().ok(),
            watch: std::cell::Cell::new(ProgressWatch::new(
                // Same budget as `TCP_MAXRTMS`/`TCP_USER_TIMEOUT`, so all
                // three platforms agree on how long silence looks alive.
                Duration::from_millis(4_000),
                Instant::now(),
            )),
        }
    }

    /// Bytes still queued in the socket, or `None` when the probe is
    /// unavailable (guard disabled, or the option was refused).
    fn depth(&self) -> Option<i64> {
        use std::os::unix::io::AsRawFd;

        let socket = self.socket.as_ref()?;
        let mut depth: libc::c_int = 0;
        let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
        let status = unsafe {
            libc::getsockopt(
                socket.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_NWRITE,
                &mut depth as *mut libc::c_int as *mut libc::c_void,
                &mut len,
            )
        };
        (status == 0).then_some(i64::from(depth))
    }

    /// True once unacknowledged data has stopped draining for 4 s.
    ///
    /// Known blind spot: a peer that is alive but has closed its receive window
    /// freezes the queue too, and this cannot tell the two apart. For a
    /// terminal that state is unusable anyway, and reconnecting is the fix.
    pub(crate) fn stalled(&self) -> bool {
        let Some(depth) = self.depth() else {
            return false;
        };
        let mut watch = self.watch.get();
        let stalled = watch.observe(depth, Instant::now());
        self.watch.set(watch);
        stalled
    }
}

/// Everywhere else the kernel already refuses to keep a black-holed connection
/// open, so this exists only to keep the call sites free of `cfg` noise.
#[cfg(not(target_vendor = "apple"))]
pub(crate) struct SendQueueGuard;

#[cfg(not(target_vendor = "apple"))]
impl SendQueueGuard {
    pub(crate) fn attach(_socket: &std::net::TcpStream) -> Self {
        Self
    }

    pub(crate) fn stalled(&self) -> bool {
        false
    }
}

/// Writes as much of `queue` as `sink` accepts right now. Returns true when
/// the sink failed and the caller must give up on it.
pub(crate) fn drain(queue: &mut VecDeque<u8>, sink: &mut dyn Write) -> bool {
    while !queue.is_empty() {
        let (front, back) = queue.as_slices();
        let chunk = if front.is_empty() { back } else { front };
        match sink.write(chunk) {
            Ok(0) => return false,
            Ok(count) => {
                queue.drain(..count);
            }
            Err(error) if error.kind() == ErrorKind::WouldBlock => return false,
            Err(_) => return true,
        }
    }
    false
}

/// Reports connection progress. The terminal turns these into visible stages,
/// so a slow host shows where it is instead of a blank screen.
fn report(stage: Option<&dyn Fn(&str)>, message: &str) {
    if let Some(stage) = stage {
        stage(message);
    }
}

/// libssh2's from-file API uses C `fopen`, which on Windows cannot open
/// Unicode paths such as `D:\奈哥虚拟机密钥\id_rsa`. Read the PEM with Rust
/// and copy it to an ASCII temp file before handing it to libssh2.
fn authenticate_with_key(
    session: &Session,
    host: &LocalHost,
    passphrase: Option<&str>,
) -> Result<()> {
    let path = Path::new(&host.identity_file);
    ensure!(path.is_file(), "指定的私钥文件不存在（请填写绝对路径）");
    let private = read_identity(path)?;
    if let Some(reason) = unsupported_identity(&private) {
        bail!("{reason}");
    }
    let public = sibling_public_key(path);
    // Stage through an ASCII temp path so libssh2's fopen can read Xshell
    // keys stored under Chinese folders.
    let staged = stage_identity(&private, public.as_deref())?;
    let mut result = session.userauth_pubkey_file(
        &host.username,
        staged.public.as_ref().map(|file| file.path()),
        staged.private.path(),
        passphrase,
    );
    if result.is_err() && staged.public.is_some() {
        result =
            session.userauth_pubkey_file(&host.username, None, staged.private.path(), passphrase);
    }
    result.map_err(|error| key_auth_error(&host.username, error))
}

fn read_identity(path: &Path) -> Result<String> {
    let mut bytes =
        std::fs::read(path).with_context(|| format!("无法读取私钥文件 {}", path.display()))?;
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        bytes.drain(..3);
    }
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        bail!("私钥是 UTF-16 编码，请在 Xshell 中重新导出为 OpenSSH 文本格式");
    }
    String::from_utf8(bytes).context("私钥文件不是 UTF-8 文本，Xshell 请导出为 OpenSSH 格式")
}

struct StagedIdentity {
    private: tempfile::NamedTempFile,
    public: Option<tempfile::NamedTempFile>,
}

fn fopen_temp_dir() -> PathBuf {
    let tmp = std::env::temp_dir();
    if tmp.to_string_lossy().chars().all(|c| c.is_ascii()) {
        tmp
    } else if cfg!(windows) && Path::new(r"C:\Windows\Temp").is_dir() {
        PathBuf::from(r"C:\Windows\Temp")
    } else {
        tmp
    }
}

fn stage_identity(private: &str, public: Option<&str>) -> Result<StagedIdentity> {
    let dir = fopen_temp_dir();
    let mut private_file = tempfile::Builder::new()
        .prefix("pixiu-id-")
        .suffix(".pem")
        .tempfile_in(&dir)
        .context("无法创建临时私钥文件")?;
    private_file.write_all(private.as_bytes())?;
    private_file.flush()?;
    let public_file = public
        .map(|public| -> Result<_> {
            let mut file = tempfile::Builder::new()
                .prefix("pixiu-id-")
                .suffix(".pub")
                .tempfile_in(&dir)
                .context("无法创建临时公钥文件")?;
            file.write_all(public.as_bytes())?;
            file.flush()?;
            Ok(file)
        })
        .transpose()?;
    Ok(StagedIdentity {
        private: private_file,
        public: public_file,
    })
}

fn sibling_public_key(private: &Path) -> Option<String> {
    let name = private.file_name()?.to_str()?;
    let text = std::fs::read_to_string(private.with_file_name(format!("{name}.pub"))).ok()?;
    let trimmed = text.trim();
    let kind = trimmed.split_whitespace().next().unwrap_or("");
    matches!(
        kind,
        "ssh-rsa"
            | "ssh-ed25519"
            | "ssh-dss"
            | "ecdsa-sha2-nistp256"
            | "ecdsa-sha2-nistp384"
            | "ecdsa-sha2-nistp521"
    )
    .then(|| trimmed.to_string())
}

fn unsupported_identity(pem: &str) -> Option<String> {
    if pem.contains("PuTTY-User-Key-File") {
        return Some(
            "这是 PuTTY/Xshell 的 ppk 私钥，pixiu-shell 需要 OpenSSH 格式。请在 Xshell「用户密钥管理器」中导出为 OpenSSH。"
                .into(),
        );
    }
    if pem.contains("BEGIN SSH2") {
        return Some("这是 SSH2 格式私钥，请在 Xshell 中导出为 OpenSSH 格式后再连接。".into());
    }
    if !pem.contains("BEGIN") || !pem.contains("PRIVATE KEY") {
        return Some(
            "无法识别私钥格式。Xshell 导出时请选择 OpenSSH，文件应以 -----BEGIN 开头。".into(),
        );
    }
    None
}

fn key_auth_error(username: &str, error: ssh2::Error) -> anyhow::Error {
    let detail = error.to_string();
    let lower = detail.to_ascii_lowercase();
    if lower.contains("passphrase") {
        anyhow::anyhow!("SSH 私钥认证失败：私钥口令不正确")
    } else if lower.contains("username/publickey") || lower.contains("authentication failed") {
        anyhow::anyhow!(
            "SSH 私钥认证失败：服务器拒绝了用户 {username} 的公钥，请确认用户名与 Xshell 中一致，且 authorized_keys 包含对应公钥"
        )
    } else if lower.contains("unable to extract") || lower.contains("unrecognized") {
        anyhow::anyhow!(
            "SSH 私钥认证失败：无法解析私钥，Xshell 请导出为 OpenSSH（PEM）格式。{detail}"
        )
    } else {
        anyhow::anyhow!("SSH 私钥认证失败：{detail}")
    }
}

/// Single entry point for every local SSH feature — terminal, SFTP and
/// monitoring probes must share the same proxy hops, host-key decisions and
/// credentials, otherwise they can disagree about which machine they reached.
pub(crate) fn connect_session(
    host: &LocalHost,
    known_hosts: &Path,
    supplied_password: Option<&str>,
    proxy_password: Option<&str>,
    stage: Option<&dyn Fn(&str)>,
) -> Result<Connection> {
    connect_session_with_timeouts(
        host,
        known_hosts,
        supplied_password,
        proxy_password,
        stage,
        crate::infra::proxy::ConnectionTimeouts::default(),
    )
}

pub(crate) fn connect_session_with_timeouts(
    host: &LocalHost,
    known_hosts: &Path,
    supplied_password: Option<&str>,
    proxy_password: Option<&str>,
    stage: Option<&dyn Fn(&str)>,
    timeouts: crate::infra::proxy::ConnectionTimeouts,
) -> Result<Connection> {
    connect_session_inner(
        host,
        known_hosts,
        supplied_password,
        proxy_password,
        stage,
        timeouts,
        true,
    )
}

pub(crate) fn connect_session_silent(host: &LocalHost, known_hosts: &Path) -> Result<Connection> {
    connect_session_silent_with_io(host, known_hosts, std::time::Duration::from_secs(5))
}

pub(crate) fn connect_session_silent_with_io(
    host: &LocalHost,
    known_hosts: &Path,
    io: std::time::Duration,
) -> Result<Connection> {
    let timeout = std::time::Duration::from_secs(5);
    connect_session_inner(
        host,
        known_hosts,
        None,
        None,
        None,
        crate::infra::proxy::ConnectionTimeouts {
            resolve: Some(timeout),
            connect: timeout,
            io,
        },
        false,
    )
}

fn connect_session_inner(
    host: &LocalHost,
    known_hosts: &Path,
    supplied_password: Option<&str>,
    proxy_password: Option<&str>,
    stage: Option<&dyn Fn(&str)>,
    timeouts: crate::infra::proxy::ConnectionTimeouts,
    allow_prompt: bool,
) -> Result<Connection> {
    ensure!(
        host.jump_hosts.is_empty() || !host.jump_chain.is_empty(),
        "SSH 跳板链尚未解析"
    );
    let mut previous = None;
    for hop in host.jump_chain.iter().chain(std::iter::once(host)) {
        let target = std::ptr::eq(hop, host);
        let result = connect_hop(
            hop,
            previous,
            known_hosts,
            if target { supplied_password } else { None },
            if target { proxy_password } else { None },
            stage,
            timeouts,
            allow_prompt,
        );
        previous = Some(result.map_err(|error| {
            anyhow::anyhow!(
                "SSH 连接失败：{} ({}:{})：{error:#}",
                hop.name,
                hop.address,
                hop.port
            )
        })?);
    }
    previous.context("SSH 连接目标为空")
}

fn connect_hop(
    host: &LocalHost,
    previous: Option<Connection>,
    known_hosts: &Path,
    supplied_password: Option<&str>,
    proxy_password: Option<&str>,
    stage: Option<&dyn Fn(&str)>,
    timeouts: crate::infra::proxy::ConnectionTimeouts,
    allow_prompt: bool,
) -> Result<Connection> {
    host.validate()?;
    report(stage, &format!("正在连接 {}:{}", host.address, host.port));
    let (socket, bridge) = if let Some(previous) = previous {
        ensure!(host.proxy.is_none(), "网络代理只能配置在第一跳");
        let (socket, bridge) = relay::Bridge::open(previous, &host.address, host.port)?;
        (socket, Some(bridge))
    } else {
        (
            crate::infra::proxy::connect_with_timeouts(
                &host.address,
                host.port,
                host.proxy.as_ref(),
                host.id,
                proxy_password,
                timeouts,
            )?,
            None,
        )
    };
    socket.set_read_timeout(Some(timeouts.io))?;
    socket.set_write_timeout(Some(timeouts.io))?;
    configure_socket_liveness(&socket);
    // Attached while the stream is still ours; `set_tcp_stream` below hands
    // ownership to libssh2 and the guard keeps only a duplicate handle.
    let guard = SendQueueGuard::attach(&socket);
    let mut session = Session::new()?;
    session.set_timeout(timeouts.io.as_millis().min(u32::MAX as u128) as u32);
    // Preferences must be set before the handshake starts negotiating.
    for (method, algorithms) in [
        (MethodType::Kex, PREFERRED_KEX),
        (MethodType::HostKey, PREFERRED_HOST_KEY),
        (MethodType::CryptCs, PREFERRED_CIPHER),
        (MethodType::CryptSc, PREFERRED_CIPHER),
        (MethodType::MacCs, PREFERRED_MAC),
        (MethodType::MacSc, PREFERRED_MAC),
    ] {
        prefer(&session, method, algorithms);
    }
    session.set_tcp_stream(socket);
    report(stage, "正在进行 SSH 握手");
    session.handshake().context("SSH 握手失败")?;
    let (key, raw_key_type) = session.host_key().context("服务器没有主机公钥")?;
    report(stage, "正在校验主机指纹");
    if allow_prompt {
        hostkey::verify(
            &session,
            known_hosts,
            &host.address,
            host.port,
            key,
            raw_key_type,
        )
    } else {
        hostkey::verify_without_prompt(&session, known_hosts, &host.address, host.port, key)
    }
    .context("无法核验主机指纹")?;
    let stored_password =
        if host.identity_file.is_empty() && host.has_password && supplied_password.is_none() {
            crate::infra::credentials::read(host.id.context("主机缺少 ID")?)?
        } else {
            None
        };
    let password = supplied_password.or_else(|| stored_password.as_deref().map(String::as_str));
    ensure!(
        !host.identity_file.is_empty() || !host.has_password || password.is_some(),
        "主机保存的密码不可用，请重新保存"
    );
    report(stage, "正在进行 SSH 认证");
    if !host.identity_file.is_empty() {
        let passphrase = host
            .identity_id
            .map(crate::infra::credentials::read_identity_passphrase)
            .transpose()?
            .flatten();
        authenticate_with_key(&session, host, passphrase.as_deref().map(String::as_str))?;
    } else if let Some(password) = password {
        session
            .userauth_password(&host.username, password)
            .context("SSH 密码认证失败")?;
    } else {
        session
            .userauth_agent(&host.username)
            .context("SSH 需要保存主机密码、配置私钥或解锁 SSH Agent，请在主机配置中设置")?;
    }
    ensure!(session.authenticated(), "SSH 认证失败");
    Ok(Connection {
        session,
        _bridge: bridge,
        guard,
    })
}

// Probe outside the PTY: no startup commands in the user's input or history.
fn supports_directory_reporting(session: &Session) -> Result<bool> {
    let mut channel = session.channel_session()?;
    channel.exec(r#"printf 'pixiu:%s\n' "${0##*/}""#)?;
    let mut output = String::new();
    channel.take(4096).read_to_string(&mut output)?;
    Ok(matches!(
        output.lines().last(),
        Some("pixiu:bash" | "pixiu:zsh")
    ))
}

pub(crate) fn shell_script(blocks: bool) -> String {
    format!(
        "_pixiu_blocks={}\n{}",
        u8::from(blocks),
        include_str!("ssh/directory.sh")
    )
}

pub(crate) fn open_shell(
    session: &Session,
    cols: u16,
    rows: u16,
    blocks: bool,
) -> Result<ssh2::Channel> {
    let report_directory = supports_directory_reporting(session).unwrap_or(false);
    let mut channel = session.channel_session().context("无法打开 SSH 通道")?;
    channel
        .request_pty(TERM, None, Some((cols.into(), rows.into(), 0, 0)))
        .context("服务器拒绝了 PTY 请求，请确认该账户允许交互式登录")?;
    if report_directory {
        channel
            .exec(&shell_script(blocks))
            .context("无法启动远程 Shell")?;
    } else {
        channel.shell().context("无法启动远程 Shell")?;
    }
    Ok(channel)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn rejects_ppk_and_ssh2_identities() {
        assert!(unsupported_identity("PuTTY-User-Key-File-2: ssh-rsa\n").is_some());
        assert!(unsupported_identity("---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\n").is_some());
        assert!(unsupported_identity("-----BEGIN RSA PRIVATE KEY-----\nMIIE\n").is_none());
        assert!(unsupported_identity("-----BEGIN OPENSSH PRIVATE KEY-----\n").is_none());
        assert!(unsupported_identity("not a key").is_some());
    }

    #[test]
    fn reads_identity_from_unicode_path() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("奈哥虚拟机密钥");
        std::fs::create_dir(&folder).unwrap();
        let path = folder.join("id_rsa_2048");
        std::fs::write(
            &path,
            "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----\n",
        )
        .unwrap();
        let pem = read_identity(&path).unwrap();
        assert!(pem.contains("BEGIN RSA PRIVATE KEY"));
        assert!(sibling_public_key(&path).is_none());
        std::fs::write(
            folder.join("id_rsa_2048.pub"),
            "ssh-rsa AAAAB3NzaC1yc2EAAAABIwAAAQEA comment\n",
        )
        .unwrap();
        assert!(sibling_public_key(&path).unwrap().starts_with("ssh-rsa "));
        let staged = stage_identity(&pem, sibling_public_key(&path).as_deref()).unwrap();
        let staged_path = staged.private.path().to_string_lossy();
        assert!(staged_path.chars().all(|c| c.is_ascii()), "{staged_path}");
    }

    #[test]
    fn progress_watch_keeps_a_draining_queue_alive() {
        let start = Instant::now();
        let mut watch = ProgressWatch::new(Duration::from_secs(4), start);
        // A big paste over a thin pipe: slow, but every sample is a new low,
        // so the clock keeps restarts and the session is never declared dead.
        for (step, depth) in [900_i64, 600, 300, 1].into_iter().enumerate() {
            let now = start + Duration::from_secs(step as u64 * 3);
            assert!(!watch.observe(depth, now), "depth {depth} at step {step}");
        }
    }

    #[test]
    fn progress_watch_trips_when_the_queue_freezes() {
        let start = Instant::now();
        let mut watch = ProgressWatch::new(Duration::from_secs(4), start);
        assert!(!watch.observe(120, start));
        // The same depth four seconds later: nothing was acknowledged.
        assert!(!watch.observe(120, start + Duration::from_millis(3_999)));
        assert!(watch.observe(120, start + Duration::from_secs(4)));
    }

    #[test]
    fn progress_watch_is_not_fooled_by_new_data() {
        let start = Instant::now();
        let mut watch = ProgressWatch::new(Duration::from_secs(4), start);
        assert!(!watch.observe(64, start));
        // More writes pile up behind bytes that are still unacknowledged; the
        // oldest one is what counts, so this is not progress.
        assert!(!watch.observe(4096, start + Duration::from_secs(3)));
        assert!(watch.observe(4096, start + Duration::from_secs(4)));
    }

    #[test]
    fn progress_watch_resets_after_the_queue_drains() {
        let start = Instant::now();
        let mut watch = ProgressWatch::new(Duration::from_secs(4), start);
        assert!(!watch.observe(500, start));
        // Everything acknowledged: idle, which the keep-alive owns.
        assert!(!watch.observe(0, start + Duration::from_secs(10)));
        // New traffic after the drain gets a fresh four seconds.
        assert!(!watch.observe(500, start + Duration::from_secs(11)));
        assert!(watch.observe(500, start + Duration::from_secs(15)));
    }
}
