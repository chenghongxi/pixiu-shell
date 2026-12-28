import { Channel } from "@tauri-apps/api/core";
import { command } from "./api";
import type { ServiceSample } from "./ai-service-samples";
import { redactContext, type AiSnapshot } from "./terminal-ai";

export interface ToolStep {
  callId: string;
  name: string;
  arguments?: Record<string, unknown>;
  label: string;
  command: string;
  kind: "builtin" | "freeform" | "mcp" | "snapshot";
  builtinMcp?: boolean;
}

export interface TraceEvent {
  type:
    | "status"
    | "tool_start"
    | "tool_result"
    | "approved"
    | "finished"
    | "partial"
    | "stopped"
    | "failed";
  at: string;
  message: string;
  command?: string;
}

export interface AgentResult {
  text: string;
  meters: { label: string; percent: number }[];
  tables?: { title: string; at: number; columns: string[]; rows: string[][] }[];
  services?: ServiceSample[];
  localDirectories?: string[];
  memory?: string | null;
  selectedService?: string;
  references?: { name: string; facts: string[]; at: number }[];
}

interface AgentSession {
  signal: AbortSignal;
  checkSource: (snapshot: AiSnapshot) => void;
  confirm: (
    steps: ToolStep[],
    signal: AbortSignal,
    reason: string,
  ) => Promise<string[]>;
  review: (snapshot: AiSnapshot) => Promise<AiSnapshot | null>;
  onEvent: (event: TraceEvent, result?: AgentResult) => void;
  onText: (text: string) => void;
  onStatus: (text: string) => void;
}

export type ChatEvent =
  | { eventType: "status"; payload: { message: string } }
  | { eventType: "error"; payload: { message: string } }
  | {
      eventType: "assistant_delta" | "assistant_message";
      payload: { content: string };
    }
  | {
      eventType: "run_finished";
      payload: { status: string; errorMessage?: string };
    };

type RuntimeEvent =
  | ChatEvent
  | {
      eventType: "timing";
      payload: { phase: "model" | "correct" | "collect" | "ssh"; ms: number };
    }
  | { eventType: "first_response"; payload: { ms: number; message: string } }
  | { eventType: "skill_loaded"; payload: { title: string } }
  | { eventType: "tool_start"; payload: ToolStep }
  | {
      eventType: "tool_result";
      payload: { label: string; error?: string; localDirectory?: string };
    }
  | { eventType: "approved"; payload: AgentResult & { reviewed: boolean } }
  | {
      eventType: "approval_required";
      ticket: string;
      payload: { steps: ToolStep[]; automatic: string[]; reason: string };
    }
  | {
      eventType: "evidence_required";
      ticket: string;
      payload: { text: string };
    };

