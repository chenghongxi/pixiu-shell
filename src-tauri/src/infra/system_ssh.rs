use crate::features::hosts::LocalHost;
use anyhow::{Context, Result, ensure};
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use std::{io::Write, path::Path};
use uuid::Uuid;

pub(super) const CREDENTIALS_ENV: &str = "PIXIU_SHELL_SSH_CREDENTIALS";

#[derive(Serialize, Deserialize)]
pub(super) struct Credential {
    address: String,
    username: String,
    id: Option<Uuid>,
    identity_file: String,
    identity_id: Option<Uuid>,
}

pub(crate) struct Resources {
    _config: tempfile::TempPath,
    _askpass: Option<super::askpass_bridge::Bridge>,
}

fn quoted(value: &str) -> Result<String> {
    ensure!(!value.contains(['\0', '\n', '\r']), "SSH 配置包含非法字符");
    Ok(format!(
        "\"{}\"",
        value
            .replace('\\', "/")
            .replace('%', "%%")
            .replace('"', "\\\"")
    ))
}

pub(crate) fn command(host: &LocalHost, known_hosts: &Path) -> Result<(CommandBuilder, Resources)> {
    ensure!(
        host.jump_hosts.is_empty() || !host.jump_chain.is_empty(),
        "SSH 跳板链尚未解析"
    );
    let mut config = tempfile::Builder::new()
        .prefix("pixiu-ssh-")
        .suffix(".conf")
        .tempfile()?;
    let mut text = String::new();
    let mut credentials = Vec::new();
    let mut automatic_auth = true;
    let mut command = CommandBuilder::new("ssh");
    let hops: Vec<_> = host
        .jump_chain
        .iter()
        .chain(std::iter::once(host))
        .collect();
    for (index, hop) in hops.iter().enumerate() {
        hop.validate()?;
        text.push_str(&format!(
            "Host pixiu-hop-{index}\n  HostName {}\n  User {}\n  Port {}\n",
            hop.address, hop.username, hop.port
        ));
        if index > 0 {
            ensure!(hop.proxy.is_none(), "网络代理只能配置在第一跳");
            text.push_str(&format!("  ProxyJump pixiu-hop-{}\n", index - 1));
        }
        if !hop.identity_file.is_empty() {
            ensure!(
                Path::new(&hop.identity_file).is_file(),
                "指定的私钥文件不存在：{}",
                hop.name
            );
            text.push_str(&format!(
                "  IdentityFile {}\n  IdentitiesOnly yes\n",
                quoted(&hop.identity_file)?
            ));
            let saved_passphrase = hop
                .identity_id
                .map(super::credentials::identity_passphrase_configured)
                .transpose()?
                .unwrap_or(false);
            automatic_auth &= saved_passphrase
                || ssh_key::PrivateKey::read_openssh_file(Path::new(&hop.identity_file))
                    .is_ok_and(|key| !key.is_encrypted());
        } else if hop.has_password {
            ensure!(
                super::credentials::read(hop.id.context("主机缺少 ID")?)?.is_some(),
                "{} 保存的密码不可用，请重新保存",
                hop.name
            );
            text.push_str("  PreferredAuthentications password\n");
        } else {
            automatic_auth = false;
        }
        if let Some(proxy) = &hop.proxy {
            let executable = std::env::current_exe()?.to_string_lossy().into_owned();
            ensure!(
                !executable.contains(['\0', '\n', '\r']),
                "代理程序路径包含非法字符"
            );
            let executable = if cfg!(windows) {
                ensure!(
                    !executable.contains(['"', '%']),
                    "代理程序路径包含不支持的字符"
                );
                format!("\"{executable}\"")
            } else {
                shell_words::quote(&executable.replace('%', "%%")).into_owned()
            };
            text.push_str(&format!(
                "  ProxyCommand {executable} --pixiu-shell-proxy\n"
            ));
            command.env("PIXIU_SHELL_PROXY_CONFIG", serde_json::to_string(proxy)?);
            command.env(
                "PIXIU_SHELL_PROXY_ID",
                hop.id.context("主机缺少 ID")?.to_string(),
            );
            command.env("PIXIU_SHELL_PROXY_TARGET", &hop.address);
            command.env("PIXIU_SHELL_PROXY_PORT", hop.port.to_string());
        }
        credentials.push(Credential {
            address: hop.address.clone(),
            username: hop.username.clone(),
            id: if hop.has_password { hop.id } else { None },
            identity_file: hop.identity_file.clone(),
            identity_id: hop.identity_id,
        });
    }
    text.push_str(&format!(
        "Host *\n  StrictHostKeyChecking ask\n  UserKnownHostsFile {}\n  GlobalKnownHostsFile {}\n  ConnectTimeout 60\n  ServerAliveInterval 30\n  ServerAliveCountMax 3\n  ForwardAgent no\n  PermitLocalCommand no\n",
        quoted(&known_hosts.to_string_lossy())?,
        quoted(if cfg!(windows) { "NUL" } else { "/dev/null" })?
    ));
    config.write_all(text.as_bytes())?;
    config.flush()?;
    // Windows OpenSSH opens configs without sharing writable handles.
    let config = config.into_temp_path();
    command.arg("-F");
    command.arg(config.as_os_str());
    command.arg("-tt");
    for tunnel in &host.tunnels {
        let (flag, value) = tunnel.arguments()?;
        command.arg(flag);
        command.arg(value);
    }
    if !host.tunnels.is_empty() {
        command.args(["-o", "ExitOnForwardFailure=yes"]);
    }
    // Incomplete credentials must leave OpenSSH's interactive authentication available.
    let bridge = if automatic_auth {
        // Password prompts omit the port, so ambiguous credentials must be rejected.
        for (index, item) in credentials.iter().enumerate() {
            for other in &credentials[..index] {
                ensure!(
                    !item.address.eq_ignore_ascii_case(&other.address)
                        || item.username != other.username
                        || item.id == other.id,
                    "系统 SSH 无法区分同用户名、同地址的不同密码，请使用内置 SSH 引擎"
                );
            }
        }
        let bridge = super::askpass_bridge::start()?;
        command.args(["-o", "NumberOfPasswordPrompts=1"]);
        command.env("SSH_ASKPASS", std::env::current_exe()?);
        command.env("SSH_ASKPASS_REQUIRE", "force");
        command.env("PIXIU_SHELL_ASKPASS", "1");
        command.env("DISPLAY", "pixiu-shell:0");
        command.env(CREDENTIALS_ENV, serde_json::to_string(&credentials)?);
        command.env(super::askpass_bridge::ADDR_ENV, &bridge.address);
        command.env(super::askpass_bridge::TOKEN_ENV, &bridge.token);
        Some(bridge)
    } else {
        command.env("SSH_ASKPASS_REQUIRE", "never");
        None
    };
    command.env("TERM", super::ssh::TERM);
    command.arg("--");
    command.arg(format!("pixiu-hop-{}", hops.len() - 1));
    Ok((
        command,
        Resources {
            _config: config,
            _askpass: bridge,
        },
    ))
}

