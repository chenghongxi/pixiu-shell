use super::{
    ConnectionConfig, InspectRequest, QueryResult, client,
    model::{ColumnMetadata, InspectKind},
};
use anyhow::{Context, Result, ensure};
use futures_util::TryStreamExt;
use postgres_native_tls::MakeTlsConnector;
use sqlparser::dialect::PostgreSqlDialect;
use std::time::{Duration, Instant};
use tokio::runtime::Handle;
use tokio_postgres::{CancelToken, Client, Config, SimpleQueryMessage, config::SslMode};

pub(super) struct Session {
    client: Client,
    tls: MakeTlsConnector,
}

pub(super) struct Cancel(CancelToken, MakeTlsConnector);

impl Cancel {
    pub async fn stop(&self) -> Result<()> {
        self.0.cancel_query(self.1.clone()).await?;
        Ok(())
    }
}

fn message(error: tokio_postgres::Error) -> anyhow::Error {
    match error.as_db_error() {
        Some(db) if db.code().code() == "57014" => {
            anyhow::anyhow!("查询已取消或超时：{}", db.message())
        }
        Some(db) => anyhow::anyhow!("{} [{}]", db.message(), db.code().code()),
        None => error.into(),
    }
}

pub(super) fn open(
    config: &ConnectionConfig,
    password: Option<&str>,
    schema: &str,
) -> Result<Session> {
    let mut tls = native_tls::TlsConnector::builder();
    if config.tls && !config.tls_ca.is_empty() {
        let pem = std::fs::read(&config.tls_ca).context("读取 CA 证书失败")?;
        tls.add_root_certificate(native_tls::Certificate::from_pem(&pem)?);
    }
    let tls = MakeTlsConnector::new(tls.build()?);
    let timeout = Duration::from_secs(config.connect_timeout_seconds.into());
    let mut options = Config::new();
    options
        .host(&config.address)
        .port(config.port)
        .user(&config.username)
        .dbname(&config.database)
        .application_name("Pixiu Shell")
        .connect_timeout(timeout)
        .ssl_mode(if config.tls {
            SslMode::Require
        } else {
            SslMode::Disable
        });
    if let Some(password) = password {
        options.password(password);
    }
    Handle::current().block_on(async {
        let (client, connection) = tokio::time::timeout(timeout, options.connect(tls.clone()))
            .await
            .context("连接 PostgreSQL 超时")?
            .map_err(message)?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        let deadline = format!("{}s", config.io_timeout_seconds);
        client
            .query_one(
                "SELECT set_config('statement_timeout', $1, false),
                        set_config('standard_conforming_strings', 'on', false)",
                &[&deadline],
            )
            .await
            .map_err(message)?;
        if !schema.is_empty() {
            client
                .query_one(
                    "SELECT set_config('search_path', quote_ident($1), false)",
                    &[&schema],
                )
                .await
                .map_err(message)?;
        }
        Ok(Session { client, tls })
    })
}

impl Session {
    pub fn closed(&self) -> bool {
        self.client.is_closed()
    }

    pub fn cancel(&self) -> Cancel {
        Cancel(self.client.cancel_token(), self.tls.clone())
    }

    pub fn test(&self) -> Result<QueryResult> {
        Ok(Handle::current()
            .block_on(self.run("SHOW server_version", 1))?
            .remove(0))
    }

    pub fn execute(&self, sql: &str, limit: usize) -> Result<Vec<QueryResult>> {
        Handle::current().block_on(async {
            let mut sets = self.run(sql, limit).await?;
            if let [result] = sets.as_mut_slice() {
                if !result.columns.is_empty() && !result.truncated {
                    result.column_metadata = self.origin(sql).await.unwrap_or_default();
                }
            }
            Ok(sets)
        })
    }

    // SimpleQuery returns text for arbitrary PG types, but only Describe carries column origins.
    async fn origin(&self, sql: &str) -> Option<Vec<ColumnMetadata>> {
        let statement = self.client.prepare(sql).await.ok()?;
        let fields = statement.columns();
        let oid = fields.first()?.table_oid()?;
        if fields.iter().any(|field| field.table_oid() != Some(oid)) {
            return None;
        }
        let attributes = self
            .client
            .query(
                "SELECT n.nspname,c.relname,a.attnum,a.attname FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
             JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
             WHERE c.oid=$1 AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped",
                &[&oid],
            )
            .await
            .ok()?;
        fields
            .iter()
            .map(|field| {
                let number = field.column_id()?;
                let attr = attributes
                    .iter()
                    .find(|row| row.get::<_, i16>(2) == number)?;
                Some(ColumnMetadata {
                    database: attr.get(0),
                    table: attr.get(1),
                    name: field.name().into(),
                    original_name: attr.get(3),
                    column_type: field.type_().name().into(),
                })
            })
            .collect()
    }

