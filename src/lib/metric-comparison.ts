export interface Metric {
  metricId: string;
  objectId: string;
  label: string;
  value: number | string | boolean;
  unit: string;
}

export interface CheckSample {
  at: number;
  text: string;
  metrics?: Metric[] | null;
  window?: { duration: number; start: number; count: number; coverage: string };
}

export interface MonitorCheck {
  label: string;
  before: CheckSample;
  latest: () => CheckSample | undefined;
}

export interface ToolCheck {
  name: string;
  arguments: Record<string, unknown>;
}

export type CheckRequest = { source: string } & (
  | ({ kind: "monitor" } & MonitorCheck)
  | { kind: "tool"; label: string; before: CheckSample; check: ToolCheck }
);

type Change = "added" | "missing" | "incompatible" | "changed" | "unchanged";
export interface Comparison {
  before?: Metric;
  after?: Metric;
  status: Change;
  delta?: number;
}

export function compareSamples(
  before: CheckSample,
  after: CheckSample,
): Comparison[] {
  function index(sample: CheckSample) {
    const points = new Map<string, Metric | null>();
    for (const metric of sample.metrics ?? []) {
      const key = JSON.stringify([metric.objectId, metric.metricId]);
      points.set(key, points.has(key) ? null : metric);
    }
    return points;
  }
  const first = index(before);
  const last = index(after);
  const compatible =
    after.at > before.at && before.window?.duration === after.window?.duration;
  return [...new Set([...first.keys(), ...last.keys()])].map(
    (key): Comparison => {
      const a = first.get(key);
      const b = last.get(key);
      const pair = { before: a ?? undefined, after: b ?? undefined };
      if (!compatible || a === null || b === null)
        return { ...pair, status: "incompatible" };
      if (!a) return { ...pair, status: "added" };
      if (!b) return { ...pair, status: "missing" };
      if (a.unit !== b.unit || typeof a.value !== typeof b.value)
        return { ...pair, status: "incompatible" };
      return {
        ...pair,
        status: a.value === b.value ? "unchanged" : "changed",
        delta:
          typeof a.value === "number" && typeof b.value === "number"
            ? b.value - a.value
            : undefined,
      };
    },
  );
}

const statuses = {
  added: "仅本次采到",
  missing: "本次未采到",
  incompatible: "不可比",
  unchanged: "未变",
  changed: "已变化",
};
const numberFormat = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 2,
});
const detailFormat = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 5,
});

function formatValue(value: Metric["value"], unit: string, format = numberFormat) {
  if (typeof value !== "number") return `${value}${unit}`;
  const bytes = ["B", "KiB", "MiB", "GiB", "TiB"];
  const rate = unit.endsWith("/s") ? "/s" : "";
  let index = bytes.indexOf(unit.slice(0, unit.length - rate.length));
  while (index >= 0 && index < bytes.length - 1 && Math.abs(value) >= 1024) {
    value /= 1024;
    unit = bytes[++index] + rate;
  }
  const text =
    format === numberFormat && value && Math.abs(value) < 0.005
      ? `${value < 0 ? "−" : ""}<0.01`
      : format.format(value);
  return `${text}${unit && unit !== "%" ? " " : ""}${unit}`;
}

export function comparisonRow({ before, after, status, delta }: Comparison) {
  const unit = before?.unit === "%" ? "个百分点" : (before?.unit ?? "");
  const change =
    delta != null && status === "changed"
      ? Math.abs(delta) < 0.005
        ? `${delta > 0 ? "升" : "降"} <0.01 ${unit}`
        : `${delta > 0 ? "+" : ""}${formatValue(delta, unit)}`
      : statuses[status];
  let a = before ? formatValue(before.value, before.unit) : "—";
  let b = after ? formatValue(after.value, after.unit) : "—";
  if (delta && before && after && a === b) {
    a = formatValue(before.value, before.unit, detailFormat);
    b = formatValue(after.value, after.unit, detailFormat);
  }
  return [before?.label ?? after?.label ?? "—", a, b, change];
}

function stamp({ at, window }: CheckSample) {
  const time = new Date(at).toLocaleString("zh-CN", { hour12: false });
  if (!window) return time;
  const start = new Date(window.start).toLocaleTimeString("zh-CN", {
    hour12: false,
  });
  return `${start} 至 ${time} · ${window.count} 个样本\n${window.coverage}`;
}

export function checkReport(before: CheckSample, after: CheckSample) {
  const rows = compareSamples(before, after);
  const changed = rows.filter((r) => r.status !== "unchanged");
  const unchanged = rows.filter((r) => r.status === "unchanged");
  const notes = [`原采样：${stamp(before)}`, `复查：${stamp(after)}`];
  if (before.window && before.window.duration === after.window?.duration) {
    const overlap = after.window.start <= before.at;
    notes.push(
      `近 ${before.window.duration / 60000} 分钟 · 按可用样本统计${overlap ? "，两次采样区间有重叠" : ""}`,
    );
  }
  if (!rows.length || changed.some((r) => r.status !== "changed"))
    notes.push("部分对象缺少同口径样本，无法判断是否恢复。");
  let summary = notes.join("\n");
  for (const item of [...changed, ...unchanged]) {
    const [label, a, b, delta] = comparisonRow(item);
    const line = `${label}：${a} → ${b}（${delta}）`;
    if (summary.length + line.length > 960) {
      summary += `\n共 ${rows.length} 项，其余省略。`;
      break;
    }
    summary += `\n${line}`;
  }
  return {
    before,
    after,
    notes,
    changed,
    unchanged,
    summary,
  };
}

export type CheckReport = ReturnType<typeof checkReport>;
