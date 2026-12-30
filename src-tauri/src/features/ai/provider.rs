use crate::infra::events::EventSink;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Debug)]
pub(super) struct InvalidPlan(pub &'static str);

impl std::fmt::Display for InvalidPlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

#[derive(Default)]
struct Reply {
    text: String,
    calls: BTreeMap<u64, Value>,
    complete: bool,
}

impl Reply {
    fn push(&mut self, frame: &str) -> Result<Option<String>> {
        if frame == "[DONE]" {
            self.complete = true;
            return Ok(None);
        }
        let value: Value = serde_json::from_str(frame).context("AI 流式消息格式错误")?;
        ensure!(value.get("error").is_none(), "AI 网关返回流式错误");
        let choice = &value["choices"][0];
        let delta = &choice["delta"];
        if let Some(calls) = delta["tool_calls"].as_array() {
            for part in calls {
                let index = match part.get("index") {
                    Some(v) => v.as_u64(),
                    None if calls.len() == 1 && self.calls.len() <= 1 => {
                        Some(self.calls.keys().next().copied().unwrap_or(0))
                    }
                    None => None,
                }
                .context(InvalidPlan("工具调用索引不明确，请分开调用"))?;
                ensure!(
                    self.calls.len() < super::policy::PLAN_LIMIT || self.calls.contains_key(&index),
                    InvalidPlan("工具调用过多，请拆成较小的批次")
                );
                ensure!(
                    part["type"].is_null() || part["type"] == "function",
                    InvalidPlan("不支持的工具调用类型")
                );
                let call = self.calls.entry(index).or_insert_with(
                    || json!({"type":"function","function":{"name":"","arguments":""}}),
                );
                if let Some(id) = part["id"].as_str().filter(|id| !id.is_empty()) {
                    ensure!(
                        call["id"].is_null() || call["id"] == id,
                        InvalidPlan("工具调用索引冲突")
                    );
                    call["id"] = json!(id);
                }
                let target = &mut call["function"];
                for key in ["name", "arguments"] {
                    if let Some(fragment) = part["function"][key].as_str()
                        && let Value::String(combined) = &mut target[key]
                    {
                        ensure!(
                            combined.len() + fragment.len() <= 16384,
                            InvalidPlan("工具参数过长，请缩小范围")
                        );
                        combined.push_str(fragment);
                    }
                }
            }
        }
        if let Some(reason) = choice["finish_reason"].as_str() {
            ensure!(matches!(reason, "stop" | "tool_calls"), "AI 回复被截断");
            self.complete = true;
        }
        let text = delta["content"].as_str().unwrap_or("");
        self.text.push_str(text);
        Ok((!text.is_empty()).then(|| text.to_owned()))
    }
}

pub(super) enum Stream<'a> {
    Answer(&'a EventSink<Value>),
    Plan(&'a EventSink<Value>, std::time::Instant),
    Silent,
}

pub(super) async fn response(
    mut response: reqwest::Response,
    mut stream: Stream<'_>,
) -> Result<Value> {
    let streaming = response.status().is_success()
        && response
            .headers()
            .get("content-type")
            .and_then(|h| h.to_str().ok())
            .is_some_and(|v| v.starts_with("text/event-stream"));
    let mut reply = Reply::default();
    let mut buffer = Vec::new();
    let mut size = 0;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        size += chunk.len();
        ensure!(size <= 8 * 1024 * 1024, "AI 响应过长");
        buffer.extend_from_slice(&chunk);
        if !streaming {
            continue;
        }
        while let Some(end) = buffer.iter().position(|&v| v == b'\n') {
            let line = std::str::from_utf8(&buffer[..end])?.trim_end_matches('\r');
            if let Some(value) = line.strip_prefix("data:") {
                data.push(value.trim_start().to_owned());
            } else if line.is_empty() && !data.is_empty() {
                let frame = data.join("\n");
                data.clear();
                let content = reply.push(&frame)?;
                match (&stream, content) {
                    (Stream::Answer(channel), Some(content)) => {
                        channel.send(
                            json!({"eventType":"assistant_delta","payload":{"content":content}}),
                        )?;
                    }
                    (Stream::Plan(channel, started), text)
                        if text.is_some() || !reply.calls.is_empty() =>
                    {
                        let message = if reply.calls.is_empty() {
                            "正在接收模型回复…"
                        } else {
                            "正在生成工具参数…"
                        };
                        channel.send(json!({"eventType":"first_response","payload":{"ms":started.elapsed().as_millis(),"message":message}}))?;
                        stream = Stream::Silent;
                    }
                    _ => {}
                }
                if reply.complete {
                    break;
                }
            }
            buffer.drain(..=end);
        }
        if reply.complete {
            break;
        }
    }
    if !streaming {
        return serde_json::from_slice(&buffer).context("AI 网关响应格式错误");
    }
    ensure!(reply.complete, "AI 流式回复意外中断");
    let calls = reply.calls.into_values().collect::<Vec<_>>();
    Ok(json!({"choices":[{"message":{"content":reply.text,"tool_calls":calls}}]}))
}
