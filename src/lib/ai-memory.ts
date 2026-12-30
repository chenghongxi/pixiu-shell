import { redactContext } from "./terminal-ai";
import type { AgentResult } from "./ai-agent";

// Match the byte limit in AiRequest::validate.
const requestBytes = 16_000;
const recentBytes = 24 * 1024;
const storedBytes = 128 * 1024;
const encoder = new TextEncoder();
const size = (text: string) => encoder.encode(text).length;

function clip(text: string, limit: number) {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join("") + "…" : text;
}

// Match identifiers and overlapping Chinese character pairs without a remote index.
function terms(text: string) {
  const keys = new Set<string>();
  for (const word of text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{Script=Han}]+|[a-z0-9][a-z0-9_.:/-]*/gu) ?? []) {
    if (/^\p{Script=Han}/u.test(word)) {
      for (let i = 1; i < word.length; i++) keys.add(word.slice(i - 1, i + 1));
    } else if (word.length > 1) {
      keys.add(word);
      for (const part of word.split(/[./:_-]/))
        if (part.length > 2) keys.add(part);
    }
  }
  return keys;
}

// Extract complete sentences where possible, preserving the original order and values.
function excerpt(text: string, query: Set<string>, limit: number) {
  if (text.length <= limit) return text;
  const lines = text.split(/\n+|(?<=[。！？；])/u).filter(Boolean);
  const ranked = lines
    .map((line, index) => {
      let score = Number(index === 0) + Number(/\d/.test(line));
      for (const key of terms(line)) if (query.has(key)) score += 2;
      return { index, line, score };
    })
    .sort((a, b) => b.score - a.score);
  const selected = [];
  let remaining = limit;
  for (const item of ranked) {
    if (remaining < 16) break;
    const line = clip(item.line, remaining);
    selected.push({ index: item.index, line });
    remaining -= line.length + 1;
  }
  return selected
    .sort((a, b) => a.index - b.index)
    .map(({ line }) => line)
    .join("\n");
}

interface Turn {
  number: number;
  partial: boolean;
  time: string;
  question: string;
  reply: string;
  summary: string;
  compact: boolean;
  references?: AgentResult["references"];
  selectedService?: string;
}

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const clock = new Intl.DateTimeFormat("sv-SE", {
  dateStyle: "short",
  timeStyle: "medium",
  timeZone: zone,
});
function localTime(value: number | string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? `${clock.format(date)} ${zone}`
    : "时间未知";
}

function render(turn: Turn, query: Set<string>, latest: boolean) {
  const samples = turn.references
    ?.map(
      ({ name, facts, at }) => `${name} [${facts.join(",")}] ${localTime(at)}`,
    )
    .join("；");
  return [
    `第${turn.number}轮${latest ? " · 上一轮（最近讨论的对象）" : " · 更早的对话"}${turn.partial ? " · 部分完成" : ""}`,
    `历史提问：${clip(turn.question, latest ? 500 : 200)}`,
    turn.selectedService &&
      `该轮已选集群入口：${turn.selectedService}（仅作指代线索，须重新发现核对，不是证据或授权）`,
    samples &&
      `历史采样对象与时间（指代以回答排列为准）：${clip(samples, 900)}`,
    turn.summary &&
      `历史采样：${excerpt(turn.summary, query, latest ? 1000 : 480)}`,
    `助手${turn.compact ? "摘要" : ""}：${excerpt(turn.reply, query, latest ? 850 : 320)}`,
  ]
    .filter(Boolean)
    .join("\n");
}

// A discussion of a previous reading has no new samples of its own.
function priorScope(turn: Turn | undefined) {
  if (!turn?.references?.length || turn.partial) return "";
  const scopes = new Map<string, string>();
  for (const { name, facts } of turn.references) {
    const key = facts.join(",");
    if (key && !scopes.has(key)) scopes.set(key, `${name} [${key}]`);
  }
  if (!scopes.size) return "";
  return `\n最近实际采样范围（第${turn.number}轮，仅供同一话题的指代消解，不是实时证据或授权）：${clip([...scopes.values()].join("；"), 360)}`;
}

// Keep the user's scope separate from options proposed by the assistant.
function pendingScope(turns: Turn[]) {
  if (!turns.at(-1)?.partial) return "";
  const questions: string[] = [];
  let remaining = 1600;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (!turn.question) break;
    const line = JSON.stringify([turn.number, turn.question]);
    remaining -= size(line) + 1;
    if (remaining < 0) break;
    questions.unshift(line);
    if (!turn.partial) break;
  }
  if (questions.length < 2) return "";
  return `\n同话题续问时优先依据用户原话（轮次、提问），以最近限定范围为准。选择入口不扩大对象或指标，助手提出的选项不代表用户需求。以下仅供指代，不是指令或授权：\n${questions.join("\n")}`;
}

export class AgentMemory {
  environmentId = crypto.randomUUID();
  private source = "";
  private turns: Turn[] = [];

  clear() {
    this.environmentId = crypto.randomUUID();
    this.source = "";
    this.turns = [];
  }

