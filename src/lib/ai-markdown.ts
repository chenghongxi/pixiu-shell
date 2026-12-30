import type { AiHistoryMessage } from "./ai-history";
import type {
  ListItem,
  Paragraph,
  RootContent,
  TableCell,
  TableRow,
} from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

export interface DiagnosisMetric {
  label: string;
  value: string;
  unit: string;
  resultId: number;
  quote: string;
}

export interface DiagnosisAnswer {
  content: string;
  metrics?: DiagnosisMetric[];
  note?: string | null;
}

export function reading({ value, unit }: DiagnosisMetric) {
  return unit ? `${value}${unit === "%" ? "" : " "}${unit}` : value;
}

// Presentation only. Matching a number never creates a citation.
export function readingsInText(content: string, metrics: DiagnosisMetric[]) {
  if (metrics.length < 2) return false;
  const matches = Array.from(
    content.matchAll(/(?<![\w.])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?!\d|\.\d)/g),
  );
  return metrics.every((metric) => {
    const index = matches.findIndex((match) => {
      if (match[0] !== metric.value) return false;
      const suffix = content.slice(match.index! + match[0].length).trimStart();
      return (
        suffix.startsWith(metric.unit) &&
        !/^[a-zA-Z%]/.test(suffix.slice(metric.unit.length))
      );
    });
    if (index < 0) return false;
    matches.splice(index, 1);
    return true;
  });
}

