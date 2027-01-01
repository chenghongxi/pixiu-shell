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
  agentPrompt?: string;
  marker?: number;
  monitor?: MonitorCheck;
};
export type LogSource =
  { row: LogRow; range: TimeRange } | { selection: string; terminalId: string; origin?: Origin };
type Sample = {
  line: number;
  end: number;
  text: string;
  count: number;
  first?: string;
  last?: string;
};
type Finding = {
  fact: string;
  evidence: string;
  hypothesis: string;
  check: string;
  lines: number[];
};

const encoder = new TextEncoder();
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
  const unique = [...groups.values()];
  const candidates = [
    ...new Set([
      ...unique.slice(0, 8),
      ...unique.slice(-4),
      ...unique
        .filter((s) =>
          /error|fatal|exception|panic|失败|异常|错误/i.test(s.text),
        )
        .slice(0, 16),
      ...unique.sort((a, b) => b.count - a.count),
    ]),
  ];
  const samples: Sample[] = [];
  let truncated = rows.some(
    (row, i) => i > 0 && row.line !== rows[i - 1].line + 1,
  );
  let remaining = 44000;
  for (const item of candidates) {
    if (samples.length >= 80) break;
    const sample = { ...item };
    if (sample.text.length > 1600) {
      sample.text =
        sample.text.slice(0, 1599).replace(/[\uD800-\uDBFF]$/, "") + "…";
      truncated = true;
    }
    const size = encoder.encode(JSON.stringify(sample)).length + 1;
    if (size > remaining) continue;
    remaining -= size;
    samples.push(sample);
  }
  const first = rows[0],
    last = rows[rows.length - 1];
  const summary = {
    rows: rows.length,
    unique: groups.size,
    truncated: truncated || samples.length < groups.size,
    recordedFrom: first.at == null ? undefined : localTime.format(first.at),
    recordedUntil: last.at == null ? undefined : localTime.format(last.at),
    logTimeLocal:
      earliest <= latest ? localTime.formatRange(earliest, latest) : undefined,
    samples: samples.sort((a, b) => a.line - b.line),
  };
  return { summary, output: clean.join("\n") };
}

type LogPreview = ReturnType<typeof prepareLogPreview>;
export type LogSummary = LogPreview["summary"];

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

export function readFindings(reply: string, summary: LogSummary): Finding[] {
  const invalid = new Error("AI 未返回可核对的日志引用，请重新分析或缩小范围");
  let data;
  try {
    data = JSON.parse(reply.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
  } catch {
    throw invalid;
  }
  const valid = new Set(summary.samples.map((sample) => sample.line));
  if (
    !Array.isArray(data?.findings) ||
    !data.findings.length ||
    data.findings.length > 8
  )
    throw invalid;
  const clean = (text: unknown) =>
    typeof text === "string" ? redactContext(text.trim()) : "";
  return data.findings.map((item: Finding) => {
    const fact = clean(item?.fact);
    if (
      !fact ||
      !Array.isArray(item.lines) ||
      !item.lines.length ||
      !item.lines.every((line) => valid.has(line))
    )
      throw invalid;
    const evidence = clean(item.evidence);
    return {
      fact,
      evidence: evidence === fact ? "" : evidence,
      hypothesis: clean(item.hypothesis),
      check: clean(item.check),
      lines: [...new Set(item.lines)].sort((a, b) => a - b),
    };
  });
}

export function logTime({
  recordedFrom,
  recordedUntil,
  logTimeLocal,
}: LogSummary) {
  if (!recordedFrom) return logTimeLocal ?? "未识别时间，行号相对选区";
  return `记录于 ${recordedFrom}${recordedUntil !== recordedFrom ? ` 至 ${recordedUntil}` : ""}`;
}

export function logHeading(summary: LogSummary) {
  return [
    `${summary.rows} 行日志`,
    logTime(summary),
    summary.truncated && "已采样，可能缺行",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function logMarkdown(summary: LogSummary, findings: Finding[]) {
  const plain = (text: string) =>
    text.replace(/\s+/g, " ").replace(/[\\`*_[\]<>#|]/g, "\\$&");
  return findings
    .map((item, i) =>
      [
        `**${findings.length > 1 ? `${i + 1}. ` : ""}${plain(item.fact)}**\n`,
        item.evidence && `- **证据**：${plain(item.evidence)}`,
        item.hypothesis && `- **可能原因**：${plain(item.hypothesis)}`,
        item.check && `- **下一步**：${plain(item.check)}`,
        `- ${summary.recordedFrom ? "日志" : "选区"}第 ${item.lines.join("、")} 行`,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
}
