use super::{ConnectionConfig, ExecuteOptions, InspectRequest, QueryResult, client, repository};
use crate::infra::credentials;
use anyhow::{Result, ensure};
use mysql::Conn;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use uuid::Uuid;
use zeroize::Zeroizing;

struct IdleConn {
    conn: Conn,
    endpoint: String,
    database: String,
}

struct LiveSession {
    connection: ConnectionConfig,
    password: Option<Zeroizing<String>>,
    idle: Option<IdleConn>,
}

pub(crate) struct DatabaseService {
    database: PathBuf,
    changes: Arc<Mutex<()>>,
    queries: Arc<tokio::sync::Semaphore>,
    live: Arc<Mutex<HashMap<Uuid, LiveSession>>>,
}

impl DatabaseService {
    pub(crate) fn new(database: PathBuf) -> Self {
        Self {
            database,
            changes: Default::default(),
            queries: Arc::new(tokio::sync::Semaphore::new(4)),
            live: Default::default(),
        }
    }
}

fn endpoint_key(config: &ConnectionConfig) -> String {
    format!(
        "{}@{}:{}:{}:{}",
        config.username, config.address, config.port, config.tls, config.tls_ca
    )
}

fn drop_live(live: &Arc<Mutex<HashMap<Uuid, LiveSession>>>, id: Uuid) {
    if let Ok(mut sessions) = live.lock() {
        sessions.remove(&id);
    }
}

fn cached_credentials(
    live: &Arc<Mutex<HashMap<Uuid, LiveSession>>>,
    path: &PathBuf,
    id: Uuid,
) -> Result<(ConnectionConfig, Option<Zeroizing<String>>)> {
    if let Ok(sessions) = live.lock() {
        if let Some(session) = sessions.get(&id) {
            return Ok((session.connection.clone(), session.password.clone()));
        }
    }
    let connection = repository::get(&repository::open(path)?, id)?;
    let password = credentials::read_mysql_password(id)?;
    if let Ok(mut sessions) = live.lock() {
        sessions.entry(id).or_insert_with(|| LiveSession {
            connection: connection.clone(),
            password: password.clone(),
            idle: None,
        });
    }
    Ok((connection, password))
}

fn inspect_cached(
    live: &Arc<Mutex<HashMap<Uuid, LiveSession>>>,
    id: Uuid,
    connection: &ConnectionConfig,
    password: Option<&str>,
    request: InspectRequest,
) -> Result<QueryResult> {
    let mut scoped = connection.clone();
    if !request.database.is_empty() {
        scoped.database = request.database.clone();
    }
    let endpoint = endpoint_key(&scoped);
    let idle = live.lock().ok().and_then(|mut sessions| {
        sessions
            .get_mut(&id)
            .and_then(|session| session.idle.take())
    });
    let (mut conn, reused) = match idle {
        Some(idle) if idle.endpoint == endpoint => {
            let mut conn = idle.conn;
            if idle.database != request.database
                && client::select_database(&mut conn, &request.database).is_err()
            {
                (
                    client::open(&scoped, password, request.timeout_seconds)?,
                    false,
                )
            } else {
                (conn, true)
            }
        }
        _ => (
            client::open(&scoped, password, request.timeout_seconds)?,
            false,
        ),
    };
    let result = match client::inspect_on(&mut conn, &request) {
        Ok(result) => result,
        Err(_) if reused => {
            conn = client::open(&scoped, password, request.timeout_seconds)?;
            client::inspect_on(&mut conn, &request)?
        }
        Err(error) => return Err(error),
    };
    if let Ok(mut sessions) = live.lock() {
        let session = sessions.entry(id).or_insert_with(|| LiveSession {
            connection: connection.clone(),
            password: password.map(|value| Zeroizing::new(value.to_string())),
            idle: None,
        });
        session.idle = Some(IdleConn {
            conn,
            endpoint,
            database: request.database.clone(),
        });
    }
    Ok(result)
}

pub(crate) async fn connections(state: &DatabaseService) -> Result<Vec<ConnectionConfig>> {
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || repository::list(&repository::open(&path)?)).await?
}

pub(crate) async fn save(
    state: &DatabaseService,
    mut connection: ConnectionConfig,
    password: Option<String>,
    clear_password: bool,
) -> Result<ConnectionConfig> {
    let path = state.database.clone();
    let changes = state.changes.clone();
    let live = state.live.clone();
    tokio::task::spawn_blocking(move || {
        drop_live(&live, connection.id);
        let _lock = changes
            .lock()
            .map_err(|_| anyhow::anyhow!("连接配置锁不可用"))?;
        connection.validate()?;
        let db = repository::open(&path)?;
        let old_password = credentials::read_mysql_password(connection.id)?;
        let password = password.map(Zeroizing::new);
        ensure!(
            password
                .as_ref()
                .is_none_or(|value| value.len() <= 4096 && !value.contains('\0')),
            "密码过长或包含空字符"
        );
        connection.has_password = if clear_password {
            false
        } else {
            password.as_ref().is_some_and(|value| !value.is_empty())
                || old_password.as_ref().is_some_and(|value| !value.is_empty())
        };
        let changed = clear_password || password.as_ref().is_some_and(|value| !value.is_empty());
        if changed {
            credentials::set_mysql_password(
                connection.id,
                if clear_password {
                    None
                } else {
                    password.as_deref().map(String::as_str)
                },
            )?;
        }
        if let Err(error) = repository::save(&db, &connection) {
            if changed {
                credentials::set_mysql_password(
                    connection.id,
                    old_password.as_deref().map(String::as_str),
                )?;
            }
            return Err(error);
        }
        Ok(connection)
    })
    .await?
}

