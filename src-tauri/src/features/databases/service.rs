use super::{ConnectionConfig, ExecuteOptions, InspectRequest, QueryResult, client, repository};
use crate::infra::credentials;
use anyhow::{Result, ensure};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};
use uuid::Uuid;
use zeroize::Zeroizing;

pub(crate) struct DatabaseService {
    database: PathBuf,
    changes: Arc<Mutex<()>>,
    queries: Arc<tokio::sync::Semaphore>,
}

impl DatabaseService {
    pub(crate) fn new(database: PathBuf) -> Self {
        Self {
            database,
            changes: Default::default(),
            queries: Arc::new(tokio::sync::Semaphore::new(4)),
        }
    }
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
        Ok(connection)
    })
    .await?
}

pub(crate) async fn delete(state: &DatabaseService, id: Uuid) -> Result<()> {
    let path = state.database.clone();
    let changes = state.changes.clone();
    tokio::task::spawn_blocking(move || {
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
    let permit = state.queries.clone().acquire_owned().await?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let connection = repository::get(&repository::open(&path)?, id)?;
        let password = credentials::read_mysql_password(id)?;
        client::inspect(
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
    let permit = state.queries.clone().acquire_owned().await?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let mut connection = repository::get(&repository::open(&path)?, id)?;
        connection.database = database;
        let password = credentials::read_mysql_password(id)?;
        client::execute(
            &connection,
            password.as_deref().map(String::as_str),
            &sql,
            options.unwrap_or_default(),
        )
    })
    .await?
}
