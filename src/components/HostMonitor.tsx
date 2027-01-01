import { Fragment, useEffect, useEffectEvent, useRef, useState } from "react";
import { clock, uptime, rateScale, hostCharts, chartPoint, chartPoints, monitorSample, gapLimit, intervalMs, type Sample, type HostChart } from "@/lib/monitor";
import type { AssistantTask } from "@/lib/terminal-ai";
import { ChevronDown, ChevronRight, Search, X } from "lucide-react";
import { Metric, MetricChart } from "./MetricChart";
import { AssistantIcon, MonitorIcon } from "./MonitorIcon";
import { Button } from "./ui/button";
import { Alert, AlertDescription } from "./ui/alert";
import { SearchInput } from "./ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import {
  errorMessage,
  hostMetrics,
  stopHostMetrics,
  type Host,
  type HostMetrics,
  type ProcessMetrics,
  type ThreadMetrics,
} from "@/lib/api";

const ranges = [5, 15, 30, 60];
const historyMs = Math.max(...ranges) * 60_000;
const rangeLabel = (minutes: number) =>
  minutes === 60 ? "近 1 小时" : `近 ${minutes} 分钟`;
const recent = new Map<string, Sample[]>();

function selectWindow(history: Sample[], archive: NonNullable<HostMetrics["history"]>, duration: number) {
  const end = history.at(-1)?.at ?? 0;
  const start = end - duration;
  const samples = history.filter(s => s.at >= start);
  const past = archive.filter(row => row.at >= start && row.at < end &&
    !samples.some(s => Math.abs(s.at - row.at) <= intervalMs * 1.5));
  return { samples, past };
}

