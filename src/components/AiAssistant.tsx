import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Channel } from "@tauri-apps/api/core";
import {
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Database,
  FileText,
  Maximize2,
  Minimize2,
  Square,
  TerminalSquare,
  X,
  LoaderCircle,
  Pencil,
  CircleAlert,
  Paperclip,
  TextSelect,
  MessageSquarePlus,
  History,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AiImagePreview } from "./AiImagePreview";
import { DropdownMenu as Menu } from "radix-ui";
import {
  acceptedFiles,
  readAttachment,
  validateFiles,
  type AiAttachment,
} from "@/lib/ai-attachments";
import { databaseEngineLabel, type DatabaseConnection, type MysqlResult } from "@/lib/databases";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CopyButton } from "@/components/ui/copy-button";
import { AiContextReview } from "./AiContextReview";
import { AiHistoryView } from "./AiHistoryManager";
import { LogAttachment, LogOutput } from "./LogAttachment";
import { CheckResults } from "./CheckResults";
import {
  combineLogSummaries,
  logHeading,
  logMarkdown,
  prepareLogs,
  type LogDraft,
} from "@/lib/log-analysis";
import { AssistantIcon } from "./MonitorIcon";
import {
  AiCommandApproval,
  AiToolCalls,
  type EvidenceTarget,
  type CommandApproval,
} from "./AiToolCalls";
import { Choice } from "@/components/Choice";
import LogPrompt from "./LogPrompt";
import {
  Message,
  MessageContent,
  MessageHeader,
  MessageFooter,
} from "@/components/ui/message";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
  useMessageScroller,
} from "@/components/ui/message-scroller";
import {
  runAgent,
  runComparison,
  sendChat,
  type ComparisonTarget,
  type AgentResult,
  type ChatEvent,
  type TraceEvent,
} from "@/lib/ai-agent";
import { selectChart } from "@/lib/ai-service-samples";
import { checkReport, type CheckRequest, type CheckSample } from "@/lib/metric-comparison";
import { AiMarkdown } from "./AiMarkdown";
import { AiTrends } from "./AiSampleTables";
import {
  command,
  errorMessage,
  type Host,
  type Preferences,
  type Target,
} from "@/lib/api";
import {
  scheduleAiHistory,
  type AiConversation,
  type AiHistoryMessage,
} from "@/lib/ai-history";
import { AgentMemory } from "@/lib/ai-memory";
import {
  redactContext,
  commandIntent,
  type AssistantTask,
  type CommandTask,
  recentDialogue,
  approvedSnapshot,
  type AiAction,
  type AiSnapshot,
  type TerminalContext,
  type TerminalHandle,
} from "@/lib/terminal-ai";

type ChatMessage = AiHistoryMessage;
type SentLog = { drafts: LogDraft[]; heading: string; question: string; source: string };
type PromptLog = LogDraft & { node?: HTMLElement };

function promptLog(draft: LogDraft): PromptLog {
  if (!draft.terminalId) return draft;
  const node = document.createElement("span");
  node.className = "mr-1 inline-flex max-w-full align-top select-none";
  return { ...draft, node };
}

function questionContent(question: string, heading: string) {
  return heading ? `${question}\n\n${heading}` : question;
}

