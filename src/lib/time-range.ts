export const presets = {
  all: { label: "全部时间" },
  "5m": { label: "5分钟", minutes: 5 },
  "30m": { label: "30分钟", minutes: 30 },
  "1h": { label: "1小时", minutes: 60 },
  "12h": { label: "12小时", minutes: 720 },
  "24h": { label: "24小时", minutes: 1440 },
  "7d": { label: "7天", minutes: 7 * 1440 },
  "30d": { label: "30天", minutes: 30 * 1440 },
  today: { label: "今天" },
  yesterday: { label: "昨天" },
};

export type AbsoluteRange = { from: number; until: number };
export type TimeRange = keyof typeof presets | AbsoluteRange;

export function resolveTimeRange(range: TimeRange, now = Date.now()) {
  if (typeof range !== "string") return range;
  if (range === "all") return { from: null, until: null };
  if (range === "today" || range === "yesterday") {
    const day = new Date(now);
    const midnight = day.setHours(0, 0, 0, 0);
    return range === "today"
      ? { from: midnight, until: now }
      : { from: day.setDate(day.getDate() - 1), until: midnight - 1 };
  }
  return { from: now - presets[range].minutes * 60_000, until: now };
}

export const localTime = new Intl.DateTimeFormat("sv-SE", {
  dateStyle: "short",
  timeStyle: "medium",
  hourCycle: "h23",
});
