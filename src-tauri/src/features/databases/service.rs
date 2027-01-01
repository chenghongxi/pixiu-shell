use super::{
    ConnectionConfig, ExecuteOptions, InspectRequest, QueryResult, client, model::DatabaseEngine,
    postgres, repository,
};
use crate::infra::credentials;
use anyhow::{Result, ensure};
use mysql::Conn;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::sync::oneshot;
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
    pg: Option<postgres::Session>,
}

enum QueryTarget {
    Mysql {
        connection: ConnectionConfig,
        password: Option<Zeroizing<String>>,
        thread_id: u32,
    },
    Postgres(postgres::Cancel),
}

enum QueryConnection {
    Mysql(Conn),
    Postgres(postgres::Session),
}

enum Execution {
    Waiting(oneshot::Sender<()>),
    Running(Arc<QueryTarget>),
}

pub(crate) struct DatabaseService {
    database: PathBuf,
    changes: Arc<Mutex<()>>,
    queries: Arc<tokio::sync::Semaphore>,
    live: Arc<Mutex<HashMap<Uuid, LiveSession>>>,
    executions: Mutex<HashMap<Uuid, Execution>>,
}

impl DatabaseService {
    pub(crate) fn new(database: PathBuf) -> Self {
        Self {
            database,
            changes: Default::default(),
            queries: Arc::new(tokio::sync::Semaphore::new(4)),
            live: Default::default(),
            executions: Default::default(),
        }
    }
}

fn endpoint_key(config: &ConnectionConfig) -> String {
    format!(
        "{}@{}:{}:{}:{}:{}",
        config.username,
        config.address,
        config.port,
        config.tls,
        config.tls_ca,
        config.io_timeout_seconds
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
            pg: None,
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
    if connection.engine == DatabaseEngine::Postgresql {
        let idle = live
            .lock()
            .unwrap()
            .get_mut(&id)
            .and_then(|session| session.pg.take());
        let pg = match idle {
            Some(pg) if !pg.closed() => pg,
            _ => postgres::open(connection, password, "")?,
        };
        let result = pg.inspect(&request)?;
        if let Some(session) = live.lock().unwrap().get_mut(&id) {
            session.pg = Some(pg);
        }
        return Ok(result);
    }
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
                (client::open(&scoped, password)?, false)
            } else {
                (conn, true)
            }
        }
        _ => (client::open(&scoped, password)?, false),
    };
    let result = match client::inspect_on(&mut conn, &request) {
        Ok(result) => result,
        Err(_) if reused => {
            conn = client::open(&scoped, password)?;
            client::inspect_on(&mut conn, &request)?
        }
        Err(error) => return Err(error),
    };
    if let Ok(mut sessions) = live.lock() {
        if let Some(session) = sessions.get_mut(&id) {
            session.idle = Some(IdleConn {
                conn,
                endpoint,
                database: request.database,
            });
        }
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
        drop_live(&live, connection.id);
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
        let password = password.as_deref().map(String::as_str);
        if connection.engine == DatabaseEngine::Postgresql {
            return postgres::open(&connection, password, "")?.test();
        }
        client::test(&connection, password)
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
                "数据库执行计划工具已关闭"
            );
            let (mut connection, password) = cached_credentials(&live, &path, id)?;
            connection.io_timeout_seconds = 15;
            if connection.engine == DatabaseEngine::Postgresql {
                return postgres::open(
                    &connection,
                    password.as_deref().map(String::as_str),
                    &request.database,
                )?
                .inspect(&request);
            }
            let mut conn = client::open(&connection, password.as_deref().map(String::as_str))?;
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
    let options = options.unwrap_or_default();
    ensure!(
        (1..=10_000).contains(&options.max_rows),
        "结果行数必须在 1 到 10000 之间"
    );
    let execution_id = options.execution_id.unwrap_or_else(Uuid::new_v4);
    let (cancel, cancelled) = oneshot::channel();
    {
        let mut executions = state.executions.lock().unwrap();
        ensure!(!executions.contains_key(&execution_id), "重复的执行 ID");
        executions.insert(execution_id, Execution::Waiting(cancel));
    }
    let connect = async {
        let path = state.database.clone();
        let live = state.live.clone();
        let permit = state.queries.clone().acquire_owned().await?;
        tokio::task::spawn_blocking(move || {
            let (mut connection, password) = cached_credentials(&live, &path, id)?;
            if connection.engine == DatabaseEngine::Postgresql {
                let pg = postgres::open(
                    &connection,
                    password.as_deref().map(String::as_str),
                    &database,
                )?;
                let target = QueryTarget::Postgres(pg.cancel());
                return Ok((permit, QueryConnection::Postgres(pg), target));
            }
            connection.database = database;
            let conn = client::open(&connection, password.as_deref().map(String::as_str))?;
            let target = QueryTarget::Mysql {
                connection,
                password,
                thread_id: conn.connection_id(),
            };
            Ok::<_, anyhow::Error>((permit, QueryConnection::Mysql(conn), target))
        })
        .await?
    };
    let result = async {
        let (permit, mut conn, target) = tokio::select! {
            _ = cancelled => anyhow::bail!("查询已取消"),
            result = connect => result?,
        };
        {
            let mut executions = state.executions.lock().unwrap();
            let query = executions
                .get_mut(&execution_id)
                .ok_or_else(|| anyhow::anyhow!("查询已取消"))?;
            *query = Execution::Running(Arc::new(target));
        }
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            match &mut conn {
                QueryConnection::Mysql(conn) => client::execute(conn, &sql, options.max_rows),
                QueryConnection::Postgres(pg) => pg.execute(&sql, options.max_rows),
            }
        })
        .await?
    }
    .await;
    state.executions.lock().unwrap().remove(&execution_id);
    result
}

pub(crate) async fn stop(state: &DatabaseService, execution_id: Uuid) -> Result<()> {
    let target = {
        let mut executions = state.executions.lock().unwrap();
        match executions.get(&execution_id) {
            Some(Execution::Waiting(_)) => {
                if let Some(Execution::Waiting(cancel)) = executions.remove(&execution_id) {
                    let _ = cancel.send(());
                }
                return Ok(());
            }
            Some(Execution::Running(target)) => target.clone(),
            None => return Ok(()),
        }
    };
    // Cancellation needs its own connection even when all query slots are in use.
    let (mut config, password, thread_id) = match target.as_ref() {
        QueryTarget::Postgres(cancel) => return cancel.stop().await,
        QueryTarget::Mysql {
            connection,
            password,
            thread_id,
        } => (connection.clone(), password.clone(), *thread_id),
    };
    let mut conn = tokio::task::spawn_blocking(move || {
        config.database.clear();
        config.io_timeout_seconds = config.connect_timeout_seconds;
        client::open(&config, password.as_deref().map(String::as_str))
    })
    .await??;
    if !matches!(state.executions.lock().unwrap().get(&execution_id),
        Some(Execution::Running(current)) if Arc::ptr_eq(current, &target))
    {
        return Ok(());
    }
    tokio::task::spawn_blocking(move || client::stop(&mut conn, thread_id)).await?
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