type Attachment = { scope: "selection" | "recent" } & (
  TerminalContext | { error: string }
);
const welcome = {
  host: {
    description: "这台主机运行得怎么样？",
    questions: [
      "CPU 和内存够用吗？",
      "当前负载高吗？哪些进程占用最多？",
      "磁盘空间或 inode 快用完了吗？",
      "当前有哪些服务处于失败状态？",
      "当前有哪些端口在监听？",
    ],
  },
  database: {
    description: "从一条 SQL 开始，看看查询为什么慢，索引是否合适。",
    questions: [
      "如何用 EXPLAIN 分析慢查询？",
      "帮我写一条查看当前锁等待的 SQL",
      "联合索引的字段顺序怎么选？",
      "怎么排查数据库连接数过高？",
    ],
  },
  chat: {
    description: "今天想解决什么问题？从 Shell 命令、日志或 SSH 连接聊起。",
    questions: [
      "怎么查看 Linux 主机的 CPU 和内存占用？",
      "帮我写一条查找大文件的命令",
      "如何从日志中筛选最近的报错？",
      "SSH 连接超时应该怎么排查？",
    ],
  },
};
function ReplyProgress({ status }: { status: string }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const timer = window.setInterval(
      () => setSeconds(Math.floor((performance.now() - start) / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, []);
  return (
    <div
      className="flex items-start gap-1.5 text-xs text-muted-foreground"
      role="status"
    >
      <LoaderCircle className="size-3.5 shrink-0 animate-spin" />
      <span className="min-w-0 wrap-anywhere">{status}</span>
      {seconds >= 3 && (
        <span aria-hidden="true" className="shrink-0 tabular-nums">
          {seconds} 秒
        </span>
      )}
    </div>
  );
}
function FollowNewQuestion({
  questionId,
  error,
}: {
  questionId?: string;
  error: string;
}) {
  const { scrollToEnd } = useMessageScroller();
  useEffect(() => {
    if (questionId) scrollToEnd({ behavior: "auto" });
  }, [questionId, scrollToEnd]);
  useEffect(() => {
    if (error) scrollToEnd({ behavior: "auto" });
  }, [error, scrollToEnd]);
  return null;
}
export function AiAssistant({
  commandTask,
  onTaskHandled,
  onSaveCommand,
  onFillCommand,
  host,
  target,
  visible,
  getTerminal,
  comparisonTargets,
  onClose,
  onContinue,
  database,
  schema,
  preferences,
  onSelectModel,
  resume,
  onResumeHandled,
  historyScope,
  scope = "host",
}: {
  commandTask?: AssistantTask;
  onTaskHandled?: () => void;
  onSaveCommand?: (text: string) => void;
  onFillCommand?: (text: string, session: string) => void;
  host?: Host;
  target?: Target;
  visible: boolean;
  getTerminal: () => TerminalHandle | undefined;
  comparisonTargets?: () => ComparisonTarget[];
  onClose: () => void;
  onContinue: (item: AiConversation) => boolean;
  database?: DatabaseConnection;
  schema?: string;
  preferences: Preferences;
  onSelectModel: (gatewayId: string, model: string) => Promise<void>;
  resume?: AiConversation | null;
  onResumeHandled: (item: AiConversation) => void;
  historyScope: string;
  scope?: "host" | "database";
}) {
  const assistantTitle = scope === "database" ? "数据库 AI" : "主机 AI";
  const [preferAgent, setPreferAgent] = useState(true);
  const localShell = target?.mode === "shell";
  const hostAgent = !!host && !!target && !localShell && preferences.aiAgentEnabled;
  const mcpAgent =
    !host &&
    scope !== "database" &&
    preferences.aiAgentEnabled &&
    preferences.aiMcpServers.some(
      (server) => !server.hostId && server.enabled && server.tools.length,
    );
  const databaseName = database?.name;
  const mysqlAgent = !!database && preferences.aiMysqlExplain;
  const source = host
    ? `${localShell ? "本机终端" : "SSH"} · ${host.name}`
    : database
      ? `${databaseEngineLabel(database.engine)} · ${database.name}${database.database ? ` / ${database.database}` : ""}`
      : "独立问答";
  const agentAction = mysqlAgent
    ? "explain"
    : hostAgent || mcpAgent
      ? "diagnose"
      : null;
  const [task, setTask] = useState<CommandTask>();
  const [logs, setLogs] = useState<PromptLog[]>([]);
  const hasLogs = logs.length > 0;
  const sessionLogs = logs.some((log) => log.row);
  const summary = useMemo(() => {
    const parts = logs.flatMap(({ preview }) => preview ? [preview.summary] : []);
    return parts.length && parts.length === logs.length ? combineLogSummaries(parts) : undefined;
  }, [logs]);
  const pendingLogs = hasLogs && !summary;
  const [sentLogs, setSentLogs] = useState<Record<string, SentLog>>({});
  const logThread = useRef<{ id: string; source: string } | null>(null);
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const invalidAttachment = attachment && "error" in attachment;
  const allowFiles = !task && attachment?.scope !== "selection";
  const askOnly = sessionLogs || !allowFiles;
  const agentSelected = !askOnly && preferAgent && !!agentAction;
  const mode: AiAction = agentSelected ? agentAction : host ? "custom" : "chat";
  const [maximized, setMaximized] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<{ file: File; content: AiAttachment; node: HTMLElement }[]>(
    [],
  );
  const [previewNode, setPreviewNode] = useState<HTMLElement | null>(null);
  const imagePreview = files.find(({ node }) => node === previewNode);
  if (previewNode && (!visible || !imagePreview)) setPreviewNode(null);
  const [reading, setReading] = useState(false);
  const fileBatch = useRef(0);
  const [showHistory, setShowHistory] = useState(false);
  if (!visible && showHistory) setShowHistory(false);
  const [fromHistory, setFromHistory] = useState(false);
  const [reviewResumedChat, setReviewResumedChat] = useState(false);
  const [memory] = useState(() => new AgentMemory());
  const [initialChatId] = useState(() => crypto.randomUUID());
  const chatId = useRef<string>(initialChatId);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [commandSources, setCommandSources] = useState<Record<string, string>>(
    {},
  );
  // Never include reviewed terminal output in persisted history or follow-up prompts.
  const [approvedResults, setApprovedResults] = useState<
    Record<string, AgentResult>
  >({});
  const savedMessages = useRef("[]");
  const applyingResume = useRef(false);
  const [prompt, setPrompt] = useState("");
  const hasNextDraft = useRef(false);
  const promptInput = useRef<{ focus(): void } | null>(null);
  const [composerHeight, setComposerHeight] = useState(80);
  const panelRef = useRef<HTMLElement>(null);
  const composerDrag = useRef<{ y: number; height: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);
  const [modelList, setModelList] = useState<{
    key: string;
    items: string[];
  }>();
  const [status, setStatus] = useState("");
  const [evidenceTarget, setEvidenceTarget] = useState<EvidenceTarget>();
  const [error, setError] = useState("");
  const [review, setReview] = useState<{
    initial: AiSnapshot;
    finish: (result: AiSnapshot | null) => void;
  } | null>(null);
  const cancelReview = useRef<(() => void) | null>(null);
  const [approval, setApproval] = useState<CommandApproval | null>(null);
  const diagnosis = useRef<AbortController | null>(null);
  const [peers, setPeers] = useState<ComparisonTarget[]>([]);
  const [comparison, setComparison] = useState<ComparisonTarget[]>([]);
  const [steering, setSteering] = useState(false);
  const [running, setRunning] = useState<{
    requestId: string;
    terminalId: string;
    append: (text: string) => void;
  } | null>(null);
  const activeRequest = useRef<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    if (!resume) return;
    onResumeHandled(resume);
    if (
      busy ||
      activeRequest.current ||
      diagnosis.current ||
      cancelReview.current
    ) {
      toast.error("当前 AI 任务正在运行，请先停止后再切换会话");
      return;
    }
    memory.clear();
    setSentLogs({});
    logThread.current = null;
    chatId.current = resume.id;
    savedMessages.current = JSON.stringify(resume.messages);
    applyingResume.current = true;
    setMessages(resume.messages);
    setCommandSources({});
    setApprovedResults({});
    setEvidenceTarget(undefined);
    setPreferAgent(
      !!agentAction && resume.messages.at(-1)?.action === agentAction,
    );
    resetAttachments();
    setShowHistory(false);
    setFromHistory(true);
    setReviewResumedChat(true);
    setPrompt("");
    setError("");
    setStatus("");
  }, [resume, busy, agentAction, memory, onResumeHandled]);
  useEffect(() => {
    if (applyingResume.current) {
      applyingResume.current = false;
      return;
    }
    if (busy || !messages.length) return;
    const serialized = JSON.stringify(messages);
    if (serialized === savedMessages.current) return;
    savedMessages.current = serialized;
    const conversationId = chatId.current;
    const title =
      messages
        .find((message) => message.role === "user")
        ?.content.trim()
        .slice(0, 120) || "AI 对话";
    scheduleAiHistory(
      {
        id: conversationId,
        target: target
          ? { ...target, historyScope, hostAddress: host?.address }
          : database
            ? { mode: "mysql", id: database.id, historyScope }
            : null,
        hostName: host?.name ?? databaseName ?? "",
        title,
        messages,
        updatedAt: 0,
      },
      (error) => {
        if (chatId.current === conversationId) savedMessages.current = "";
        toast.error(`保存 AI 会话失败：${errorMessage(error)}`);
      },
    );
  }, [messages, host, target, historyScope, busy, database, databaseName]);
  const resetConversation = useCallback(() => {
    memory.clear();
    chatId.current = crypto.randomUUID();
    savedMessages.current = "[]";
    setFromHistory(false);
    setMessages([]);
    setSentLogs({});
    logThread.current = null;
    setCommandSources({});
    setApprovedResults({});
    setEvidenceTarget(undefined);
    resetAttachments();
    setPreferAgent(true);
    setPrompt("");
    setError("");
    setStatus("");
  }, [memory]);
  const openCommandTask = useEffectEvent((incoming: AssistantTask) => {
    onTaskHandled?.();
    if (!visible || busy || activeRequest.current || cancelReview.current) {
      toast.error("请先结束当前任务，再打开命令助手");
      return;
    }
    let source: LogDraft | CommandTask;
    try {
      source = "logs" in incoming ? prepareLogs(incoming.logs) : incoming;
    } catch (error) {
      toast.error(errorMessage(error));
      return;
    }
    const { terminalId } = source;
    if (terminalId && getTerminal()?.sessionId() !== terminalId) {
      toast.error("来源会话已变化，请重新选择");
      return;
    }
    setShowHistory(false);
    setError("");
    if (!("intent" in source)) {
      if (logs.some(log => log.terminalId !== terminalId || log.row?.session !== source.row?.session)) {
        toast.error("已有其他会话的日志，请先移除后再添加");
        return;
      }
      if (logs.length >= 3) {
        toast.error("最多添加 3 段日志");
        return;
      }
      const added = promptLog(source);
      setLogs(current => [...current, added]);
      resetContext();
    } else {
      resetAttachments();
      const { text } = source;
      setTask(source);
      setPreferAgent(false);
      if (terminalId && text) {
        setAttachment({
          scope: "selection",
          terminalId,
          selectedText: text,
          recentOutput: "",
          currentCommand: "",
          cwd: "",
        });
      }
    }
    focusPrompt();
  });
  useEffect(() => {
    if (!commandTask) return;
    const frame = requestAnimationFrame(() => openCommandTask(commandTask));
    return () => cancelAnimationFrame(frame);
  }, [commandTask]);
  useEffect(() => {
    const onDeleted = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== chatId.current) return;
      cancelReview.current?.();
      diagnosis.current?.abort();
      diagnosis.current = null;
      const requestId = activeRequest.current;
      activeRequest.current = null;
      if (requestId) void command("ai_cancel", { requestId }).catch(() => {});
      setBusy(false);
      resetConversation();
    };
    window.addEventListener("ai-history-deleted", onDeleted);
    return () => window.removeEventListener("ai-history-deleted", onDeleted);
  }, [resetConversation]);
  function resetContext() {
    setComparison([]);
    setTask(undefined);
    setAttachment(null);
    setReviewResumedChat(false);
  }
  function resetAttachments() {
    resetContext();
    setLogs([]);
    fileBatch.current++;
    setReading(false);
    setFiles([]);
  }
  async function addFiles(selected: File[]) {
    if (!selected.length || busy || reading || !allowFiles) return;
    const batch = ++fileBatch.current;
    try {
      validateFiles([...files.map(({ file }) => file), ...selected]);
      setReading(true);
      const added = await Promise.all(
        selected.map(async (file) => {
          const node = document.createElement("span");
          node.className = "mr-1 inline-flex h-5 max-w-[min(9rem,65%)] items-center gap-1 rounded bg-muted px-1 align-top text-xs text-muted-foreground select-none";
          return { file, content: await readAttachment(file), node };
        }),
      );
      if (batch !== fileBatch.current) return;
      setFiles((current) => [...current, ...added]);
      setError("");
    } catch (error) {
      if (batch === fileBatch.current) toast.error(errorMessage(error));
    } finally {
      if (batch === fileBatch.current) {
        setReading(false);
        promptInput.current?.focus();
      }
    }
  }
  function attach(scope: Attachment["scope"]) {
    try {
      if (scope === "selection" && files.length)
        throw new Error("仅选区不能同时发送附件，请先移除附件后重新选择");
      const context = getTerminal()?.context(scope);
      if (!context) throw new Error("请先连接终端");
      if (scope === "selection" && !context.selectedText.trim())
        throw new Error("请先在终端选中要添加的内容");
      if (scope === "recent" && !context.recentOutput.trim())
        throw new Error("当前终端暂无输出");
      if (scope === "selection") setPreferAgent(false);
      setAttachment({ ...context, scope });
      setError("");
    } catch (error) {
      const message = errorMessage(error);
      setAttachment({ scope, error: message });
      setError(message);
    }
  }
  function newConversation() {
    if (
      busy ||
      activeRequest.current ||
      diagnosis.current ||
      cancelReview.current
    )
      return;
    resetConversation();
  }
  function resizeComposer(height: number) {
    const limit = Math.max(
      60,
      Math.floor((panelRef.current?.clientHeight ?? 600) * 0.6),
    );
    setComposerHeight(Math.max(60, Math.min(limit, height)));
  }
  const gateway = preferences.aiGateways.find(
    (item) => item.id === preferences.activeAiGatewayId,
  );
  const gatewayId = gateway?.id;
  const gatewayUrl = gateway?.baseUrl;
  useEffect(() => {
    memory.clear();
  }, [
    memory,
    gatewayId,
    gatewayUrl,
    gateway?.model,
    historyScope,
    host?.id,
    hostAgent,
  ]);
  function memorySource(terminalId: string) {
    return JSON.stringify([
      chatId.current,
      terminalId,
      host?.id,
      historyScope,
      gatewayId,
      gatewayUrl,
      gateway?.model,
    ]);
  }
  const modelKey = `${gatewayId}:${gatewayUrl}`;
  const availableModels = modelList?.key === modelKey ? modelList.items : [];
  const loadingModels =
    visible && gatewayId && gatewayUrl && modelList?.key !== modelKey;
  useEffect(() => {
    let cancelled = false;
    if (!visible || !gatewayId || !gatewayUrl) return;
    void command<string[]>("ai_models", {
      baseUrl: gatewayUrl,
      apiKey: "",
      gatewayId,
    })
      .then((models) => {
        if (!cancelled) setModelList({ key: modelKey, items: models });
      })
      .catch((error) => {
        if (!cancelled) {
          setModelList({ key: modelKey, items: [] });
          setError(errorMessage(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [visible, gatewayId, gatewayUrl, modelKey]);
  async function selectModel(model: string) {
    if (!gateway || !model.trim() || model === gateway.model || switchingModel)
      return;
    setSwitchingModel(true);
    try {
      await onSelectModel(gateway.id, model);
    } catch (error) {
      if (mounted.current) setError(errorMessage(error));
    } finally {
      if (mounted.current) setSwitchingModel(false);
    }
  }
  useEffect(() => {
    return () => {
      cancelReview.current?.();
      diagnosis.current?.abort();
    };
  }, [
    gatewayId,
    gatewayUrl,
    gateway?.model,
    host?.id,
    mcpAgent,
    preferences.aiAgentText,
    preferences.aiAgentLimit,
    hostAgent,
    preferences.aiAgentAutoRun,
    preferences.aiAgentCommands,
    preferences.aiAgentAutoCommands,
    preferences.aiAgentReviewCommands,
    preferences.aiAgentCompatibility,
    mysqlAgent,
    database?.id,
    database?.database,
    database?.address,
    database?.port,
    database?.username,
  ]);

  function reviewSnapshot(initial: AiSnapshot): Promise<AiSnapshot | null> {
    return new Promise((resolve) => {
      const finish = (value: AiSnapshot | null) => {
        if (cancelReview.current !== cancel) return;
        cancelReview.current = null;
        if (mounted.current) setReview(null);
        resolve(value);
      };
      const cancel = () => finish(null);
      cancelReview.current = cancel;
      setReview({ initial, finish });
    });
  }

  function checkSource(snapshot: AiSnapshot) {
    const session =
      snapshot.action === "chat" ||
      snapshot.action === "explain" ||
      snapshot.mcpOnly
        ? chatId.current
        : getTerminal()?.sessionId();
    if (session !== snapshot.terminalId)
      throw new Error("来源会话已变化，请重新预览并确认");
  }
  function confirmCommands(
    steps: CommandApproval["steps"],
    signal: AbortSignal,
    reason = "",
  ): Promise<string[]> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (approved: string[]) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", cancel);
        if (mounted.current) setApproval(null);
        resolve(approved);
      };
      const cancel = () => finish([]);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      else setApproval({ steps, reason, finish });
    });
  }
  async function stop() {
    cancelReview.current?.();
    diagnosis.current?.abort();
    const requestId = activeRequest.current;
    if (!requestId) return;
    setStatus("正在停止 AI…");
    try {
      await command("ai_cancel", { requestId });
    } catch (error) {
      if (mounted.current) setError(errorMessage(error));
    }
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      diagnosis.current?.abort();
      const requestId = activeRequest.current;
      if (requestId) void command("ai_cancel", { requestId }).catch(() => {});
    };
  }, []);
  useEffect(() => {
    if (!visible) cancelReview.current?.();
  }, [visible]);
  function returnToChat(selected = false) {
    setFromHistory(selected);
    setShowHistory(false);
    focusPrompt();
  }
  const history = askOnly || hasLogs ? "" : recentDialogue(messages, mode);
  const withHistory =
    !!history && (!host || (reviewResumedChat && !attachment && !files.length));
  const questionText = prompt.trim();
  const reviewInput =
    !!task ||
    (hasLogs && files.length > 0) ||
    files.some(({ content }) => "text" in content) ||
    !!attachment ||
    redactContext(questionText) !== questionText;
  const needsReview = reviewInput || withHistory;
  // 图片可直接发送，但和其他附件一样，不参与跨主机对比或 Agent 记忆。
  const isolatedInput = needsReview || files.length > 0;
  const greeting =
    welcome[hostAgent ? "host" : scope === "database" ? "database" : "chat"];
  async function explainMysql(draft: AiSnapshot): Promise<AiSnapshot | null> {
    if (!mysqlAgent || !database) throw new Error("数据库执行计划不可用");
    const sql = prompt.trim().replace(/;$/, "").trimEnd();
    if (!/^select\s/i.test(sql) || sql.includes(";"))
      throw new Error("请输入一条 SELECT 语句");
    const controller = new AbortController();
    diagnosis.current = controller;
    setBusy(true);
    setStatus("等待确认执行计划");
    try {
      const step = {
        callId: crypto.randomUUID(),
        name: "mysql_explain",
        label: `${databaseEngineLabel(database.engine)} 执行计划`,
        command: `EXPLAIN ${sql}`,
      };
      const selected = await confirmCommands(
        [step],
        controller.signal,
        `确认后，将脱敏的 SQL 和执行计划发送给 ${draft.model}（${draft.gatewayUrl}）。`,
      );
      if (!selected.length || controller.signal.aborted) return null;
      checkSource(draft);
      setStatus("正在读取执行计划…");
      const result = await command<MysqlResult>("mysql_inspect", {
        id: database.id,
        request: { kind: "explain", sql, database: schema ?? "" },
      });
      if (controller.signal.aborted) return null;
      const evidence = [result.columns, ...result.rows]
        .map((row) => row.join("\t"))
        .join("\n");
      return approvedSnapshot({
        ...draft,
        evidence: `${databaseEngineLabel(database.engine)} EXPLAIN${schema ? ` · ${schema}` : ""}\n${redactContext(evidence).slice(0, 10000)}`,
        include: { ...draft.include, evidence: true },
      });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return null;
    } finally {
      if (diagnosis.current === controller) {
        diagnosis.current = null;
        if (mounted.current) setBusy(false);
      }
    }
  }
  async function steer() {
    if (!running || steering || approval || review || !prompt.trim()) return;
    const text = redactContext(prompt.trim());
    const controller = diagnosis.current;
    if (!controller || controller.signal.aborted) return;
    if (running.terminalId !== getTerminal()?.sessionId()) {
      setError("来源会话已变化，不能追加要求");
      return;
    }
    setSteering(true);
    setError("");
    try {
      await command("ai_steer", {
        requestId: running.requestId, terminalId: running.terminalId, text,
      });
      if (controller.signal.aborted || !mounted.current) return;
      running.append(text);
      setPrompt((current) => current === prompt ? "" : current);
    } catch (error) {
      if (!controller.signal.aborted && mounted.current) setError(errorMessage(error));
    } finally {
      if (mounted.current) setSteering(false);
    }
  }
  function updateMessage(id: string, changes: Partial<ChatMessage>) {
    setMessages((current) =>
      current.map((message) =>
        message.id === id ? { ...message, ...changes } : message,
      ),
    );
  }
  async function send(quickQuestion?: string) {
    if (busy && !quickQuestion) return steer();
    const started = performance.now();
    const action = mode;
    if (pendingLogs) return;
    if (
      switchingModel ||
      busy ||
      reading ||
      activeRequest.current ||
      cancelReview.current ||
      !visible
    )
      return;
    if (action === "explain" && files.length) {
      setError("执行计划仅支持 SQL，请先移除附件");
      return;
    }
    if (!quickQuestion && !prompt.trim()) {
      setError("请先输入问题或希望生成的命令目标");
      return;
    }
    if (!gateway?.model.trim() || !gateway.baseUrl) {
      setError("请先在设置 > AI 中选择网关和模型");
      return;
    }
    let snapshot: AiSnapshot;
    try {
      if (comparison.length && (action !== "diagnose" || isolatedInput || !preferences.aiAgentAutoRun)) {
        throw new Error("对比仅支持开启只读自动采集的 Agent，请移除附件和终端上下文");
      }
      if (invalidAttachment) throw new Error(attachment.error);
      const range = attachment?.scope ?? "none";
      const terminalId = host ? getTerminal()?.sessionId() : chatId.current;
      if (!terminalId) throw new Error("请先建立 SSH 连接");
      if (comparison.some(t => t.current() !== t.terminalId))
        throw new Error("对比会话已变化，请重新选择");
      if (
        (attachment && attachment.terminalId !== terminalId) ||
        (task?.terminalId && task.terminalId !== terminalId) ||
        logs.some(log => log.terminalId && log.terminalId !== terminalId)
      ) {
        throw new Error("来源会话已变化，请重新添加终端内容");
      }
      const attachments =
        task && !task.terminalId && task.text
          ? [{ text: task.text }]
          : files.map(({ content }) => content);
      setError("");
      const source = memorySource(terminalId);
      const thread = logThread.current;
      let followUp = "";
      if (
        thread?.source === source &&
        !hasLogs && !askOnly && !attachment && !files.length && !comparison.length &&
        (action !== "diagnose" || hostAgent)
      ) {
        const start = messages.findIndex((m) => m.id === thread.id);
        const original = messages[start]?.action;
        if (original && (action !== "diagnose" || messages.at(-1)?.action !== "diagnose")) {
          const summary = recentDialogue(messages.slice(start, start + 2), original);
          followUp = recentDialogue(messages.slice(start + 2), host ? "custom" : "chat", summary);
        }
      }
      const linkHistory =
        action === "diagnose" && hostAgent && !hasLogs && !followUp && !isolatedInput && !comparison.length;
      const automaticHistory = linkHistory
        ? memory.read(source, quickQuestion ?? questionText)
        : "";
      const draft: AiSnapshot = {
        terminalId,
        mcpOnly: action === "diagnose" && mcpAgent,
        environmentId: linkHistory || (summary && hostAgent && action === "diagnose" && range === "none" && !attachments.length)
          ? memory.environmentId : undefined,
        selectedText: attachment?.selectedText ?? "",
        recentOutput: attachment?.recentOutput ?? "",
        cwd: attachment?.cwd ?? "",
        currentCommand: attachment?.currentCommand ?? "",
        action,
        scope: range,
        gatewayId: gateway.id,
        gatewayUrl: gateway.baseUrl,
        model: gateway.model,
        commandIntent: task ? commandIntent[task.intent] : undefined,
        prompt: redactContext(quickQuestion ?? questionText),
        hostName: range === "recent" ? redactContext(host?.name ?? "") : "",
        hostIp: range === "recent" ? redactContext(host?.address ?? "") : "",
        history: followUp || automaticHistory || history,
        attachments: attachments.length ? attachments : undefined,
        logSummary: summary,
        evidence: "",
        include: {
          host: false,
          cwd: false,
          currentCommand: false,
          history: !!followUp || !!automaticHistory || withHistory,
          evidence: false,
          attachments: !!attachments.length || hasLogs,
        },
      };
      const approved =
        action === "explain"
          ? await explainMysql(draft)
          : reviewInput || (withHistory && !followUp)
            ? await reviewSnapshot(draft)
            : approvedSnapshot(draft);
      if (!approved || !mounted.current) return;
      checkSource(approved);
      if (action === "diagnose" || !followUp || !approved.include.history) logThread.current = null;
      if (sessionLogs) setPreferAgent(false);
      resetAttachments();
      snapshot = approved;
    } catch (error) {
      setError(errorMessage(error));
      return;
    }
    const requestId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    const questionId = crypto.randomUUID();
    if (action !== "diagnose") activeRequest.current = requestId;
    hasNextDraft.current = false;
    setBusy(true);
    setError("");
    setStatus(summary ? "正在分析日志…" : "正在发送…");
    const question = snapshot.prompt;
    const createdAt = new Date().toISOString();
    const heading = summary
      ? (logs.length === 1 && logs[0].origin?.label) || logHeading(summary)
      : "";
    if (hasLogs) {
      const drafts = logs.map(({ node: _node, ...draft }) => draft);
      setSentLogs(current => ({
        ...current,
        [questionId]: { drafts, heading, question, source: memorySource(snapshot.terminalId) },
      }));
    }
    setPrompt("");
    setMessages((current) => [
      ...current,
      {
        id: questionId,
        role: "user",
        action,
        createdAt,
        content: questionContent(question, heading),
      },
      { id: assistantId, role: "assistant", content: "", action },
    ]);
    if (action === "diagnose") {
      await diagnose(snapshot, started, { requestId, questionId, assistantId, createdAt, heading });
      return;
    }
    const channel = new Channel<ChatEvent>();
    let received = false;
    let completed = false;
    let failed = false;
    let length = 0;
    let logReply = "";
    channel.onmessage = (event) => {
      if (!mounted.current || activeRequest.current !== requestId) return;
      if (
        event.eventType === "assistant_delta" ||
        event.eventType === "assistant_message"
      ) {
        const text = event.payload?.content ?? "";
        if (summary) {
          logReply = event.eventType === "assistant_message" ? text : logReply + text;
          return;
        }
        length =
          event.eventType === "assistant_delta"
            ? length + text.length
            : text.length;
        if (!received && text) {
          received = true;
          setStatus("");
        }
        setMessages((current) =>
          current.map((message) =>
            message.id === assistantId
              ? {
                  ...message,
                  content: (event.eventType === "assistant_delta"
                    ? message.content + text
                    : text
                  ).slice(-120000),
                }
              : message,
          ),
        );
      } else if (event.eventType === "status") {
        if (!received) setStatus(event.payload?.message || "正在分析…");
      } else if (event.eventType === "run_finished") {
        completed = event.payload?.status === "completed";
        if (["failed", "cancelled"].includes(event.payload?.status || ""))
          setError(event.payload?.errorMessage || "AI 任务已停止或失败");
        setStatus("");
      } else if (event.eventType === "error") {
        failed = true;
        setError(event.payload?.message || "AI 请求失败");
      }
    };
    try {
      await sendChat({ ...snapshot, requestId }, channel);
      if (mounted.current && activeRequest.current === requestId) {
        if (summary) {
          if (!completed || failed) return;
          const content = logMarkdown(summary, logReply);
          if (!isolatedInput)
            logThread.current = { id: questionId, source: memorySource(snapshot.terminalId) };
          updateMessage(assistantId, { content });
          received = true;
          return;
        }
        if (
          completed &&
          received &&
          !failed &&
          length <= 120000 &&
          (action === "custom" || action === "chat")
        ) {
          setCommandSources((sources) => ({
            ...sources,
            [assistantId]: snapshot.terminalId,
          }));
        }
        if (!received)
          updateMessage(assistantId, {
            content: completed ? "AI 未返回可展示的分析内容。" : "分析已停止。",
          });
      }
    } catch (error) {
      if (mounted.current && activeRequest.current === requestId) {
        if (!received && !hasLogs)
          setMessages((current) =>
            current.filter((message) => message.id !== assistantId),
          );
        setError(errorMessage(error));
      }
    } finally {
      if (activeRequest.current === requestId) {
        activeRequest.current = null;
        if (mounted.current) {
          if (hasLogs && !received && hasNextDraft.current) {
            updateMessage(assistantId, { content: "日志分析未完成。" });
          } else if (hasLogs && !received) {
            setSentLogs(current => {
              const next = { ...current };
              delete next[questionId];
              return next;
            });
            setLogs(logs);
            setFiles(files);
            setAttachment(attachment);
            setPrompt(question);
            setMessages(current => current.filter(m => m.id !== questionId && m.id !== assistantId));
          }
          setBusy(false);
        }
      }
    }
  }
  async function repeatCheck(request: CheckRequest) {
    if (!gateway || busy || !visible || !hostAgent || cancelReview.current || activeRequest.current) return;
    const terminalId = getTerminal()?.sessionId();
    const { source, before, label } = request;
    if (!terminalId || source !== memorySource(terminalId)) return toast.error("来源会话或模型已变化，请重新采集");
    const questionId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const title = `复查：${label}`;
    let content = "";
    if (request.kind === "monitor") {
      const after = request.latest();
      if (!after || after.at <= before.at) {
        toast("暂无新样本，请打开主机监控并等待采样");
        return;
      }
      const report = checkReport(before, after);
      content = "监控复查完成。";
      setApprovedResults(current => ({
        ...current,
        [assistantId]: {
          source, report, evidence: [], meters: [],
          monitor: { label, before: after, latest: request.latest },
        },
      }));
      memory.remember(source, title, content, report.summary, createdAt);
    }
    setError("");
    setMessages((current) => [
      ...current,
      { id: questionId, role: "user", action: "diagnose", createdAt, content: title },
      { id: assistantId, role: "assistant", action: "diagnose", content },
    ]);
    if (request.kind === "monitor") return;
    setBusy(true);
    setStatus("正在复查…");
    const { check } = request;
    await diagnose({
      terminalId, action: "diagnose", scope: "none", prompt: title,
      gatewayId: gateway.id, gatewayUrl: gateway.baseUrl, model: gateway.model,
      repeatCheck: { name: check.name, arguments: check.arguments },
      selectedText: "", recentOutput: "", currentCommand: "", cwd: "",
      hostName: "", hostIp: "", history: "", evidence: "",
      include: { host: false, cwd: false, currentCommand: false, history: false, evidence: false },
    }, performance.now(), { requestId: crypto.randomUUID(), questionId, assistantId, createdAt, heading: "" }, before);
  }
  async function diagnose(
    snapshot: AiSnapshot,
    started: number,
    { requestId, questionId, assistantId, createdAt, heading }: {
      requestId: string;
      questionId: string;
      assistantId: string;
      createdAt: string;
      heading: string;
    },
    before?: CheckSample,
  ) {
    const controller = new AbortController();
    diagnosis.current = controller;
    const conversationId = chatId.current;
    let goal = snapshot.prompt;
    const updateReply = (update: Partial<ChatMessage>) => {
      if (mounted.current && chatId.current === conversationId)
        updateMessage(assistantId, update);
    };
    const trace: TraceEvent[] = [];
    function updateCall(callId: string, apply: (item: TraceEvent) => TraceEvent) {
      const index = trace.findLastIndex(item => item.callId === callId && item.type === "tool_start");
      if (index < 0) return false;
      trace[index] = apply(trace[index]);
      updateReply({ trace: [...trace] });
      return true;
    }
    const source = memorySource(snapshot.terminalId);
    let safeSummary: string | null = "";
    let summaryOnly = false;
    let references: AgentResult["references"];
    let selectedService: string | undefined;
    const canRemember =
      hostAgent &&
      !snapshot.mcpOnly &&
      snapshot.scope === "none" &&
      !isolatedInput;
    try {
      if (!before && comparison.length) {
        memory.clear();
        const content = await runComparison(snapshot, comparison, {
          signal: controller.signal,
          onStatus: setStatus,
          onEvent(event) {
            trace.push(event);
            updateReply({ trace: [...trace] });
          },
        });
        updateReply({ content });
        return;
      }
      if (!before && hostAgent && !snapshot.mcpOnly) {
        setRunning({
          requestId, terminalId: snapshot.terminalId,
          append(text) {
            goal += `\n\n追加：${text}`;
            if (heading) {
              setSentLogs(current => ({
                ...current,
                [questionId]: { ...current[questionId], question: goal },
              }));
            }
            updateMessage(questionId, { content: questionContent(goal, heading) });
          },
        });
      }
      const content = await runAgent(
        snapshot,
        {
          requestId,
          signal: controller.signal,
          checkSource,
          onText: (content, answer, chart) => {
            updateReply({ content });
            if ((!answer && !chart) || !mounted.current || chatId.current !== conversationId) return;
            setApprovedResults((current) => {
              const sample = chart && selectChart(
                Object.values(current).flatMap((result) => result.services ?? []),
                chart,
              );
              const result = current[assistantId];
              if (!sample && !(answer && result)) return current;
              return {
                ...current,
                [assistantId]: {
                  ...(result ?? { evidence: [], meters: [] }),
                  ...(sample && { services: [sample] }),
                  ...(answer && { answer }),
                },
              };
            });
          },
          onStatus: setStatus,
          confirm: confirmCommands,
          onExecution(callId, command) {
            if (!mounted.current || chatId.current !== conversationId) return;
            updateCall(callId, item => ({
              ...item, execution: [...(item.execution ?? []), command],
            }));
          },
          onEvent(event, result) {
            if (!mounted.current || chatId.current !== conversationId) return;
            if (event.type === "tool_result" && event.callId &&
              updateCall(event.callId, item => ({ ...item, endedAt: event.at, error: event.error }))
            ) return;
            trace.push(event);
            updateReply({ trace: [...trace] });
            if (result) {
              if (safeSummary !== null) safeSummary = result.memory ?? null;
              const after = result.evidence[0];
              const report = before && after?.check && after.status === "complete"
                ? checkReport(before, after) : undefined;
              if (report && safeSummary && (report.changed.length || report.unchanged.length)) {
                safeSummary = report.summary;
              }
              summaryOnly ||= !!result.summaryOnly;
              references = result.references;
              selectedService = result.selectedService;
              setApprovedResults((current) => ({
                ...current,
                [assistantId]: { ...result, source, report },
              }));
            }
          },
        },
        started,
      );
      updateReply({ content });
      if (before && (!safeSummary || trace.at(-1)?.type !== "finished")) return;
      if (controller.signal.aborted || conversationId !== chatId.current) return;
      const outcome = trace.at(-1)?.type;
      if (
        canRemember &&
        ((safeSummary === null && outcome === "finished") ||
          (!safeSummary && outcome === "partial"))
      ) {
        memory.rememberRequest(source, goal, createdAt, safeSummary === null ? undefined : selectedService);
      } else if (
        canRemember &&
        safeSummary !== null &&
        (outcome === "finished" || (outcome === "partial" && safeSummary))
      ) {
        if (snapshot.logSummary && !summaryOnly && outcome === "finished") {
          logThread.current = { id: questionId, source };
        }
        memory.remember(
          source,
          goal,
          summaryOnly ? "材料正文未保留，复盘请核对当时的诊断记录和采样摘要。" : content,
          safeSummary,
          createdAt,
          references,
          outcome === "partial",
          selectedService,
        );
      } else if (hostAgent && ["finished", "partial", "failed"].includes(outcome ?? "")) {
        memory.skip(source, createdAt);
      }
    } catch (error) {
      if (mounted.current && chatId.current === conversationId) {
        updateReply({ content: "未完成排查。" });
        setError(errorMessage(error));
      }
    } finally {
      if (diagnosis.current === controller) {
        controller.abort();
        cancelReview.current?.();
        diagnosis.current = null;
        if (mounted.current) {
          setRunning(null);
          setBusy(false);
        }
      }
    }
  }
  const placeholder = running
    ? "追加排查要求…"
    : task?.intent === "按目标生成"
      ? "描述要完成的目标…"
      : mode === "explain"
        ? "输入一条 SELECT 语句…"
        : scope === "database"
          ? "描述数据库问题或输入 SQL…"
          : mode === "diagnose"
            ? "描述要排查的问题…"
            : "请输入要咨询的问题";
  function editPrompt(text: string, positions: Map<HTMLElement, number>) {
    if (busy) hasNextDraft.current = !!text;
    setPrompt(text);
    if (!files.length && !hasLogs) return;
    const orderedFiles: typeof files = [];
    const orderedLogs: PromptLog[] = [];
    for (const [node, promptOffset] of positions) {
      const file = files.find(item => item.node === node);
      if (file) orderedFiles.push(file);
      const log = logs.find(item => item.node === node);
      if (log) orderedLogs.push(log.promptOffset === promptOffset ? log : { ...log, promptOffset });
    }
    if (files.some((file, i) => file !== orderedFiles[i])) setFiles(orderedFiles);
    if (!sessionLogs && logs.some((log, i) => log !== orderedLogs[i])) setLogs(orderedLogs);
  }
  function focusPrompt() {
    requestAnimationFrame(() => promptInput.current?.focus());
  }
  return (
    <aside
      ref={panelRef}
      className="ai-panel"
      data-maximized={maximized}
      hidden={!visible}
      aria-label={`${assistantTitle} · ${host?.name ?? "Chat"}`}
      onKeyDown={(event) => {
        if (showHistory && event.key === "Escape") {
          event.stopPropagation();
          returnToChat();
        }
      }}
    >
      <header>
        {(showHistory || fromHistory) && (
          <Button
            key={showHistory ? "back-to-chat" : "back-to-history"}
            autoFocus={showHistory}
            variant="link"
            size="icon-xs"
            className="hover:[&_svg]:text-primary"
            aria-label={showHistory ? "返回对话" : "返回会话记录"}
            title={showHistory ? "返回对话" : "返回会话记录"}
            disabled={busy || !!approval || switchingModel}
            onClick={() =>
              showHistory ? returnToChat() : setShowHistory(true)
            }
          >
            <ArrowLeft />
          </Button>
        )}
        <strong className="shrink-0 text-xs font-semibold">
          {showHistory ? "会话记录" : "Pixiu 智能助手"}
        </strong>
        <div className="ai-model-picker" hidden={showHistory}>
          <Choice
            label="选择模型"
            value={gateway?.model ?? ""}
            displayValue={gateway?.model}
            onChange={(model) => void selectModel(model)}
            options={[
              ...new Set([
                ...(gateway?.model ? [gateway.model] : []),
                ...availableModels,
              ]),
            ].map((model) => ({
              value: model,
              label: model,
              title: model,
            }))}
            placeholder={
              !gateway
                ? "请先选择网关"
                : loadingModels
                  ? "正在获取模型…"
                  : availableModels.length
                    ? "请选择模型"
                    : "暂无可用模型"
            }
            disabled={
              busy ||
              switchingModel ||
              (!gateway?.model && !availableModels.length)
            }
            contentClassName="ai-mode-options"
            contentPosition="popper"
          />
        </div>
        <div className="ai-panel__actions">
          <Button
            hidden={showHistory}
            variant="ghost"
            size="icon-xs"
            aria-label="新建 AI 会话"
            title="新建会话"
            disabled={busy || !!approval}
            onClick={newConversation}
          >
            <MessageSquarePlus />
          </Button>
          <Button
            hidden={showHistory || fromHistory}
            variant="ghost"
            size="icon-xs"
            aria-label="历史会话"
            title="历史会话"
            disabled={busy || !!approval || switchingModel}
            onClick={() => setShowHistory(true)}
          >
            <History />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={maximized ? "还原" : "最大化"}
            title={maximized ? "还原" : "最大化"}
            onClick={() => setMaximized(!maximized)}
          >
            {maximized ? <Minimize2 /> : <Maximize2 />}
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="关闭 AI 面板"
            title="关闭"
            onClick={() => {
              setMaximized(false);
              onClose();
            }}
          >
            <X />
          </Button>
        </div>
      </header>
      {showHistory && (
        <AiHistoryView
          currentId={chatId.current}
          restorePosition={fromHistory}
          onSelect={(item) => {
            if (item.id === chatId.current || onContinue(item))
              returnToChat(true);
          }}
        />
      )}
      {visible && review && (
        <AiContextReview
          initial={review.initial}
          source={task && !task.terminalId ? "命令库" : source}
          finish={review.finish}
        />
      )}
      <div className="ai-conversation" hidden={showHistory}>
        <MessageScrollerProvider
          autoScroll={messages.length > 0}
          defaultScrollPosition={messages.length ? "end" : "start"}
        >
          <MessageScroller>
            <MessageScrollerViewport
              aria-label="AI 对话记录"
              hideScrollbarWhileScrolling={false}
            >
              <MessageScrollerContent className="gap-3 p-3">
                {!messages.length ? (
                  <MessageScrollerItem messageId="welcome" className="pt-3">
                    <h2 className="text-xl font-semibold">
                      Hi，我是 Pixiu 智能助手 ~
                    </h2>
                    <p className="mt-3 text-xs leading-5 text-muted-foreground">
                      {greeting.description}
                    </p>
                    {!prompt.trim() &&
                      !hasLogs &&
                      !task &&
                      !attachment &&
                      !files.length &&
                      !reading &&
                      mode !== "explain" && (
                        <div className="mt-5 grid gap-2.5">
                          {greeting.questions.map((question) => (
                            <Button
                              type="button"
                              key={question}
                              variant="outline"
                              size="sm"
                              className="h-auto min-h-10 w-full justify-start gap-2 rounded-full py-2 text-left text-xs font-normal whitespace-normal shadow-none hover:text-primary"
                              disabled={
                                busy ||
                                switchingModel ||
                                !gateway?.model ||
                                !gateway.baseUrl
                              }
                              onClick={() => void send(question)}
                            >
                              <AssistantIcon className="size-3.5 text-primary" />
                              <span className="min-w-0 flex-1">{question}</span>
                              <ChevronRight className="size-3.5 text-muted-foreground" />
                            </Button>
                          ))}
                        </div>
                      )}
                  </MessageScrollerItem>
                ) : null}
                {messages.map((item, index) => {
                  const log = sentLogs[item.id];
                  const message = log
                    ? { ...item, content: log.question }
                    : item;
                  const sourceLog =
                    index > 0 ? sentLogs[messages[index - 1].id] : undefined;
                  return (
                    <MessageScrollerItem
                      key={message.id}
                      messageId={message.id}
                    >
                      <Message
                        align={message.role === "user" ? "end" : "start"}
                        className={
                          message.role === "user"
                            ? "ai-user-message"
                            : undefined
                        }
                      >
                        <MessageContent>
                          {message.role === "assistant" && (
                            <MessageHeader className="gap-1.5 px-0">
                              <AssistantIcon className="size-4 text-primary" />
                              Pixiu 智能助手
                              {sourceLog?.drafts.map((draft, i) => draft.origin?.marker != null && (
                                <Button key={draft.id} size="xs" variant="link" onClick={() => {
                                  const terminal = getTerminal();
                                  if (!terminal || terminal.sessionId() !== draft.terminalId)
                                    return toast.error("来源会话已变化");
                                  terminal.revealBlock(draft.origin!.marker!);
                                }}>定位命令{sourceLog.drafts.length > 1 && ` ${i + 1}`}</Button>
                              ))}
                              {sourceLog && message.content && (
                                <CopyButton
                                  className="ml-auto"
                                  label="复制脱敏摘要"
                                  value={`${sourceLog.heading}\n\n${redactContext(message.content)}`}
                                />
                              )}
                            </MessageHeader>
                          )}
                          <AiToolCalls
                            message={message}
                            result={approvedResults[message.id]}
                            target={
                              evidenceTarget?.messageId === message.id
                                ? evidenceTarget
                                : undefined
                            }
                          />
                          <AiTrends
                            services={approvedResults[message.id]?.services}
                          />
                          {message.content && (
                            <Bubble
                              className={log ? "w-full max-w-[94%]" : undefined}
                              variant={
                                message.role === "user" ? "default" : "ghost"
                              }
                            >
                              <BubbleContent
                                className={
                                  log ? "w-full rounded-lg" : undefined
                                }
                              >
                                <div
                                  className={
                                    message.role === "user"
                                      ? "ai-markdown font-medium"
                                      : "ai-markdown"
                                  }
                                >
                                  <AiMarkdown
                                    message={message}
                                    answer={approvedResults[message.id]?.answer}
                                    onLocate={setEvidenceTarget}
                                    commands={
                                      onSaveCommand &&
                                      commandSources[message.id]
                                        ? {
                                            disabled: busy || !!approval,
                                            save: onSaveCommand,
                                            fill: onFillCommand
                                              ? (text) =>
                                                  onFillCommand(
                                                    text,
                                                    commandSources[message.id],
                                                  )
                                              : undefined,
                                          }
                                        : undefined
                                    }
                                  />
                                </div>
                                {log?.drafts.map((draft, i) => draft.preview && (
                                  <LogOutput
                                    key={draft.id}
                                    messageId={message.id}
                                    heading={log.drafts.length > 1 ? `日志 ${i + 1} · ${draft.origin?.label ?? logHeading(draft.preview.summary)}` : log.heading}
                                    output={draft.preview.output}
                                  />
                                ))}
                              </BubbleContent>
                            </Bubble>
                          )}
                          {message.role === "assistant" && !!message.content && (
                            <CheckResults
                              result={approvedResults[message.id]}
                              monitor={sourceLog?.drafts.find(draft => draft.origin?.monitor)?.origin?.monitor}
                              source={sourceLog?.source}
                              disabled={busy}
                              onRepeat={hostAgent ? repeatCheck : undefined}
                            />
                          )}
                          {message.role === "user" ? (
                            <MessageFooter className="ai-user-actions">
                              {message.createdAt ? (
                                <time dateTime={message.createdAt}>
                                  {new Date(
                                    message.createdAt,
                                  ).toLocaleTimeString("zh-CN", {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                    hour12: false,
                                  })}
                                </time>
                              ) : (
                                <span className="ai-user-time-unknown">
                                  时间未记录
                                </span>
                              )}
                              <CopyButton
                                label="复制问题"
                                value={message.content}
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                aria-label="编辑问题"
                                title="编辑问题"
                                disabled={busy}
                                onClick={() => {
                                  setPrompt(message.content);
                                  setPreferAgent(
                                    !!agentAction &&
                                      message.action === agentAction,
                                  );
                                  resetAttachments();
                                  if (log) setLogs(log.drafts.map(promptLog));
                                  setError("");
                                  focusPrompt();
                                }}
                              >
                                <Pencil />
                              </Button>
                            </MessageFooter>
                          ) : null}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  );
                })}
                {approval && (
                  <MessageScrollerItem messageId="ai-approval">
                    <AiCommandApproval
                      approval={approval}
                      source={source}
                      visible={visible}
                    />
                  </MessageScrollerItem>
                )}
                {busy && status && !approval && (
                  <MessageScrollerItem messageId="ai-progress">
                    <ReplyProgress status={status} />
                  </MessageScrollerItem>
                )}
                {error ? (
                  <MessageScrollerItem messageId="ai-error">
                    <div className="ai-error" role="alert">
                      <CircleAlert aria-hidden="true" />
                      <span>{error}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="关闭提示"
                        title="关闭提示"
                        onClick={() => setError("")}
                      >
                        <X />
                      </Button>
                    </div>
                  </MessageScrollerItem>
                ) : null}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <FollowNewQuestion
              error={error}
              questionId={
                messages.findLast((message) => message.role === "user")?.id
              }
            />
            {messages.length > 0 && (
              <MessageScrollerButton aria-label="回到最新回复" />
            )}
          </MessageScroller>
        </MessageScrollerProvider>
      </div>
      <form
        hidden={showHistory}
        className="ai-composer"
        onSubmit={(event) => {
          event.preventDefault();
          if (!approval) void send();
        }}
      >
        <div className="ai-input-shell">
          <div
            className="ai-composer-resize"
            role="separator"
            aria-label="调整输入框高度"
            aria-orientation="horizontal"
            aria-valuemin={60}
            aria-valuenow={composerHeight}
            tabIndex={0}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              composerDrag.current = {
                y: event.clientY,
                height: composerHeight,
              };
              event.currentTarget.setPointerCapture(event.pointerId);
              event.preventDefault();
            }}
            onPointerMove={(event) => {
              if (composerDrag.current) {
                resizeComposer(
                  composerDrag.current.height +
                    composerDrag.current.y -
                    event.clientY,
                );
              }
            }}
            onPointerUp={() => {
              composerDrag.current = null;
            }}
            onPointerCancel={() => {
              composerDrag.current = null;
            }}
            onLostPointerCapture={() => {
              composerDrag.current = null;
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                event.preventDefault();
                resizeComposer(
                  composerHeight + (event.key === "ArrowUp" ? 16 : -16),
                );
              }
            }}
          />
          {task ? (
            <div className="flex h-8 items-center gap-1.5 px-2 text-xs text-muted-foreground">
              <TerminalSquare className="size-3.5" />
              <span className="truncate">
                {task.intent} ·{" "}
                {host ? (attachment ? "仅选区" : host.name) : "命令库"}
              </span>
              <Button
                type="button"
                variant="link"
                size="icon-xs"
                title="退出命令助手"
                aria-label="退出命令助手"
                onClick={() => {
                  resetAttachments();
                  promptInput.current?.focus();
                }}
              >
                <X />
              </Button>
            </div>
          ) : (
            (host || databaseName) && (
              <div className="flex h-8 items-center px-1.5 text-xs text-muted-foreground">
                {host ? (
                  <DropdownMenu onOpenChange={open => {
                    if (open) setPeers(comparisonTargets?.() ?? []);
                  }}>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant="link"
                        size="xs"
                        className="min-w-0 shrink text-muted-foreground hover:text-primary"
                        aria-label="添加上下文"
                        title={`${host.name} · 添加终端上下文`}
                        disabled={busy || reading}
                      >
                        <TerminalSquare className="size-3.5" />
                        <span className="truncate">{host.name}</span>
                        <ChevronDown />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      className="ai-context-menu"
                      side="top"
                      align="start"
                      onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        promptInput.current?.focus();
                      }}
                    >
                      <DropdownMenuItem disabled={!!comparison.length || hasLogs || !!files.length} onSelect={() => attach("selection")}>
                        <TextSelect className="size-4" />
                        仅选区
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={!!comparison.length} onSelect={() => attach("recent")}>
                        <TerminalSquare className="size-4" />
                        最近输出
                      </DropdownMenuItem>
                      {hostAgent && mode === "diagnose" && !hasLogs && peers.length > 0 && (
                        <>
                          <Menu.Separator className="my-1 h-px bg-border" />
                          <Menu.Label className="px-2 py-1 text-xs text-muted-foreground">
                            {preferences.aiAgentAutoRun ? "只读对比" : "对比需开启只读自动采集"}
                          </Menu.Label>
                          {peers.map(peer => {
                            const selected = comparison.some(t => t.terminalId === peer.terminalId);
                            return (
                              <DropdownMenuItem
                                key={peer.terminalId}
                                disabled={!preferences.aiAgentAutoRun || isolatedInput || (!selected && comparison.length >= 3)}
                                onSelect={event => {
                                  event.preventDefault();
                                  const current = () => getTerminal()?.sessionId();
                                  const terminalId = current();
                                  if (!terminalId) return;
                                  if (selected) {
                                    setComparison(comparison.length === 2 ? [] : comparison.filter(t => t.terminalId !== peer.terminalId));
                                  } else {
                                    const targets = comparison.length ? comparison : [{ terminalId, label: host.name, current }];
                                    setComparison([...targets, peer]);
                                  }
                                }}
                              >
                                {selected ? <Check className="size-4" /> : <TerminalSquare className="size-4" />}
                                <span className="truncate">{peer.label}</span>
                              </DropdownMenuItem>
                            );
                          })}
                        </>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <span
                    className="flex min-w-0 items-center gap-1 px-1.5"
                    title={databaseName}
                  >
                    <Database className="size-3.5 shrink-0" />
                    <span className="truncate">{databaseName}</span>
                  </span>
                )}
                {comparison.length > 0 && (
                  <Button type="button" size="xs" variant="link"
                    title={comparison.map(t => t.label).join("、")}
                    aria-label="取消多主机对比" onClick={() => setComparison([])}>
                    对比 {comparison.length} 台 <X />
                  </Button>
                )}
                {attachment && (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <span className="mx-1.5 h-3 border-l" aria-hidden="true" />
                    <span
                      className={
                        invalidAttachment
                          ? "text-destructive"
                          : "text-foreground/80"
                      }
                    >
                      {invalidAttachment
                        ? "请重新选择"
                        : attachment.scope === "selection"
                          ? "仅选区"
                          : "最近输出"}
                    </span>
                    <Button
                      type="button"
                      variant="link"
                      size="icon-xs"
                      className="text-muted-foreground hover:text-foreground"
                      aria-label="移除终端内容"
                      title="移除终端内容"
                      onClick={() => {
                        setAttachment(null);
                        setError("");
                        promptInput.current?.focus();
                      }}
                    >
                      <X />
                    </Button>
                  </div>
                )}
              </div>
            )
          )}
          {visible && imagePreview && "image" in imagePreview.content && (
            <AiImagePreview
              file={imagePreview.file}
              src={imagePreview.content.image}
              onClose={() => {
                setPreviewNode(null);
                focusPrompt();
              }}
              onApply={async (file) => {
                validateFiles(files.map((entry) => entry === imagePreview ? file : entry.file));
                const content = await readAttachment(file);
                setFiles((current) =>
                  current.map((entry) => entry === imagePreview ? { ...entry, file, content } : entry),
                );
              }}
            />
          )}
          {files.map(({ file, content, node }, index) =>
            createPortal(
              <>
                {"image" in content ? (
                  <button
                    type="button"
                    className="flex min-w-0 cursor-zoom-in items-center gap-1 hover:text-foreground"
                    aria-label={`预览图片 ${file.name}`}
                    title={file.name}
                    disabled={reading}
                    onClick={() => setPreviewNode(node)}
                  >
                    <img
                      src={content.image}
                      alt=""
                      className="size-4 shrink-0 rounded-sm object-cover"
                    />
                    <span className="truncate">{file.name}</span>
                  </button>
                ) : (
                  <>
                    <FileText className="size-3 shrink-0" />
                    <span className="truncate" title={file.name}>
                      {file.name}
                    </span>
                  </>
                )}
                <Button
                  type="button"
                  variant="link"
                  size="icon-xs"
                  className="size-4 text-muted-foreground hover:text-foreground"
                  aria-label={`移除附件 ${file.name}`}
                  title="移除附件"
                  onClick={() => {
                    setFiles((current) =>
                      current.filter((entry) => entry.node !== node),
                    );
                    focusPrompt();
                  }}
                >
                  <X />
                </Button>
              </>,
              node,
              index,
            ),
          )}
          <div
            onPasteCapture={(event) => {
              if (busy || comparison.length || mode === "explain" || !event.clipboardData.files.length)
                return;
              event.preventDefault();
              event.stopPropagation();
              void addFiles(Array.from(event.clipboardData.files));
            }}
          >
            <LogPrompt
              key={chatId.current}
              ref={promptInput}
              label={`向${assistantTitle}提问`}
              height={composerHeight}
              prompt={prompt}
              placeholder={placeholder}
              maxLength={running ? 1000 : 4000}
              logs={logs}
              files={files}
              onEdit={editPrompt}
              onSend={() => { if (prompt.trim()) void send(); }}
            />
            {logs.map((log, index) => (
              <LogAttachment
                key={log.id}
                draft={log}
                node={log.node}
                section={logs.length > 1 ? index + 1 : undefined}
                summary={summary}
                onChange={(next) => {
                  setLogs(current => next
                    ? current.map(item => item.id === log.id ? next : item)
                    : current.filter(item => item.id !== log.id));
                  focusPrompt();
                }}
              />
            ))}
          </div>
          <div className="ai-composer-toolbar">
            {mode !== "explain" && allowFiles && (
              <>
                <input
                  ref={fileInput}
                  type="file"
                  hidden
                  multiple
                  accept={acceptedFiles}
                  onChange={(event) => {
                    const selected = Array.from(
                      event.currentTarget.files ?? [],
                    );
                    event.currentTarget.value = "";
                    void addFiles(selected);
                  }}
                />
                <Button
                  type="button"
                  variant="link"
                  size="icon-sm"
                  aria-label="添加附件"
                  className="text-foreground hover:text-primary"
                  title="添加图片或文本文件"
                  disabled={busy || reading || !!comparison.length || files.length >= 3}
                  onClick={() => fileInput.current?.click()}
                >
                  <Paperclip />
                </Button>
              </>
            )}
            {agentAction && !askOnly ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    title="选择 AI 模式"
                    className="group hover:text-primary"
                    disabled={busy || reading}
                  >
                    <AssistantIcon className="size-3.5" />
                    {agentSelected ? "Agent" : "Ask"}
                    <ChevronDown className="group-data-[state=open]:rotate-180" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  side="top"
                  align="start"
                  aria-label="选择 AI 模式"
                  onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    promptInput.current?.focus();
                  }}
                >
                  <Menu.RadioGroup
                    value={agentSelected ? "Agent" : "Ask"}
                    onValueChange={(next) => {
                      if (next === "Agent" && mysqlAgent && files.length) {
                        toast.error("执行计划仅支持 SQL，请先移除附件");
                        return;
                      }
                      setComparison([]);
                      setPreferAgent(next === "Agent");
                      setError("");
                    }}
                  >
                    {["Ask", "Agent"].map((name) => (
                      <Menu.RadioItem
                        key={name}
                        value={name}
                        className="dropdown-menu-item gap-3"
                      >
                        <span className="flex-1 text-left">
                          {name} ·{" "}
                          {name === "Ask"
                            ? "智能问答"
                            : mysqlAgent
                              ? "执行计划"
                              : "自动排查"}
                        </span>
                        <span className="size-3.5">
                          <Menu.ItemIndicator>
                            <Check className="size-3.5 text-primary" />
                          </Menu.ItemIndicator>
                        </span>
                      </Menu.RadioItem>
                    ))}
                  </Menu.RadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <span
                className="flex shrink-0 items-center gap-1 px-1.5 text-xs text-muted-foreground"
                title="智能问答"
              >
                <AssistantIcon className="size-3.5" />
                Ask
              </span>
            )}
            <div className="ai-composer-buttons">
              {running && !approval && !review && prompt.trim() && (
                <Button type="submit" variant="link" size="xs" disabled={steering}
                  title="追加到当前排查">
                  {steering ? <LoaderCircle className="animate-spin" /> : <ArrowUp />}
                  追加
                </Button>
              )}
              {busy ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="ai-submit-button size-7"
                  aria-label="停止生成"
                  title="停止生成"
                  onClick={() => void stop()}
                >
                  <Square className="ai-stop-icon" />
                </Button>
              ) : (
                <Button
                  type="submit"
                  variant="ghost"
                  size="icon-sm"
                  className="ai-submit-button size-7"
                  aria-label="发送"
                  title={
                    invalidAttachment
                      ? attachment.error
                      : needsReview
                        ? "发送前预览"
                        : "发送"
                  }
                  disabled={
                    switchingModel ||
                    reading ||
                    !!approval ||
                    pendingLogs ||
                    !!invalidAttachment ||
                    !prompt.trim()
                  }
                >
                  <ArrowUp className="size-4" strokeWidth={1.75} />
                </Button>
              )}
            </div>
          </div>
        </div>
      </form>
    </aside>
  );
}