    async fn run(&self, sql: &str, limit: usize) -> Result<Vec<QueryResult>> {
        let start = Instant::now();
        let mut sets = Vec::new();
        let mut columns = Vec::new();
        let mut rows = Vec::new();
        let mut bytes = 0;
        let mut truncated = false;
        let stream = self.client.simple_query_raw(sql).await.map_err(message)?;
        tokio::pin!(stream);
        while let Some(item) = stream.try_next().await.map_err(message)? {
            match item {
                SimpleQueryMessage::RowDescription(fields) => {
                    columns = fields.iter().map(|c| c.name().to_owned()).collect();
                }
                SimpleQueryMessage::Row(row) => {
                    if truncated || rows.len() >= limit {
                        truncated = true;
                        continue;
                    }
                    let values = (0..row.len())
                        .map(|i| row.get(i).map(str::to_owned))
                        .collect::<Vec<_>>();
                    bytes += values.iter().flatten().map(String::len).sum::<usize>();
                    if bytes > client::MAX_BYTES {
                        truncated = true;
                    } else {
                        rows.push(values);
                    }
                }
                SimpleQueryMessage::CommandComplete(count) => {
                    ensure!(sets.len() < 32, "单次执行最多返回 32 个结果集");
                    sets.push(QueryResult {
                        columns: std::mem::take(&mut columns),
                        column_metadata: Vec::new(),
                        rows: std::mem::take(&mut rows),
                        affected_rows: count.to_string(),
                        last_insert_id: None,
                        elapsed_ms: start.elapsed().as_millis(),
                        truncated: std::mem::take(&mut truncated),
                        has_more: false,
                    });
                }
                _ => {}
            }
        }
        ensure!(!sets.is_empty(), "未返回执行结果");
        Ok(sets)
    }

    pub fn inspect(&self, request: &InspectRequest) -> Result<QueryResult> {
        let sql = inspect_sql(request)?;
        let mut result = Handle::current()
            .block_on(async {
                let begin = match request.kind {
                    InspectKind::Explain => "BEGIN READ ONLY",
                    _ => "BEGIN READ ONLY; SET LOCAL search_path = pg_catalog",
                };
                self.client.batch_execute(begin).await.map_err(message)?;
                let result = self.run(&sql, request.row_limit()).await?;
                self.client.batch_execute("COMMIT").await.map_err(message)?;
                Ok::<_, anyhow::Error>(result)
            })?
            .remove(0);
        request.trim_page(&mut result);
        Ok(result)
    }
}

