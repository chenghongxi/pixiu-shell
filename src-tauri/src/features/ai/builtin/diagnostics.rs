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
    let sql = sql(name)?.replace('\'', "'\\''");
    Ok(format!(
        "env -i PATH=\"$PATH\" PGCONNECT_TIMEOUT=5 PGOPTIONS='{OPTIONS}' psql -X -w -qAt -h /var/run/postgresql -p 5432 -d postgres -c '{sql}'"
    ))
}

impl Handler {
    pub(super) async fn postgres(&self, name: &str) -> Result<Value> {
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
        let result = tokio::select! {
            result = client.query_one(sql(name)?, &[]) => result?,
            _ = connection => bail!("connection closed"),
        };
        let raw: &str = result.try_get(0)?;
        ensure!(raw.len() <= 4096, "oversized response");
        report(name, &serde_json::from_str(raw)?)
    }
}

// Apply the same whitelist again at the evidence boundary.
pub(super) fn report(name: &str, data: &Value) -> Result<Value> {
    let keys: &[&str] = match name {
        "postgresql_activity" => &[
            "clientSessions",
            "hiddenSessions",
            "activeSessions",
            "longRunning",
            "lockWaiters",
        ],
        "postgresql_database" => &["deadlocks", "blockHits", "blockReads"],
        "postgresql_replication" => &["replicaLinks", "streamingLinks", "lagSamples"],
        "nginx_status" => &[
            "active", "accepted", "handled", "requests", "reading", "writing", "waiting",
        ],
        "nginx_access" => &[
            "sampleLines",
            "parsedLines",
            "http5xx",
            "http502",
            "http504",
        ],
        "nginx_upstream" => &[
            "sampleLines",
            "upstreamTimeouts",
            "upstreamRefused",
            "upstreamClosed",
        ],
        "nginx_config" => &["includes", "listeners", "proxies", "statusPages"],
        "rabbitmq_overview" => &["queues", "connections", "consumers", "ready", "unacked"],
        "elasticsearch_health" => &["nodes", "dataNodes", "activeShards", "unassignedShards"],
        "mongodb_status" => &["connections", "availableConnections", "residentMiB"],
        _ => bail!("unknown report"),
    };
    let mut out = json!({});
    for key in keys {
        out[*key] = json!(data[*key].as_u64().context("invalid counter")?);
    }
    match name {
        "postgresql_replication" => {
            out["inRecovery"] = json!(data["inRecovery"].as_bool().context("missing role")?);
            if data["lagSamples"] != 0 {
                out["maxReplayLagMs"] =
                    json!(data["maxReplayLagMs"].as_u64().context("missing lag")?);
            }
        }
        "elasticsearch_health" => {
            ensure!(
                matches!(data["health"].as_str(), Some("green" | "yellow" | "red")),
                "invalid health"
            );
            out["health"] = data["health"].clone();
            out["timedOut"] = json!(data["timedOut"].as_bool().context("missing timeout")?);
        }
        "nginx_access" => {
            ensure!(
                data["parsedLines"].as_u64() <= data["sampleLines"].as_u64()
                    && data["http5xx"].as_u64() <= data["parsedLines"].as_u64(),
                "invalid log counts"
            );
        }
        _ => {}
    }
    Ok(out)
}
