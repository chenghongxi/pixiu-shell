//! Fixed statistical queries shared by host and standalone transports.
use super::Handler;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::time::Duration;

pub(super) fn sql(name: &str) -> Result<&'static str> {
    Ok(match name {
        "postgresql_activity" => {
            r#"SELECT json_build_object(
            'clientSessions',count(*),
            'hiddenSessions',count(*) FILTER (WHERE state IS NULL OR state='disabled'),
            'activeSessions',count(*) FILTER (WHERE state='active'),
            'longRunning',count(*) FILTER (WHERE state='active' AND query_start < now()-interval '5 seconds'),
            'lockWaiters',count(*) FILTER (WHERE wait_event_type='Lock')
        )::text FROM pg_catalog.pg_stat_activity
        WHERE pid<>pg_backend_pid() AND backend_type='client backend'"#
        }
        "postgresql_database" => {
            r#"SELECT json_build_object(
            'deadlocks',deadlocks,'blockHits',blks_hit,'blockReads',blks_read
        )::text FROM pg_catalog.pg_stat_database WHERE datname=current_database()"#
        }
        "postgresql_replication" => {
            r#"SELECT json_build_object(
            'inRecovery',pg_is_in_recovery(),'replicaLinks',count(*),
            'streamingLinks',count(*) FILTER (WHERE state='streaming'),
            'lagSamples',count(replay_lag),
            'maxReplayLagMs',round(extract(epoch FROM max(replay_lag))*1000)::bigint
        )::text FROM pg_catalog.pg_stat_replication"#
        }
        _ => bail!("unknown statistics query"),
    })
}

const OPTIONS: &str =
    "-c default_transaction_read_only=on -c statement_timeout=5000 -c search_path=pg_catalog";

pub(super) fn psql(name: &str) -> Result<String> {
    Ok(psql_query(sql(name)?))
}

pub(super) fn psql_query(sql: &str) -> String {
    format!(
        "env -i PATH=\"$PATH\" PGCONNECT_TIMEOUT=5 PGOPTIONS='{OPTIONS}' psql -X -w -qAt -F '\t' -h /var/run/postgresql -p 5432 -d postgres -c {}",
        shell_words::quote(sql)
    )
}

impl Handler {
    pub(super) async fn postgres(&self, query: super::Query<'_>) -> Result<Value> {
        let name = query.tool.name;
        use tokio_postgres::{Config, config::SslMode};
        let mut cfg = Config::new();
        let db = self.url.path().trim_start_matches('/');
        cfg.host(
            self.url
                .host_str()
                .context("missing host")?
                .trim_matches(['[', ']']),
        )
        .port(self.url.port().context("missing port")?)
        .user(self.account.as_deref().context("missing user")?)
        .dbname(if db.is_empty() { "postgres" } else { db })
        .options(OPTIONS)
        .connect_timeout(Duration::from_secs(5))
        .ssl_mode(if self.url.scheme() == "postgresqls" {
            SslMode::Require
        } else {
            SslMode::Disable
        });
        if !self.key.is_empty() {
            cfg.password(self.key.as_bytes());
        }
        let tls = postgres_native_tls::MakeTlsConnector::new(native_tls::TlsConnector::new()?);
        let (client, connection) = cfg.connect(tls).await?;
        if let Some(read) = query.read {
            let statement = read.sql().context("invalid query")?;
            let rows = tokio::select! {
                result=client.query(&statement,&[])=>result?,
                _=connection=>bail!("connection closed"),
            };
            return read.sql_report(
                rows.iter()
                    .map(|r| Ok((r.try_get(0)?, r.try_get(1)?)))
                    .collect::<Result<_>>()?,
            );
        }
        let result = tokio::select! {
            result = client.query_one(sql(name)?, &[]) => result?,
            _ = connection => bail!("connection closed"),
        };
        let raw: &str = result.try_get(0)?;
        ensure!(raw.len() <= 4096, "oversized response");
        report(name, &serde_json::from_str(raw)?)
    }
}

pub(super) fn report(name: &str, data: &Value) -> Result<Value> {
    let tool = super::ServiceTool::find(name).context("unknown report")?;
    let fields = &tool.operation.fields;
    ensure!(!fields.is_empty(), "missing report schema");
    let mut out = json!({});
    for key in fields.keys() {
        if key == "maxReplayLagMs" && data["lagSamples"] == 0 {
            continue;
        }
        let value = &data[key];
        ensure!(valid_field(key, value), "invalid field");
        out[key] = value.clone();
    }
    if name == "nginx_access" {
        ensure!(
            data["parsedLines"].as_u64() <= data["sampleLines"].as_u64()
                && data["http5xx"].as_u64() <= data["parsedLines"].as_u64(),
            "invalid log counts"
        );
    }
    Ok(out)
}

pub(super) fn valid_field(key: &str, value: &Value) -> bool {
    match key {
        "inRecovery" | "timedOut" | "controllerKnown" => value.is_boolean(),
        "health" => matches!(value.as_str(), Some("green" | "yellow" | "red")),
        "mem_fragmentation_ratio" | "used_cpu_sys" | "used_cpu_user" => {
            value.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0)
        }
        "database" | "version" => value.as_str().is_some_and(|s| {
            !s.is_empty()
                && s.len() <= 80
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        }),
        _ => value.is_u64(),
    }
}
