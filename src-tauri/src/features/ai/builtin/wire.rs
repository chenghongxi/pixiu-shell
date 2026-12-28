use super::Handler;
use anyhow::{Context, Result, ensure};
use mysql::{Conn, OptsBuilder, SslOpts, prelude::Queryable};
use serde_json::{Value, json};
use std::{io::Read, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpStream,
};
use tokio_rustls::{
    TlsConnector,
    rustls::{ClientConfig, RootCertStore, pki_types::ServerName},
};
use zeroize::Zeroizing;

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

impl Handler {
    fn address(&self) -> String {
        self.url
            .host_str()
            .unwrap()
            .trim_matches(['[', ']'])
            .to_owned()
    }

    async fn socket(&self) -> Result<Box<dyn Stream>> {
        let host = self.address();
        let tcp = TcpStream::connect((host.as_str(), self.url.port().unwrap())).await?;
        if matches!(self.url.scheme(), "rediss" | "kafkas") {
            let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            let config = ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth();
            let tls = TlsConnector::from(Arc::new(config));
            Ok(Box::new(
                tls.connect(ServerName::try_from(host)?, tcp).await?,
            ))
        } else {
            Ok(Box::new(tcp))
        }
    }

    pub(super) async fn mysql(&self, name: &str) -> Result<Value> {
        let timeout = Some(Duration::from_secs(6));
        let options = OptsBuilder::new()
            .ip_or_hostname(Some(self.address()))
            .tcp_port(self.url.port().unwrap())
            .prefer_socket(false)
            .user(self.account.clone())
            .pass(Some(self.key.as_str()))
            .tcp_connect_timeout(timeout)
            .read_timeout(timeout)
            .write_timeout(timeout)
            .ssl_opts((self.url.scheme() == "mysqls").then(SslOpts::default));
        let sql = mysql_sql(name)?;
        tokio::task::spawn_blocking(move || -> Result<Value> {
            let mut conn = Conn::new(options)?;
            let rows: Vec<(String, String)> = conn.query(sql)?;
            mysql_report(sql, rows.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        })
        .await?
    }
}

pub(super) fn mysql_sql(name: &str) -> Result<&'static str> {
    Ok(match name {
        "mysql_status" => {
            "SHOW GLOBAL STATUS WHERE Variable_name IN ('Uptime','Threads_connected','Threads_running','Max_used_connections','Aborted_connects','Slow_queries','Questions')"
        }
        "mysql_innodb" => {
            "SHOW GLOBAL STATUS WHERE Variable_name IN ('Innodb_row_lock_waits','Innodb_row_lock_current_waits','Innodb_deadlocks','Innodb_buffer_pool_reads','Innodb_buffer_pool_read_requests')"
        }
        _ => anyhow::bail!("unknown query"),
    })
}

pub(super) fn mysql_report<'a>(
    sql: &str,
    rows: impl Iterator<Item = (&'a str, &'a str)>,
) -> Result<Value> {
    let mut data = json!({});
    for (key, v) in rows {
        ensure!(
            !key.is_empty()
                && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                && sql.contains(&format!("'{key}'")),
            "unexpected status"
        );
        data[key] = json!(v.parse::<u64>()?);
    }
    ensure!(data != json!({}), "no status");
    Ok(data)
}

impl Handler {
    pub(super) async fn redis(&self, name: &str) -> Result<Value> {
        let mut stream = self.socket().await?;
        if !self.key.is_empty() {
            let mut auth = vec!["AUTH"];
            if let Some(account) = &self.account {
                auth.push(account);
            }
            auth.push(&self.key);
            let mut buf = Zeroizing::new(format!("*{}\r\n", auth.len()));
            for arg in auth {
                buf.push_str(&format!("${}\r\n", arg.len()));
                buf.push_str(arg);
                buf.push_str("\r\n");
            }
            stream.write_all(buf.as_bytes()).await?;
            let mut ok = [0; 5];
            stream.read_exact(&mut ok).await?;
            ensure!(&ok == b"+OK\r\n", "auth failed");
        }
        let section = redis_section(name)?.0;
        stream
            .write_all(
                format!("*2\r\n$4\r\nINFO\r\n${}\r\n{section}\r\n", section.len()).as_bytes(),
            )
            .await?;
        ensure!(stream.read_u8().await? == b'$', "expected bulk");
        let mut digits = Vec::new();
        loop {
            let c = stream.read_u8().await?;
            if c == b'\r' {
                break;
            }
            ensure!(digits.len() < 7 && c.is_ascii_digit(), "bad length");
            digits.push(c);
        }
        let n = std::str::from_utf8(&digits)?.parse::<usize>()?;
        ensure!(n <= 262144 && stream.read_u8().await? == b'\n', "bad bulk");
        let mut buf = vec![0; n + 2];
        stream.read_exact(&mut buf).await?;
        ensure!(buf.ends_with(b"\r\n"), "incomplete bulk");
        redis_report(name, std::str::from_utf8(&buf)?)
    }
}