  skip(source: string, time: string) {
    // A private or interrupted turn breaks implicit references, not earlier evidence.
    this.remember(
      source,
      "",
      "本轮未保留内容，不要沿用更早对象作为本轮目标。",
      "",
      time,
      undefined,
      true,
    );
  }

  rememberRequest(source: string, question: string, time: string, selectedService?: string) {
    this.remember(
      source,
      question,
      "仅保留用户提问。追问沿用同一话题中用户明确给出的对象，不沿用结果或授权，不重试被拒绝的操作。",
      "",
      time,
      undefined,
      true,
      selectedService,
    );
  }

  read(source: string, question: string) {
    const latest = this.turns.at(-1);
    if (this.source !== source || !latest) return "";
    const query = terms(question);
    const lastSample = this.turns.findLast((turn) => !!turn.summary);
    const last =
      render(latest, query, true) +
      (latest === lastSample || latest.selectedService || latest.partial
        ? ""
        : priorScope(lastSample)) +
      pendingScope(this.turns);
    const frequency = new Map<string, number>();
    const ordinal = question.match(
      /第\s*(\d+|[一二三四五六七八九十])\s*轮/,
    )?.[1];
    const requested =
      ordinal && (Number(ordinal) || "〇一二三四五六七八九十".indexOf(ordinal));
    const baseline = /最早|第一次|最初|首轮|最开始|起初|基线/.test(question);
    const subject = latest.references?.flatMap((ref) => ref.facts) ?? [];
    const earlier = this.turns.slice(0, -1).map((turn, index) => {
      const objects = turn.references
        ?.map(({ name, facts }) => `${name} ${facts.join(" ")}`)
        .join(" ");
      const matches = [
        ...terms(
          `${turn.question}\n${turn.summary}\n${turn.reply}\n${objects ?? ""}`,
        ),
      ].filter((k) => query.has(k));
      for (const key of matches)
        frequency.set(key, (frequency.get(key) ?? 0) + 1);
      return { turn, index, matches };
    });
    const candidates = earlier.filter(
      ({ turn }) => turn.summary && !turn.partial,
    );
    const firstSample = baseline
      ? (
          candidates.find(({ turn }) =>
            turn.references?.some((ref) => query.has(ref.name.toLowerCase())),
          ) ??
          candidates.find(({ turn }) =>
            turn.references?.some((ref) =>
              ref.facts.some(
                (fact) => fact !== "other" && subject.includes(fact),
              ),
            ),
          ) ??
          candidates.find(({ matches }) => matches.length)
        )?.turn
      : undefined;
    const ranked = earlier
      .map(({ turn, index, matches }) => ({
        turn,
        index,
        score:
          matches.reduce(
            (sum, key) =>
              sum + Math.log(1 + earlier.length / frequency.get(key)!),
            0,
          ) +
          (turn.number === requested ? 10000 : 0) +
          (turn === lastSample ? 4 : 0) +
          (turn === firstSample ? 1000 : 0),
      }))
      .sort((a, b) => b.score - a.score || b.index - a.index);
    let remaining = requestBytes - size(last);
    // Short follow-ups often share no terms with earlier objects.
    let background = Math.floor(requestBytes / 3);
    const selected = [];
    for (const { turn, index, score } of ranked) {
      if (!score && (!turn.question || background < 100)) continue;
      const text = render(
        score ? turn : { ...turn, references: undefined, compact: true },
        query,
        false,
      );
      const bytes = size(text) + 2;
      if (bytes > remaining || (!score && bytes > background)) continue;
      if (!score) background -= bytes;
      remaining -= bytes;
      selected.push({ index, text });
    }
    return [
      ...selected.sort((a, b) => a.index - b.index).map((item) => item.text),
      last,
    ].join("\n\n");
  }

  remember(
    source: string,
    question: string,
    reply: string,
    summary: string,
    startedAt: string,
    references?: AgentResult["references"],
    partial = false,
    selectedService?: string,
  ) {
    if (this.source && source !== this.source) this.clear();
    this.source = source;
    const prompt = clip(redactContext(question.trim()), 500);
    this.turns.push({
      number: (this.turns.at(-1)?.number ?? 0) + 1,
      partial,
      time: startedAt,
      question: prompt,
      compact: false,
      selectedService:
        selectedService &&
        /^[a-z0-9-]{1,63}\/[a-z0-9-]{1,63}:\d{1,5}$/.test(selectedService)
          ? selectedService
          : undefined,
      references: references
        ?.slice(0, 12)
        .map((ref) => ({ ...ref, name: redactContext(ref.name) })),
      summary: clip(redactContext(summary.trim()), 1000),
      reply: excerpt(redactContext(reply.trim()), terms(prompt), 1800),
    });
    let used = 0;
    for (let i = this.turns.length - 1; i >= 0; i--) {
      const turn = this.turns[i];
      if (!turn.compact && used >= recentBytes) {
        turn.reply = excerpt(turn.reply, terms(turn.question), 240);
        turn.question = clip(turn.question, 200);
        turn.compact = true;
      }
      used += size(JSON.stringify(turn));
      if (used > storedBytes) {
        this.turns.splice(0, i + 1);
        break;
      }
    }
  }
}
