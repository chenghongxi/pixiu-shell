use crate::features::settings::McpServer;
use anyhow::{Context, Result, ensure};
use http::Uri;
use reqwest::{Client, header};
use rmcp::{
    RoleClient, ServiceExt,
    model::{CallToolRequestParam, ClientJsonRpcMessage, Tool},
    service::RunningService,
    transport::{
        SseClientTransport, StreamableHttpClientTransport, TokioChildProcess,
        common::client_side_sse::BoxedSseResponse,
        sse_client::{SseClient, SseClientConfig, SseTransportError},
        streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::{Value, json};
use std::{collections::HashMap, time::Duration};
use tokio::time::timeout;
use zeroize::Zeroizing;

type Session = RunningService<RoleClient, ()>;

// Legacy SSE servers advertise a separate POST endpoint. Never forward credentials
// or tool arguments to an origin other than the one configured by the user.
#[derive(Clone)]
struct SameOrigin(Client, Uri);

impl SseClient for SameOrigin {
    type Error = reqwest::Error;
    async fn post_message(
        &self,
        uri: Uri,
        message: ClientJsonRpcMessage,
        auth: Option<String>,
    ) -> Result<(), SseTransportError<Self::Error>> {
        if uri.scheme() != self.1.scheme() || uri.authority() != self.1.authority() {
            return Err(SseTransportError::Io(std::io::Error::other(
                "MCP 跨域请求被拒绝",
            )));
        }
        self.0.post_message(uri, message, auth).await
    }
    async fn get_stream(
        &self,
        uri: Uri,
        id: Option<String>,
        auth: Option<String>,
    ) -> Result<BoxedSseResponse, SseTransportError<Self::Error>> {
        self.0.get_stream(uri, id, auth).await
    }
}

fn entry(server: &McpServer) -> Result<keyring::Entry> {
    Ok(keyring::Entry::new(
        "pixiu-shell.mcp",
        &server.id.to_string(),
    )?)
}

fn checked_token(token: String) -> Result<Zeroizing<String>> {
    let token = Zeroizing::new(token);
    ensure!(
        token.len() <= 4096 && !token.chars().any(char::is_control),
        "MCP 令牌无效"
    );
    Ok(token)
}

async fn credential(server: &McpServer, change: Option<String>) -> Result<Zeroizing<String>> {
    let server = server.clone();
    tokio::task::spawn_blocking(move || {
        let key = entry(&server)?;
        let binding = match &server.builtin {
            Some(kind) => json!([kind, server.target, server.args]).to_string(),
            None => server.target.clone(),
        };
        if let Some(value) = change {
            if value.is_empty() {
                match key.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => (),
                    Err(error) => return Err(error.into()),
                }
            } else {
                let token = checked_token(value)?;
                let stored = Zeroizing::new(format!("{binding}\n{}", token.as_str()));
                key.set_password(&stored)?;
            }
            return Ok(Zeroizing::new(String::new()));
        }
        let value = Zeroizing::new(key.get_password().context("请重新填写 MCP 令牌")?);
        let (target, token) = value.split_once('\n').context("MCP 令牌格式无效")?;
        ensure!(target == binding, "服务地址已变化，请重新填写 MCP 令牌");
        checked_token(token.to_string())
    })
    .await?
}

pub(crate) async fn ai_mcp_key(server: McpServer, token: String) -> Result<()> {
    server.validate()?;
    credential(&server, Some(token)).await?;
    Ok(())
}

async fn connect(server: &McpServer, token: Option<String>) -> Result<Session> {
    server.validate()?;
    let key = if server.bearer {
        match token.filter(|t| !t.is_empty()) {
            Some(t) => checked_token(t)?,
            None => credential(server, None).await?,
        }
    } else {
        Zeroizing::default()
    };
    if server.builtin.is_some() {
        let (local, client) = tokio::io::duplex(16384);
        let handler = super::builtin::Handler::new(server, key)?;
        tokio::spawn(async move {
            if let Ok(service) = handler.serve(local).await {
                let _ = service.waiting().await;
            }
        });
        return Ok(().serve(client).await?);
    }
    if server.transport == "stdio" {
        let mut command = tokio::process::Command::new(&server.target);
        command.args(&server.args).kill_on_drop(true).env_clear();
        for name in [
            "PATH",
            "HOME",
            "USERPROFILE",
            "SystemRoot",
            "TEMP",
            "TMP",
            "LANG",
            "APPDATA",
            "LOCALAPPDATA",
        ] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        return Ok(().serve(TokioChildProcess::new(command)?).await?);
    }
    let mut headers = header::HeaderMap::new();
    if server.bearer {
        let mut value = header::HeaderValue::from_str(&format!("Bearer {}", key.as_str()))?;
        value.set_sensitive(true);
        headers.insert(header::AUTHORIZATION, value);
    }
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .default_headers(headers)
        .build()?;
    if server.transport == "sse" {
        let transport = SseClientTransport::start_with_client(
            SameOrigin(client, server.target.parse()?),
            SseClientConfig {
                sse_endpoint: server.target.clone().into(),
                ..Default::default()
            },
        )
        .await?;
        Ok(().serve(transport).await?)
    } else {
        let config = StreamableHttpClientTransportConfig::with_uri(server.target.clone());
        Ok(
            ().serve(StreamableHttpClientTransport::with_client(client, config))
                .await?,
        )
    }
}

async fn discover(server: &McpServer, token: Option<String>) -> Result<(Session, Vec<Tool>)> {
    timeout(Duration::from_secs(20), async {
        let peer = connect(server, token)
            .await
            .map_err(|_| anyhow::anyhow!("MCP 连接失败，请检查地址、程序和认证信息"))?;
        let mut tools = Vec::new();
        let mut page = None;
        for _ in 0..16 {
            let batch = peer
                .list_tools(page)
                .await
                .context("无法获取 MCP 工具列表")?;
            tools.extend(batch.tools);
            ensure!(tools.len() <= 512, "MCP 服务工具数量超限");
            let Some(cursor) = batch.next_cursor else {
                return Ok((peer, tools));
            };
            page = Some(rmcp::model::PaginatedRequestParam {
                cursor: Some(cursor),
            });
        }
        anyhow::bail!("MCP 服务分页过多")
    })
    .await
    .context("MCP 连接超时")?
}

pub(crate) async fn ai_mcp_discover(
    server: McpServer,
    token: Option<String>,
) -> Result<Vec<String>> {
    server.validate()?;
    let (peer, tools) = discover(&server, token).await?;
    // Only the explicit settings action probes the target. Agent discovery stays local.
    if server.builtin.is_some() {
        ensure!(!tools.is_empty(), "请至少选择一个工具");
        timeout(Duration::from_secs(25), async {
            for tool in &tools {
                let result = peer
                    .call_tool(CallToolRequestParam {
                        name: tool.name.clone(),
                        arguments: None,
                    })
                    .await
                    .context("测试连接失败")?;
                ensure!(
                    result.is_error != Some(true),
                    "{} 查询失败，请检查地址、证书、账号和权限",
                    tool.description.as_deref().unwrap_or(&tool.name)
                );
            }
            Ok::<_, anyhow::Error>(())
        })
        .await
        .context("测试连接超时")??;
    }
    Ok(tools.into_iter().map(|t| t.name.into_owned()).collect())
}

#[derive(Default)]
pub(super) struct Catalog {
    sessions: Vec<Session>,
    routes: HashMap<String, Route>,
    pub definitions: Vec<Value>,
}

struct Route {
    index: usize,
    server: String,
    tool: String,
    builtin: bool,
}

#[derive(Debug, PartialEq)]
pub(super) enum Reply {
    Text(String),
    ToolError,
}

impl Catalog {
    pub async fn attach(&mut self, server: &McpServer) -> Result<()> {
        let (peer, tools) = discover(server, None).await?;
        let index = self.sessions.len();
        let builtin = server.builtin.is_some();
        let source = if builtin {
            "内置只读"
        } else {
            "外部工具"
        };
        for tool in tools {
            let name = tool.name.into_owned();
            if !server.tools.contains(&name) {
                continue;
            }
            let alias = format!("mcp_{index}_{}", self.routes.len());
            let description: String = tool
                .description
                .unwrap_or_default()
                .chars()
                .take(600)
                .collect();
            let schema = json!({"type":"function","function":{"name":alias,
                "description":format!("{source} {} / {}：{}",server.name,name,description),
                "parameters":tool.input_schema}});
            if schema.to_string().len() > 16384 || self.definitions.len() >= 64 {
                continue;
            }
            self.definitions.push(schema);
            self.routes.insert(
                alias,
                Route {
                    index,
                    server: server.name.clone(),
                    tool: name,
                    builtin,
                },
            );
        }
        self.sessions.push(peer);
        Ok(())
    }

    pub fn permission(&self, step: &Value) -> Option<super::policy::Permission> {
        use super::policy::{Disclosure, Execution, Permission};
        let route = self.routes.get(step["name"].as_str()?)?;
        if !route.builtin {
            return Some(Permission::REVIEW);
        }
        (step["builtinMcp"] == true
            && step["serviceTool"] == route.tool
            && step["serviceSource"] == route.index)
            .then_some(Permission::new(Execution::Confirm, Disclosure::Summary))
    }

    pub fn resolve(&self, alias: &str, args: &Value) -> Result<Value> {
        let route = self.routes.get(alias).context("未授权的 MCP 工具")?;
        let label = format!("{} / {}", route.server, route.tool);
        ensure!(
            args.is_object() && args.to_string().len() <= 8192,
            "MCP 参数无效或过长"
        );
        let command = if route.builtin {
            let query = super::builtin::ServiceTool::find(&route.tool)
                .and_then(|tool| tool.query(args, None))
                .context("内置 MCP 查询参数无效")?;
            format!("{} / {}", route.server, query.label())
        } else {
            format!("{label} {args}")
        };
        Ok(
            json!({"name":alias,"kind":"mcp","label":format!("MCP · {}",if route.builtin { &command } else { &label }),
            "command":command,"arguments":args,"builtinMcp":route.builtin,
            "serviceTool":route.builtin.then_some(&route.tool),
            "serviceSource":route.builtin.then_some(route.index)}),
        )
    }

    pub async fn execute(&self, step: &Value) -> Result<Reply> {
        let route = self
            .routes
            .get(step["name"].as_str().unwrap_or(""))
            .context("未知 MCP 工具")?;
        let result = timeout(
            Duration::from_secs(45),
            self.sessions[route.index].call_tool(CallToolRequestParam {
                name: route.tool.clone().into(),
                arguments: step["arguments"].as_object().cloned(),
            }),
        )
        .await
        .context("MCP 调用超时")?
        .map_err(|_| anyhow::anyhow!("MCP 工具调用失败"))?;
        if result.is_error == Some(true) {
            return Ok(Reply::ToolError);
        }
        let text = if let Some(value) = result.structured_content {
            value.to_string()
        } else {
            result
                .content
                .iter()
                .filter_map(|c| c.as_text().map(|t| t.text.as_str()))
                .collect::<Vec<_>>()
                .join("\n")
        };
        ensure!(!text.trim().is_empty(), "MCP 未返回文本或结构化结果");
        Ok(Reply::Text(text.chars().take(12000).collect()))
    }
}