// One channel per run. The desktop runtime owns execution, budgets and cancellation.
export async function runAgent(
  initial: AiSnapshot,
  session: AgentSession,
  started = performance.now(),
) {
  const { signal, checkSource, confirm, review, onEvent, onText } = session;
  const requestId = crypto.randomUUID();
  const channel = new Channel<RuntimeEvent>();
  const localDirectories: string[] = [];
  let content = "";
  let stopped = "";
  let finished = false;
  let partial = false;
  let failure: unknown;
  let closed = false;
  let collecting = false;
  const timing = {
    model: 0,
    requests: 0,
    corrections: 0,
    beforeTools: 0,
    collect: 0,
    firstTool: 0,
    approval: 0,
    ssh: 0,
  };
  let firstResponse: number | undefined;
  const duration = (ms: number) =>
    ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`;
  function summary(message: string) {
    const parts = [message];
    if (timing.requests)
      parts.push(`模型 ${timing.requests} 次共 ${duration(timing.model)}`);
    if (collecting && timing.beforeTools)
      parts.push(`首次采集前模型等待 ${duration(timing.beforeTools)}`);
    if (timing.collect) parts.push(`采集 ${duration(timing.collect)}`);
    if (timing.corrections) parts.push(`含校正请求 ${timing.corrections} 次`);
    if (firstResponse !== undefined)
      parts.push(`首轮响应 ${duration(firstResponse)}`);
    if (collecting) parts.push(`发起至首次采集 ${duration(timing.firstTool)}`);
    if (timing.approval) parts.push(`等待确认 ${duration(timing.approval)}`);
    if (timing.ssh) parts.push(`SSH 连接 ${duration(timing.ssh)}`);
    return parts.join(" · ");
  }
  const emit = (
    type: TraceEvent["type"],
    message: string,
    line?: string,
    result?: AgentResult,
  ) =>
    onEvent(
      { type, at: new Date().toISOString(), message, command: line },
      result,
    );
  const cancel = () => void command("ai_cancel", { requestId }).catch(() => {});
  async function handle(event: RuntimeEvent) {
    if (closed || signal.aborted || failure) return;
    let answer: unknown;
    switch (event.eventType) {
      case "timing": {
        const { phase, ms } = event.payload;
        if (phase === "collect") timing.collect += ms;
        else if (phase === "ssh") timing.ssh += ms;
        else {
          timing.model += ms;
          timing.requests++;
          if (!collecting) timing.beforeTools += ms;
          if (phase === "correct") timing.corrections++;
        }
        return;
      }
      case "first_response":
        firstResponse ??= event.payload.ms;
        session.onStatus(event.payload.message);
        return;
      case "status":
        session.onStatus(event.payload.message);
        return;
      case "error":
        throw new Error(event.payload.message);
      case "skill_loaded":
        emit("status", `已加载排查指南：${event.payload.title}`);
        return;
      case "assistant_delta":
      case "assistant_message":
        content = (
          event.eventType === "assistant_delta"
            ? content + event.payload.content
            : event.payload.content
        ).slice(-120000);
        onText(content);
        return;
      case "run_finished":
        finished = true;
        partial = event.payload.status === "partial";
        if (event.payload.status === "stopped") stopped ||= "已停止排查";
        return;
      case "tool_start": {
        if (!collecting)
          timing.firstTool = Math.round(performance.now() - started);
        collecting = true;
        content = "";
        onText("");
        const step = event.payload;
        // External tool arguments can contain private data. Keep them out of history.
        const script = step.kind === "builtin" && step.command.includes("\n");
        const hideCommand =
          script || step.kind === "mcp" || step.command === step.label;
        emit(
          "tool_start",
          `正在采集：${step.label}`,
          hideCommand ? undefined : redactContext(step.command),
        );
        return;
      }
      case "tool_result":
        // Local paths must never enter the persisted trace or model history.
        if (event.payload.localDirectory)
          localDirectories.push(event.payload.localDirectory);
        emit(
          "tool_result",
          `${event.payload.label} · ${event.payload.error ?? "已完成"}`,
        );
        return;
      case "approved":
        emit(
          "approved",
          event.payload.reviewed ? "已确认回传内容" : "自动回传排查摘要",
          undefined,
          {
            text: event.payload.text,
            localDirectories: [...localDirectories],
            meters: event.payload.meters,
            tables: event.payload.tables,
            services: event.payload.services,
            memory: event.payload.reviewed ? null : event.payload.memory,
            selectedService: event.payload.reviewed
              ? undefined
              : (event.payload.selectedService ?? undefined),
            references: event.payload.reviewed
              ? undefined
              : event.payload.references,
          },
        );
        emit("status", "正在分析采集结果");
        return;
      case "approval_required": {
        checkSource(initial);
        const { steps, automatic, reason } = event.payload;
        const message = [
          redactContext(reason ?? ""),
          automatic.length ? `确认后还将自动执行：${automatic.join("、")}` : "",
          steps.some((step) => step.kind === "mcp" && !step.builtinMcp)
            ? "以下外部工具可能修改数据。确认后将向对应 MCP 服务发送列出的参数。"
            : "",
          steps.some((step) => step.kind !== "mcp" || step.builtinMcp)
            ? "确认执行后自动回传结构化摘要，原始或未验证的输出另行确认。"
            : "",
        ]
          .filter(Boolean)
          .join("\n");
        const waiting = performance.now();
        const approved = await confirm(steps, signal, message);
        timing.approval += Math.round(performance.now() - waiting);
        if (!approved.length) stopped = "已拒绝执行命令";
        answer = approved;
        break;
      }
      case "evidence_required": {
        checkSource(initial);
        const waiting = performance.now();
        const approved = await review({
          ...initial,
          evidence: redactContext(event.payload.text),
          include: { ...initial.include, evidence: true },
        });
        timing.approval += Math.round(performance.now() - waiting);
        if (!approved?.evidence.trim()) stopped = "已拒绝回传，本轮结果未发送";
        answer = approved?.evidence ?? null;
        break;
      }
    }
    if (closed || signal.aborted) return;
    checkSource(initial);
    await command("ai_respond", {
      requestId,
      ticket: event.ticket,
      value: answer,
    });
  }
  channel.onmessage = (event) =>
    void handle(event).catch((error) => {
      if (closed || signal.aborted) return;
      failure = error;
      cancel();
    });
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    checkSource(initial);
    emit("status", initial.hostShortcut ? "正在准备采集…" : "AI 正在分析问题");
    await command("ai_chat", { request: { ...initial, requestId }, channel });
    if (failure) throw failure;
    if (signal.aborted || stopped || !finished) {
      emit("stopped", stopped || "已停止排查");
      return "排查已停止。";
    }
    checkSource(initial);
    emit(
      partial ? "partial" : "finished",
      summary(partial ? "部分结果，未全部核实" : "分析完成"),
    );
    return content;
  } catch (error) {
    if (signal.aborted) {
      emit("stopped", "已停止排查");
      return "排查已停止。";
    }
    emit("failed", summary("排查未完成"));
    throw error;
  } finally {
    closed = true;
    signal.removeEventListener("abort", cancel);
  }
}
