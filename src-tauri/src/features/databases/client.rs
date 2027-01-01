use super::{
    ConnectionConfig, InspectRequest, QueryResult,
    model::{ColumnMetadata, InspectKind},
};
use anyhow::{Result, ensure};
use mysql::{Conn, OptsBuilder, SslOpts, Value, prelude::Queryable};
use sqlparser::{
    dialect::{Dialect, MySqlDialect},
    parser::Parser,
    tokenizer::Token,
};
use std::{
    borrow::Cow,
    time::{Duration, Instant},
};

const MAX_ROWS: usize = 1000;
pub(super) const MAX_BYTES: usize = 8 * 1024 * 1024;

const DATABASES_SQL: &str = concat!(
    "SELECT s.SCHEMA_NAME AS `Database`, s.DEFAULT_CHARACTER_SET_NAME AS charset, ",
    "s.DEFAULT_COLLATION_NAME AS collation, CAST(COUNT(t.TABLE_NAME) AS CHAR) AS tableCount, ",
    "CAST(COALESCE(SUM(t.DATA_LENGTH + t.INDEX_LENGTH), 0) AS CHAR) AS sizeBytes ",
    "FROM information_schema.SCHEMATA s LEFT JOIN information_schema.TABLES t ",
    "ON t.TABLE_SCHEMA = s.SCHEMA_NAME AND t.TABLE_TYPE = 'BASE TABLE' ",
    "GROUP BY s.SCHEMA_NAME, s.DEFAULT_CHARACTER_SET_NAME, s.DEFAULT_COLLATION_NAME ",
    "ORDER BY s.SCHEMA_NAME"
);
const OBJECTS_SQL: &str = concat!(
    "SELECT TABLE_NAME AS name, TABLE_TYPE AS kind, ENGINE AS engine, ",
    "CAST(TABLE_ROWS AS CHAR) AS estimatedRows, ",
    "CAST(COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0) AS CHAR) AS sizeBytes, ",
    "CAST(CREATE_TIME AS CHAR) AS createdAt, TABLE_COMMENT AS comment ",
    "FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ",
    "UNION ALL SELECT ROUTINE_NAME, ROUTINE_TYPE, NULL, NULL, NULL, ",
    "CAST(CREATED AS CHAR), ROUTINE_COMMENT ",
    "FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() ",
    "UNION ALL SELECT TRIGGER_NAME, 'TRIGGER', NULL, NULL, NULL, NULL, NULL ",
    "FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() ",
    "UNION ALL SELECT EVENT_NAME, 'EVENT', NULL, NULL, NULL, CAST(CREATED AS CHAR), EVENT_COMMENT ",
    "FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE() ORDER BY kind, name"
);

pub(super) fn open(config: &ConnectionConfig, password: Option<&str>) -> Result<Conn> {
    ensure!(
        config.engine == super::model::DatabaseEngine::Mysql,
        "数据库驱动尚未接入"
    );
    let ssl = if config.tls {
        let ca = (!config.tls_ca.is_empty())
            .then(|| Cow::Owned(std::path::PathBuf::from(&config.tls_ca)));
        Some(SslOpts::default().with_root_cert_path(ca))
    } else {
        None
    };
    let io_timeout = (config.io_timeout_seconds > 0)
        .then(|| Duration::from_secs(config.io_timeout_seconds.into()));
    let options = OptsBuilder::new()
        .ip_or_hostname(Some(config.address.clone()))
        .tcp_port(config.port)
        .user(Some(config.username.clone()))
        .pass(password)
        .db_name((!config.database.is_empty()).then_some(config.database.clone()))
        .prefer_socket(false)
        .ssl_opts(ssl)
        .tcp_connect_timeout(Some(Duration::from_secs(
            config.connect_timeout_seconds.into(),
        )))
        .read_timeout(io_timeout)
        .write_timeout(io_timeout)
        .local_infile_handler(None)
        .init(vec!["SET NAMES utf8mb4".to_string()]);
    Conn::new(options).map_err(|error| anyhow::anyhow!("连接 MySQL 失败：{error}"))
}

fn quote_identifier(value: &str) -> Result<String> {
    ensure!(
        !value.is_empty() && value.len() <= 256 && !value.contains('\0'),
        "库名或表名无效"
    );
    Ok(format!("`{}`", value.replace('`', "``")))
}