const parser = unified().use(remarkParse).use(remarkGfm);
const plain = (text: string) => text.replace(/[\\`*_{}[\]<>|~!]/g, "\\$&");

function cellText(cell: TableCell) {
  if (cell.children.length !== 1) return "";
  const child = cell.children[0];
  const value =
    child.type === "strong" && child.children.length === 1
      ? child.children[0]
      : child;
  return value.type === "text" || value.type === "inlineCode"
    ? value.value.trim()
    : "";
}

function tableReadings(
  [heading, ...rows]: TableRow[],
  metrics: DiagnosisMetric[],
) {
  const names = rows.map((row) => cellText(row.children[0]));
  const short = names.map((name) => name.split("/").at(-1)!);
  const unique = new Set(short).size === short.length;
  return heading.children.slice(1).map((header, index) => {
    const [, field, unit] =
      /^(.+?)(?:\s*[(（]([^()（）]+)[)）])?$/.exec(cellText(header)) ?? [];
    const values = rows.map((row, i) => {
      const cell = row.children[index + 1];
      if (!cell || !field || !names[i]) return;
      const value = cellText(cell);
      const candidates = metrics.filter((metric) => {
        if (unit && unit !== metric.unit) return false;
        if (
          ![metric.value, reading(metric), metric.value + metric.unit].includes(
            value,
          )
        )
          return false;
        const label = metric.label;
        const object = [names[i], unique && short[i]].find(
          (id) =>
            id &&
            (label === id ||
              (label.startsWith(id) &&
                /^[\s·:：]/.test(label.slice(id.length)))),
        );
        if (!object) return false;
        const detail = label.slice(object.length).trim();
        return (
          detail.includes(field) || (heading.children.length === 2 && !detail)
        );
      });
      if (candidates.length === 1)
        return { cell, metric: candidates[0], value };
    });
    return { header, unit, values };
  });
}

// Only map one-to-one citations. Offsets refer to the original Markdown, never the saved copy.
export function diagnosisLayout({ content, metrics = [] }: DiagnosisAnswer) {
  const cells = new Map<
    number,
    { metric: DiagnosisMetric; compact: boolean }
  >();
  const headers = new Map<number, string>();
  if (!metrics.length || !content.includes("|"))
    return { cells, headers, metrics, text: content };
  const columns = parser
    .parse(content)
    .children.flatMap((node) =>
      node.type === "table" ? tableReadings(node.children, metrics) : [],
    );
  const counts = new Map<DiagnosisMetric, number>();
  for (const { values } of columns) {
    for (const item of values) {
      if (item) counts.set(item.metric, (counts.get(item.metric) ?? 0) + 1);
    }
  }
  const suffixes: [number, string][] = [];
  for (const { header, unit, values } of columns) {
    const shared = values[0]?.metric.unit;
    const addHeader =
      !unit &&
      shared &&
      values.every(
        (item) =>
          item &&
          counts.get(item.metric) === 1 &&
          item.metric.unit === shared &&
          item.value === item.metric.value,
      );
    if (addHeader) {
      headers.set(header.position!.start.offset!, shared);
      suffixes.push([
        header.children[0].position!.end.offset!,
        ` (${plain(shared)})`,
      ]);
    }
    for (const item of values) {
      if (!item || counts.get(item.metric) !== 1) continue;
      const { cell, metric, value } = item;
      const compact = Boolean(unit || addHeader);
      cells.set(cell.position!.start.offset!, { metric, compact });
      if (!compact && value === metric.value && metric.unit) {
        suffixes.push([
          cell.children[0].position!.end.offset!,
          plain(reading(metric).slice(value.length)),
        ]);
      }
    }
  }
  let text = content;
  for (const [end, suffix] of suffixes.sort(([a], [b]) => b - a)) {
    text = text.slice(0, end) + suffix + text.slice(end);
  }
  return {
    cells,
    headers,
    metrics: metrics.filter((m) => counts.get(m) !== 1),
    text,
  };
}

// Some gateways serialize a direct answer as a fenced, tab-separated record.
function answerContent(content: string) {
  if (!content.startsWith("```answer_from_context") || !content.trimEnd().endsWith("```"))
    return content;
  const nodes = parser.parse(content).children;
  const block = nodes[0];
  if (nodes.length !== 1 || block?.type !== "code" || block.lang !== "answer_from_context" || block.meta)
    return content;
  const fields = block.value.split("\n");
  if (fields.length !== 2 || !fields.some(field =>
    /^source\t(knowledge|history|provided|clarify|unavailable)$/.test(field),
  )) return content;
  const text = fields.find(field => field.startsWith("conclusion\t"))?.split("\t");
  return text?.length === 2 && text[1].trim() ? text[1].trim() : content;
}

// Persist readable Markdown, never the underlying excerpts or live references.
export function diagnosisText(answer: DiagnosisAnswer) {
  const { metrics, text } = diagnosisLayout(answer);
  const { note } = answer;
  const list = metrics
    .map((m) => `- ${plain(m.label)}：**${plain(reading(m))}**`)
    .join("\n");
  return [answerContent(text), list, note && `> ${note.replace(/\r?\n/g, "\n> ")}`]
    .filter(Boolean)
    .join("\n\n");
}

// Some providers flatten separate observations into one paragraph.
export function observationList(text: string): RootContent[] | undefined {
  if (text.length < 60 || /[|]/.test(text)) return;
  const sentences = text.split(/(?<=[。！？])\s*|\r?\n+/u).filter(Boolean);
  const labels = sentences.map((sentence) =>
    /^([\p{L}\d][\p{L}\d_./-]{0,95})[：:]\s*(?!\/\/)(.+)$/u.exec(
      sentence.trim(),
    ),
  );
  const start = labels.findIndex(Boolean);
  if (start < 0) return;
  let end = start;
  while (labels[end]) end++;
  if (end - start < 2) return;
  const blocks: RootContent[] = [];
  const paragraph = (lines: string[]) => {
    if (lines.length)
      blocks.push({
        type: "paragraph",
        children: [{ type: "text", value: lines.join(" ") }],
      });
  };
  paragraph(sentences.slice(0, start));
  blocks.push({
    type: "list",
    ordered: false,
    spread: false,
    children: labels.slice(start, end).map((match) => ({
      type: "listItem",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "strong", children: [{ type: "text", value: match![1] }] },
            { type: "text", value: `：${match![2]}` },
          ],
        },
      ],
    })),
  });
  paragraph(sentences.slice(end));
  return blocks;
}

// Recover compact metric paragraphs without rewriting the stored answer or code offsets.
export function metricSummary(text: string): RootContent[] | undefined {
  if (text.length > 600 || /[\r\n|]/.test(text)) return;
  const source =
    /^([^。；，（）()\n]{1,36})[（(]([a-z0-9._-]+:\d{1,5})[）)]\s*/i.exec(text);
  const body = text.slice(source?.[0].length ?? 0);
  const sentences = body.split(/(?<=[。；])/);
  const items: ListItem[] = [];
  for (const line of sentences) {
    const sentence = line.trimStart();
    // Only emphasize a complete measurement, not a port, version or time window.
    const match =
      /^([^，。；（）\d]{1,36}?)(\d+(?:\.\d+)?\s*(?:个|次|条|台|项|核|%|[KMGT]i?B(?:\/s)?|ms|秒))(?=[，。；（\s]|$)/i.exec(
        sentence,
      );
    if (!match) break;
    const [, label, value] = match;
    items.push({
      type: "listItem",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: label },
            { type: "strong", children: [{ type: "text", value }] },
            { type: "text", value: sentence.slice(match[0].length) },
          ],
        },
      ],
    });
  }
  if (items.length < 2) return;
  const blocks: RootContent[] = [];
  if (source) {
    blocks.push({
      type: "paragraph",
      children: [
        {
          type: "strong",
          children: [{ type: "text", value: source[1].trim() }],
        },
        { type: "text", value: " " },
        { type: "inlineCode", value: source[2] },
      ],
    });
  }
  blocks.push({ type: "list", ordered: false, spread: false, children: items });
  const paragraph = (value: string): Paragraph => ({
    type: "paragraph",
    children: [{ type: "text", value }],
  });
  const tail = sentences.slice(items.length);
  const notes: string[] = [];
  while (
    tail.length &&
    /^\s*(?:查询本身|统计范围|范围仅|仅统计|仅覆盖|注[：:])/.test(tail[0])
  )
    notes.push(tail.shift()!);
  if (notes.length)
    blocks.push({
      type: "blockquote",
      children: [paragraph(notes.join("").trim())],
    });
  if (tail.length) blocks.push(paragraph(tail.join("").trim()));
  return blocks;
}

// Only strip code blocks made entirely of resource bars, never shell examples.
function removeResourceBars(content: string) {
  return (
    content
      .replace(/```[^\r\n]*\r?\n([\s\S]*?)```/g, (block, body: string) => {
        const rows = body.trim().split(/\r?\n/);
        return rows.every((line) =>
          /^\s*(?:CPU|内存|RAM|Memory|磁盘|Disk|Swap|inode)[^`]*\[[\u2580-\u259f#= .-]{3,}\]/i.test(
            line,
          ),
        )
          ? ""
          : block;
      })
      .trim() || content
  );
}