export function HostMonitor({
  host,
  terminalId,
  visible,
  onClose,
  onAnalyze,
  embedded = false,
}: {
  host: Host;
  terminalId?: string;
  visible: boolean;
  onClose?: () => void;
  onAnalyze?: (task: AssistantTask) => void;
  embedded?: boolean;
}) {
  const key = JSON.stringify([host.mode, host.id, host.address, host.port]);
  const [history, setHistory] = useState<Sample[]>([]);
  const [archive, setArchive] = useState<NonNullable<HostMetrics["history"]>>([]);
  const [minutes, setMinutes] = useState(30);
  const [tab, setTab] = useState("overview");
  const activeSession = useRef<string>(undefined);
  const [processes, setProcesses] = useState<HostMetrics["processes"]>(null);
  const [threadPid, setThreadPid] = useState<number>();
  const currentPid = useEffectEvent(() => threadPid);
  const refresh = useRef<() => void>(undefined);
  const [error, setError] = useState("");
  useEffect(() => {
    if (threadPid) refresh.current?.();
  }, [threadPid]);
  useEffect(() => {
    if (!visible) return;
    const monitorId = crypto.randomUUID();
    let cancelled = false;
    let inFlight = false;
    let timer = 0;
    async function tick() {
      if (inFlight) return;
      window.clearTimeout(timer);
      inFlight = true;
      const pid = currentPid();
      try {
        const { processes, history: prior, ...metrics } = await hostMetrics(host.id, monitorId, historyMs / 1000, terminalId, pid);
        if (cancelled) return;
        setProcesses(processes);
        if (pid && pid === currentPid() && !processes?.some((p) => p.pid === pid)) {
          setThreadPid(undefined);
        }
        const sample = { at: Date.now(), metrics };
        const cutoff = sample.at - Math.min(historyMs, metrics.uptimeSecs * 1000);
        if (prior || !activeSession.current) setArchive((prior ?? []).filter(s => s.at >= cutoff));
        activeSession.current = terminalId;
        for (const [id, rows] of recent) {
          if (sample.at - rows.at(-1)!.at > historyMs) recent.delete(id);
        }
        const rows = (recent.get(key) ?? []).filter(s => s.at >= cutoff && s.at < sample.at);
        rows.push(sample);
        recent.set(key, rows);
        setHistory(rows);
        setError("");
      } catch (cause) {
        if (!cancelled) setError(errorMessage(cause));
      } finally {
        inFlight = false;
        if (cancelled) {
          void stopHostMetrics(host.id, monitorId).catch(() => undefined);
        } else if (currentPid() && currentPid() !== pid) {
          void tick();
        } else {
          timer = window.setTimeout(tick, intervalMs);
        }
      }
    }
    refresh.current = tick;
    void tick();
    return () => {
      cancelled = true;
      activeSession.current = undefined;
      refresh.current = undefined;
      window.clearTimeout(timer);
      if (!inFlight) void stopHostMetrics(host.id, monitorId).catch(() => undefined);
    };
  }, [visible, key, host.id, terminalId]);

  if (!visible) return null;
  const end = history.at(-1)?.at ?? 0;
  const start = end - minutes * 60_000;
  const { samples, past } = selectWindow(history, archive, end - start);
  const last = history.at(-1);
  const latest = last?.metrics;
  function graph(chart: HostChart, title: string, note?: string) {
    const { series, label, unit } = hostCharts[chart];
    const names = latest ? Object.values(series).map(s => s.label) : [];
    const points = chartPoints(chart, samples, past);
    const scale = unit === "B/s" ? rateScale(points, p => p.values) : null;
    return <MetricChart
      title={scale ? `${title}（${scale.unit}）` : title}
      unit={scale?.unit ?? (unit === "个" ? "" : unit)}
      max={unit === "%" ? 100 : undefined}
      note={note}
      series={names.map((name, i) => ({
        name,
        color: ["--chart-blue", "--tone-amber", "--tone-teal"][scale ? 0 : i],
        dashed: !!scale && i === 1,
        values: points.map(p => scale ? scale.convert(p.values[i]) : p.values[i]),
      }))}
      labels={points.map(p => clock(p.at) + (p.interval ? ` · sysstat ${p.interval}s` : ""))}
      timeline={{ start, end, times: points.map(p => p.at),
        gaps: points.map(gapLimit) }}
      onAnalyze={terminalId && onAnalyze && last ? range => {
        const duration = range === "latest" ? 0 : range === "minute" ? 60000 : end - start;
        const selected = points.filter(p => p.at >= end - duration);
        const before = monitorSample(chart, selected, names, duration);
        const rangeInfo = before.window
          ? `${label} · ${rangeLabel(duration / 60000)}，${selected.length} 个样本，${before.window.coverage}`
          : label;
        const selection = [rangeInfo, ...selected.map(p =>
          `${new Date(p.at).toISOString()} ${chartPoint(chart, p, names)}`)].join("\n");
        onAnalyze({ logs: { terminalId, selection, origin: {
          label: "监控采样",
          agentPrompt: "帮我看看这是怎么回事？",
          monitor: {
            label,
            before,
            latest: () => {
              const rows = recent.get(key);
              if (!rows?.length || activeSession.current !== terminalId) return;
              const next = selectWindow(rows, archive, duration);
              return monitorSample(chart, chartPoints(chart, next.samples, next.past), names, duration);
            },
          },
        } } });
      } : undefined}
    />;
  }
  function analyzeProcess(process: ProcessMetrics, thread?: ThreadMetrics) {
    const at = last?.at;
    if (!at || !latest || !terminalId || !onAnalyze) return;
    const name = process.command.split(/\s+/, 1)[0].split("/").at(-1);
    const cpu = (percent: number) =>
      `启动以来平均 CPU ${percent}%（单核 100%，约占 ${latest.cores} 核整机 ${(percent / latest.cores).toFixed(1)}%）`;
    const selection = [
      `${new Date(at).toISOString()} PID ${process.pid} ${name} · 状态 ${process.state}`,
      `进程${cpu(process.cpuPercent)} · RSS ${process.rssKb} KiB · 内存 ${process.memoryPercent}% · ${process.threadCount} 线程`,
      thread && `TID ${thread.tid} · 状态 ${thread.state} · 线程${cpu(thread.cpuPercent)}`,
    ].filter(Boolean).join("\n");
    const label = thread ? "线程采样" : "进程采样";
    const agentPrompt = "这个怎么这么高？";
    onAnalyze({ logs: { terminalId, selection, origin: { label, agentPrompt } } });
  }
  return (
    <section className={embedded ? "monitor-panel monitor-panel--embedded" : "ai-panel monitor-panel"}>
      {!embedded && <header>
        <div>
          <MonitorIcon />
          <strong>主机监控</strong>
          <span>{host.name}</span>
        </div>
        <div className="monitor-actions">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="关闭监控"
            title="关闭监控"
            onClick={onClose}
          >
            <X />
          </Button>
        </div>
      </header>}
      <Tabs
        value={tab}
        className="monitor-tabs"
        onValueChange={(value) => {
          setTab(value);
          setThreadPid(undefined);
        }}
      >
        <div className="monitor-tabs__bar">
          <TabsList variant="line" className="monitor-tabs__list" aria-label="监控分类">
            <TabsTrigger value="overview">概览</TabsTrigger>
            <TabsTrigger value="processes">进程</TabsTrigger>
          </TabsList>
          {tab === "overview" && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="text-muted-foreground hover:text-foreground hover:no-underline"
                  aria-label={`监控时间范围：${rangeLabel(minutes)}`}
                  title={last ? `实时采样 ${clock(samples[0].at)} 至 ${clock(end)}${past.length ? `，含 ${past.length} 个系统历史点` : ""}` : "监控时间范围"}
                >
                  {rangeLabel(minutes)}
                  <ChevronDown />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {ranges.map((value) => (
                  <DropdownMenuItem
                    key={value}
                    role="menuitemradio"
                    aria-checked={minutes === value}
                    onSelect={() => setMinutes(value)}
                  >
                    {rangeLabel(value)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      <div className="monitor-body">
        {error ? (
          <Alert variant="destructive" className="monitor-alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <TabsContent value="overview" className="monitor-overview">
        <div className="monitor-summary">
          <Metric
            label="运行时间"
            value={latest ? uptime(latest.uptimeSecs) : "—"}
          />
          <Metric
            label="平均负载"
            value={
              latest
                ? `${latest.load1.toFixed(2)} / ${latest.load5.toFixed(2)} / ${latest.load15.toFixed(2)}`
                : "—"
            }
          />
          <Metric label="CPU 核数" value={latest ? String(latest.cores) : "—"} />
          <Metric label="内存" value={latest ? size(latest.memTotalKb) : "—"} />
        </div>
        {graph("cpu", "CPU 使用率 (%)", latest && `${latest.cpuPercent.toFixed(1)}%`)}
        {graph("memory", "内存使用（%）", latest && gib(latest.memUsedKb, latest.memTotalKb))}
        {graph("disk", "磁盘使用 (%)", latest && gib(latest.diskUsedKb, latest.diskTotalKb))}
        {graph("io", "磁盘 IO")}
        {graph("tcp", "TCP 连接数")}
        {graph("network", "网络速率")}
        </TabsContent>
        <TabsContent value="processes" className="monitor-processes">
          <ProcessList
            onAnalyze={terminalId && onAnalyze ? analyzeProcess : undefined}
            processes={processes}
            loading={!latest && !error}
            threadPid={threadPid}
            onExpand={setThreadPid}
            failed={!!error}
          />
        </TabsContent>
      </div>
      </Tabs>
    </section>
  );
}

function ProcessList({
  onAnalyze,
  processes,
  loading,
  threadPid,
  onExpand,
  failed,
}: {
  processes: ProcessMetrics[] | null;
  onAnalyze?: (process: ProcessMetrics, thread?: ThreadMetrics) => void;
  loading: boolean;
  threadPid?: number;
  onExpand: (pid?: number) => void;
  failed: boolean;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"cpu" | "memory" | "pid">("cpu");
  const keyword = query.trim().toLowerCase();
  const filtered = (processes ?? [])
    .filter((process) =>
      [String(process.pid), process.user, process.command]
        .some((value) => value.toLowerCase().includes(keyword)),
    )
    .sort((a, b) =>
      sort === "memory"
        ? b.rssKb - a.rssKb || a.pid - b.pid
        : sort === "pid"
          ? a.pid - b.pid
          : b.cpuPercent - a.cpuPercent || a.pid - b.pid,
    );

  return (
    <section className="monitor-process-list" aria-label="进程列表">
      <div className="monitor-process-toolbar">
        <label className="monitor-process-search">
          <Search aria-hidden="true" />
          <SearchInput
            aria-label="搜索进程"
            placeholder="搜索 PID、用户或命令"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              onExpand();
            }}
          />
        </label>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="monitor-process-sort"
              aria-label={`进程排序：${sort === "cpu" ? "CPU" : sort === "memory" ? "内存" : "PID"}`}
            >
              {sort === "cpu" ? "CPU 排序" : sort === "memory" ? "内存排序" : "PID 排序"}
              <ChevronDown aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {([
              ["cpu", "CPU 排序"],
              ["memory", "内存排序"],
              ["pid", "PID 排序"],
            ] as const).map(([value, label]) => (
              <DropdownMenuItem
                key={value}
                role="menuitemradio"
                aria-checked={sort === value}
                onSelect={() => setSort(value)}
              >
                {label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="monitor-process-meta">
        <span>{processes ? `进程 ${filtered.length} / ${processes.length}` : "进程"}</span>
        <span>CPU 前 200 · CPU 为启动以来平均值</span>
      </div>
      {loading ? (
        <p className="monitor-process-empty">正在采集进程数据…</p>
      ) : !processes ? (
        <p className="monitor-process-empty">进程数据暂不可用</p>
      ) : filtered.length === 0 ? (
        <p className="monitor-process-empty">{keyword ? "没有匹配的进程" : "暂无进程数据"}</p>
      ) : (
        <div className="monitor-process-table-wrap" role="region" aria-label="进程数据">
          <table className="monitor-process-table">
            <thead>
              <tr>
                <th>进程</th>
                <th title="进程启动以来的平均 CPU 使用率">CPU</th>
                <th>内存</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((process) => {
                const expanded = threadPid === process.pid;
                return (
                  <Fragment key={process.pid}>
                    <tr
                      className="monitor-process-row"
                      onClick={() => onExpand(expanded ? undefined : process.pid)}
                    >
                      <td>
                        <button
                          type="button"
                          className="monitor-process-toggle"
                          aria-expanded={expanded}
                          aria-label={`${expanded ? "收起" : "查看"} PID ${process.pid} 的线程`}
                          title={process.command}
                        >
                          <ChevronRight size={13} aria-hidden="true" />
                          <span className="monitor-process-command">
                            {process.command || `[${process.pid}]`}
                          </span>
                        </button>
                        <div className="monitor-process-detail">
                          <span>PID {process.pid}</span>
                          <span title={process.user}>{process.user}</span>
                          <span>{process.state}</span>
                          {onAnalyze && (
                            <button
                              type="button"
                              className="metric-card__expand"
                              title="AI 分析进程"
                              aria-label={`AI 分析进程 ${process.pid}`}
                              onClick={(event) => {
                                event.stopPropagation();
                                onAnalyze(process);
                              }}
                            >
                              <AssistantIcon />
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="monitor-process-number">
                        <div>{process.cpuPercent.toFixed(1)}%</div>
                        <small>{process.threadCount} 线程</small>
                      </td>
                      <td className="monitor-process-number">
                        <div>{size(process.rssKb)}</div>
                        <small>{process.memoryPercent.toFixed(1)}%</small>
                      </td>
                    </tr>
                    {expanded && (
                      <tr>
                        <td colSpan={3} className="monitor-thread-cell">
                          <ThreadList process={process} failed={failed} onAnalyze={onAnalyze} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const threadStates: Record<string, string> = {
  R: "运行中",
  S: "休眠",
  D: "不可中断",
  T: "已停止",
  t: "跟踪停止",
  Z: "僵尸",
  I: "空闲",
};

const threadPreviewCount = 5;

function ThreadList({ process, failed, onAnalyze }: { process: ProcessMetrics; failed: boolean; onAnalyze?: (process: ProcessMetrics, thread: ThreadMetrics) => void }) {
  const [showAll, setShowAll] = useState(false);
  const { threads } = process;
  if (failed || !threads?.length) {
    return (
      <p role="status" className="monitor-process-empty">
        {failed || threads ? "线程数据暂不可用" : "正在采集线程数据…"}
      </p>
    );
  }
  const executable = process.command.split(" ", 1)[0].split("/").at(-1);
  const visible = showAll ? threads : threads.slice(0, threadPreviewCount);
  return (
    <>
      <ul className="monitor-thread-list" aria-label="线程列表">
        {visible.map((thread) => (
          <li key={thread.tid} title={thread.name}>
            <span className="monitor-thread-id">TID {thread.tid}</span>
            <span className="monitor-process-command">
              {thread.tid === process.pid ? "主线程" : thread.name !== executable && thread.name}
            </span>
            <span className="monitor-process-number" title="线程启动以来的平均 CPU 使用率">
              {onAnalyze && (
                <button
                  type="button"
                  className="metric-card__expand"
                  title="AI 分析线程"
                  aria-label={`AI 分析线程 ${thread.tid}`}
                  onClick={() => onAnalyze(process, thread)}
                >
                  <AssistantIcon />
                </button>
              )}
              {thread.cpuPercent.toFixed(1)}%
            </span>
            <span className="monitor-thread-state" data-state={thread.state} title={thread.state}>
              {threadStates[thread.state] ?? thread.state}
            </span>
          </li>
        ))}
      </ul>
      {threads.length > threadPreviewCount && (
        <button
          type="button"
          className="monitor-thread-more"
          aria-expanded={showAll}
          onClick={() => setShowAll(!showAll)}
        >
          <ChevronDown size={12} aria-hidden="true" />
          {showAll ? "收起" : `展开其余 ${threads.length - threadPreviewCount} 个线程`}
        </button>
      )}
    </>
  );
}

function size(kb: number) {
  const mb = kb / 1024;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}
function gib(usedKb: number, totalKb: number) {
  const toGib = (kb: number) => kb / 1024 / 1024;
  return `${toGib(usedKb).toFixed(1)} / ${toGib(totalKb).toFixed(1)} GB`;
}
