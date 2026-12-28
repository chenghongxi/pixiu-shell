use super::{
    metrics,
    model::{Action, AiRequest},
    policy::{self, Budget},
    projection::Views,
    service::{self, AiService, Output},
    tools::Registry,
};
use crate::{features::settings::Preferences, infra::events::EventSink};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::{oneshot, watch};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Pending(Mutex<HashMap<Uuid, (Uuid, oneshot::Sender<Value>)>>);

impl Pending {
    pub fn clear(&self, id: Uuid) {
        self.0.lock().unwrap().remove(&id);
    }
    async fn ask(
        &self,
        id: Uuid,
        channel: &EventSink<Value>,
        event: &str,
        payload: Value,
    ) -> Result<Value> {
        let (tx, rx) = oneshot::channel();
        let ticket = Uuid::new_v4();
        self.0.lock().unwrap().insert(id, (ticket, tx));
        channel.send(json!({"eventType":event,"ticket":ticket,"payload":payload}))?;
        Ok(tokio::time::timeout(Duration::from_secs(600), rx)
            .await
            .context("审批已超时")??)
    }
    fn answer(&self, id: Uuid, ticket: Uuid, value: Value) -> Result<()> {
        let mut pending = self.0.lock().unwrap();
        ensure!(
            pending.get(&id).is_some_and(|(token, _)| *token == ticket),
            "审批已失效"
        );
        let (_, tx) = pending.remove(&id).unwrap();
        tx.send(value).map_err(|_| anyhow::anyhow!("任务已结束"))
    }
}

pub(crate) fn ai_respond(
    state: &AiService,
    request_id: Uuid,
    ticket: Uuid,
    value: Value,
) -> Result<()> {
    state.pending.answer(request_id, ticket, value)
}

async fn settings(state: &AiService) -> Result<Preferences> {
    let path = state.database.clone();
    tokio::task::spawn_blocking(move || crate::features::settings::load(&path)).await?
}

async fn recheck(
    state: &AiService,
    request: &AiRequest,
    initial: &Preferences,
) -> Result<Preferences> {
    let current = settings(state).await?;
    ensure!(
        current.ai_agent_enabled
            && initial.ai_agent_auto_run == current.ai_agent_auto_run
            && initial.ai_agent_text == current.ai_agent_text
            && initial.ai_agent_commands == current.ai_agent_commands
            && initial.ai_agent_auto_commands == current.ai_agent_auto_commands
            && initial.ai_agent_compatibility == current.ai_agent_compatibility
            && initial.ai_mcp_servers == current.ai_mcp_servers
            && initial.ai_agent_limit == current.ai_agent_limit,
        "工具授权已变化，请重新发起任务"
    );
    service::chat_endpoint(&current, request)?;
    ensure!(
        request.mcp_only || state.sessions.is_local_ssh(request.terminal_id)?,
        "来源会话已变化"
    );
    Ok(current)
}

fn finish(channel: &EventSink<Value>, content: &str, stopped: bool) -> Result<()> {
    channel.send(json!({"eventType":"assistant_message","payload":{"content":content}}))?;
    channel.send(json!({"eventType":"run_finished","payload":{"status":if stopped {"stopped"} else {"completed"}}}))
}

fn partial(channel: &EventSink<Value>, request: &AiRequest, reason: &str) -> Result<()> {
    let text = request.context.partial_report(reason);
    channel.send(json!({"eventType":"assistant_message","payload":{"content":text}}))?;
    channel.send(json!({"eventType":"run_finished","payload":{"status":"partial"}}))
}

