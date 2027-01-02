import { redactContext } from "./credentials";
import type { MonitorCheck } from "./metric-comparison";
import { localTime, type TimeRange } from "./time-range";

type LogLine = { line: number; text: string; at?: number };
export type LogRow = LogLine & {
  host: string;
  session: string;
  log: string;
  at: number;
};
type Origin = {
  label: string;
  marker?: number;
  monitor?: MonitorCheck;
};
export type LogSource =
  { row: LogRow; range: TimeRange } | { selection: string; terminalId: string; origin?: Origin };
type Sample = {
  line: number;
  end: number;
  section?: number;
  sourceLine?: number;
  text: string;
  count: number;
  first?: string;
  last?: string;
};

const encoder = new TextEncoder();
const sampleBudget = 44000;
const maxSamples = 80;
const timestamp =
  /^\[?(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?)(Z|[+-]\d\d:?\d\d)?\]?\s+/;
const glogPrefix = /^[IWEF]\d{4}\s+\d\d:\d\d:\d\d\.\d+\s+\d+\s+\S+:\d+\]\s+/;
const continuation =
  /^(?:\s+(?:at |File |\.{3} |in |from )|Caused by:|Suppressed:|goroutine \d+ |[ \t]{4,}\S|\t\S)/;

export function compactLogLines(output: string) {
  return output.split("\n", 4).map((line) => {
    const text = line.slice(0, 1024);
    return text.replace(timestamp, "").replace(glogPrefix, "").trim() || text;
  });
}

function selectionLines(text: string): LogLine[] {
  if (encoder.encode(text).length > 4 * 1024 * 1024)
    throw new Error("选区超过 4 MiB，请缩小范围");
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
  if (lines.length > 10000) throw new Error("选区超过 10,000 行，请缩小范围");
  return lines.map((text, index) => ({ text, line: index + 1 }));
}

function prioritized(items: Sample[]) {
  const errors = items.filter((s) => /error|fatal|exception|panic|失败|异常|错误/i.test(s.text));
  return [...new Set([
    ...errors.slice(-1),
    ...items.slice(0, 1),
    ...items.slice(-1),
    ...errors.slice(0, 16),
    ...items.slice(0, 8),
    ...items.slice(-4),
    ...[...items].sort((a, b) => b.count - a.count),
  ])];
}

// Share both limits fairly without losing each source's priority order.
function sampleLogs(groups: Sample[][]) {
  const queues = groups.map(prioritized);
  const samples: Sample[] = [];
  let remaining = sampleBudget;
  let truncated = false;
  const longest = Math.max(...queues.map((queue) => queue.length));
  for (let i = 0; i < longest && samples.length < maxSamples; i++) {
    for (const queue of queues) {
      const item = queue[i];
      if (!item || samples.length >= maxSamples) continue;
      const sample = { ...item };
      if (sample.text.length > 1600) {
        sample.text = sample.text.slice(0, 1599).replace(/[\uD800-\uDBFF]$/, "") + "…";
        truncated = true;
      }
      const size = encoder.encode(JSON.stringify(sample)).length + 1;
      if (size > remaining) continue;
      remaining -= size;
      samples.push(sample);
    }
  }
  return { samples: samples.sort((a, b) => a.line - b.line), truncated };
}

export function prepareLogPreview(rows: LogLine[]) {
  if (!rows.length) throw new Error("未找到对应日志，请检查范围或刷新会话记录");
  const groups = new Map<string, Sample>();
  let earliest = Infinity;
  let latest = -Infinity;
  let privateKey = false;
  const clean = rows.map(({ text }) => {
    if (/-----BEGIN [^-]*PRIVATE KEY-----/.test(text)) privateKey = true;
    if (!privateKey) return redactContext(text);
    if (/-----END [^-]*PRIVATE KEY-----/.test(text)) privateKey = false;
    return "[私钥已隐藏]";
  });
  for (let i = 0; i < rows.length; i++) {
    const start = i;
    if (!clean[start].trim()) continue;
    while (
      rows[i + 1]?.line === rows[i].line + 1 &&
      continuation.test(clean[i + 1])
    )
      i++;
    const text = clean.slice(start, i + 1).join("\n");
    const { line, at } = rows[start];
    const prefix = timestamp.exec(text);
    const key = prefix ? text.slice(prefix[0].length) : text;
    if (at == null && prefix?.[2]) {
      const ms = Date.parse(
        prefix[1].replace(" ", "T").replace(",", ".") + prefix[2],
      );
      if (Number.isFinite(ms)) {
        earliest = Math.min(earliest, ms);
        latest = Math.max(latest, ms);
      }
    }
    const sample = groups.get(key);
    const time = at == null ? undefined : localTime.format(at);
    if (sample) {
      sample.count++;
      sample.last = time;
    } else {
      groups.set(key, {
        line,
        end: rows[i].line,
        count: 1,
        text,
        first: time,
        last: time,
      });
    }
  }
  if (!groups.size) throw new Error("所选范围内没有有效内容");
  const { samples, truncated } = sampleLogs([[...groups.values()]]);
  const missing = rows.some(
    (row, i) => i > 0 && row.line !== rows[i - 1].line + 1,
  );
  const first = rows[0],
    last = rows[rows.length - 1];
  const summary = {
    rows: rows.length,
    unique: groups.size,
    truncated: missing || truncated || samples.length < groups.size,
    recordedFrom: first.at == null ? undefined : localTime.format(first.at),
    recordedUntil: last.at == null ? undefined : localTime.format(last.at),
    logTimeLocal:
      earliest <= latest ? localTime.formatRange(earliest, latest) : undefined,
    samples,
  };
  return { summary, output: clean.join("\n") };
}

