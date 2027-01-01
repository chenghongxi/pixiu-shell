import type { AiAttachment } from "./ai-attachments";
import type { LogSource, LogSummary } from "./log-analysis";
import type { ToolCheck } from "./metric-comparison";
import { redactContext } from "./credentials";
import { isAutomaticReadOnly } from "./diagnosis";
export { redactContext, unsafeTemplate } from "./credentials";

export type AiAction = "custom" | "chat" | "diagnose" | "explain";
export type ContextScope = "selection" | "recent" | "none";
export const commandIntent = {
  解释命令: "explain",
  按目标生成: "generate",
  转为模板: "template",
} as const;
export type CommandTask = {
  intent: keyof typeof commandIntent;
  text: string;
  terminalId?: string;
};
export type AssistantTask = CommandTask | { logs: LogSource };
export const commandIntents = Object.keys(
  commandIntent,
) as CommandTask["intent"][];
export interface TerminalContext {
  terminalId: string;
  recentOutput: string;
  selectedText: string;
  currentCommand: string;
  cwd: string;
}
export function scopeTerminalContext(
  context: TerminalContext,
  scope: ContextScope,
): TerminalContext {
  if (scope === "selection" && !context.selectedText.trim())
    throw new Error("请先在终端选中要发送的内容，或切换上下文范围");
  return {
    terminalId: context.terminalId,
    recentOutput: scope === "recent" ? redactContext(context.recentOutput) : "",
    selectedText:
      scope === "selection" ? redactContext(context.selectedText) : "",
    currentCommand: "",
    cwd: "",
  };
}

export interface AiSnapshot extends TerminalContext {
  repeatCheck?: ToolCheck;
  commandIntent?: (typeof commandIntent)[CommandTask["intent"]];
  attachments?: AiAttachment[];
  logSummary?: LogSummary;
  mcpOnly?: boolean;
  comparison?: boolean;
  environmentId?: string;
  action: AiAction;
  scope: ContextScope;
  gatewayId: string;
  gatewayUrl: string;
  model: string;
  prompt: string;
  hostName: string;
  hostIp: string;
  history: string;
  evidence: string;
  include: {
    host: boolean;
    cwd: boolean;
    currentCommand: boolean;
    history: boolean;
    evidence: boolean;
    attachments?: boolean;
  };
}

export function approvedSnapshot(draft: AiSnapshot): AiSnapshot {
  if (
    draft.scope === "selection" &&
    (draft.action !== "custom" ||
      draft.attachments?.length ||
      draft.logSummary ||
      draft.environmentId ||
      draft.mcpOnly)
  )
    throw new Error("仅选区只能使用 Ask，不能附加文件");
  const recent = draft.action !== "chat" && draft.scope === "recent";
  const include = {
    host: recent && draft.include.host,
    cwd: recent && draft.include.cwd,
    currentCommand: recent && draft.include.currentCommand,
    history:
      draft.action !== "explain" &&
      draft.scope !== "selection" &&
      draft.include.history,
    evidence: draft.action === "explain" && draft.include.evidence,
    attachments: draft.action !== "explain" && !!draft.include.attachments,
  };
  return {
    ...draft,
    ...scopeTerminalContext(draft, draft.scope),
    logSummary: include.attachments ? draft.logSummary : undefined,
    attachments: include.attachments
      ? draft.attachments?.map((file) =>
          "text" in file ? { text: redactContext(file.text) } : file,
        )
      : undefined,
    include,
    prompt: redactContext(draft.prompt),
    hostName: include.host ? redactContext(draft.hostName) : "",
    hostIp: include.host ? redactContext(draft.hostIp) : "",
    cwd: include.cwd ? redactContext(draft.cwd) : "",
    currentCommand: include.currentCommand
      ? redactContext(draft.currentCommand)
      : "",
    history: include.history ? redactContext(draft.history) : "",
    evidence: include.evidence ? redactContext(draft.evidence) : "",
  };
}
export function recentDialogue(
  messages: {
    role: "user" | "assistant";
    content: string;
    action?: AiAction;
  }[],
  action: AiAction,
  summary = "",
): string {
  if (action === "explain") return "";
  const recent = messages
    .filter((message) => message.action === action && message.content.trim())
    .slice(-6)
    .map((message) => {
      const speaker = message.role === "user" ? "用户" : "助手";
      return `${speaker}：${redactContext(message.content.trim()).slice(0, 800)}`;
    })
    .join("\n\n");
  const prefix = summary && recent ? `${summary}\n\n` : summary;
  return prefix + recent.slice(Math.max(0, prefix.length + recent.length - 4000));
}

export interface TerminalHandle {
  revealBlock: (marker: number) => void;
  sessionId: () => string | null;
  prepareLibraryInput: (text: string, execute: boolean) => () => Promise<void>;
  focus: () => void;
  context: (scope: ContextScope) => TerminalContext;
  execute: (command: string) => Promise<void>;
  send: (text: string) => Promise<void>;
}
export function hasControlCharacters(value: string): boolean {
  return Array.from(value).some(
    (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
  );
}
// Markdown also renders unterminated fences. Only offer actions for a whole block.
export function commandBlock(raw: string) {
  const match =
    /^```(bash|sh|shell|zsh|powershell|pwsh)[ \t]*\n([\s\S]+)\n```[ \t]*$/i.exec(
      raw.replace(/\r\n/g, "\n"),
    );
  if (!match) return null;
  const [, shell, text] = match;
  if (
    !text.trim() ||
    /^(?:[ \t]*[$>]\s|PS .*?>|[ \t]*```)/m.test(text) ||
    hasControlCharacters(text.replace(/[\n\t]/g, "")) ||
    /[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/.test(text) ||
    !text
      .split("\n")
      .some((line) => line.trim() && !line.trimStart().startsWith("#"))
  )
    return null;
  return splitCommandList(shell, text);
}

// Only separate simple pipelines after a known read-only query. Keep scripts intact.
function splitCommandList(shell: string, text: string): string[] {
  if (
    !/^(bash|sh|shell|zsh)$/i.test(shell) ||
    !text.includes(";") ||
    text.length > 2000 ||
    /[^a-zA-Z0-9_.,:/@%=+ \t|;-]/.test(text)
  )
    return [text];
  const commands = text.split(";").map((part) => part.trim());
  if (
    commands.length > 10 ||
    commands.some(
      (part, index) =>
        !part
          .split("|")
          .every((stage) => /^[a-zA-Z][\w.-]*(?:\s|$)/.test(stage.trim())) ||
        (index < commands.length - 1 && !isAutomaticReadOnly(part)),
    )
  )
    return [text];
  return commands;
}
