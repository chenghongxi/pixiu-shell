import { useEffect, useRef, useState } from "react";
import { ChevronRight, TerminalSquare } from "lucide-react";
import type { AiHistoryMessage } from "@/lib/ai-history";
import type { ToolStep, TraceEvent } from "@/lib/ai-agent";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";

export interface CommandApproval {
  steps: (Pick<ToolStep, "name" | "label" | "command"> & { callId?: string })[];
  reason: string;
  finish: (commands: string[]) => void;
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
  const explain = approval.steps[0]?.name === "mysql_explain";
  const external = approval.steps.some((step) => step.name.startsWith("mcp_"));
  const selected = approval.steps
    .map((step) => step.callId ?? step.command)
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
      aria-label="确认执行命令"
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
          {explain
            ? "查看执行计划"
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
        {approval.steps.map(({ command: line, callId = line, label, name }) => (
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
          确认执行{approval.steps.length > 1 && ` (${selected.length})`}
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

export function AiToolCalls({
  message,
  approvedText,
  localDirectories,
}: {
  message: AiHistoryMessage;
  approvedText?: string;
  localDirectories?: string[];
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
  return (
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
      <ol className="mt-2 grid gap-2">
        {events.map((event, index) => (
          <li
            key={index}
            className="grid min-w-0 gap-1.5 rounded-md border border-border bg-card p-2.5"
          >
            <div className="flex items-center justify-between text-[11px]">
              <span
                className={
                  event.type === "failed" ? "text-destructive" : "text-primary"
                }
              >
                {labels[event.type]}
              </span>
              {event.at && (
                <time dateTime={event.at} className="tabular-nums">
                  {new Date(event.at).toLocaleTimeString("zh-CN", {
                    hour12: false,
                  })}
                </time>
              )}
            </div>
            <span className="text-foreground">{event.message}</span>
            {event.command && (
              <code
                className="min-w-0 rounded bg-secondary p-2 wrap-anywhere"
                dir="ltr"
              >
                {event.command}
              </code>
            )}
            {index === latestApproval && approvedText && (
              <pre className="max-h-40 min-w-0 overflow-auto rounded bg-secondary p-2 text-[11px] whitespace-pre-wrap wrap-anywhere">
                {approvedText}
              </pre>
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
  );
}