pub(crate) async fn delete(state: &DatabaseService, id: Uuid) -> Result<()> {
    let path = state.database.clone();
    let changes = state.changes.clone();
    let live = state.live.clone();
    tokio::task::spawn_blocking(move || {
        drop_live(&live, id);
        let _lock = changes
            .lock()
            .map_err(|_| anyhow::anyhow!("连接配置锁不可用"))?;
        let db = repository::open(&path)?;
        let old = credentials::read_mysql_password(id)?;
        credentials::set_mysql_password(id, None)?;
        if let Err(error) = repository::delete(&db, id) {
            credentials::set_mysql_password(id, old.as_deref().map(String::as_str))?;
            return Err(error);
        }
        Ok(())
    })
    .await?
}

pub(crate) async fn test_connection(
    state: &DatabaseService,
    mut connection: ConnectionConfig,
    password: Option<String>,
    clear_password: bool,
) -> Result<QueryResult> {
    let path = state.database.clone();
    let permit = state.queries.clone().acquire_owned().await?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        connection.validate()?;
        let password = password.map(Zeroizing::new);
        ensure!(
            password
                .as_ref()
                .is_none_or(|value| value.len() <= 4096 && !value.contains('\0')),
            "密码过长或包含空字符"
        );
        let password = match password.filter(|value| !value.is_empty()) {
            Some(value) if !clear_password => Some(value),
            _ if !clear_password
                && repository::exists(&repository::open(&path)?, connection.id)? =>
            {
                credentials::read_mysql_password(connection.id)?
            }
            _ => None,
        };
        client::test(&connection, password.as_deref().map(String::as_str))
    })
    .await?
}

pub(crate) async fn inspect(
    state: &DatabaseService,
    id: Uuid,
    request: InspectRequest,
) -> Result<QueryResult> {
    let path = state.database.clone();
    let live = state.live.clone();
    let permit = state.queries.clone().acquire_owned().await?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if matches!(request.kind, super::model::InspectKind::Explain) {
            ensure!(
                crate::features::settings::load(&path)?.ai_mysql_explain,
                "MySQL 执行计划工具已关闭"
            );
            let (connection, password) = cached_credentials(&live, &path, id)?;
            let mut conn = client::open(&connection, password.as_deref().map(String::as_str), 15)?;
            return client::inspect_on(&mut conn, &request);
        }
        let (connection, password) = cached_credentials(&live, &path, id)?;
        inspect_cached(
            &live,
            id,
            &connection,
            password.as_deref().map(String::as_str),
            request,
        )
    })
    .await?
}

pub(crate) async fn execute(
    state: &DatabaseService,
    id: Uuid,
    database: String,
    sql: String,
    confirmed: bool,
    options: Option<ExecuteOptions>,
) -> Result<Vec<QueryResult>> {
    ensure!(confirmed, "请先确认 SQL 执行");
    ensure!(
        !sql.trim().is_empty() && sql.len() <= 1_000_000,
        "SQL 不能为空或超过 1 MB"
    );
    let path = state.database.clone();
    let live = state.live.clone();
    let permit = state.queries.clone().acquire_owned().await?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let (mut connection, password) = cached_credentials(&live, &path, id)?;
        connection.database = database;
        client::execute(
            &connection,
            password.as_deref().map(String::as_str),
            &sql,
            options.unwrap_or_default(),
        )
    })
    .await?
}

pub(crate) async fn groups(state: &DatabaseService) -> Result<Vec<String>> {
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || repository::groups(&repository::open(&path)?)).await?
}

pub(crate) async fn save_group(
    state: &DatabaseService,
    previous: Option<String>,
    name: String,
) -> Result<()> {
    let path = state.database.clone();
    let changes = state.changes.clone();
    tokio::task::spawn_blocking(move || {
        let _lock = changes
            .lock()
            .map_err(|_| anyhow::anyhow!("连接配置锁不可用"))?;
        repository::save_group(&repository::open(&path)?, previous.as_deref(), name.trim())
    })
    .await?
}

pub(crate) async fn delete_group(state: &DatabaseService, name: String) -> Result<()> {
    let path = state.database.clone();
    let changes = state.changes.clone();
    tokio::task::spawn_blocking(move || {
        let _lock = changes
            .lock()
            .map_err(|_| anyhow::anyhow!("连接配置锁不可用"))?;
        repository::delete_group(&repository::open(&path)?, &name)
    })
    .await?
}