pub(super) fn redis_section(name: &str) -> Result<(&'static str, &'static [&'static str])> {
    Ok(match name {
        "redis_memory" => (
            "memory",
            &[
                "used_memory",
                "used_memory_rss",
                "used_memory_peak",
                "maxmemory",
                "mem_fragmentation_ratio",
            ],
        ),
        "redis_stats" => (
            "stats",
            &[
                "total_connections_received",
                "rejected_connections",
                "instantaneous_ops_per_sec",
                "evicted_keys",
                "keyspace_hits",
                "keyspace_misses",
            ],
        ),
        _ => anyhow::bail!("unknown query"),
    })
}

pub(super) fn redis_report(name: &str, text: &str) -> Result<Value> {
    let keys = redis_section(name)?.1;
    let mut data = json!({});
    for (key, v) in text.lines().filter_map(|s| s.split_once(':')) {
        if keys.contains(&key) {
            data[key] = if key == "mem_fragmentation_ratio" {
                json!(v.parse::<f64>()?)
            } else {
                json!(v.parse::<u64>()?)
            };
        }
    }
    ensure!(data[keys[0]].is_number(), "missing stats");
    Ok(data)
}

// Metadata v7, correlation id 1, all topics, allow_auto_topic_creation=false.
pub(super) const METADATA_REQUEST: &[u8] =
    b"\x00\x03\x00\x07\x00\x00\x00\x01\x00\x05pixiu\xff\xff\xff\xff\x00";

impl Handler {
    pub(super) async fn kafka(&self) -> Result<Value> {
        let mut stream = self.socket().await?;
        let request = METADATA_REQUEST;
        stream.write_u32(request.len() as u32).await?;
        stream.write_all(request).await?;
        let size = stream.read_u32().await?;
        ensure!(size <= 8 * 1024 * 1024, "oversized metadata");
        let mut bytes = vec![0; size as usize];
        stream.read_exact(&mut bytes).await?;
        metadata(&bytes)
    }
}

// Never follow advertised brokers or expose broker addresses and topic names.
pub(super) fn metadata(mut data: &[u8]) -> Result<Value> {
    fn number<const N: usize>(d: &mut &[u8]) -> Result<[u8; N]> {
        let mut v = [0; N];
        Read::read_exact(d, &mut v)?;
        Ok(v)
    }
    fn int(d: &mut &[u8]) -> Result<i32> {
        Ok(i32::from_be_bytes(number(d)?))
    }
    fn count(d: &mut &[u8]) -> Result<usize> {
        let n = usize::try_from(int(d)?)?;
        ensure!(n <= d.len(), "invalid array");
        Ok(n)
    }
    fn string(d: &mut &[u8], nullable: bool) -> Result<()> {
        let n = i16::from_be_bytes(number(d)?);
        if n == -1 && nullable {
            return Ok(());
        }
        *d = d.get(usize::try_from(n)?..).context("invalid string")?;
        Ok(())
    }
    fn ids(d: &mut &[u8]) -> Result<usize> {
        let n = count(d)?;
        *d = d.get(n * 4..).context("invalid ids")?;
        Ok(n)
    }
    ensure!(int(&mut data)? == 1, "correlation mismatch");
    int(&mut data)?; // throttle time
    let brokers = count(&mut data)?;
    for _ in 0..brokers {
        int(&mut data)?;
        string(&mut data, false)?;
        int(&mut data)?;
        string(&mut data, true)?;
    }
    string(&mut data, true)?;
    let controller = int(&mut data)?;
    let topics = count(&mut data)?;
    let (mut partitions, mut leaderless, mut under, mut offline, mut errors) = (0, 0, 0, 0, 0);
    for _ in 0..topics {
        errors += usize::from(number::<2>(&mut data)? != [0; 2]);
        string(&mut data, false)?;
        number::<1>(&mut data)?;
        for _ in 0..count(&mut data)? {
            partitions += 1;
            errors += usize::from(number::<2>(&mut data)? != [0; 2]);
            int(&mut data)?;
            leaderless += usize::from(int(&mut data)? < 0);
            int(&mut data)?; // leader epoch
            let replicas = ids(&mut data)?;
            under += usize::from(ids(&mut data)? < replicas);
            offline += ids(&mut data)?;
        }
    }
    ensure!(data.is_empty() && brokers > 0, "invalid metadata");
    Ok(
        json!({"brokers":brokers,"controllerKnown":controller>=0,"visibleTopics":topics,"partitions":partitions,
        "leaderless":leaderless,"underReplicated":under,"offlineReplicas":offline,"metadataErrors":errors}),
    )
}