type LogPreview = ReturnType<typeof prepareLogPreview>;
export type LogSummary = LogPreview["summary"] & {
  sections?: (Omit<LogPreview["summary"], "samples"> & { section: number })[];
};

export type LogDraft = {
  id: string;
  origin?: Origin;
  terminalId?: string;
  promptOffset?: number;
  row?: LogRow;
  range?: TimeRange;
  preview?: LogPreview;
};

export function prepareLogs(source: LogSource): LogDraft {
  const id = crypto.randomUUID();
  if ("row" in source) return { id, ...source };
  return {
    id,
    terminalId: source.terminalId,
    origin: source.origin,
    preview: prepareLogPreview(selectionLines(source.selection)),
  };
}

// The gateway expects one list of samples with unambiguous numeric references.
export function combineLogSummaries(parts: LogPreview["summary"][]): LogSummary {
  if (parts.length === 1) return parts[0];
  let offset = 0;
  const groups = parts.map((part, index) => {
    const group = part.samples.map((item) => ({
      ...item,
      line: offset + item.line,
      end: offset + item.end,
      section: index + 1,
      sourceLine: item.line,
    }));
    offset += Math.max(part.rows, part.samples.at(-1)?.end ?? 0);
    return group;
  });
  const { samples } = sampleLogs(groups);
  const unique = parts.reduce((sum, part) => sum + part.unique, 0);
  return {
    rows: parts.reduce((sum, part) => sum + part.rows, 0),
    unique,
    truncated: samples.length < unique || parts.some((part) => part.truncated),
    recordedFrom: undefined,
    recordedUntil: undefined,
    logTimeLocal: undefined,
    sections: parts.map(({ samples: original, ...stats }, index) => ({
      ...stats,
      section: index + 1,
      truncated: stats.truncated ||
        samples.filter((sample) => sample.section === index + 1).length < original.length,
    })),
    samples,
  };
}

export function sampleLocation(sample: Sample) {
  const start = sample.sourceLine ?? sample.line;
  const end = start + (sample.end - sample.line);
  const prefix = sample.section ? `日志 ${sample.section} · ` : "";
  return `${prefix}第 ${start}${start === end ? "" : `–${end}`} 行`;
}

function readFindings(reply: string, summary: LogSummary) {
  const invalid = new Error("AI 未返回可核对的日志引用，请重新分析或缩小范围");
  let data;
  try {
    data = JSON.parse(reply.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
  } catch {
    throw invalid;
  }
  const byLine = new Map(summary.samples.map((sample) => [sample.line, sample]));
  if (
    !Array.isArray(data?.findings) ||
    !data.findings.length ||
    data.findings.length > 8
  )
    throw invalid;
  const clean = (text: unknown) =>
    typeof text === "string" ? redactContext(text.trim()) : "";
  return (data.findings as Record<string, unknown>[]).map((item) => {
    const fact = clean(item?.fact);
    if (!fact || !Array.isArray(item.lines) || !item.lines.length)
      throw invalid;
    const references = [...new Set(item.lines)].map((line) => {
      const sample = byLine.get(line);
      if (!sample) throw invalid;
      return sample;
    }).sort((a, b) => a.line - b.line);
    const evidence = clean(item.evidence);
    return {
      fact,
      evidence: evidence === fact ? "" : evidence,
      hypothesis: clean(item.hypothesis),
      check: clean(item.check),
      references,
    };
  });
}

export function logTime({
  recordedFrom,
  recordedUntil,
  logTimeLocal,
}: Omit<LogSummary, "samples">) {
  if (!recordedFrom) return logTimeLocal ?? "未识别时间，行号相对选区";
  return `记录于 ${recordedFrom}${recordedUntil !== recordedFrom ? ` 至 ${recordedUntil}` : ""}`;
}

export function logHeading(summary: LogSummary) {
  return [
    summary.sections
      ? `${summary.sections.length} 段日志 · ${summary.rows} 行`
      : `${summary.rows} 行日志`,
    !summary.sections && logTime(summary),
    summary.truncated && "已采样，可能缺行",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function logMarkdown(summary: LogSummary, reply: string) {
  const findings = readFindings(reply, summary);
  const plain = (text: string) =>
    text.replace(/\s+/g, " ").replace(/[\\`*_[\]<>#|]/g, "\\$&");
  return findings
    .map((item, i) =>
      [
        `**${findings.length > 1 ? `${i + 1}. ` : ""}${plain(item.fact)}**\n`,
        item.evidence && `- **证据**：${plain(item.evidence)}`,
        item.hypothesis && `- **可能原因**：${plain(item.hypothesis)}`,
        item.check && `- **下一步**：${plain(item.check)}`,
        summary.sections
          ? `- ${item.references.map(sampleLocation).join("、")}`
          : `- ${summary.recordedFrom ? "日志" : "选区"}第 ${item.references.map((s) => s.line).join("、")} 行`,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
}