pub(super) async fn run(
    state: &AiService,
    known_hosts: PathBuf,
    mut request: AiRequest,
    channel: &EventSink<Value>,
    cancelled: watch::Receiver<bool>,
) -> Result<()> {
    let initial = settings(state).await?;
    if !matches!(request.action, Action::Diagnose) {
        let reply = service::run_local_chat(&initial, &request, channel, None).await?;
        return finish(
            channel,
            reply["conclusion"].as_str().context("未收到回答")?,
            false,
        );
    }
    let id = request.request_id;
    ensure!(initial.ai_agent_enabled, "Agent 已关闭");
    let host_id = if request.mcp_only {
        None
    } else {
        state.sessions.ssh_host(request.terminal_id)?.id
    };
    let monitor = || state.samples.read(request.terminal_id, host_id?);
    let mut registry = if request.mcp_only {
        Registry::external()
    } else {
        let mut registry = Registry::host(initial.ai_agent_commands);
        if monitor().is_some() {
            registry.enable_monitor();
        }
        registry.environment = state.environments.read(&request);
        registry
    };
    registry
        .directory
        .configure(!request.mcp_only, host_id, &initial.ai_mcp_servers);
    ensure!(
        !request.mcp_only || !registry.definitions().is_empty(),
        "暂无可用的 MCP 工具，请检查服务与授权"
    );
    let mut budget = Budget::default();
    let mut ssh = None;
    let mut views = Views::default();
    let mut turns = 0u32;
    let mut shortcut = request
        .shortcut_question()
        .and_then(|question| registry.shortcut(question, initial.ai_agent_limit));
    if shortcut.is_some() {
        let (gateway_id, _) = service::chat_endpoint(&initial, &request)?;
        ensure!(
            service::ai_key_configured(gateway_id).await?,
            "请先在设置 > AI 中配置 API Key"
        );
    }
    loop {
        turns += 1;
        if turns > u32::from(initial.ai_agent_limit) * 2 + 6 {
            return partial(channel, &request, "达到分析轮次上限。");
        }
        // Shortcuts bypass planning, not authorization or evidence checks.
        let proposed = match shortcut.take() {
            Some(plan) => Ok(plan),
            None if turns == 1 => {
                service::run_local_chat(&initial, &request, channel, Some(&registry)).await
            }
            None => {
                let current = recheck(state, &request, &initial).await?;
                service::run_local_chat(&current, &request, channel, Some(&registry)).await
            }
        };
        let plan = match proposed {
            Ok(plan) => plan,
            Err(_) if request.context.has_results() => {
                recheck(state, &request, &initial).await?;
                return partial(channel, &request, "模型未能完成分析，以下为本地采集结果。");
            }
            Err(error) => return Err(error),
        };
        request.context.compatibility = plan["compatibility"] == true;
        if request.final_only && !plan["conclusion"].is_string() {
            return partial(channel, &request, "未收到可核验的结论。");
        }
        if let Some(entry) = plan["discover"].as_str() {
            recheck(state, &request, &initial).await?;
            let message = if entry.starts_with("external_") {
                "正在连接所选 MCP 服务…"
            } else {
                "正在加载排查参考…"
            };
            channel.send(json!({"eventType":"status","payload":{"message":message}}))?;
            let skill = registry.directory.skill_title(entry);
            let guide = registry.directory.load(entry, &mut registry.mcp).await;
            if let Some(title) = skill {
                channel.send(json!({"eventType":"skill_loaded","payload":{"title":title}}))?;
            }
            request.context.discovery.push(guide);
            continue;
        }
        if let Some(text) = plan["conclusion"].as_str() {
            ensure!(!text.trim().is_empty(), "AI 未返回排查结论");
            let gaps = request.context.verify(&plan);
            if gaps.is_empty() && request.context.has_results() {
                return finish(channel, text, false);
            }
            if !request.context.has_results() {
                if plan["source"].is_string() {
                    if plan["source"] == "history" && request.history.trim().is_empty() {
                        return finish(channel, "当前上下文没有可用的历史记录。", false);
                    }
                    return finish(channel, text, false);
                }
                if request.context.retry("尚未开始采集。按语义选择：无需采集请用 answer_from_context（含 source），查询实时状态请先调用所需工具。") {
                    channel.send(
                        json!({"eventType":"status","payload":{"message":"正在核对采集需求…"}}),
                    )?;
                    continue;
                }
                return finish(
                    channel,
                    "模型未能区分历史回答和实时查询，本轮没有执行工具。",
                    false,
                );
            }
            let unresolved: Vec<_> = gaps.iter().filter(|g| g.blocked.is_none()).collect();
            let citations_only = unresolved.iter().all(|g| g.covered);
            let reason = unresolved
                .iter()
                .map(|g| format!("目标 {}：{}", g.goal, g.reason))
                .collect::<Vec<_>>()
                .join("；");
            if !unresolved.is_empty() && (!request.final_only || citations_only)
                && request.context.retry(&format!("{reason}。仅引用各自 candidate_ids 内覆盖 needs 的编号，缺少采样才补查，无法完成请标明 blocked。")) {
                // Correct citations without giving the model another chance to collect.
                request.final_only |= citations_only;
                channel.send(
                    json!({"eventType":"status","payload":{"message":"正在核对未完成项目…"}}),
                )?;
                continue;
            }
            let details = gaps
                .iter()
                .map(|g| format!("{}：{}", g.label, g.blocked.as_deref().unwrap_or(g.reason)))
                .collect::<Vec<_>>()
                .join("；");
            return partial(channel, &request, &details);
        }
        if plan["invalid"] == true {
            if request
                .context
                .retry("调用格式、参数或权限无效，本轮没有执行。请核对工具定义，勿请求未授权操作。")
            {
                channel.send(
                    json!({"eventType":"status","payload":{"message":"正在校正工具参数…"}}),
                )?;
                continue;
            }
            if !request.context.has_results() {
                return partial(
                    channel,
                    &request,
                    "模型未能生成有效的查询，本轮未执行工具。",
                );
            }
            request.final_only = true;
            continue;
        }
        let proposed = plan["steps"].as_array().context("工具计划无效")?;
        if !request.context.accept_query(&plan, proposed) {
            if request.context.retry("整机指标或排行无法证明指定对象的占用，本轮未执行。重新提交本轮目标，按范围选择定向进程采样、容器或服务工具。若用户还要求整机采样，单独声明无 subject 的整机目标。") {
                channel.send(json!({"eventType":"status","payload":{"message":"正在核对采样范围…"}}))?;
                continue;
            }
            return partial(
                channel,
                &request,
                "未能确认目标的采样范围，未使用整机数据代替。",
            );
        }
        let eligible: Vec<_> = proposed
            .iter()
            .filter(|step| !request.context.failed_operation(step))
            .cloned()
            .collect();
        if eligible.is_empty() && !proposed.is_empty() {
            return partial(
                channel,
                &request,
                "此入口的查询已失败，未改用其他分组重复请求。",
            );
        }
        let mut steps = budget.propose(&eligible, initial.ai_agent_limit)?;
        if steps.is_empty() {
            if request
                .context
                .retry("请求的查询均已执行。请使用已有结果，或针对缺口选择不同的已授权查询。")
            {
                channel.send(
                    json!({"eventType":"status","payload":{"message":"正在检查其他采集方式…"}}),
                )?;
                continue;
            }
            request.final_only = true;
            continue;
        }
        request.context.infer_missing_goals(&steps);
        let automatic = |step: &Value| policy::automatic(step, &initial, &registry.services);
        let pending: Vec<_> = steps.iter().filter(|step| !automatic(step)).collect();
        if !pending.is_empty() {
            let auto: Vec<_> = steps
                .iter()
                .filter(|step| automatic(step))
                .map(|step| &step["label"])
                .collect();
            let decision = state
                .pending
                .ask(
                    id,
                    channel,
                    "approval_required",
                    json!({"steps":pending,"automatic":auto,"reason":plan["reason"]}),
                )
                .await?;
            let selected = decision.as_array().context("审批响应无效")?;
            ensure!(
                selected
                    .iter()
                    .all(|id| id.is_string() && pending.iter().any(|s| id == &s["callId"])),
                "审批调用已失效"
            );
            if selected.is_empty() {
                return finish(channel, "排查已停止。", true);
            }
            steps.retain(|step| {
                let keep = automatic(step) || selected.contains(&step["callId"]);
                if !keep {
                    budget.reject(step);
                }
                keep
            });
        }
        // Planning or approval can outlive the idle discovery connection.
        if steps.iter().any(|s| s["clusterSource"].is_string()) {
            ssh = None;
        }
        let mut results = Vec::new();
        let mut i = 0;
        while i < steps.len() {
            recheck(state, &request, &initial).await?;
            let start = i;
            let external = steps[i]["kind"] == "mcp";
            let snapshot = steps[i]["kind"] == "snapshot";
            i += 1;
            while !external
                && !snapshot
                && i < steps.len()
                && steps[i]["kind"] != "mcp"
                && steps[i]["kind"] != "snapshot"
            {
                i += 1;
            }
            let batch = &steps[start..i];
            budget.dispatch(batch);
            let started = Instant::now();
            let outputs = if snapshot {
                channel.send(json!({"eventType":"tool_start","payload":batch[0]}))?;
                let sample = match monitor() {
                    Some(s) => {
                        let usage = s.values["memTotalKiB"]
                            .as_u64()
                            .zip(s.values["memAvailableKiB"].as_u64())
                            .and_then(|(t, a)| metrics::memory(t, a, &mut views.meters))
                            .unwrap_or_else(|| "内存数据不可用".into());
                        service::Sample {
                            at: s.at,
                            output: Output::Data(format!("监控快照：{usage}；{}", s.values)),
                        }
                    }
                    None => service::Sample::new(Output::Failed(
                        "监控快照已过期，请按需实时采集".into(),
                    )),
                };
                sample.output.report(channel, &batch[0])?;
                vec![sample]
            } else if external {
                channel.send(json!({"eventType":"tool_start","payload":batch[0]}))?;
                let output = match registry.mcp.execute(&batch[0]).await {
                    Ok(super::mcp::Reply::ToolError) => {
                        Output::Failed("MCP 工具报告执行失败".into())
                    }
                    Ok(super::mcp::Reply::Text(text)) => Output::Data(text),
                    Err(_) => Output::Failed(
                        "MCP 调用失败或超时，实际执行状态未知，不要重试该操作".into(),
                    ),
                };
                output.report(channel, &batch[0])?;
                vec![service::Sample::new(output)]
            } else {
                service::collect(
                    state,
                    known_hosts.clone(),
                    request.terminal_id,
                    cancelled.clone(),
                    batch
                        .iter()
                        .map(|s| (s.clone(), registry.services.route(s)))
                        .collect(),
                    channel.clone(),
                    &mut ssh,
                )
                .await?
            };
            channel.send(json!({"eventType":"timing","payload":{"phase":"collect","ms":started.elapsed().as_millis()}}))?;
            ensure!(outputs.len() == batch.len(), "采集结果不完整");
            results.extend(outputs);
        }
        let batch = views.collect(
            &mut registry,
            steps.into_iter().zip(results),
            initial.ai_agent_text,
            |env| state.environments.save(&request, env),
        );
        let (observations, reviewed) = if let Some(preview) = batch.preview() {
            let decision = state
                .pending
                .ask(id, channel, "evidence_required", json!({"text":preview}))
                .await?;
            let Some(text) = decision.as_str().filter(|s| !s.trim().is_empty()) else {
                return finish(channel, "排查已停止。", true);
            };
            (batch.finish(Some(text))?, true)
        } else {
            (batch.finish(None)?, false)
        };
        request.context.record(observations);
        request.final_only = budget.exhausted(initial.ai_agent_limit);
        if request.final_only {
            request.context.guidance = "已达到工具调用上限，明确列出未确认项目。".into();
        }
        channel.send(json!({"eventType":"approved","payload":{
            "text":request.context.evidence(),"reviewed":reviewed,"meters":views.visible_meters(),
            "tables":views.tables,"services":views.services,"memory":request.context.memory(),"references":request.context.references(),
            "selectedService":request.context.selected_service()
        }}))?;
    }
}
