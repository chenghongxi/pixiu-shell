import { useSyncExternalStore } from "react";
import type { HostHistoryPoint, HostMetrics } from "./api";
import type { CheckSample, Metric } from "./metric-comparison";

export interface Sample {
  at: number;
  metrics: Omit<HostMetrics, "processes" | "history">;
}

const percent = (used: number, total: number) =>
  total > 0 ? Math.min(100, (used / total) * 100) : NaN;

type ChartDefinition = {
  label: string;
  unit: string;
  series: Record<
    string,
    { label: string; read: (m: Sample["metrics"]) => number }
  >;
  history?: (
    row: HostHistoryPoint,
    current: Sample["metrics"],
  ) => number[] | null;
};

export const hostCharts = {
  cpu: {
    label: "整机 CPU（约 1 秒采样）",
    unit: "%",
    series: { usage: { label: "CPU", read: (m) => m.cpuPercent } },
    history: (row) => (row.cpu == null ? null : [row.cpu]),
  },
  memory: {
    label: "内存（总量减可用）",
    unit: "%",
    series: {
      usage: { label: "内存", read: (m) => percent(m.memUsedKb, m.memTotalKb) },
    },
    history: (row, current) =>
      row.available == null || row.available > current.memTotalKb
        ? null
        : [percent(current.memTotalKb - row.available, current.memTotalKb)],
  },
  disk: {
    label: "磁盘空间（主机汇总，不代表单个挂载点或 inode）",
    unit: "%",
    series: {
      usage: {
        label: "磁盘",
        read: (m) => percent(m.diskUsedKb, m.diskTotalKb),
      },
    },
  },
  io: {
    label: "磁盘 IO（整盘，约 1 秒采样）",
    history: (row) => row.io,
    unit: "B/s",
    series: {
      read: { label: "读取", read: (m) => m.diskReadBytesPerSec },
      write: { label: "写入", read: (m) => m.diskWriteBytesPerSec },
    },
  },
  tcp: {
    label: "TCP 连接（含可用的 IPv6）",
    unit: "个",
    series: {
      established: { label: "已建立", read: (m) => m.tcpEstablished },
      timeWait: { label: "TIME_WAIT", read: (m) => m.tcpTimeWait },
      closeWait: { label: "CLOSE_WAIT", read: (m) => m.tcpCloseWait },
    },
  },
  network: {
    label: "网络速率（不含回环，约 1 秒采样）",
    history: (row) => row.network,
    unit: "B/s",
    series: {
      rx: { label: "接收", read: (m) => m.netRxBytesPerSec },
      tx: { label: "发送", read: (m) => m.netTxBytesPerSec },
    },
  },
} satisfies Record<string, ChartDefinition>;

export type HostChart = keyof typeof hostCharts;
export type ChartPoint = { at: number; interval: number; values: number[] };
export const intervalMs = 10000;
export const gapLimit = (p: ChartPoint) =>
  p.interval ? p.interval * 1500 : intervalMs * 3;

function sampleWindow(points: ChartPoint[], duration: number) {
  const start = points[0].at;
  const span = points.at(-1)!.at - start;
  let gap = 0;
  let missing = duration - span > intervalMs * 3;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    const distance = b.at - a.at;
    gap = Math.max(distance, gap);
    if (distance > Math.max(gapLimit(a), gapLimit(b))) missing = true;
  }
  const status = [
    missing && "部分缺失",
    gap > intervalMs * 3 && "采样稀疏",
    points.some((p) => p.values.some((v) => !Number.isFinite(v))) &&
      "部分指标缺失",
  ]
    .filter(Boolean)
    .join("、");
  const coverage =
    points.length === 1
      ? "仅一个样本，无法判断趋势"
      : `跨度 ${uptime(span / 1000)}，最大间隔 ${uptime(gap / 1000)}${status ? `，${status}` : ""}`;
  return { duration, start, count: points.length, coverage };
}

function livePoint(chart: HostChart, sample: Sample): ChartPoint {
  return {
    at: sample.at,
    interval: 0,
    values: Object.values(hostCharts[chart].series).map((s) =>
      s.read(sample.metrics),
    ),
  };
}

export function chartPoints(
  chart: HostChart,
  samples: Sample[],
  archive: HostHistoryPoint[],
) {
  const points = samples.map((s) => livePoint(chart, s));
  const current = samples.at(-1)?.metrics;
  const { history }: ChartDefinition = hostCharts[chart];
  if (!current || !history) return points;
  for (const row of archive) {
    const values = history(row, current);
    if (values) points.push({ at: row.at, interval: row.interval, values });
  }
  return points.sort((a, b) => a.at - b.at);
}

export function monitorSample(
  chart: HostChart,
  points: ChartPoint[],
  names: string[],
  duration: number,
): CheckSample {
  const last = points.at(-1)!;
  const { unit, series } = hostCharts[chart];
  const metrics: Metric[] = [];
  Object.keys(series).forEach((id, i) => {
    const name = names[i];
    const values = points.map((p) => p.values[i]).filter(Number.isFinite);
    if (!values.length) return;
    const add = (stat: string, label: string, value: number) =>
      metrics.push({
        metricId: `${chart}.${id}.${stat}`,
        objectId: "host",
        label,
        value,
        unit,
      });
    if (duration) {
      add(
        "mean",
        `${name} 样本均值`,
        values.reduce((a, b) => a + b, 0) / values.length,
      );
      add("max", `${name} 峰值`, Math.max(...values));
    } else {
      add("latest", name, values[0]);
    }
  });
  return {
    at: last.at,
    text: chartPoint(chart, last, names),
    metrics,
    window: duration ? sampleWindow(points, duration) : undefined,
  };
}

export function chartPoint(
  chart: HostChart,
  point: ChartPoint,
  names: string[],
) {
  const { unit } = hostCharts[chart];
  const source = point.interval ? `sysstat（${point.interval} 秒间隔） ` : "";
  return (
    source +
    point.values
      .map(
        (n, i) =>
          `${names[i]} ${Number.isFinite(n) ? `${Number(n.toFixed(2))} ${unit}` : "未采集"}`,
      )
      .join("，")
  );
}

function subscribeVisibility(listener: () => void) {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

export function usePageVisible() {
  return useSyncExternalStore(subscribeVisibility, () => !document.hidden);
}

const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function clock(at: number) {
  return timeFormat.format(at);
}

export function uptime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days} 天 ${hours} 小时 ${minutes} 分`;
  if (hours) return `${hours} 小时 ${minutes} 分`;
  if (!minutes) return `${total} 秒`;
  return `${minutes} 分 ${total % 60} 秒`;
}

/** Keeps one unit for the whole card so the axis stays readable. */
export function rateScale<T>(samples: T[], values: (sample: T) => number[]) {
  const peak = Math.max(0, ...samples.flatMap(values));
  if (peak >= 1024 * 1024) {
    return {
      unit: "MB/s",
      convert: (bytes: number) => bytes / 1024 / 1024,
      format: (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB/s`,
    };
  }
  return {
    unit: "KB/s",
    convert: (bytes: number) => bytes / 1024,
    format: (bytes: number) => `${(bytes / 1024).toFixed(1)} KB/s`,
  };
}
