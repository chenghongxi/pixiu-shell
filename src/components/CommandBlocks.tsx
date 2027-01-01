import { useEffect, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import {
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownLeft,
  FileText,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { blockStatus, type CommandBlock } from "@/lib/command-blocks";
import type { AssistantTask } from "@/lib/terminal-ai";
import { AssistantIcon } from "./MonitorIcon";
import { Button } from "./ui/button";

export function CommandBlocks({
  terminal,
  blocks,
  selected,
  select,
  session,
  fill,
  ask,
}: {
  terminal: Terminal;
  blocks: CommandBlock[];
  selected?: number;
  select: (id?: number) => void;
  session: string;
  fill: (text: string, session: string) => void;
  ask: (task: AssistantTask) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [viewport, setViewport] = useState({ top: 0, height: 0, offset: 0 });
  useEffect(() => {
    const screen =
      terminal.element?.querySelector<HTMLElement>(".xterm-screen");
    function sync() {
      const buffer = terminal.buffer.active;
      const top = buffer.viewportY;
      const host = terminal.element?.parentElement;
      const offset =
        host && screen
          ? screen.getBoundingClientRect().top -
            host.getBoundingClientRect().top +
            host.offsetTop
          : 0;
      const height =
        buffer.type === "normal"
          ? (screen?.offsetHeight ?? 0) / terminal.rows
          : 0;
      setViewport((old) =>
        old.top === top && old.height === height && old.offset === offset
          ? old
          : { top, height, offset },
      );
    }
    sync();
    const events = [
      terminal.onRender(sync),
      terminal.onScroll(sync),
      terminal.buffer.onBufferChange(sync),
    ];
    return () => events.forEach((event) => event.dispose());
  }, [terminal]);
  const index = blocks.findIndex((block) => block.marker.id === selected);
  const current = blocks[index];
  function jump(block: CommandBlock) {
    select(block.marker.id);
    if (!block.marker.isDisposed)
      terminal.scrollToLine(Math.max(0, block.marker.line - 1));
  }
  function copy(text: string) {
    void navigator.clipboard
      .writeText(text)
      .catch(() => toast.error("复制失败"));
  }
  if (!viewport.height) return null;
  const status = current && blockStatus(current);
  return (
    <>
      {blocks.map((block) => {
        const row = block.marker.line - viewport.top;
        if (row < 0 || row >= terminal.rows) return null;
        const label = blockStatus(block);
        return (
          <button
            key={block.marker.id}
            className="absolute left-0 flex w-3 cursor-pointer items-center justify-center"
            style={{
              top: viewport.offset + row * viewport.height,
              height: viewport.height,
            }}
            title={label}
            aria-label={`命令块 · ${label}`}
            onClick={() =>
              select(block.marker.id === selected ? undefined : block.marker.id)
            }
          >
            <span
              className={`h-2.5 w-0.5 rounded-sm hover:w-1 ${block.duration == null ? "bg-primary" : block.code == null ? "bg-muted-foreground" : block.code ? "bg-destructive" : "bg-emerald-500"}`}
            />
          </button>
        );
      })}
      {current && (
        <div
          className="absolute inset-x-2 bottom-2 z-10 max-h-[65%] overflow-auto rounded-md border bg-popover text-xs text-popover-foreground shadow-md"
          onKeyDown={(e) => {
            if (e.key === "Escape") select();
          }}
        >
          <div className="flex flex-wrap items-center gap-0.5 p-1">
            <Button
              size="icon-xs"
              variant="ghost"
              title="上一条命令"
              disabled={!index}
              onClick={() => jump(blocks[index - 1])}
            >
              <ChevronUp />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              title="下一条命令"
              disabled={index === blocks.length - 1}
              onClick={() => jump(blocks[index + 1])}
            >
              <ChevronDown />
            </Button>
            <button
              className="ml-1 flex min-w-16 flex-1 items-center gap-1 truncate border-l pl-2 text-left"
              onClick={() => setExpanded(!expanded)}
              aria-expanded={expanded}
              title={expanded ? "折叠输出" : "展开输出"}
            >
              <code className="truncate">{current.command}</code>
              <ChevronDown
                className={`size-3 shrink-0 ${expanded ? "rotate-180" : ""}`}
              />
            </button>
            <span
              className={`px-1 ${current.code ? "text-destructive" : "text-muted-foreground"}`}
            >
              {status}
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              title="复制命令"
              onClick={() => copy(current.command)}
            >
              <Copy />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              title="复制输出"
              disabled={!current.output}
              onClick={() => copy(current.output)}
            >
              <FileText />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              title="重新填入"
              disabled={blocks.at(-1)?.duration == null}
              onClick={() => {
                select();
                fill(current.command, session);
              }}
            >
              <CornerDownLeft />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              title="AI 分析命令块"
              disabled={current.duration == null}
              onClick={() => {
                const selection = [
                  `命令：${current.command}`,
                  current.cwd && `执行目录：${current.cwd}`,
                  `${new Date(current.started).toISOString()} · ${status}`,
                  current.truncated && "输出已截断",
                  current.output || (current.truncated ? "" : "无输出"),
                ]
                  .filter(Boolean)
                  .join("\n");
                ask({
                  logs: {
                    terminalId: session,
                    selection,
                    origin: { label: "命令块", marker: current.marker.id },
                  },
                });
                select();
              }}
            >
              <AssistantIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              title="关闭"
              onClick={() => {
                select();
                terminal.focus();
              }}
            >
              <X />
            </Button>
          </div>
          {(current.truncated || current.marker.isDisposed) && (
            <div className="px-2 pb-1 text-muted-foreground">
              {current.truncated ? "输出已截断" : "原位置已超出滚动缓冲区"}
            </div>
          )}
          {expanded && (
            <pre className="select-text whitespace-pre-wrap break-all border-t p-2 font-mono">
              {current.output ||
                (current.duration == null
                  ? "执行中"
                  : current.truncated
                    ? "输出不可用"
                    : "无输出")}
            </pre>
          )}
        </div>
      )}
    </>
  );
}
