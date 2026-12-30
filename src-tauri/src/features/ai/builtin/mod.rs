//! In-process MCP servers. Only tool calls and explicit connection tests contact a target.
mod api;
mod catalog;
pub(super) mod cluster;
mod diagnostics;
mod inspect;
mod inventory;
mod metrics;
pub(super) mod pod;
mod ranking;
mod resources;
pub(super) mod ssh;
mod summary;
mod wire;
pub(super) use catalog::{Evidence, Query, Source, Tool as ServiceTool};
use catalog::{PROVIDERS, Provider};
pub(super) use summary::share;

use crate::features::settings::McpServer;
use anyhow::{Context, Result, ensure};
use rmcp::{
    ErrorData, RoleServer, ServerHandler,
    model::{
        CallToolRequestParam, CallToolResult, Content, ListToolsResult, PaginatedRequestParam,
        ServerCapabilities, ServerInfo, Tool,
    },
    service::RequestContext,
};
use serde_json::Value;
use std::time::Duration;
use url::Url;
use zeroize::Zeroizing;

fn provider(s: &McpServer) -> Result<&'static Provider> {
    PROVIDERS
        .iter()
        .find(|p| Some(&p.id) == s.builtin.as_ref())
        .context("未知内置 MCP")
}

pub(crate) fn validate(s: &McpServer) -> Result<()> {
    let p = provider(s)?;
    ensure!(
        p.endpoint.is_some()
            && s.tools.iter().all(|t| p.tools.contains_key(t)
                && ServiceTool::find(t).is_some_and(ServiceTool::independent)),
        "内置工具不匹配"
    );
    let url = Url::parse(&s.target).context("服务地址格式无效")?;
    ensure!(
        url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
            && url.query().is_none(),
        "地址不能包含凭据、查询参数或片段"
    );
    let local = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    let kind = p.id.as_str();
    let socket = matches!(kind, "mysql" | "redis" | "kafka" | "postgresql");
    let scheme = if socket { kind } else { "http" };
    ensure!(
        url.scheme() == format!("{scheme}s") || (local && url.scheme() == scheme),
        "远程服务需要 {scheme}s://，明文连接仅限本机"
    );
    if socket {
        ensure!(
            url.port().is_some_and(|n| n > 0)
                && (matches!(url.path(), "" | "/")
                    || (kind == "postgresql"
                        && url.path().len() <= 64
                        && url.path()[1..]
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b)))),
            "请检查端口及数据库路径"
        );
    }
    ensure!(
        s.args.is_empty()
            || (matches!(kind, "mysql" | "redis" | "postgresql" | "rabbitmq")
                && s.args.len() == 1
                && !s.args[0].trim().is_empty()
                && s.args[0].len() <= 128
                && !s.args[0].chars().any(char::is_control)),
        "用户名无效"
    );
    ensure!(
        !matches!(kind, "mysql" | "postgresql" | "rabbitmq") || !s.args.is_empty(),
        "请填写只读账号"
    );
    ensure!(
        kind != "redis" || s.args.is_empty() || s.bearer,
        "Redis ACL 用户需要密码"
    );
    ensure!(kind != "kafka" || !s.bearer, "Kafka 暂不支持 SASL");
    Ok(())
}

pub(super) struct Handler {
    provider: &'static Provider,
    selected: Vec<String>,
    url: Url,
    account: Option<String>,
    key: Zeroizing<String>,
}

impl Handler {
    pub(super) fn new(s: &McpServer, key: Zeroizing<String>) -> Result<Self> {
        s.validate()?;
        Ok(Self {
            provider: provider(s)?,
            selected: s.tools.clone(),
            url: Url::parse(&s.target)?,
            account: s.args.first().cloned(),
            key,
        })
    }

    async fn query(&self, query: Query<'_>) -> Result<Value> {
        let report = match self.provider.id.as_str() {
            "mysql" => self.mysql(query).await,
            "postgresql" => self.postgres(query).await,
            "redis" => self.redis(query).await,
            "kafka" => self.kafka(query).await,
            _ => self.http_query(query).await,
        }?;
        if query.tool.operation.fields.is_empty() {
            Ok(report)
        } else {
            query.select(report).context("missing fields")
        }
    }
}

impl ServerHandler for Handler {
    fn get_info(&self) -> ServerInfo {
        ServerInfo {
            capabilities: ServerCapabilities::builder().enable_tools().build(),
            ..Default::default()
        }
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParam>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(
            self.selected
                .iter()
                .filter_map(|name| ServiceTool::find(name))
                .map(|tool| {
                    Tool::new(
                        tool.name,
                        tool.description(),
                        tool.schema().as_object().unwrap().clone(),
                    )
                })
                .collect(),
        ))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParam,
        _: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let args = Value::Object(request.arguments.unwrap_or_default());
        let query = ServiceTool::find(&request.name)
            .filter(|tool| {
                tool.service() == self.provider.id && self.selected.iter().any(|n| n == tool.name)
            })
            .and_then(|tool| tool.query(&args, None))
            .ok_or_else(|| ErrorData::invalid_params("工具或参数无效", None))?;
        Ok(
            match tokio::time::timeout(Duration::from_secs(15), self.query(query)).await {
                Ok(Ok(value)) => CallToolResult::structured(value),
                _ => CallToolResult::error(vec![Content::text(
                    "只读查询失败，请检查地址、证书、账号与权限",
                )]),
            },
        )
    }
}
