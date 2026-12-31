import { useEffect, useRef, useState } from "react";
import { Download, FolderOpen, RefreshCw, Settings2 } from "lucide-react";
import { toast } from "sonner";
import {
  command,
  errorMessage,
  type LocalHost,
  type Preferences,
} from "@/lib/api";
import { localTime, resolveTimeRange, type TimeRange } from "@/lib/time-range";
import type { LogRow, LogSource } from "@/lib/log-analysis";
import { AssistantIcon } from "./MonitorIcon";
import { DatabaseListPagination } from "./databases/DatabaseListPagination";
import { Button } from "./ui/button";
import { Input, SearchInput } from "./ui/input";
import { Separator } from "./ui/separator";
import { TimeRangePicker } from "./ui/time-range-picker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

type LogSettings = Preferences["sessionLogs"];
type Props = {
  hosts: LocalHost[];
  settings: LogSettings;
  onSave: (settings: LogSettings) => Promise<void>;
};
type LogPage = { rows: LogRow[]; total: number; directory: string };
const empty = { host: "", keyword: "" };

export function SessionLogs({
  onAnalyze,
  ...props
}: Props & { onAnalyze: (logs: LogSource) => void }) {
  const [editing, setEditing] = useState(false);
  const [range, setRange] = useState<TimeRange>("all");
  const [filters, setFilters] = useState(empty);
  const [query, setQuery] = useState(() => ({
    ...empty,
    ...resolveTimeRange("all"),
  }));
  const [composing, setComposing] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [result, setResult] = useState<LogPage>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const table = useRef<HTMLDivElement>(null);
  const pending =
    filters.host !== query.host || filters.keyword !== query.keyword;
  useEffect(() => {
    if (!pending || composing) return;
    const timer = window.setTimeout(() => {
      setBusy(true);
      setPage(1);
      setQuery({ ...filters, ...resolveTimeRange(range) });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [pending, composing, filters, range]);
  useEffect(() => {
    let cancelled = false;
    void command<LogPage>("terminal_logs", {
      query: {
        ...query,
        offset: (page - 1) * pageSize,
        pageSize,
      },
    })
      .then((data) => {
        if (cancelled) return;
        const lastPage = Math.max(1, Math.ceil(data.total / pageSize));
        if (page > lastPage) {
          setPage(lastPage);
          return;
        }
        setResult(data);
        setError("");
        setBusy(false);
        table.current?.scrollTo(0, 0);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(errorMessage(e));
        setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [query, page, pageSize]);
  function search(value = filters, nextRange = range, nextPage = 1) {
    setBusy(true);
    setPage(nextPage);
    setRange(nextRange);
    setFilters(value);
    setQuery({ ...value, ...resolveTimeRange(nextRange) });
  }
  async function exportPage() {
    const text = result?.rows
      .map(
        (row) =>
          `${localTime.format(row.at)}\t${row.host}\t${row.session}\t${row.line}\t${row.text}`,
      )
      .join("\n");
    if (!text) return;
    try {
      if (await command<boolean>("terminal_log_export", { text }))
        toast.success("已导出当前页");
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }
  return (
    <div className="settings-section identity-manager [&>.host-pagination]:flex-wrap">
      <div className="identity-manager__heading">
        <div className="min-w-0">
          <h2>会话日志</h2>
          <p className="truncate" title={result?.directory}>
            {result?.directory ?? "本地记录"}
          </p>
        </div>
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <TimeRangePicker
          value={range}
          onChange={(next) => search(filters, next)}
        />
        <div
          className="flex min-w-0 flex-1 basis-80 items-center gap-2"
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            search();
          }}
        >
          <SearchInput
            type="search"
            className="h-8 flex-1"
            placeholder="主机名 / 会话 ID"
            aria-label="主机名或会话 ID"
            value={filters.host}
            onChange={(e) => setFilters({ ...filters, host: e.target.value })}
          />
          <SearchInput
            type="search"
            className="h-8 flex-1"
            placeholder="日志关键词"
            aria-label="日志关键词"
            value={filters.keyword}
            onChange={(e) =>
              setFilters({ ...filters, keyword: e.target.value })
            }
          />
        </div>
        <div className="file-toolbar-actions *:bg-transparent! [&>button:hover_svg]:text-primary!">
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            title="刷新"
            aria-label="刷新日志"
            disabled={busy}
            onClick={() => search(filters, range, pending ? 1 : page)}
          >
            <RefreshCw />
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            title="导出当前页"
            aria-label="导出当前页"
            disabled={busy || pending || !!error || !result?.rows.length}
            onClick={() => void exportPage()}
          >
            <Download />
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            title="记录设置"
            aria-label="记录设置"
            onClick={() => setEditing(true)}
          >
            <Settings2 />
          </Button>
        </div>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : (
        <div
          ref={table}
          className="data-table-wrap max-h-[60vh] overflow-auto"
          aria-busy={busy}
        >
          <table className="data-table mysql-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>主机</th>
                <th>会话</th>
                <th>行号</th>
                <th>终端输出</th>
                <th className="w-10">分析</th>
              </tr>
            </thead>
            <tbody>
              {result?.rows.map((row) => (
                <tr key={`${row.log}:${row.line}`}>
                  <td>
                    <time className="whitespace-nowrap tabular-nums">
                      {localTime.format(row.at)}
                    </time>
                  </td>
                  <td title={row.host}>
                    <span className="block max-w-36 truncate">{row.host}</span>
                  </td>
                  <td>
                    <Button
                      variant="link"
                      size="xs"
                      title={`筛选会话 ${row.session}`}
                      onClick={() => search({ ...filters, host: row.session })}
                    >
                      {row.session.slice(0, 8)}
                    </Button>
                  </td>
                  <td className="text-right tabular-nums">{row.line}</td>
                  <td>
                    <div className="min-w-52 font-mono text-xs whitespace-pre-wrap wrap-anywhere select-text">
                      {row.text}
                    </div>
                  </td>
                  <td>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      title="AI 日志分析"
                      aria-label={`分析第 ${row.line} 行日志`}
                      disabled={busy || pending}
                      onClick={() => onAnalyze({ row, range })}
                    >
                      <AssistantIcon />
                    </Button>
                  </td>
                </tr>
              ))}
              {!result?.rows.length && (
                <tr>
                  <td colSpan={6}>
                    <div className="py-10 text-center text-muted-foreground">
                      {busy
                        ? "正在读取…"
                        : Object.values(query).some(Boolean)
                          ? "没有匹配的日志"
                          : "暂无会话日志"}
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {!!result?.total && !error && (
        <>
          <Separator className="bg-border!" />
          <DatabaseListPagination
            label="会话日志分页"
            total={result.total}
            page={page}
            pageSize={pageSize}
            disabled={busy || pending}
            onPage={(next) => {
              if (next === page) return;
              setBusy(true);
              setPage(next);
            }}
            onPageSize={(size) => {
              if (size === pageSize) return;
              setBusy(true);
              setPage(1);
              setPageSize(size);
            }}
          />
        </>
      )}
      {editing && (
        <LogOptions
          {...props}
          close={() => setEditing(false)}
          onSave={async (settings) => {
            await props.onSave(settings);
            setEditing(false);
            search();
          }}
        />
      )}
    </div>
  );
}

function LogOptions({
  hosts,
  settings,
  onSave,
  close,
}: Props & { close: () => void }) {
  const [draft, setDraft] = useState(settings);
  const [saving, setSaving] = useState(false);
  async function pick() {
    try {
      const directory = await command<string | null>("terminal_log_directory");
      if (directory) setDraft((current) => ({ ...current, directory }));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }
  async function save() {
    setSaving(true);
    try {
      await onSave(draft);
      toast.success("记录设置已保存");
    } catch (e) {
      toast.error(errorMessage(e));
      setSaving(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogContent className="identity-dialog">
        <DialogHeader>
          <DialogTitle>记录设置</DialogTitle>
          <DialogDescription className="text-xs leading-5">
            日志以明文保存在本机，遮蔽常见凭据后仍可能包含敏感信息。
          </DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="max-h-[min(65vh,calc(100dvh-180px))] overflow-y-auto">
            <div className="identity-dialog__fields py-4!">
              <div className="identity-dialog__choice">
                <span id="log-dir-label" className="self-start pt-2">
                  保存目录
                </span>
                <div className="grid min-w-0 gap-1.5">
                  <div className="identity-dialog__path">
                    <Input
                      aria-labelledby="log-dir-label"
                      readOnly
                      title={draft.directory || "默认应用数据目录"}
                      value={draft.directory}
                      placeholder="默认应用数据目录"
                    />
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      title="选择目录"
                      aria-label="选择目录"
                      onClick={() => void pick()}
                    >
                      <FolderOpen />
                    </Button>
                    {draft.directory && (
                      <Button
                        type="button"
                        size="sm"
                        variant="link"
                        onClick={() => setDraft({ ...draft, directory: "" })}
                      >
                        恢复默认
                      </Button>
                    )}
                  </div>
                  <p className="text-xs leading-5 text-muted-foreground">
                    保存到 pixiu-session-logs 子目录，切换目录不会迁移旧日志。
                  </p>
                </div>
              </div>
              <label>
                <span>单文件上限</span>
                <span className="identity-dialog__path items-center">
                  <Input
                    type="number"
                    required
                    min={1}
                    max={256}
                    value={draft.maxMb || ""}
                    onChange={(e) =>
                      setDraft({ ...draft, maxMb: Number(e.target.value) })
                    }
                  />
                  <span className="w-8 text-left text-muted-foreground">
                    MiB
                  </span>
                </span>
              </label>
              <label>
                <span>保留时间</span>
                <span className="identity-dialog__path items-center">
                  <Input
                    type="number"
                    required
                    min={1}
                    max={3650}
                    value={draft.retentionDays || ""}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        retentionDays: Number(e.target.value),
                      })
                    }
                  />
                  <span className="w-8 text-left text-muted-foreground">
                    天
                  </span>
                </span>
              </label>
            </div>
            <fieldset className="mx-5 min-w-0 border-t pb-2 text-xs">
              <legend className="sr-only">连接时自动记录</legend>
              <div className="flex items-center justify-between pt-3 pb-2">
                <span className="font-medium">连接时自动记录</span>
                <span className="text-muted-foreground">
                  已选 {draft.autoHosts.length} 台
                </span>
              </div>
              <div className="max-h-44 overflow-auto">
                {!hosts.length && (
                  <span className="block py-2 text-muted-foreground">
                    暂无 SSH 主机
                  </span>
                )}
                {hosts.map((host) => {
                  const id = host.id;
                  if (!id) return null;
                  return (
                    <label
                      key={id}
                      className="grid min-h-8 cursor-pointer grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] items-center gap-2 hover:text-primary"
                    >
                      <input
                        type="checkbox"
                        className="size-3.5 accent-primary"
                        checked={draft.autoHosts.includes(id)}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            autoHosts: e.target.checked
                              ? [...draft.autoHosts, id]
                              : draft.autoHosts.filter((item) => item !== id),
                          })
                        }
                      />
                      <span className="truncate" title={host.name}>
                        {host.name}
                      </span>
                      <span
                        className="truncate text-right text-muted-foreground tabular-nums"
                        title={`${host.address}:${host.port}`}
                      >
                        {host.address}:{host.port}
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              type="button"
              size="sm"
              disabled={saving}
              onClick={close}
            >
              取消
            </Button>
            <Button type="submit" size="sm" disabled={saving}>
              {saving ? "保存中…" : "保存"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