fn display_value(value: &Value) -> Option<String> {
    match value {
        Value::NULL => None,
        Value::Bytes(bytes) => Some(match std::str::from_utf8(bytes) {
            Ok(text) => text.to_owned(),
            Err(_) => format!(
                "0x{}",
                bytes
                    .iter()
                    .map(|byte| format!("{byte:02X}"))
                    .collect::<String>()
            ),
        }),
        Value::Int(value) => Some(value.to_string()),
        Value::UInt(value) => Some(value.to_string()),
        Value::Float(value) => Some(value.to_string()),
        Value::Double(value) => Some(value.to_string()),
        Value::Date(year, month, day, hour, minute, second, micros) => Some(format!(
            "{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}.{micros:06}"
        )),
        Value::Time(negative, days, hours, minutes, seconds, micros) => Some(format!(
            "{}{:02}:{minutes:02}:{seconds:02}.{micros:06}",
            if *negative { "-" } else { "" },
            *days as u64 * 24 + *hours as u64
        )),
    }
}

// Drain result sets without retaining rows beyond the shared display budget.
fn run(conn: &mut Conn, sql: &str, max_rows: usize) -> Result<Vec<QueryResult>> {
    let start = Instant::now();
    let mut result = conn.query_iter(sql)?;
    let mut sets = Vec::new();
    let mut bytes = 0usize;
    while let Some(mut set) = result.iter() {
        ensure!(sets.len() < 32, "单次执行最多返回 32 个结果集");
        let column_metadata = set
            .columns()
            .as_ref()
            .iter()
            .map(|column| ColumnMetadata {
                database: column.schema_str().into_owned(),
                table: column.org_table_str().into_owned(),
                name: column.name_str().into_owned(),
                original_name: column.org_name_str().into_owned(),
                column_type: format!("{:?}", column.column_type()),
            })
            .collect();
        let columns = set
            .columns()
            .as_ref()
            .iter()
            .map(|column| column.name_str().into_owned())
            .collect();
        let mut output = QueryResult {
            columns,
            column_metadata,
            rows: Vec::new(),
            affected_rows: set.affected_rows().to_string(),
            last_insert_id: set.last_insert_id().map(|value| value.to_string()),
            elapsed_ms: 0,
            truncated: false,
            has_more: false,
        };
        for row in set.by_ref() {
            let row = row?;
            if output.rows.len() >= max_rows || bytes >= MAX_BYTES {
                output.truncated = true;
                continue;
            }
            let values: Vec<_> = row.unwrap().iter().map(display_value).collect();
            bytes += values.iter().flatten().map(String::len).sum::<usize>();
            if bytes > MAX_BYTES {
                output.truncated = true;
            } else {
                output.rows.push(values);
            }
        }
        output.elapsed_ms = start.elapsed().as_millis();
        sets.push(output);
    }
    Ok(sets)
}

pub(super) fn test(config: &ConnectionConfig, password: Option<&str>) -> Result<QueryResult> {
    let mut conn = open(config, password)?;
    Ok(run(
        &mut conn,
        "SELECT VERSION() AS version, CURRENT_USER() AS user, @@hostname AS hostname",
        MAX_ROWS,
    )?
    .remove(0))
}

pub(super) fn execute(conn: &mut Conn, sql: &str, max_rows: usize) -> Result<Vec<QueryResult>> {
    run(conn, sql, max_rows).map_err(|error| match error.downcast_ref::<mysql::Error>() {
        Some(mysql::Error::MySqlError(e)) if e.code == 1317 => anyhow::anyhow!("查询已中断"),
        _ => error,
    })
}

pub(super) fn stop(conn: &mut Conn, thread_id: u32) -> Result<()> {
    conn.query_drop(format!("KILL QUERY {thread_id}"))?;
    Ok(())
}

fn filter_clause(text: &str, order_by: bool, dialect: &dyn Dialect) -> Result<String> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(String::new());
    }
    ensure!(
        text.len() <= 16_384 && !text.contains('\\'),
        "条件过长或包含不支持的反斜杠，请使用标准 SQL 引号"
    );
    let mut parser = Parser::new(dialect).try_with_sql(text)?;
    let normalized = if order_by {
        parser
            .parse_comma_separated(Parser::parse_order_by_expr)?
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        parser.parse_expr()?.to_string()
    };
    ensure!(
        parser.peek_token().token == Token::EOF,
        "条件只能包含单个表达式，不能包含额外 SQL 语句"
    );
    Ok(if order_by {
        format!(" ORDER BY {normalized}")
    } else {
        format!(" WHERE ({normalized})")
    })
}

pub(super) fn preview_sql(
    request: &InspectRequest,
    qualified: &str,
    dialect: &dyn Dialect,
) -> Result<String> {
    let where_clause = filter_clause(&request.where_clause, false, dialect)?;
    if matches!(request.kind, InspectKind::Count) {
        return Ok(format!(
            "SELECT COUNT(*) AS total FROM {qualified}{where_clause}"
        ));
    }
    let order_by = filter_clause(&request.order_by, true, dialect)?;
    let limit = request.row_limit();
    let offset = u64::from(request.page) * (limit - 1) as u64;
    Ok(format!(
        "SELECT * FROM {qualified}{where_clause}{order_by} LIMIT {limit} OFFSET {offset}"
    ))
}

