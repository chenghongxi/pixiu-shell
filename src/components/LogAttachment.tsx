import { useMemo, useState } from "react";
import { ChevronRight, FileText, LoaderCircle, X } from "lucide-react";
import { toast } from "sonner";
import { command, errorMessage } from "@/lib/api";
import {
  compactLogLines,
  logTime,
  prepareLogPreview,
  type LogDraft,
  type LogRow,
} from "@/lib/log-analysis";
import { resolveTimeRange, type TimeRange } from "@/lib/time-range";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { useMessageScroller } from "./ui/message-scroller";
import { TimeRangePicker } from "./ui/time-range-picker";

export function LogAttachment({
  draft,
  onChange,
}: {
  draft: LogDraft;
  onChange: (draft?: LogDraft) => void;
}) {
  const { row, preview } = draft;
  const [first, setFirst] = useState(String(row?.line ?? 1));
  const [last, setLast] = useState(first);
  const [byTime, setByTime] = useState(false);
  const [range, setRange] = useState<TimeRange>(
    draft.range && draft.range !== "all"
      ? draft.range
      : { from: (row?.at ?? 0) - 60000, until: row?.at ?? 0 },
  );
  const [reading, setReading] = useState(false);
  const firstLine = Number(first);
  const lastLine = Number(last);
  const valid = byTime
    ? range !== "all"
    : Number.isSafeInteger(firstLine) &&
      Number.isSafeInteger(lastLine) &&
      firstLine > 0 &&
      lastLine >= firstLine;

  async function prepare() {
    if (!row || !valid) return;
    setReading(true);
    try {
      const bounds = byTime ? resolveTimeRange(range) : { firstLine, lastLine };
      const { rows } = await command<{ rows: LogRow[] }>("terminal_logs", {
        query: { log: row.log, session: row.session, ...bounds },
      });
      const preview = prepareLogPreview(rows);
      if (!byTime && rows.length !== lastLine - firstLine + 1)
        preview.summary.truncated = true;
      onChange({ ...draft, preview });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setReading(false);
    }
  }

  return (
    <div className="space-y-1 px-2 pt-1 text-xs">
      <div className="flex items-start gap-1">
        <FileText className="mt-1 size-3.5 shrink-0 text-muted-foreground" />
        {preview ? (
          <details className="group min-w-0 flex-1">
            <summary
              className="flex h-6 cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground"
              title="查看脱敏样本"
            >
              <span className="truncate">
                {row ? row.host : "终端选区"} · {preview.summary.rows} 行 ·{" "}
                {preview.summary.samples.length} 个样本
              </span>
              <ChevronRight className="size-3.5 shrink-0 group-open:rotate-90" />
            </summary>
            <div className="max-h-36 divide-y overflow-auto leading-5 wrap-anywhere select-text">
              <div className="text-muted-foreground">
                去重后 {preview.summary.unique} 组 · {logTime(preview.summary)}
              </div>
              {preview.summary.samples.map((s) => (
                <div key={s.line} className="py-1">
                  <span className="text-muted-foreground">
                    第 {s.line}
                    {s.end !== s.line && `–${s.end}`} 行 · {s.count} 次
                    {s.first &&
                      ` · ${s.first}${s.last !== s.first ? ` 至 ${s.last}` : ""}`}
                  </span>
                  <pre className="whitespace-pre-wrap">{s.text}</pre>
                </div>
              ))}
            </div>
          </details>
        ) : (
          <span className="min-w-0 flex-1 truncate leading-6">
            {row?.host} · 会话日志
          </span>
        )}
        {row && preview && (
          <Button
            type="button"
            size="xs"
            variant="link"
            onClick={() => onChange({ ...draft, preview: undefined })}
          >
            调整范围
          </Button>
        )}
        <Button
          type="button"
          size="icon-xs"
          variant="link"
          title="移除日志"
          aria-label="移除日志"
          onClick={() => onChange()}
        >
          <X />
        </Button>
      </div>
      {preview?.summary.truncated && (
        <p className="text-muted-foreground">样本有截断或缺行</p>
      )}
      {!preview && row && (
        <>
          <div className="flex items-center gap-1">
            {[false, true].map((time) => (
              <Button
                type="button"
                key={String(time)}
                size="xs"
                variant={byTime === time ? "secondary" : "ghost"}
                aria-pressed={byTime === time}
                disabled={reading}
                onClick={() => setByTime(time)}
              >
                {time ? "时间范围" : "行号范围"}
              </Button>
            ))}
            <Button
              type="button"
              size="xs"
              variant="link"
              className="ml-auto"
              disabled={!valid || reading}
              onClick={() => void prepare()}
            >
              {reading && <LoaderCircle className="animate-spin" />}添加日志
            </Button>
          </div>
          {byTime ? (
            <TimeRangePicker value={range} onChange={setRange} />
          ) : (
            <div className="flex items-center gap-1">
              <Input
                aria-label="起始行"
                type="number"
                min={1}
                value={first}
                disabled={reading}
                onChange={(e) => setFirst(e.target.value)}
              />
              至
              <Input
                aria-label="结束行"
                type="number"
                min={1}
                value={last}
                disabled={reading}
                onChange={(e) => setLast(e.target.value)}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function LogOutput({
  messageId,
  heading,
  output,
}: {
  messageId: string;
  heading: string;
  output: string;
}) {
  const { scrollToMessage } = useMessageScroller();
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => compactLogLines(output), [output]);
  const label = expanded ? "收起日志" : "展开日志";

  return (
    <div className="mt-1.5 border-t border-current/25 pt-1">
      <Button
        type="button"
        size="xs"
        variant="ghost"
        className="h-auto min-h-6 w-full gap-1.5 px-0 text-[11px] font-normal whitespace-normal text-inherit hover:bg-transparent hover:text-inherit has-[>svg]:px-0 dark:hover:bg-transparent"
        title={label}
        aria-label={label}
        aria-expanded={expanded}
        onClick={() => {
          if (!expanded) scrollToMessage(messageId, { align: "nearest" });
          setExpanded(!expanded);
        }}
      >
        <FileText className="size-3.5" />
        <span className="min-w-0 flex-1 text-left wrap-anywhere">
          {heading}
        </span>
        <ChevronRight className={expanded ? "rotate-90" : ""} />
      </Button>
      <div
        className="mt-1 font-mono text-[11px] leading-5 select-text"
        dir="ltr"
      >
        {expanded ? (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere">
            {output}
          </pre>
        ) : (
          lines.map((line, i) => (
            <div key={i} className="truncate">
              {line}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
