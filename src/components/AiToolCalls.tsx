import { useEffect, useRef, useState } from "react";
import { ArrowDown, ChevronRight, TerminalSquare } from "lucide-react";
import type { DiagnosisMetric } from "@/lib/ai-markdown";
import type { AiHistoryMessage } from "@/lib/ai-history";
import type { AgentResult, ToolStep, TraceEvent } from "@/lib/ai-agent";
import { AiSampleTables } from "./AiSampleTables";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";

export interface CommandApproval {
  steps: (Pick<ToolStep, "callId" | "name" | "label" | "command"> & {
    kind?: ToolStep["kind"];
  })[];
  reason: string;
  finish: (callIds: string[]) => void;
}

export function AiCommandApproval({
  approval,
  source,
  visible,
}: {
  approval: CommandApproval;
  source: string;
  visible: boolean;
}) {
  const [skipped, setSkipped] = useState<string[]>([]);
  const sharing = approval.steps[0]?.kind === "document";
  const explain = approval.steps[0]?.name === "mysql_explain";
  const external = approval.steps.some((step) => step.name.startsWith("mcp_"));
  const review = approval.steps.some((step) => step.kind === "review");
  const selected = approval.steps
    .map((step) => step.callId)
    .filter((id) => !skipped.includes(id));
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!visible) return;
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "nearest" });
  }, [visible]);
  return (
    <section
      ref={panel}
      tabIndex={-1}
      aria-label={sharing ? "共享脱敏材料" : "确认执行命令"}
      className="grid min-w-0 gap-2 rounded-lg border border-border p-3 text-xs outline-none"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        approval.finish([]);
      }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <TerminalSquare className="size-3.5 shrink-0" />
        <strong className="shrink-0 font-medium">
          {sharing
            ? "共享脱敏材料"
            : explain
              ? "查看执行计划"
              : review
                ? "核对未验证的命令"
                : external
                  ? "确认工具调用"
                  : "执行只读命令"}
        </strong>
        <span className="truncate text-muted-foreground" title={source}>
          {source}
        </span>
      </div>
      {approval.reason && (
        <p className="wrap-anywhere text-muted-foreground">{approval.reason}</p>
      )}
      <div className="divide-y divide-border">
        {approval.steps.map(({ command: line, callId, label, name }) => (
          <div key={callId} className="flex min-w-0 items-start gap-2 py-1">
            <label className="flex min-w-0 flex-1 items-start gap-2 py-1">
              {approval.steps.length > 1 && (
                <input
                  type="checkbox"
                  aria-label={line.includes("\n") ? label : line}
                  checked={!skipped.includes(callId)}
                  onChange={(event) =>
                    setSkipped(
                      event.target.checked
                        ? skipped.filter((item) => item !== callId)
                        : [...skipped, callId],
                    )
                  }
                />
              )}
              <span className="grid min-w-0 flex-1 gap-1">
                {label && (
                  <span className="text-muted-foreground" title={name}>
                    {label}
                  </span>
                )}
                {line !== label && !line.includes("\n") && (
                  <code
                    className="min-w-0 whitespace-pre-wrap wrap-anywhere"
                    dir="ltr"
                  >
                    {line}
                  </code>
                )}
              </span>
            </label>
            {line.includes("\n") && (
              <details className="min-w-0 flex-1">
                <summary className="cursor-pointer">查看脚本</summary>
                <pre
                  className="max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere"
                  dir="ltr"
                >
                  <code>{line}</code>
                </pre>
              </details>
            )}
            {line !== label && <CopyButton label="复制命令" value={line} />}
          </div>
        ))}
      </div>
      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => approval.finish([])}
        >
          拒绝
        </Button>
        <Button
          type="button"
          size="xs"
          disabled={!selected.length}
          onClick={() => approval.finish(selected)}
        >
          {sharing ? "允许读取" : "执行并回传"}
          {approval.steps.length > 1 && ` (${selected.length})`}
        </Button>
      </div>
    </section>
  );
}

const labels: Record<TraceEvent["type"], string> = {
  status: "状态",
  tool_start: "排查中",
  tool_result: "工具结果",
  approved: "回传内容",
  finished: "完成",
  stopped: "已停止",
  failed: "失败",
  partial: "部分完成",
};

export interface EvidenceTarget {
  messageId: string;
  metric: DiagnosisMetric;
  trigger: HTMLButtonElement;
}

function EvidenceText({
  evidence,
  target,
}: {
  evidence: AgentResult["evidence"];
  target?: EvidenceTarget;
}) {
  const highlight = useRef<HTMLElement>(null);
  useEffect(() => {
    const mark = highlight.current;
    if (!target || !mark) return;
    const detail = mark.closest("details");
    const tools = detail?.parentElement?.closest("details");
    if (tools) tools.open = true;
    if (detail) detail.open = true;
    mark.focus({ preventScroll: true });
    mark.scrollIntoView({ block: "center" });
  }, [target]);
  return (
    <details>
      <summary className="cursor-pointer hover:text-foreground">
        查看回传文本
      </summary>
      {evidence.map(({ id, text, at }) => {
        const quote = target?.metric.resultId === id ? target.metric.quote : "";
        const offset = quote ? text.indexOf(quote) : -1;
        return (
          <div key={id} className="mt-2 grid min-w-0 gap-1">
            <div className="flex items-center justify-between text-[11px]">
              {new Date(at).toLocaleTimeString("zh-CN", { hour12: false })}
              {offset >= 0 && target && (
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  onClick={(event) => {
                    const tools = event.currentTarget
                      .closest("details")
                      ?.parentElement?.closest("details");
                    if (tools) tools.open = false;
                    target.trigger.focus({ preventScroll: true });
                    target.trigger.scrollIntoView({ block: "center" });
                  }}
                >
                  <ArrowDown />
                  返回结论
                </Button>
              )}
            </div>
            <pre className="max-h-40 min-w-0 overflow-auto rounded bg-secondary p-2 text-[11px] whitespace-pre-wrap wrap-anywhere">
              {offset < 0 ? (
                text
              ) : (
                <>
                  {text.slice(0, offset)}
                  <mark
                    ref={highlight}
                    tabIndex={-1}
                    className="bg-primary/20 text-foreground outline-none"
                  >
                    {quote}
                  </mark>
                  {text.slice(offset + quote.length)}
                </>
              )}
            </pre>
          </div>
        );
      })}
    </details>
  );
}