fn table_metadata_sql(kind: InspectKind, database: &str, table: &str) -> Result<String> {
    quote_identifier(database)?;
    quote_identifier(table)?;
    // Hex literals preserve identifier text independently of NO_BACKSLASH_ESCAPES.
    let literal = |value: &str| {
        let hex: String = value
            .as_bytes()
            .iter()
            .map(|byte| format!("{byte:02X}"))
            .collect();
        format!("CONVERT(X'{hex}' USING utf8mb4)")
    };
    let database = literal(database);
    let table = literal(table);
    Ok(match kind {
        InspectKind::ForeignKeys => format!(
            "SELECT k.CONSTRAINT_NAME AS Constraint_name, k.COLUMN_NAME AS Column_name, \
             k.REFERENCED_TABLE_SCHEMA AS Referenced_database, k.REFERENCED_TABLE_NAME AS Referenced_table, \
             k.REFERENCED_COLUMN_NAME AS Referenced_column, r.UPDATE_RULE AS Update_rule, r.DELETE_RULE AS Delete_rule \
             FROM information_schema.KEY_COLUMN_USAGE k \
             LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r \
             ON k.CONSTRAINT_SCHEMA = r.CONSTRAINT_SCHEMA AND k.TABLE_NAME = r.TABLE_NAME AND k.CONSTRAINT_NAME = r.CONSTRAINT_NAME \
             WHERE BINARY k.TABLE_SCHEMA = {database} AND BINARY k.TABLE_NAME = {table} \
             AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION"
        ),
        InspectKind::TableTriggers => format!(
            "SELECT TRIGGER_NAME AS `Name`, ACTION_TIMING AS `Timing`, EVENT_MANIPULATION AS `Event`, ACTION_STATEMENT AS `Statement` \
             FROM information_schema.TRIGGERS WHERE BINARY EVENT_OBJECT_SCHEMA = {database} AND BINARY EVENT_OBJECT_TABLE = {table} ORDER BY TRIGGER_NAME"
        ),
        InspectKind::Partitions => format!(
            "SELECT PARTITION_NAME AS `Name`, SUBPARTITION_NAME AS `Subpartition`, PARTITION_METHOD AS `Method`, \
             PARTITION_EXPRESSION AS `Expression`, PARTITION_DESCRIPTION AS `Description`, CAST(TABLE_ROWS AS CHAR) AS Estimated_rows \
             FROM information_schema.PARTITIONS WHERE BINARY TABLE_SCHEMA = {database} AND BINARY TABLE_NAME = {table} \
             AND PARTITION_NAME IS NOT NULL ORDER BY PARTITION_ORDINAL_POSITION, SUBPARTITION_ORDINAL_POSITION"
        ),
        InspectKind::TableStatus => format!(
            "SELECT TABLE_NAME AS name, TABLE_SCHEMA AS `database`,              CAST(TABLE_ROWS AS CHAR) AS estimatedRows,              CAST(COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0) AS CHAR) AS sizeBytes,              CAST(COALESCE(DATA_LENGTH, 0) AS CHAR) AS dataBytes,              ENGINE AS engine, CAST(CREATE_TIME AS CHAR) AS createdAt,              TABLE_COLLATION AS collation, ROW_FORMAT AS rowFormat,              CAST(AVG_ROW_LENGTH AS CHAR) AS avgRowBytes,              CAST(MAX_DATA_LENGTH AS CHAR) AS maxDataBytes,              CAST(INDEX_LENGTH AS CHAR) AS indexBytes,              CAST(AUTO_INCREMENT AS CHAR) AS autoIncrement,              CAST(DATA_FREE AS CHAR) AS dataFreeBytes,              TABLE_COMMENT AS comment              FROM information_schema.TABLES              WHERE BINARY TABLE_SCHEMA = {database} AND BINARY TABLE_NAME = {table}"
        ),
        _ => anyhow::bail!("不支持的表元数据类型"),
    })
}

pub(super) fn select_database(conn: &mut Conn, database: &str) -> Result<()> {
    if database.is_empty() {
        return Ok(());
    }
    conn.query_drop(format!("USE {}", quote_identifier(database)?))
        .map_err(|error| anyhow::anyhow!("切换数据库失败：{error}"))
}

pub(super) fn explain_select(sql: &str, dialect: &dyn Dialect) -> Result<String> {
    let sql = sql.trim();
    ensure!(
        sql.len() <= 16000
            && !sql.contains([';', '\0', '\\', '#', '@'])
            && !["/*", "--", "*/"].iter().any(|s| sql.contains(s))
            && sql
                .split_whitespace()
                .next()
                .is_some_and(|s| s.eq_ignore_ascii_case("select")),
        "仅允许一条不含注释、变量或分号的 SELECT"
    );
    let statements = Parser::parse_sql(dialect, sql)?;
    let [sqlparser::ast::Statement::Query(query)] = statements.as_slice() else {
        anyhow::bail!("仅支持 SELECT 执行计划");
    };
    ensure!(
        matches!(query.body.as_ref(), sqlparser::ast::SetExpr::Select(select) if select.into.is_none())
            && query.locks.is_empty(),
        "不支持写入或加锁查询"
    );
    Ok(format!("EXPLAIN {sql}"))
}