fn identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn inspect_sql(request: &InspectRequest) -> Result<String> {
    use InspectKind::*;
    let schema = literal(&request.database);
    let table = literal(&request.table);
    let qualified = format!(
        "{}.{}",
        identifier(&request.database),
        identifier(&request.table)
    );
    let oid = format!("{}::regclass", literal(&qualified));
    Ok(match request.kind {
        Databases => r#"SELECT n.nspname AS "Database", current_setting('server_encoding') AS charset,
            d.datcollate AS "collation", count(c.oid) AS "tableCount",
            coalesce(sum(pg_total_relation_size(c.oid)),0) AS "sizeBytes"
            FROM pg_namespace n CROSS JOIN pg_database d
            LEFT JOIN pg_class c ON c.relnamespace=n.oid AND c.relkind IN ('r','p')
            WHERE d.datname=current_database() AND has_schema_privilege(n.oid,'USAGE')
            AND n.nspname !~ '^pg_(toast|temp)' GROUP BY n.nspname,d.datcollate ORDER BY n.nspname"#.into(),
        Objects | Tables => format!(r#"SELECT c.relname::text AS name,
            CASE WHEN c.relkind IN ('v','m') THEN 'VIEW' ELSE 'BASE TABLE' END AS kind,
            am.amname::text AS engine, nullif(c.reltuples,-1)::bigint AS "estimatedRows",
            pg_total_relation_size(c.oid) AS "sizeBytes", NULL::text AS "createdAt", obj_description(c.oid,'pg_class') AS comment,
            format('DROP %s %I.%I;',CASE c.relkind WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'v' THEN 'VIEW'
            WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,n.nspname,c.relname) AS "dropSql"
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_am am ON am.oid=c.relam
            WHERE n.nspname={schema} AND c.relkind IN ('r','p','v','m','f')
            UNION ALL SELECT p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
            CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,NULL,NULL,NULL,NULL,obj_description(p.oid,'pg_proc'),
            format('DROP %s %I.%I(%s);', CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,
            n.nspname,p.proname,pg_get_function_identity_arguments(p.oid))
            FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname={schema} AND p.prokind IN ('p','f')
            UNION ALL SELECT t.tgname||' ON '||c.relname,'TRIGGER',NULL,NULL,NULL,NULL,NULL,
            format('DROP TRIGGER %I ON %I.%I;',t.tgname,n.nspname,c.relname) FROM pg_trigger t
            JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname={schema} AND NOT t.tgisinternal ORDER BY kind,name"#),
        Data | Count => client::preview_sql(request, &qualified, &PostgreSqlDialect {})?,
        Columns => format!(r#"SELECT a.attname AS "Field", format_type(a.atttypid,a.atttypmod) AS "Type",
            coll.collname AS "Collation", CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS "Null",
            CASE WHEN EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid=a.attrelid AND k.contype='p' AND a.attnum=ANY(k.conkey)) THEN 'PRI' ELSE '' END AS "Key",
            pg_get_expr(d.adbin,d.adrelid) AS "Default",
            CASE WHEN a.attgenerated<>'' THEN 'generated' WHEN a.attidentity='a' THEN 'generated always' WHEN a.attidentity='d' THEN 'identity' ELSE '' END AS "Extra",
            col_description(a.attrelid,a.attnum) AS "Comment" FROM pg_attribute a
            LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
            LEFT JOIN pg_collation coll ON coll.oid=a.attcollation
            WHERE a.attrelid={oid} AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum"#),
        Indexes => format!(r#"SELECT i.relname AS "Key_name", (NOT x.indisunique)::int AS "Non_unique",
            k AS "Seq_in_index", pg_get_indexdef(i.oid,k,true) AS "Column_name", am.amname AS "Index_type",
            obj_description(i.oid,'pg_class') AS "Index_comment" FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
            JOIN pg_am am ON am.oid=i.relam CROSS JOIN LATERAL generate_series(1,x.indnkeyatts) k
            WHERE x.indrelid={oid} ORDER BY i.relname,k"#),
        ForeignKeys => format!(r#"SELECT f.constraint_name AS "Constraint_name",f.column_name AS "Column_name",
            r.table_schema AS "Referenced_database",r.table_name AS "Referenced_table",r.column_name AS "Referenced_column",
            c.update_rule AS "Update_rule",c.delete_rule AS "Delete_rule"
            FROM information_schema.key_column_usage f JOIN information_schema.referential_constraints c USING (constraint_schema,constraint_name)
            JOIN information_schema.key_column_usage r ON r.constraint_schema=c.unique_constraint_schema AND r.constraint_name=c.unique_constraint_name
            AND r.ordinal_position=f.position_in_unique_constraint WHERE f.table_schema={schema} AND f.table_name={table}"#),
        TableTriggers => format!(r#"SELECT trigger_name AS "Name", action_timing AS "Timing",event_manipulation AS "Event",
            action_statement AS "Statement" FROM information_schema.triggers WHERE event_object_schema={schema} AND event_object_table={table}"#),
        Partitions => format!(r#"SELECT c.relname AS "Name",pg_get_partkeydef(i.inhparent) AS "Method",
            pg_get_expr(c.relpartbound,c.oid) AS "Expression",nullif(c.reltuples,-1)::bigint AS "Estimated_rows"
            FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid WHERE i.inhparent={oid}"#),
        TableStatus => format!(r#"SELECT c.relname AS name,{schema} AS database,nullif(c.reltuples,-1)::bigint AS "estimatedRows",
            pg_total_relation_size(c.oid) AS "sizeBytes",pg_table_size(c.oid) AS "dataBytes",am.amname AS engine,
            pg_indexes_size(c.oid) AS "indexBytes",obj_description(c.oid,'pg_class') AS comment
            FROM pg_class c LEFT JOIN pg_am am ON am.oid=c.relam WHERE c.oid={oid}"#),
        Ddl => format!(r#"SELECT c.relname, CASE WHEN c.relkind IN ('v','m') THEN
            'CREATE '||CASE WHEN c.relkind='m' THEN 'MATERIALIZED ' ELSE '' END||'VIEW '||c.oid::regclass||' AS '||pg_get_viewdef(c.oid,true)
            ELSE 'CREATE TABLE '||c.oid::regclass||E' (\n  '||
            (SELECT string_agg(def,E',\n  ' ORDER BY pos) FROM (
              SELECT a.attnum::int AS pos,quote_ident(a.attname)||' '||format_type(a.atttypid,a.atttypmod)||
              CASE WHEN a.attidentity='a' THEN ' GENERATED ALWAYS AS IDENTITY' WHEN a.attidentity='d' THEN ' GENERATED BY DEFAULT AS IDENTITY'
              WHEN a.attgenerated<>'' THEN ' GENERATED ALWAYS AS ('||pg_get_expr(d.adbin,d.adrelid)||') STORED'
              ELSE coalesce(' DEFAULT '||pg_get_expr(d.adbin,d.adrelid),'') END||
              CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END AS def
              FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
              WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
              UNION ALL SELECT 65536,'CONSTRAINT '||quote_ident(k.conname)||' '||pg_get_constraintdef(k.oid)
              FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype IN ('p','u','f','c','x')) defs)
            ||E'\n)'||coalesce(' PARTITION BY '||pg_get_partkeydef(c.oid),'')||';' END AS "Create Table"
            FROM pg_class c WHERE c.oid={oid}"#),
        ProcedureDdl | FunctionDdl => format!(r#"SELECT p.proname,pg_get_functiondef(p.oid) AS "Create Function"
            FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname={schema}
            AND p.proname||'('||pg_get_function_identity_arguments(p.oid)||')'={table} AND p.prokind IN ('p','f')"#),
        TriggerDdl => format!(r#"SELECT t.tgname,pg_get_triggerdef(t.oid,true) AS "SQL Original Statement" FROM pg_trigger t
            JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname={schema} AND t.tgname||' ON '||c.relname={table} AND NOT t.tgisinternal"#),
        EventDdl => anyhow::bail!("PostgreSQL 不支持 MySQL 定时事件"),
        Overview => r#"SELECT current_setting('server_version') AS version,inet_server_addr() AS hostname,
            inet_server_port() AS port,current_user AS "user",current_setting('server_encoding') AS charset,
            datcollate AS "collation",current_setting('max_connections') AS max_connections,
            current_setting('default_transaction_read_only')::boolean::int AS read_only
            FROM pg_database WHERE datname=current_database()"#.into(),
        Sessions => r#"SELECT pid AS id,usename AS "user",coalesce(client_addr::text,'local') AS host,datname AS db,
            CASE WHEN state='idle' THEN 'Sleep' ELSE state END AS command,
            floor(extract(epoch FROM now()-state_change))::bigint AS time,wait_event AS state,query AS info
            FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid() ORDER BY pid"#.into(),
        Variables => r#"SELECT name AS "Variable_name",setting AS "Value" FROM pg_settings ORDER BY name"#.into(),
        GlobalStatus => r#"SELECT v.* FROM pg_stat_database d CROSS JOIN LATERAL (VALUES
            ('Uptime',floor(extract(epoch FROM now()-pg_postmaster_start_time()))::bigint),
            ('Threads_connected',d.numbackends),('Threads_running',(SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND state='active')),
            ('Deadlocks',d.deadlocks),('Com_commit',d.xact_commit),('Com_rollback',d.xact_rollback),
            ('Blocks_hit',d.blks_hit),('Blocks_read',d.blks_read),('Rows_returned',d.tup_returned),
            ('Rows_inserted',d.tup_inserted),('Rows_updated',d.tup_updated),('Rows_deleted',d.tup_deleted)
            ) v(name,value) WHERE d.datname=current_database()"#.into(),
        Explain => client::explain_select(&request.sql, &PostgreSqlDialect {})?,
    })
}