// Some models omit the GFM separator or join consecutive table rows.
// Only repair complete, rectangular pipe tables outside fenced code.
function repairTables(content: string) {
  if (!content.includes("|")) return content;
  const lines = content.split(/\r?\n/);
  const output: string[] = [];
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (marker && !fence) fence = marker;
    else if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
    if (fence || !/^\|.+\|\s*$/.test(line)) {
      output.push(line);
      continue;
    }
    const group = [line];
    while (/^\|.+\|\s*$/.test(lines[i + 1] ?? "")) group.push(lines[++i]);
    const rows = group.flatMap((row) =>
      row.trimEnd().split(/(?<=\|)[ \t]+(?=\|)/),
    );
    const cells = rows.map((row) =>
      row
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim()),
    );
    const width = cells[0].length;
    if (
      rows.length < 2 ||
      width < 2 ||
      width > 12 ||
      group.some((row) => /`|\\\|/.test(row)) ||
      cells.some((row) => row.length !== width || row.some((cell) => !cell))
    ) {
      output.push(...group);
      continue;
    }
    output.push(rows[0]);
    if (!cells[1].every((cell) => /^:?-+:?$/.test(cell))) {
      output.push(`|${" --- |".repeat(width)}`);
    }
    output.push(...rows.slice(1));
  }
  return output.join("\n");
}

// Some gateways flatten a resource list into a single sentence, even in saved replies.
export function formatAiReply({
  action,
  role,
  content,
}: AiHistoryMessage): string {
  if (action !== "diagnose" || role !== "assistant") return content;
  return repairTables(removeResourceBars(answerContent(content))).replace(
    /^(### 结论[ \t]*\r?\n(?:\r?\n)?)([^\r\n]+)(?=\r?\n|$)/,
    (original, heading: string, paragraph: string) => {
      if (/[*`|#<>[\]]/.test(paragraph)) return original;
      const sentences = paragraph.split(/(?<=。)\s*/);
      if (sentences.length > 2 || (sentences[1] && /\d/.test(sentences[1])))
        return original;
      const rows = sentences[0]
        .replace(/。$/, "")
        .split(/[，,；;、]\s*(?=CPU|内存|Swap|系统负载|磁盘)/i);
      if (rows.length < 2) return original;
      const list = [];
      for (const row of rows) {
        const match = row.match(
          /^(CPU|内存|Swap|系统负载|磁盘)\s*[:：]?\s*(.+)$/i,
        );
        if (!match || !/\d|未配置|未启用|已关闭/.test(match[2]))
          return original;
        list.push(`- **${match[1]}**：${match[2]}`);
      }
      return (
        heading + [sentences[1], list.join("\n")].filter(Boolean).join("\n\n")
      );
    },
  );
}