fn inspect_sql(request: &InspectRequest) -> Result<String> {
    Ok(match request.kind {
        InspectKind::Explain => explain_select(&request.sql, &MySqlDialect {})?,
        InspectKind::Databases => DATABASES_SQL.into(),
        InspectKind::Overview => "SELECT VERSION() AS version, @@hostname AS hostname, @@port AS port, CURRENT_USER() AS user, @@character_set_server AS charset, @@collation_server AS collation, @@max_connections AS max_connections, @@read_only AS read_only".into(),
        InspectKind::GlobalStatus => concat!(
            "SHOW GLOBAL STATUS WHERE Variable_name IN (",
            "'Uptime','Threads_connected','Threads_running','Slow_queries',",
            "'Questions','Com_commit','Com_rollback','Bytes_received','Bytes_sent',",
            "'Com_select','Com_insert','Com_update','Com_delete',",
            "'Innodb_buffer_pool_read_requests','Innodb_buffer_pool_reads')"
        ).into(),
        InspectKind::Sessions => "SHOW FULL PROCESSLIST".into(),
        InspectKind::Variables => "SHOW GLOBAL VARIABLES".into(),
        InspectKind::Tables => format!("SHOW FULL TABLES FROM {}", quote_identifier(&request.database)?),
        InspectKind::Objects => OBJECTS_SQL.into(),
        InspectKind::Data | InspectKind::Count => {
            let qualified = format!(
                "{}.{}",
                quote_identifier(&request.database)?,
                quote_identifier(&request.table)?
            );
            preview_sql(request, &qualified, &MySqlDialect {})?
        }
        InspectKind::ForeignKeys | InspectKind::TableTriggers | InspectKind::Partitions | InspectKind::TableStatus => {
            table_metadata_sql(request.kind, &request.database, &request.table)?
        }
        kind => {
            let qualified = format!(
                "{}.{}",
                quote_identifier(&request.database)?,
                quote_identifier(&request.table)?
            );
            match kind {
                InspectKind::Columns => format!("SHOW FULL COLUMNS FROM {qualified}"),
                InspectKind::Indexes => format!("SHOW INDEX FROM {qualified}"),
                InspectKind::Ddl => format!("SHOW CREATE TABLE {qualified}"),
                InspectKind::ProcedureDdl => format!("SHOW CREATE PROCEDURE {qualified}"),
                InspectKind::FunctionDdl => format!("SHOW CREATE FUNCTION {qualified}"),
                InspectKind::TriggerDdl => format!("SHOW CREATE TRIGGER {qualified}"),
                InspectKind::EventDdl => format!("SHOW CREATE EVENT {qualified}"),
                _ => unreachable!(),
            }
        }
    })
}

#[test]
fn explain_only_accepts_single_select() {
    let explain_select = |sql: &str| explain_select(sql, &MySqlDialect {});
    assert_eq!(explain_select("SELECT 1").unwrap(), "EXPLAIN SELECT 1");
    for sql in [
        "EXPLAIN ANALYZE SELECT 1",
        "SELECT 1; SELECT 2",
        "DELETE FROM users",
        "SELECT 1 INTO OUTFILE 'result'",
        "SELECT * FROM t FOR UPDATE",
        "SELECT /*!12345 1 */",
    ] {
        assert!(explain_select(sql).is_err(), "{sql}");
    }
}

pub(super) fn inspect_on(conn: &mut Conn, request: &InspectRequest) -> Result<QueryResult> {
    let sql = inspect_sql(request)?;
    if matches!(request.kind, InspectKind::Explain) {
        conn.query_drop("START TRANSACTION READ ONLY")?;
    }
    let mut output = run(conn, &sql, request.row_limit())?.remove(0);
    request.trim_page(&mut output);
    Ok(output)
}

impl InspectRequest {
    // Fetch one extra row on data pages to detect the next page.
    pub(super) fn row_limit(&self) -> usize {
        if matches!(self.kind, InspectKind::Data) {
            (self.page_size as usize).clamp(1, MAX_ROWS) + 1
        } else {
            MAX_ROWS
        }
    }

    pub(super) fn trim_page(&self, result: &mut QueryResult) {
        if matches!(self.kind, InspectKind::Data) && result.rows.len() == self.row_limit() {
            result.rows.pop();
            result.has_more = true;
        }
    }
}
