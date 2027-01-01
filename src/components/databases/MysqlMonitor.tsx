import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { errorMessage } from "@/lib/api";
import {
  mysqlInspect,
  databaseDialect,
  type DatabaseConnection,
} from "@/lib/databases";
import {
  mysqlRates,
  readMysqlSample,
  type MysqlSample,
} from "@/lib/mysql-monitor";
import { Metric, MetricChart, type MetricSeries } from "../MetricChart";
import { MonitorIcon } from "../MonitorIcon";
import { clock, rateScale, uptime, usePageVisible } from "@/lib/monitor";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";

const intervalMs = 10_000;
const baselineDelayMs = 1_000;
const maxPoints = 60;

function useSamples(id: string) {
  const visible = usePageVisible();
  const [samples, setSamples] = useState<MysqlSample[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let timer = 0;
    let last: MysqlSample | undefined;
    async function tick() {
      let delay = intervalMs;
      try {
        const result = await mysqlInspect(id, "globalStatus");
        if (cancelled) return;
        const next = readMysqlSample(result, Date.now());
        // 首次打开或断采后，用短间隔补一次采样来计算首个速率。
        if (
          !last ||
          next.uptime < last.uptime ||
          next.at <= last.at ||
          next.at - last.at > 3 * intervalMs
        ) {
          setSamples([next]);
          delay = baselineDelayMs;
        } else {
          setSamples((current) => [...current, next].slice(-maxPoints));
        }
        last = next;
        setError("");
      } catch (cause) {
        last = undefined;
        if (!cancelled) setError(errorMessage(cause));
      } finally {
        if (!cancelled) timer = window.setTimeout(tick, delay);
      }
    }
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [id, visible]);
  return { samples, error };
}

const colors = ["--chart-blue", "--green", "--tone-amber", "--tone-violet"];

function Trend({
  title,
  labels,
  lines,
  unit = "",
}: {
  title: string;
  labels: string[];
  lines: [string, (number | undefined)[]][];
  unit?: string;
}) {
  const available = lines
    .map(([name, values], index) => ({ name, values, color: colors[index] }))
    .filter(({ values }) => values.at(-1) != null);
  // 计数器重置后只绘制各条曲线共同有效的连续区间。
  const start = Math.max(
    0,
    ...available.map(({ values }) => values.lastIndexOf(undefined) + 1),
  );
  const series: MetricSeries[] = available.map(({ name, values, color }) => ({
    name,
    color,
    values: values.slice(start).filter((v): v is number => v != null),
  }));
  return (
    <MetricChart
      title={title}
      labels={series.length ? labels.slice(start) : []}
      series={series}
      unit={unit}
      note={unit || undefined}
    />
  );
}

export function MysqlMonitor({
  connection,
  onClose,
}: {
  connection: DatabaseConnection;
  onClose: () => void;
}) {
  const { samples, error } = useSamples(connection.id);
  const { pg, label } = databaseDialect(connection.engine);
  const latest = samples.at(-1);
  const rates = samples
    .slice(1)
    .flatMap((sample, index) => mysqlRates(samples[index], sample) ?? []);
  // 有速率数据后，四张图统一使用采样区间的结束时间。
  const points = rates.length ? samples.slice(1) : samples;
  const labels = points.map(({ at }) => clock(at));
  const network = rateScale(rates, ({ received, sent }) => [
    received ?? 0,
    sent ?? 0,
  ]);
  const hit = rates.at(-1)?.hitRate;
  return (
    <section className="ai-panel monitor-panel" aria-label={`${label} 监控`}>
      <header>
        <div>
          <MonitorIcon />
          <strong>{label} 监控</strong>
          <span title={connection.name}>{connection.name}</span>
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
      </header>
      <div className="monitor-body">
        <div className="monitor-overview">
          <div
            role="status"
            className="flex justify-between text-[11px] text-muted-foreground"
          >
            <span>{error ? "采样失败" : `每 ${intervalMs / 1000} 秒采样`}</span>
            <span>{latest ? `上次采样 ${clock(latest.at)}` : "-"}</span>
          </div>
          {error && (
            <Alert variant="destructive" className="monitor-alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <div className="monitor-summary">
            <Metric
              label="运行时间"
              value={latest ? uptime(latest.uptime) : "-"}
            />
            <Metric
              label="当前连接数"
              value={latest?.connected?.toLocaleString() ?? "-"}
            />
            <Metric
              label={pg ? "死锁累计" : "慢查询累计"}
              value={
                (pg
                  ? latest?.counters.get("deadlocks")
                  : latest?.slow
                )?.toLocaleString() ?? "-"
              }
            />
            <Metric
              label="缓冲池命中率"
              value={hit == null ? "-" : `${hit.toFixed(2)}%`}
            />
          </div>
          <Trend
            title={pg ? "连接与活跃会话" : "连接与活跃线程"}
            labels={labels}
            lines={[
              ["连接数", points.map((s) => s.connected)],
              [pg ? "活跃会话" : "活跃线程", points.map((s) => s.running)],
            ]}
          />
          {pg ? (
            <>
              <Trend
                title="事务速率"
                unit="次/s"
                labels={labels}
                lines={[
                  ["提交", rates.map((r) => r.commits)],
                  ["回滚", rates.map((r) => r.rollbacks)],
                ]}
              />
              <Trend
                title="数据块读取"
                unit="块/s"
                labels={labels}
                lines={[
                  ["缓存命中", rates.map((r) => r.hits)],
                  ["磁盘读取", rates.map((r) => r.disk)],
                ]}
              />
              <Trend
                title="行读写"
                unit="行/s"
                labels={labels}
                lines={[
                  ["返回", rates.map((r) => r.returned)],
                  ["新增", rates.map((r) => r.inserted)],
                  ["更新", rates.map((r) => r.updated)],
                  ["删除", rates.map((r) => r.deleted)],
                ]}
              />
            </>
          ) : (
            <>
              <Trend
                title="实时性能"
                labels={labels}
                lines={[
                  ["QPS", rates.map((r) => r.qps)],
                  ["TPS", rates.map((r) => r.tps)],
                ]}
              />
              <Trend
                title="网络流量"
                labels={labels}
                unit={network.unit}
                lines={[
                  [
                    "接收",
                    rates.map((r) =>
                      r.received == null
                        ? undefined
                        : network.convert(r.received),
                    ),
                  ],
                  [
                    "发送",
                    rates.map((r) =>
                      r.sent == null ? undefined : network.convert(r.sent),
                    ),
                  ],
                ]}
              />
              <Trend
                title="语句类型"
                labels={labels}
                unit="次/s"
                lines={[
                  ["SELECT", rates.map((r) => r.select)],
                  ["INSERT", rates.map((r) => r.insert)],
                  ["UPDATE", rates.map((r) => r.update)],
                  ["DELETE", rates.map((r) => r.delete)],
                ]}
              />
            </>
          )}
        </div>
      </div>
    </section>
  );
}
