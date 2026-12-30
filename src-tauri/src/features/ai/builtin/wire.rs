use super::{
    Handler, Query,
    inspect::{Read as Inspection, table},
};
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

    pub(super) async fn mysql(&self, query: Query<'_>) -> Result<Value> {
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
        let sql = if let Some(read) = query.read {
            read.sql().context("invalid query")?
        } else {
            mysql_sql(query)?
        };
        let aggregate = query.read.is_some();
        let rows = tokio::task::spawn_blocking(move || -> Result<Vec<(String, String)>> {
            let mut conn = Conn::new(options)?;
            if aggregate {
                conn.query_drop("START TRANSACTION READ ONLY")?;
            }
            Ok(conn.query(sql)?)
        })
        .await??;
        if let Some(read) = query.read {
            return read.sql_report(rows);
        }
        mysql_report(
            &mysql_sql(query)?,
            rows.iter().map(|(k, v)| (k.as_str(), v.as_str())),
        )
    }
}

pub(super) fn mysql_sql(query: Query) -> Result<String> {
    let fields = query.fields().collect::<Vec<_>>();
    ensure!(
        query.tool.service() == "mysql"
            && !fields.is_empty()
            && fields
                .iter()
                .all(|key| key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')),
        "invalid status fields"
    );
    Ok(format!(
        "SHOW GLOBAL STATUS WHERE Variable_name IN ('{}')",
        fields.join("','")
    ))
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
    pub(super) async fn redis(&self, query: Query<'_>) -> Result<Value> {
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
        let args = if let Some(read) = query.read {
            read.redis()
        } else {
            vec!["INFO", query.section.context("missing section")?]
        };
        let mut request = format!("*{}\r\n", args.len());
        for arg in &args {
            request.push_str(&format!("${}\r\n{arg}\r\n", arg.len()))
        }
        stream.write_all(request.as_bytes()).await?;
        let integer = args[0] != "INFO";
        ensure!(
            stream.read_u8().await? == if integer { b':' } else { b'$' },
            "unexpected reply"
        );
        let mut digits = Vec::new();
        loop {
            let c = stream.read_u8().await?;
            if c == b'\r' {
                break;
            }
            ensure!(digits.len() < 20 && c.is_ascii_digit(), "bad length");
            digits.push(c);
        }
        ensure!(stream.read_u8().await? == b'\n', "invalid response");
        if integer {
            return redis_report(query, std::str::from_utf8(&digits)?);
        }
        let n = std::str::from_utf8(&digits)?.parse::<usize>()?;
        ensure!(n <= 262144, "bad bulk");
        let mut buf = vec![0; n + 2];
        stream.read_exact(&mut buf).await?;
        ensure!(buf.ends_with(b"\r\n"), "incomplete bulk");
        redis_report(query, std::str::from_utf8(&buf)?)
    }
}

pub(super) fn redis_report(query: Query, text: &str) -> Result<Value> {
    if let Some(read) = query.read {
        return read.redis_report(text);
    }
    let mut data = json!({});
    for (key, v) in text.lines().filter_map(|s| s.split_once(':')) {
        if query.fields().any(|field| field == key) {
            data[key] = if matches!(
                key,
                "mem_fragmentation_ratio" | "used_cpu_sys" | "used_cpu_user"
            ) {
                json!(v.parse::<f64>()?)
            } else {
                json!(v.parse::<u64>()?)
            };
        }
    }
    ensure!(data != json!({}), "missing stats");
    Ok(data)
}

// Metadata v7, correlation id 1, all topics, allow_auto_topic_creation=false.
pub(super) const METADATA_REQUEST: &[u8] =
    b"\x00\x03\x00\x07\x00\x00\x00\x01\x00\x05pixiu\xff\xff\xff\xff\x00";

impl Handler {
    pub(super) async fn kafka(&self, query: Query<'_>) -> Result<Value> {
        let mut stream = self.socket().await?;
        let request = METADATA_REQUEST;
        stream.write_u32(request.len() as u32).await?;
        stream.write_all(request).await?;
        let size = stream.read_u32().await?;
        ensure!(size <= 8 * 1024 * 1024, "oversized metadata");
        let mut bytes = vec![0; size as usize];
        stream.read_exact(&mut bytes).await?;
        metadata(&bytes, query.read)
    }
}

// Never follow advertised brokers or expose broker addresses and topic names.
pub(super) fn metadata(mut data: &[u8], read: Option<Inspection>) -> Result<Value> {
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
    fn string<'a>(d: &mut &'a [u8], nullable: bool) -> Result<&'a [u8]> {
        let n = i16::from_be_bytes(number(d)?);
        if n == -1 && nullable {
            return Ok(&[]);
        }
        let (bytes, rest) = d
            .split_at_checked(usize::try_from(n)?)
            .context("invalid string")?;
        *d = rest;
        Ok(bytes)
    }
    fn ids<'a>(d: &mut &'a [u8]) -> Result<&'a [u8]> {
        let n = count(d)?;
        let (bytes, rest) = d.split_at_checked(n * 4).context("invalid ids")?;
        *d = rest;
        Ok(bytes)
    }
    ensure!(int(&mut data)? == 1, "correlation mismatch");
    int(&mut data)?; // throttle time
    let brokers = count(&mut data)?;
    let mut distribution = std::collections::BTreeMap::new();
    let mut rows = Vec::new();
    let topic = read.map(|q| q.get("topic")).unwrap_or_default();
    let mut found = topic.is_empty();
    ensure!(brokers <= 10000, "invalid broker count");
    for _ in 0..brokers {
        distribution.insert(int(&mut data)?, (0usize, 0usize));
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
        let name = string(&mut data, false)?;
        let selected = topic.is_empty() || name == topic.as_bytes();
        found |= selected;
        number::<1>(&mut data)?;
        for _ in 0..count(&mut data)? {
            partitions += 1;
            errors += usize::from(number::<2>(&mut data)? != [0; 2]);
            let partition = int(&mut data)?;
            let leader = int(&mut data)?;
            leaderless += usize::from(leader < 0);
            int(&mut data)?; // leader epoch
            let replicas = ids(&mut data)?;
            let isr = ids(&mut data)?.len() / 4;
            let unavailable = ids(&mut data)?.len() / 4;
            under += usize::from(isr < replicas.len() / 4);
            offline += unavailable;
            if selected && read.is_some() {
                if let Some(entry) = distribution.get_mut(&leader) {
                    entry.0 += 1;
                }
                for &replica in replicas.as_chunks::<4>().0 {
                    if let Some(entry) = distribution.get_mut(&i32::from_be_bytes(replica)) {
                        entry.1 += 1;
                    }
                }
                if rows.len() < 21 {
                    rows.push(vec![
                        partition.to_string(),
                        leader.to_string(),
                        (replicas.len() / 4).to_string(),
                        isr.to_string(),
                        unavailable.to_string(),
                    ])
                }
            }
        }
    }
    ensure!(data.is_empty() && brokers > 0, "invalid metadata");
    if let Some(q) = read {
        ensure!(found, "topic not visible");
        if q.get("view") == "brokers" {
            let rows = distribution
                .into_iter()
                .map(|(id, (leaders, replicas))| {
                    vec![id.to_string(), leaders.to_string(), replicas.to_string()]
                })
                .collect();
            return Ok(table(
                &["Broker ID", "Leader", "副本"],
                rows,
                errors > 0 || offline > 0 || leaderless > 0,
            ));
        }
        return Ok(table(
            &["分区", "Leader", "副本", "ISR", "离线副本"],
            rows,
            errors > 0,
        ));
    }
    Ok(
        json!({"brokers":brokers,"controllerKnown":controller>=0,"visibleTopics":topics,"partitions":partitions,
        "leaderless":leaderless,"underReplicated":under,"offlineReplicas":offline,"metadataErrors":errors}),
    )
}
