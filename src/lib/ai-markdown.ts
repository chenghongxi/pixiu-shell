import type { AiHistoryMessage } from "./ai-history";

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
  return repairTables(removeResourceBars(content)).replace(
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
