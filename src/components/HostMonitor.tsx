import { Fragment, useEffect, useEffectEvent, useRef, useState } from "react";
import { clock, uptime, rateScale, usePageVisible } from "@/lib/monitor";
import { ChevronDown, ChevronRight, Search, X } from "lucide-react";
import { Metric, MetricChart } from "./MetricChart";
import { MonitorIcon } from "./MonitorIcon";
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
} from "@/lib/api";

const maxPoints = 60;
/** Each probe sleeps one second on the host, so 10s keeps traffic modest. */
const intervalMs = 10000;

interface Sample {
  at: number;
  metrics: Omit<HostMetrics, "processes">;
}

export function HostMonitor({
  host,
  terminalId,
  visible,
  onClose,
  embedded = false,
}: {
  host: Host;
  terminalId?: string;
  visible: boolean;
  onClose?: () => void;
  embedded?: boolean;
}) {
  const [samples, setSamples] = useState<Sample[]>([]);
  const [processes, setProcesses] = useState<HostMetrics["processes"]>(null);
  const [threadPid, setThreadPid] = useState<number>();
  const currentPid = useEffectEvent(() => threadPid);
  const refresh = useRef<() => void>(undefined);
  const [error, setError] = useState("");
  const pageVisible = usePageVisible();
  useEffect(() => {
    if (threadPid) refresh.current?.();
  }, [threadPid]);
  useEffect(() => {
    if (!visible || !pageVisible) return;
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
        const { processes, ...metrics } = await hostMetrics(host.id, monitorId, terminalId, pid);
        if (cancelled) return;
        setProcesses(processes);
        if (pid && pid === currentPid() && !processes?.some((p) => p.pid === pid)) {
          setThreadPid(undefined);
        }
        setSamples((current) =>
          [...current, { at: Date.now(), metrics }].slice(-maxPoints),
        );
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
      refresh.current = undefined;
      window.clearTimeout(timer);
      if (!inFlight) void stopHostMetrics(host.id, monitorId).catch(() => undefined);
    };
  }, [visible, pageVisible, host.id, terminalId]);

  const latest = samples.at(-1)?.metrics;
  const labels = samples.map((sample) => clock(sample.at));
  const percent = (used: number, total: number) =>
    total > 0 ? Math.min(100, (used / total) * 100) : 0;
  const network = rateScale(samples, ({ metrics }) => [
    metrics.netRxBytesPerSec,
    metrics.netTxBytesPerSec,
  ]);
  const disk = rateScale(samples, ({ metrics }) => [
    metrics.diskReadBytesPerSec,
    metrics.diskWriteBytesPerSec,
  ]);
  return (
    <section className={embedded ? "monitor-panel monitor-panel--embedded" : "ai-panel monitor-panel"} hidden={!visible}>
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
      <Tabs defaultValue="overview" className="monitor-tabs" onValueChange={() => setThreadPid(undefined)}>
        <TabsList variant="line" className="monitor-tabs__list" aria-label="监控分类">
          <TabsTrigger value="overview">概览</TabsTrigger>
          <TabsTrigger value="processes">进程</TabsTrigger>
        </TabsList>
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
        <MetricChart
          title="CPU 使用率 (%)"
          unit="%"
          max={100}
          labels={labels}
          note={latest ? `${latest.cpuPercent.toFixed(1)}%` : undefined}
          series={[
            {
              name: "CPU",
              color: "--chart-blue",
              values: samples.map((sample) => sample.metrics.cpuPercent),
            },
          ]}
        />
        <MetricChart
          title="内存使用（%）"
          unit="%"
          max={100}
          labels={labels}
          note={latest ? gib(latest.memUsedKb, latest.memTotalKb) : undefined}
          series={[
            {
              name: "内存",
              color: "--chart-blue",
              values: samples.map((sample) =>
                percent(sample.metrics.memUsedKb, sample.metrics.memTotalKb),
              ),
            },
          ]}
        />
        <MetricChart
          title="磁盘使用 (%)"
          unit="%"
          max={100}
          labels={labels}
          note={latest ? gib(latest.diskUsedKb, latest.diskTotalKb) : undefined}
          series={[
            {
              name: "磁盘",
              color: "--chart-blue",
              values: samples.map((sample) =>
                percent(sample.metrics.diskUsedKb, sample.metrics.diskTotalKb),
              ),
            },
          ]}
        />
        <MetricChart
          title={`磁盘 IO（${disk.unit}）`}
          unit={disk.unit}
          labels={labels}
          series={[
            {
              name: "读取",
              color: "--chart-blue",
              values: samples.map((sample) =>
                disk.convert(sample.metrics.diskReadBytesPerSec),
              ),
            },
            {
              name: "写入",
              color: "--chart-blue",
              dashed: true,
              values: samples.map((sample) =>
                disk.convert(sample.metrics.diskWriteBytesPerSec),
              ),
            },
          ]}
        />
        <MetricChart
          title="TCP 连接数"
          unit="个"
          labels={labels}
          series={[
            {
              name: "已建立",
              color: "--chart-blue",
              values: samples.map((sample) => sample.metrics.tcpEstablished),
            },
            {
              name: "TIME_WAIT",
              color: "--tone-amber",
              values: samples.map((sample) => sample.metrics.tcpTimeWait),
            },
            {
              name: "CLOSE_WAIT",
              color: "--tone-teal",
              values: samples.map((sample) => sample.metrics.tcpCloseWait),
            },
          ]}
        />
        <MetricChart
          title={`网络速率（${network.unit}）`}
          unit={network.unit}
          labels={labels}
          series={[
            {
              name: "接收",
              color: "--chart-blue",
              values: samples.map((sample) =>
                network.convert(sample.metrics.netRxBytesPerSec),
              ),
            },
            {
              name: "发送",
              color: "--chart-blue",
              dashed: true,
              values: samples.map((sample) =>
                network.convert(sample.metrics.netTxBytesPerSec),
              ),
            },
          ]}
        />
        </TabsContent>
        <TabsContent value="processes" className="monitor-processes">
          <ProcessList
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
  processes,
  loading,
  threadPid,
  onExpand,
  failed,
}: {
  processes: ProcessMetrics[] | null;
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
                          <ThreadList process={process} failed={failed} />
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

function ThreadList({ process, failed }: { process: ProcessMetrics; failed: boolean }) {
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