pub(super) fn secret(
    prompt: &str,
    credentials: &[Credential],
) -> Result<zeroize::Zeroizing<String>> {
    if let Some(path) = prompt
        .trim_end()
        .strip_prefix("Enter passphrase for key '")
        .and_then(|text| text.strip_suffix("':"))
    {
        return identity_secret(path, credentials);
    }
    let endpoint = prompt
        .trim_end()
        .strip_suffix("'s password:")
        .context("无法识别系统 SSH 认证目标，已拒绝提供凭据")?;
    let credential = password_credential(endpoint, credentials)?;
    super::credentials::read(credential.id.context("此主机未保存密码")?)?
        .context("此主机保存的密码不可用")
}

fn password_credential<'a>(
    endpoint: &str,
    credentials: &'a [Credential],
) -> Result<&'a Credential> {
    let (username, address) = endpoint
        .rsplit_once('@')
        .context("系统 SSH 请求了未知主机的密码")?;
    let address = address.trim_matches(['[', ']']);
    credentials
        .iter()
        .find(|item| username == item.username && address.eq_ignore_ascii_case(&item.address))
        .context("系统 SSH 请求了未知主机的密码")
}

fn identity_secret(path: &str, credentials: &[Credential]) -> Result<zeroize::Zeroizing<String>> {
    let credential = credentials
        .iter()
        .find(|item| item.identity_file.replace('\\', "/") == path.replace('\\', "/"))
        .context("系统 SSH 请求了未知密钥的口令")?;
    super::credentials::read_identity_passphrase(
        credential.identity_id.context("此 SSH 密钥未保存口令")?,
    )?
    .context("此 SSH 密钥未保存口令")
}