function Execution({ event }: { event: TraceEvent }) {
  const lines = event.execution ?? (event.command ? [event.command] : []);
  if (!lines.length) return null;
  const text = lines.join("\n");
  const style =
    "block min-w-0 whitespace-pre-wrap wrap-anywhere font-mono text-[11px] leading-relaxed";
  const title = text.includes("…") ? "执行摘要（部分内容已省略）" : "执行明细";
  if (lines.length === 1 && !text.includes("\n") && text.length <= 150) {
    return (
      <code className={style} dir="ltr" title={title}>
        {text}
      </code>
    );
  }
  const primary =
    lines.find((line) => line !== "kubectl config current-context") ?? lines[0];
  const rows = primary.split("\n");
  const query = rows.find(
    (line) => line.includes("kubectl ") && line.includes(" get "),
  );
  const first = query
    ? query.slice(query.lastIndexOf("kubectl ")).replace(/ 2>&1\) \|\| \{$/, "")
    : rows.find((line) => line.trim() && line !== "sh -c '") ?? primary;
  const preview = first.length > 148 ? `${first.slice(0, 148)}…` : first;
  return (
    <details className="group/execution min-w-0">
      <summary
        className="flex cursor-pointer list-none items-start gap-1 hover:text-foreground"
        title={title}
      >
        <ChevronRight className="mt-0.5 size-3 shrink-0 group-open/execution:rotate-90" />
        <code className={`${style} group-open/execution:hidden`} dir="ltr">
          {preview}
        </code>
        <span className="hidden group-open/execution:inline">{title}</span>
      </summary>
      <pre className={`${style} mt-1 max-h-44 overflow-auto`} dir="ltr">
        {text}
      </pre>
    </details>
  );
}

export function AiToolCalls({
  message,
  result,
  target,
}: {
  message: AiHistoryMessage;
  result?: AgentResult;
  target?: EvidenceTarget;
}) {
  const events: TraceEvent[] | undefined =
    message.trace ??
    message.collectedCommands?.map((command) => ({
      type: "tool_result",
      message: "已采集命令",
      command,
      at: "",
    }));
  if (!events?.length) return null;
  const calls = message.trace
    ? events.filter((event) => event.type === "tool_start").length
    : events.length;
  if (
    !calls &&
    !events.some(
      ({ type, message }) =>
        type === "failed" ||
        type === "partial" ||
        type === "stopped" ||
        message.startsWith("已加载排查指南："),
    )
  )
    return null;
  const latestApproval = events.findLastIndex(
    (item) => item.type === "approved",
  );
  const localDirectories = result?.localDirectories;
  const done = ["finished", "partial", "failed", "stopped"].includes(events.at(-1)!.type);
  return (
    <>
      <details className="group/tools min-w-0 text-xs text-muted-foreground">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 hover:text-foreground">
          <ChevronRight className="size-3.5 group-open/tools:rotate-90" />
          {calls ? "工具链调用" : "排查过程"}
          {calls > 0 && (
            <span className="rounded-full bg-secondary px-1.5 text-[11px]">
              {calls}
            </span>
          )}
        </summary>
        {result && <AiSampleTables result={result} />}
        <ol className="mt-2 grid gap-2">
          {events.map((event, index) => (
            <li
              key={index}
              className="grid min-w-0 gap-1.5 rounded-md border border-border bg-card p-2.5"
            >
              <div className="flex items-center justify-between text-[11px]">
                <span
                  className={
                    event.type === "failed" || event.error
                      ? "text-destructive"
                      : "text-primary"
                  }
                >
                  {event.endedAt ? (event.error ? "未完成" : "已完成")
                    : done && event.type === "tool_start" && event.callId ? "已中断"
                    : labels[event.type]}
                </span>
                {event.at && (
                  <time dateTime={event.at} className="tabular-nums">
                    {new Date(event.at).toLocaleTimeString("zh-CN", {
                      hour12: false,
                    })}
                  </time>
                )}
              </div>
              <span className="wrap-anywhere text-foreground">{event.message}</span>
              <Execution event={event} />
              {event.error && <span className="wrap-anywhere text-destructive">{event.error}</span>}
              {index === latestApproval && !!result?.evidence?.length && (
                <EvidenceText evidence={result.evidence} target={target} />
              )}
              {index === latestApproval && !!localDirectories?.length && (
                <details>
                  <summary className="cursor-pointer hover:text-foreground">
                    目录路径（仅本地）
                  </summary>
                  <pre
                    dir="ltr"
                    className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere"
                  >
                    {localDirectories.join("\n\n")}
                  </pre>
                </details>
              )}
            </li>
          ))}
        </ol>
      </details>
    </>
  );
}
