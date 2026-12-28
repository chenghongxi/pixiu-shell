import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { TerminalInputReview, type ReviewKind } from "./TerminalInputReview";
import { TerminalCommandMenu } from "./TerminalCommandMenu";
import type { LibraryCommand } from "@/lib/command-library";
import { inspectInput, normalizeInput, type InputTarget } from "@/lib/terminal-input";
import { recordVisit } from "@/lib/recent-connections";
import {
  isAutomaticReadOnly,
  cleanDiagnosticOutput,
  hasDiagnosticPrompt,
} from "@/lib/diagnosis";
import {
  cleanTerminalTitle,
  extractShellInputState,
  visibleShellCommand,
  visibleShellPrompt,
} from "@/lib/terminal-command";
import {
  COMMAND_HISTORY_CHANGED_EVENT,
  commandHistoryScope,
  deleteCommandHistory,
  filterCommandSuggestions,
  formatHistoryTime,
  isSensitiveTerminalPrompt,
  listCommandHistory,
  recordCommandHistory,
  type CommandHistoryEntry,
  type CommandSuggestion,
} from "@/lib/command-history";
import { getQuickCommands } from "@/lib/quick-commands";
import { transferCommand } from "@/lib/transfer-command";
import {
  useEffect,
  useLayoutEffect,
  useCallback,
  useRef,
  useState,
  useImperativeHandle,
  type Ref,
  type CSSProperties,
} from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import {
  X,
  Search,
  ChevronUp,
  ChevronDown,
  CornerDownLeft,
  History,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

import {
  command,
  errorMessage,
  openTerminal,
  type Target,
  type Preferences,
  type TerminalEvent,
} from "@/lib/api";
import "@xterm/xterm/css/xterm.css";
import {
  redactContext,
  hasControlCharacters,
  type TerminalHandle,
} from "@/lib/terminal-ai";
import {
  resolveTerminalTheme,
  resolveTerminalThemeId,
  type AppTheme,
} from "@/lib/themes";
import { shortcutMatches, terminalFindKey } from "@/lib/shortcuts";
import { TerminalHighlighter } from "@/lib/terminal-highlight";

const terminalSearchDecorations = {
  "pixiu-shell": {
    dark: {
      matchBackground: "#334b5d",
      matchBorder: "#6fa9c7",
      matchOverviewRuler: "#6fa9c7",
      activeMatchBackground: "#9b712b",
      activeMatchBorder: "#f0c36a",
      activeMatchColorOverviewRuler: "#f0c36a",
    },
    light: {
      matchBackground: "#c7dbe6",
      matchBorder: "#3868b2",
      matchOverviewRuler: "#3868b2",
      activeMatchBackground: "#e6c36a",
      activeMatchBorder: "#866116",
      activeMatchColorOverviewRuler: "#866116",
    },
  },
  windterm: {
    dark: {
      matchBackground: "#245464",
      matchBorder: "#53bfd5",
      matchOverviewRuler: "#53bfd5",
      activeMatchBackground: "#a8751e",
      activeMatchBorder: "#f3c75f",
      activeMatchColorOverviewRuler: "#f3c75f",
    },
    light: {
      matchBackground: "#bfe3ea",
      matchBorder: "#0d7c94",
      matchOverviewRuler: "#0d7c94",
      activeMatchBackground: "#f3d99b",
      activeMatchBorder: "#96650a",
      activeMatchColorOverviewRuler: "#96650a",
    },
  },
  catppuccin: {
    dark: {
      matchBackground: "#414d6b",
      matchBorder: "#89b4fa",
      matchOverviewRuler: "#89b4fa",
      activeMatchBackground: "#a87932",
      activeMatchBorder: "#f9e2af",
      activeMatchColorOverviewRuler: "#f9e2af",
    },
    light: {
      matchBackground: "#ccd9fb",
      matchBorder: "#1e66f5",
      matchOverviewRuler: "#1e66f5",
      activeMatchBackground: "#f7e0b8",
      activeMatchBorder: "#df8e1d",
      activeMatchColorOverviewRuler: "#df8e1d",
    },
  },
  dracula: {
    dark: {
      matchBackground: "#4a4070",
      matchBorder: "#bd93f9",
      matchOverviewRuler: "#bd93f9",
      activeMatchBackground: "#a96132",
      activeMatchBorder: "#f1fa8c",
      activeMatchColorOverviewRuler: "#f1fa8c",
    },
    light: {
      matchBackground: "#e4d7b8",
      matchBorder: "#644ac9",
      matchOverviewRuler: "#644ac9",
      activeMatchBackground: "#f5e2a8",
      activeMatchBorder: "#846e15",
      activeMatchColorOverviewRuler: "#846e15",
    },
  },
  nord: {
    dark: {
      matchBackground: "#3b586d",
      matchBorder: "#88c0d0",
      matchOverviewRuler: "#88c0d0",
      activeMatchBackground: "#a8792b",
      activeMatchBorder: "#ebcb8b",
      activeMatchColorOverviewRuler: "#ebcb8b",
    },
    light: {
      matchBackground: "#cdd9e5",
      matchBorder: "#5e81ac",
      matchOverviewRuler: "#5e81ac",
      activeMatchBackground: "#e8dcb8",
      activeMatchBorder: "#b58a3c",
      activeMatchColorOverviewRuler: "#b58a3c",
    },
  },
  solarized: {
    dark: {
      matchBackground: "#1c5861",
      matchBorder: "#2aa198",
      matchOverviewRuler: "#2aa198",
      activeMatchBackground: "#8d6e24",
      activeMatchBorder: "#b58900",
      activeMatchColorOverviewRuler: "#b58900",
    },
    light: {
      matchBackground: "#e4dcc0",
      matchBorder: "#268bd2",
      matchOverviewRuler: "#268bd2",
      activeMatchBackground: "#f0dda8",
      activeMatchBorder: "#b58900",
      activeMatchColorOverviewRuler: "#b58900",
    },
  },
} as const;

function supportsBracketedPaste(instance: Terminal | null) {
  return (
    !!instance?.modes.bracketedPasteMode &&
    !instance.options.ignoreBracketedPasteMode
  );
}

export function TerminalPane({
  target,
  address,
  active,
  visible,
  preferences,
  appTheme,
  ref,
  baseTitle,
  hostName,
  reviewTarget,
  onCommands,
  onTitleUpdate,
}: {
  target: Target;
  address: string;
  active: boolean;
  visible: boolean;
  preferences: Preferences;
  appTheme: AppTheme;
  ref?: Ref<TerminalHandle>;
  baseTitle: string;
  hostName?: string;
  reviewTarget: InputTarget;
  onCommands: (item?: LibraryCommand) => void;
  onTitleUpdate?: (title: string | null) => void;
}) {
  const terminalThemeId = resolveTerminalThemeId(preferences.terminalTheme);
  const terminalTheme = resolveTerminalTheme(
    preferences.terminalTheme,
    appTheme,
  );
  const searchDecorations =
    terminalSearchDecorations[
      terminalThemeId as keyof typeof terminalSearchDecorations
    ][appTheme];
  const terminalThemeRef = useRef(terminalTheme);
  const isWindowsShell =
    target.mode === "shell" && /Win/i.test(navigator.platform);
  const container = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchTextRef = useRef("");
  const terminal = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const searchAddon = useRef<SearchAddon | null>(null);
  const highlighter = useRef<TerminalHighlighter | null>(null);
  const visibleRef = useRef(visible);
  const id = useRef<string | null>(null);
  const titleUpdateRef = useRef(onTitleUpdate);
  const shellTitleRef = useRef<string | null>(null);
  const shellTitleRevision = useRef(0);
  const commandTitleRevision = useRef(0);
  const commandTitleActive = useRef(false);
  const activeRef = useRef(active);
  const commandCapture = useRef<{
    text: string;
    decoder: TextDecoder;
    updatedAt: number;
    failure?: string;
  } | null>(null);
  useEffect(() => {
    activeRef.current = active;
  }, [active]);
  useEffect(() => {
    titleUpdateRef.current = onTitleUpdate;
  }, [onTitleUpdate]);
  const preferencesRef = useRef(preferences);
  useEffect(() => {
    preferencesRef.current = preferences;
  }, [preferences]);
  const historyMetaRef = useRef({
    scope: commandHistoryScope(target),
    hostName: hostName || baseTitle,
    hostAddress: target.mode === "shell" ? "本机" : address,
  });
  useEffect(() => {
    historyMetaRef.current = {
      scope: commandHistoryScope(target),
      hostName: hostName || baseTitle,
      hostAddress: target.mode === "shell" ? "本机" : address,
    };
  }, [target, hostName, baseTitle, address]);
  const recordCommand = useCallback((commandText: string) => {
    const meta = historyMetaRef.current;
    void recordCommandHistory({
      scope: meta.scope,
      hostName: meta.hostName,
      hostAddress: meta.hostAddress,
      command: commandText,
    }).catch(() => {});
  }, []);
  const transferBusy = useRef(false);
  const [transferPath, setTransferPath] = useState<{
    direction: "upload" | "download";
    path: string;
  } | null>(null);
  const performTransfer = useCallback(
    async (transfer: { direction: "upload" | "download"; path: string }) => {
      if (transferBusy.current) {
        toast.error("文件传输仍在进行中");
        return;
      }
      transferBusy.current = true;
      try {
        const result = await command<{ cancelled: boolean }>(
          `file_${transfer.direction}`,
          {
            target,
            ...(transfer.direction === "upload"
              ? { directory: transfer.path }
              : { path: transfer.path }),
          },
        );
        if (!result.cancelled)
          toast.success(
            transfer.direction === "upload" ? "上传完成" : "下载完成",
          );
      } catch (error) {
        toast.error(errorMessage(error));
      } finally {
        transferBusy.current = false;
      }
    },
    [target],
  );

  const inputBuffer = useRef("");
  // A filled template may contain private values. Do not snapshot it on Enter.
  const libraryPending = useRef(false);
  const inputNeedsSnapshot = useRef(false);
  const lastCommand = useRef("");
  const [status, setStatus] = useState<
    "connecting" | "connected" | "closed" | "error"
  >("connecting");
  /** 最近一次断开的原因：显示在连接状态条上，并区分「已结束 / 意外断开」。 */
  const [failure, setFailure] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  /** 重连完成等一次性提示：浮在终端上方，几秒后自动消失。 */
  const [notice, setNotice] = useState<{
    tone: "info" | "success";
    text: string;
  } | null>(null);
  /** 由建连 effect 注入，让状态条上的按钮复用同一条连接流程。 */
  const reconnectRef = useRef<() => void>(() => {});
  const statusRef = useRef(status);
  const [review, setReview] = useState<{
    session: string;
    kind: ReviewKind;
    initial: string;
    bracketed: boolean;
    submit: (value: string, fillOnly: boolean) => void;
  } | null>(null);
  if (review && (!active || status !== "connected")) setReview(null);
  const preview = useCallback(
    (
      kind: ReviewKind,
      initial: string,
      submit: (value: string, fillOnly: boolean) => void,
    ) => {
      const session = id.current;
      if (!session || !activeRef.current || statusRef.current !== "connected")
        return;
      setReview({
        session,
        kind,
        initial,
        submit,
        bracketed: kind === "粘贴" && supportsBracketedPaste(terminal.current),
      });
    },
    [],
  );
  useEffect(() => {
    const instance = terminal.current;
    if (!instance || review?.kind !== "粘贴") return;
    const subscription = instance.onWriteParsed(() => {
      const bracketed = supportsBracketedPaste(instance);
      setReview((current) =>
        current?.kind === "粘贴" && current.bracketed !== bracketed
          ? { ...current, bracketed }
          : current,
      );
    });
    return () => subscription.dispose();
  }, [review?.kind]);
  const readyWaiters = useRef<Array<() => void>>([]);
  useEffect(() => {
    statusRef.current = status;
    if (status === "connected")
      readyWaiters.current.splice(0).forEach((resolve) => resolve());
  }, [status]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4200);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [searchResult, setSearchResult] = useState<{
    index: number;
    count: number;
  } | null>(null);
  const searchOpenRef = useRef(false);
  useEffect(() => {
    searchOpenRef.current = searchOpen;
  }, [searchOpen]);
  const historyEntriesRef = useRef<CommandHistoryEntry[]>([]);
  const suggestionsRef = useRef<CommandSuggestion[]>([]);
  const activeSuggestionRef = useRef(0);
  const suggestionInputRef = useRef({
    query: "",
    fullCommand: "",
    atEnd: true,
  });
  const dismissedInputRef = useRef("");
  const [suggestions, setSuggestions] = useState<CommandSuggestion[]>([]);
  const [activeSuggestion, setActiveSuggestion] = useState(0);
  const [suggestionQuery, setSuggestionQuery] = useState("");
  const [suggestionPosition, setSuggestionPosition] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    maxWidth: number;
    placement: "above" | "below";
  } | null>(null);
  const clearSuggestions = useCallback(() => {
    suggestionsRef.current = [];
    activeSuggestionRef.current = 0;
    setSuggestions((prev) => (prev.length ? [] : prev));
    setActiveSuggestion(0);
    setSuggestionPosition((prev) => (prev ? null : prev));
  }, []);
  const syncSuggestions = useCallback(() => {
    const instance = terminal.current;
    if (
      !instance ||
      !activeRef.current ||
      !visibleRef.current ||
      document.hidden ||
      statusRef.current !== "connected" ||
      searchOpenRef.current ||
      libraryPending.current ||
      commandCapture.current
    ) {
      clearSuggestions();
      return;
    }
    const inputState = extractShellInputState(instance);
    if (!inputState) {
      dismissedInputRef.current = "";
      clearSuggestions();
      return;
    }
    const buffer = instance.buffer.active;
    const lineText =
      buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) ??
      "";
    if (isSensitiveTerminalPrompt(lineText)) {
      clearSuggestions();
      return;
    }
    const query = inputState.commandBeforeCursor;
    if (!query.trim()) {
      dismissedInputRef.current = "";
      clearSuggestions();
      return;
    }
    if (dismissedInputRef.current && query === dismissedInputRef.current) {
      clearSuggestions();
      return;
    }
    if (dismissedInputRef.current && query !== dismissedInputRef.current) {
      dismissedInputRef.current = "";
    }
    const quickCommands = getQuickCommands({
      isWindowsShell,
      includeTransfer: target.mode !== "shell",
      uploadCommand: preferencesRef.current.uploadCommand,
      downloadCommand: preferencesRef.current.downloadCommand,
    });
    const next = filterCommandSuggestions(
      historyEntriesRef.current,
      query,
      historyMetaRef.current.scope,
      6,
      quickCommands,
    );
    if (!next.length) {
      clearSuggestions();
      return;
    }
    const surfaceEl = surfaceRef.current;
    const screenEl = container.current?.querySelector(".xterm-screen");
    if (!surfaceEl || !screenEl) {
      clearSuggestions();
      return;
    }
    const surfaceRect = surfaceEl.getBoundingClientRect();
    const screenRect = screenEl.getBoundingClientRect();
    if (
      !surfaceRect.width ||
      !surfaceRect.height ||
      !screenRect.width ||
      !screenRect.height
    ) {
      clearSuggestions();
      return;
    }
    const cellWidth = screenRect.width / Math.max(1, instance.cols);
    const cellHeight = screenRect.height / Math.max(1, instance.rows);
    const cursorLeft =
      screenRect.left - surfaceRect.left + buffer.cursorX * cellWidth;
    const cursorTop =
      screenRect.top - surfaceRect.top + buffer.cursorY * cellHeight;
    const cursorBottom = cursorTop + cellHeight;
    const maxWidth = Math.min(
      520,
      Math.max(220, Math.round(surfaceRect.width - 16)),
    );
    const left = Math.max(
      8,
      Math.min(
        Math.round(cursorLeft),
        Math.round(surfaceRect.width - maxWidth - 8),
      ),
    );
    const placeBelow =
      surfaceRect.height - cursorBottom >= 176 || cursorTop < 140;

    const sameQueryAndList =
      suggestionInputRef.current.query === query &&
      suggestionsRef.current.length === next.length &&
      suggestionsRef.current.every(
        (item, index) => item.command === next[index]?.command,
      );
    const nextIndex = sameQueryAndList
      ? Math.min(activeSuggestionRef.current, next.length - 1)
      : 0;
    suggestionInputRef.current = {
      query,
      fullCommand: inputState.fullCommand,
      atEnd: inputState.atEnd,
    };
    suggestionsRef.current = next;
    activeSuggestionRef.current = nextIndex;
    setSuggestionQuery(query);
    setSuggestions((previous) =>
      previous.length === next.length &&
      previous.every((entry, index) => {
        const keys = Object.keys(entry) as Array<keyof CommandSuggestion>;
        return (
          keys.length === Object.keys(next[index]).length &&
          keys.every((key) => entry[key] === next[index][key])
        );
      })
        ? previous
        : next,
    );
    setActiveSuggestion(nextIndex);
    const nextPosition: NonNullable<typeof suggestionPosition> =
      placeBelow
        ? {
            left,
            top: Math.max(6, Math.round(cursorBottom + 4)),
            maxWidth,
            placement: "below",
          }
        : {
            left,
            bottom: Math.max(6, Math.round(surfaceRect.height - cursorTop + 4)),
            maxWidth,
            placement: "above",
          };
    setSuggestionPosition((previous) =>
      previous?.left === nextPosition.left &&
      previous.top === nextPosition.top &&
      previous.bottom === nextPosition.bottom &&
      previous.maxWidth === nextPosition.maxWidth &&
      previous.placement === nextPosition.placement
        ? previous
        : nextPosition,
    );
  }, [clearSuggestions, isWindowsShell, target.mode]);
  const syncSuggestionsRef = useRef(syncSuggestions);
  useEffect(() => {
    syncSuggestionsRef.current = syncSuggestions;
  }, [syncSuggestions]);
  const acceptSuggestion = useCallback(
    (suggestion: CommandSuggestion, execute: boolean) => {
      const currentId = id.current;
      const instance = terminal.current;
      if (!currentId || !instance || statusRef.current !== "connected") return;
      const { query, fullCommand, atEnd } = suggestionInputRef.current;
      const apply = (value: string, run: boolean) => {
        const isExactPrefix =
          atEnd &&
          query.length > 0 &&
          value.startsWith(query) &&
          fullCommand === query;
        const clearPrefix = isWindowsShell ? "\x1b" : "\x05\u0015";
        const payload = isExactPrefix
          ? `${value.slice(query.length)}${run ? "\r" : ""}`
          : `${clearPrefix}${value}${run ? "\r" : ""}`;

        dismissedInputRef.current = run ? "" : value;
        clearSuggestions();
        inputBuffer.current = run ? "" : value;
        inputNeedsSnapshot.current = false;

        if (run) {
          lastCommand.current = value;
          commandTitleActive.current = true;
          commandTitleRevision.current = shellTitleRevision.current;
          titleUpdateRef.current?.(cleanTerminalTitle(value));
          recordCommand(value);
        }

        void command("terminal_input", {
          id: currentId,
          input: {
            type: "input",
            data: payload,
          },
        }).catch((error) => {
          toast.error(errorMessage(error), { id: "terminal-input" });
        });
        instance.focus();
      };
      const check = inspectInput(suggestion.command);
      if (check.preview || !check.canFill) {
        preview(
          execute ? "命令建议" : "补全命令",
          suggestion.command,
          (value, fillOnly) => apply(value, execute && !fillOnly),
        );
      } else apply(suggestion.command, execute);
    },
    [clearSuggestions, isWindowsShell, recordCommand, preview],
  );
  const acceptSuggestionRef = useRef(acceptSuggestion);
  useEffect(() => {
    acceptSuggestionRef.current = acceptSuggestion;
  }, [acceptSuggestion]);
  const loadHistoryCache = useCallback(async () => {
    try {
      const [scopeEntries, globalEntries] = await Promise.all([
        listCommandHistory(historyMetaRef.current.scope, undefined, 300),
        listCommandHistory(undefined, undefined, 500),
      ]);
      historyEntriesRef.current = [...scopeEntries, ...globalEntries];
      syncSuggestionsRef.current();
    } catch {
      // Ignore transient storage errors for inline suggestions.
    }
  }, []);
  useEffect(() => {
    if (status === "connected" && target.mode !== "shell")
      recordVisit("host", target.id);
  }, [status, target.id, target.mode]);
  useEffect(() => {
    if (status !== "connected") return;
    void loadHistoryCache();
    const onHistoryChanged = () => {
      void loadHistoryCache();
    };
    window.addEventListener(COMMAND_HISTORY_CHANGED_EVENT, onHistoryChanged);
    return () => {
      window.removeEventListener(
        COMMAND_HISTORY_CHANGED_EVENT,
        onHistoryChanged,
      );
    };
  }, [status, loadHistoryCache]);
  useImperativeHandle(ref, () => ({
    sessionId: () => (statusRef.current === "connected" ? id.current : null),
    prepareLibraryInput(value, execute) {
      const instance = terminal.current;
      const session = id.current;
      if (!session || !instance || statusRef.current !== "connected")
        throw new Error("终端未连接");
      if (commandCapture.current || instance.buffer.active.type !== "normal")
        throw new Error("终端正在自动排查或运行交互式程序");
      const buffer = instance.buffer.active;
      const line = buffer
        .getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) ?? "";
      if (isSensitiveTerminalPrompt(line))
        throw new Error("终端正在等待敏感输入");
      if (
        libraryPending.current ||
        inputBuffer.current.trim() ||
        visibleShellCommand(instance).trim()
      )
        throw new Error("终端存在未提交的输入，请先清空");
      const text = normalizeInput(value).replace(/\n+$/, "");
      const { controls, canFill } = inspectInput(text);
      if (
        !text.trim() ||
        controls ||
        new TextEncoder().encode(text).length > 60 * 1024
      )
        throw new Error("命令为空、包含控制符或超过 60 KiB");
      const bracketed = supportsBracketedPaste(instance);
      if (!bracketed && !canFill && (!execute || text.includes("\t")))
        throw new Error("终端未开启括号粘贴，无法安全填入多行或制表符");
      // Fill plain lines like typed input to avoid Readline's inverse paste highlight.
      const body = text.replace(/\n/g, "\r");
      const paste =
        bracketed && (execute || !canFill) ? `\x1b[200~${body}\x1b[201~` : body;
      return async () => {
        if (
          id.current !== session ||
          bracketed !== supportsBracketedPaste(instance)
        )
          throw new Error("终端会话或粘贴模式已变化");
        clearSuggestions();
        libraryPending.current = !execute;
        inputNeedsSnapshot.current = false;
        try {
          await command("terminal_input", {
            id: session,
            input: { type: "input", data: paste + (execute ? "\r" : "") },
          });
        } catch (error) {
          if (session === id.current) libraryPending.current = false;
          throw error;
        }
      };
    },
    focus() {
      terminal.current?.focus();
    },
    context() {
      const instance = terminal.current;
      if (!instance || !id.current) throw new Error("请先建立 SSH 连接");
      const buffer = instance.buffer.active;
      const lines: string[] = [];
      for (
        let index = Math.max(0, buffer.length - 300);
        index < buffer.length;
        index++
      )
        lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
      const cursor =
        buffer
          .getLine(buffer.baseY + buffer.cursorY)
          ?.translateToString(true) ?? "";
      const prompt = cursor.match(/^[\w.-]+@[\w.-]+:(.*?)\s*[$#]\s?(.*)$/);
      return {
        terminalId: id.current,
        recentOutput: redactContext(lines.join("\n")).trim().slice(-12000),
        selectedText: redactContext(instance.getSelection()).slice(0, 8000),
        currentCommand: redactContext(
          prompt?.[2] || inputBuffer.current || lastCommand.current,
        ).slice(0, 4000),
        cwd: prompt?.[1] ?? "",
      };
    },
    async execute(commandText) {
      if (!id.current || status !== "connected" || commandCapture.current || libraryPending.current)
        throw new Error("终端未连接或正在自动排查");
      if (
        !commandText.trim() ||
        commandText.length > 4000 ||
        hasControlCharacters(commandText)
      )
        throw new Error("请输入不含控制符的单行命令");
      if (terminal.current?.buffer.active.type !== "normal")
        throw new Error("请退出交互式程序后再执行命令");
      const visibleCommand = terminal.current
        ? visibleShellCommand(terminal.current)
        : "";
      if (inputBuffer.current.trim() || visibleCommand.trim())
        throw new Error("终端存在未提交的输入，请先清空");
      commandTitleActive.current = true;
      commandTitleRevision.current = shellTitleRevision.current;
      titleUpdateRef.current?.(cleanTerminalTitle(commandText));
      await command("terminal_input", {
        id: id.current,
        input: {
          type: "input",
          data: `${commandText}\r`,
          command: commandText,
        },
      });
      inputBuffer.current = "";
      inputNeedsSnapshot.current = false;
      lastCommand.current = commandText;
      recordCommand(commandText);
      terminal.current?.focus();
    },
    async executeAndCapture(commandText, signal) {
      if (target.mode === "shell")
        throw new Error("自动排查需要已连接的 SSH 终端");
      if (!id.current || statusRef.current !== "connected") {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("SSH 终端仍在连接，请稍后重试")),
            5000,
          );
          readyWaiters.current.push(() => {
            clearTimeout(timer);
            resolve();
          });
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      }
      const sessionId = id.current;
      if (!sessionId || statusRef.current !== "connected")
        throw new Error("自动排查需要已连接的 SSH 终端");
      if (!isAutomaticReadOnly(commandText))
        throw new Error("该命令不符合自动排查的只读规则");
      if (inputBuffer.current.trim() || commandCapture.current || libraryPending.current)
        throw new Error("终端存在未完成的输入或排查命令，请等待完成");
      if (terminal.current?.buffer.active.type !== "normal")
        throw new Error("请退出交互式程序后再自动排查");
      if (!terminal.current || !visibleShellPrompt(terminal.current))
        throw new Error(
          "无法确认终端处于空闲的 Shell 提示符，请等待命令结束后重试",
        );
      signal?.throwIfAborted();
      const capture = {
        text: "",
        decoder: new TextDecoder(),
        updatedAt: 0,
        failure: undefined as string | undefined,
      };
      commandCapture.current = capture;
      commandTitleActive.current = true;
      commandTitleRevision.current = shellTitleRevision.current;
      titleUpdateRef.current?.(cleanTerminalTitle(commandText));
      const started = Date.now();
      let sent = false;
      try {
        await command("terminal_input", {
          id: sessionId,
          input: {
            type: "input",
            data: commandText + "\r",
            command: commandText,
          },
        });
        sent = true;
        lastCommand.current = commandText;
        while (Date.now() - started < 30_000) {
          signal?.throwIfAborted();
          if (id.current !== sessionId || statusRef.current !== "connected")
            throw new Error("排查终端已断开或重连");
          if (capture.failure) throw new Error(capture.failure);
          // Match Web's bounded output-stability capture, using only new stream data.
          if (
            capture.text &&
            hasDiagnosticPrompt(capture.text) &&
            Date.now() - started >= 1200 &&
            Date.now() - capture.updatedAt >= 900 &&
            terminal.current &&
            visibleShellPrompt(terminal.current)
          )
            return cleanDiagnosticOutput(
              capture.text + capture.decoder.decode(),
              commandText,
            );
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error("排查命令输出等待超时，已停止继续采集");
      } catch (error) {
        if (
          sent &&
          id.current === sessionId &&
          statusRef.current === "connected" &&
          !capture.failure
        )
          await command("terminal_input", {
            id: sessionId,
            input: { type: "input", data: "\u0003" },
          }).catch(() => {});
        throw error;
      } finally {
        if (commandCapture.current === capture) commandCapture.current = null;
      }
    },
    async insert(commandText) {
      if (!id.current || status !== "connected")
        throw new Error("终端未连接，无法填入命令");
      if (
        !commandText ||
        commandText.length > 4000 ||
        hasControlCharacters(commandText)
      )
        throw new Error("仅支持填入不含控制符的单行命令");
      if (terminal.current?.buffer.active.type !== "normal")
        throw new Error("请退出交互式程序后再填入命令");
      const visibleCommand = terminal.current
        ? visibleShellCommand(terminal.current)
        : "";
      if (libraryPending.current || inputBuffer.current.trim() || visibleCommand.trim())
        throw new Error("请先清空终端中正在输入的命令");
      await command("terminal_input", {
        id: id.current,
        input: { type: "input", data: commandText },
      });
      inputBuffer.current = commandText;
      inputNeedsSnapshot.current = false;
      terminal.current?.focus();
    },
    async send(text) {
      const instance = terminal.current;
      if (!id.current || status !== "connected" || !instance)
        throw new Error("终端未连接");
      if (!text) throw new Error("发送内容为空");
      // Shortcuts send keystrokes, not a bracketed paste.
      const send = (value: string) =>
        instance.input(value.replace(/\r?\n/g, "\r"), true);
      if (inspectInput(text).preview) preview("快捷发送", text, send);
      else send(text);
    },
  }));
  useEffect(() => {
    if (!container.current) return;
    let disposed = false;
    let closed = false;
    inputBuffer.current = "";
    lastCommand.current = "";
    const instance = new Terminal({
      cursorBlink: true,
      fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
      fontSize: preferencesRef.current.fontSize,
      lineHeight: 1.25,
      scrollback: preferencesRef.current.scrollback,
      overviewRuler: { width: 6 },
      theme: terminalThemeRef.current,
      // SearchAddon uses xterm's decoration API to highlight and scroll to matches.
      allowProposedApi: true,
    });
    const addon = new FitAddon();
    const search = new SearchAddon();
    instance.loadAddon(addon);
    instance.loadAddon(search);
    instance.open(container.current);
    addon.fit();
    terminal.current = instance;
    fit.current = addon;
    searchAddon.current = search;
    highlighter.current = new TerminalHighlighter(
      instance,
      preferencesRef.current.terminalHighlight ?? true,
      visibleRef.current,
      terminalThemeRef.current,
      preferencesRef.current.terminalHighlightRules,
    );
    const onSearchResults = search.onDidChangeResults((result) => {
      setSearchResult({ index: result.resultIndex, count: result.resultCount });
    });
    shellTitleRef.current = null;
    shellTitleRevision.current = 0;
    commandTitleRevision.current = 0;
    commandTitleActive.current = false;
    const onTerminalTitle = instance.onTitleChange((title) => {
      const clean = cleanTerminalTitle(title);
      shellTitleRevision.current++;
      shellTitleRef.current = clean || null;
      titleUpdateRef.current?.(clean || null);
    });
    let suggestionFrame: number | null = null;
    const scheduleSuggestions = () => {
      if (
        suggestionFrame !== null ||
        !activeRef.current ||
        !visibleRef.current ||
        document.hidden
      )
        return;
      suggestionFrame = requestAnimationFrame(() => {
        suggestionFrame = null;
        syncSuggestionsRef.current();
      });
    };
    const onWriteParsed = instance.onWriteParsed(() => {
      if (commandTitleActive.current) {
        const prompt = visibleShellPrompt(instance);
        if (prompt) {
          commandTitleActive.current = false;
          const title =
            shellTitleRevision.current > commandTitleRevision.current
              ? shellTitleRef.current
              : target.mode === "shell"
                ? `${baseTitle} · ${prompt}`
                : `${prompt} (SSH)`;
          titleUpdateRef.current?.(title);
        }
      }
      scheduleSuggestions();
    });
    const onCursorMove = instance.onCursorMove(() => {
      scheduleSuggestions();
    });
    instance.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      if (event.isComposing || event.keyCode === 229) return true;
      const currentSuggestions = suggestionsRef.current;
      if (!currentSuggestions.length) return true;
      const hasModifier = event.ctrlKey || event.metaKey || event.altKey;

      if (!hasModifier && !event.shiftKey && event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        const nextIndex =
          (activeSuggestionRef.current + 1) % currentSuggestions.length;
        activeSuggestionRef.current = nextIndex;
        setActiveSuggestion(nextIndex);
        return false;
      }
      if (!hasModifier && !event.shiftKey && event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const nextIndex =
          (activeSuggestionRef.current - 1 + currentSuggestions.length) %
          currentSuggestions.length;
        activeSuggestionRef.current = nextIndex;
        setActiveSuggestion(nextIndex);
        return false;
      }
      if (!hasModifier && !event.shiftKey && event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        const chosen =
          currentSuggestions[activeSuggestionRef.current] ??
          currentSuggestions[0];
        if (chosen) acceptSuggestionRef.current(chosen, false);
        return false;
      }
      if (
        !hasModifier &&
        !event.shiftKey &&
        event.key === "ArrowRight" &&
        suggestionInputRef.current.atEnd
      ) {
        event.preventDefault();
        event.stopPropagation();
        const chosen =
          currentSuggestions[activeSuggestionRef.current] ??
          currentSuggestions[0];
        if (chosen) acceptSuggestionRef.current(chosen, false);
        return false;
      }
      if (!hasModifier && event.shiftKey && event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        const chosen =
          currentSuggestions[activeSuggestionRef.current] ??
          currentSuggestions[0];
        if (chosen) acceptSuggestionRef.current(chosen, true);
        return false;
      }
      if (!hasModifier && !event.shiftKey && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismissedInputRef.current = suggestionInputRef.current.query;
        clearSuggestions();
        return false;
      }
      if (!hasModifier && !event.shiftKey && event.key === "Enter") {
        dismissedInputRef.current = "";
        clearSuggestions();
        return true;
      }
      return true;
    });

    // Serialize writes so separate IPC tasks cannot reorder keystrokes or resize events.
    let writes: Promise<unknown> = Promise.resolve();
    function send(input: Record<string, unknown>) {
      const current = id.current;
      if (!current || disposed) return;
      writes = writes
        .then(() => {
          if (!disposed && id.current === current)
            return command("terminal_input", { id: current, input });
        })
        .catch((error) => {
          if (!disposed && id.current === current) {
            setStatus("error");
            toast.error(errorMessage(error), { id: "terminal-input" });
          }
        });
    }
    function sendText(data: string, snapshot?: string) {
      // Stay below the native 64 KiB limit even for four-byte code points.
      const chunks = data.match(/.{1,8192}/gsu) ?? [];
      chunks.forEach((chunk, index) =>
        send({
          type: "input",
          data: chunk,
          ...(snapshot && index === chunks.length - 1
            ? { command: snapshot }
            : {}),
        }),
      );
    }
    const onData = instance.onData((data) => {
      // No live session (connecting, reconnecting or disconnected): swallow
      // the keystroke instead of queueing it for a connection that is gone.
      if (!id.current) return;
      if (commandCapture.current) {
        toast.info("自动排查采集中，请等待或在 AI 面板中停止", {
          id: "diagnosis-input",
        });
        return;
      }
      if (libraryPending.current) {
        if (["\r", "\n", "\u0003", "\u0015"].includes(data)) {
          libraryPending.current = false;
          inputBuffer.current = "";
          inputNeedsSnapshot.current = false;
        }
        sendText(data);
        return;
      }
      if (
        target.mode !== "shell" &&
        data === "\r" &&
        instance.buffer.active.type === "normal"
      ) {
        try {
          const transfer = transferCommand(
            inputBuffer.current,
            preferencesRef.current.uploadCommand ?? "cl-u",
            preferencesRef.current.downloadCommand ?? "cl-d",
          );
          if (transfer) {
            send({ type: "input", data: "\u0015" });
            inputBuffer.current = "";
            if (!transfer.path.startsWith("/")) {
              const line =
                instance.buffer.active
                  .getLine(
                    instance.buffer.active.baseY +
                      instance.buffer.active.cursorY,
                  )
                  ?.translateToString(true) ?? "";
              const cwd = line.match(/^[\w.-]+@[\w.-]+:(\/.*?)\s*[$#]/)?.[1];
              setTransferPath({
                ...transfer,
                path: cwd
                  ? `${cwd.replace(/\/$/, "")}/${transfer.path === "." ? "" : transfer.path}`
                  : transfer.path === "."
                    ? "/"
                    : transfer.path,
              });
            } else void performTransfer(transfer);
            return;
          }
        } catch (error) {
          send({ type: "input", data: "\u0015" });
          inputBuffer.current = "";
          toast.error(errorMessage(error));
          return;
        }
      }

      const visible =
        data === "\r" && inputNeedsSnapshot.current
          ? visibleShellCommand(instance)
          : "";
      if (data.includes("\r") || data.includes("\n")) {
        const submitted = visible || inputBuffer.current.trim();
        if (submitted) {
          commandTitleActive.current = true;
          commandTitleRevision.current = shellTitleRevision.current;
          titleUpdateRef.current?.(cleanTerminalTitle(submitted));
        }
      }
      if (data.includes("\x1b") || data.includes("\t"))
        inputNeedsSnapshot.current = true;
      let pending = "";
      // oxlint-disable-next-line eslint/no-control-regex
      const clean = data.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
      if (!data.includes("\x1b")) {
        for (const char of clean) {
          pending += char;
          if (char === "\r" || char === "\n") {
            const currentLine =
              instance.buffer.active
                .getLine(
                  instance.buffer.active.baseY + instance.buffer.active.cursorY,
                )
                ?.translateToString(true) ?? "";
            const snapshot = visible || inputBuffer.current.trim();
            if (snapshot) {
              lastCommand.current = snapshot;
              if (
                instance.buffer.active.type === "normal" &&
                !isSensitiveTerminalPrompt(currentLine)
              ) {
                recordCommand(snapshot);
              }
            }
            inputBuffer.current = "";
            inputNeedsSnapshot.current = false;
            sendText(pending, snapshot);
            pending = "";
          } else if (char === "\u007f" || char === "\b")
            inputBuffer.current = inputBuffer.current.slice(0, -1);
          else if (char === "\u0015" || char === "\u0003")
            inputBuffer.current = "";
          else if (char >= " ") inputBuffer.current += char;
        }
      } else {
        pending = data;
      }
      if (pending) sendText(pending);
    });
    const onResize = instance.onResize(({ cols, rows }) =>
      send({ type: "resize", cols, rows }),
    );
    const observer = new ResizeObserver(() => {
      if (container.current?.clientWidth && container.current.clientHeight)
        addon.fit();
    });
    // xterm pauses its renderer while hidden. Fit only after it has resumed,
    // otherwise the viewport can keep the previous pane's scroll dimensions.
    const visibility = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      if (entry?.isIntersecting) observer.observe(entry.target);
      else observer.disconnect();
    });
    visibility.observe(container.current);

    let connecting = false;
    let disconnectReason: string | null = null;
    // Each attempt gets its own event handler: a closed/error event from the
    // previous session must not overwrite the state of a newer connection.
    let generation = 0;

    function handleEvent(event: TerminalEvent) {
      if (disposed) return;
      if (event.type === "output") {
        const capture = commandCapture.current;
        if (capture) {
          capture.text = (
            capture.text +
            capture.decoder.decode(new Uint8Array(event.data), {
              stream: true,
            })
          ).slice(-64000);
          capture.updatedAt = Date.now();
        }
        instance.write(new Uint8Array(event.data));
      } else if (event.type === "closed") {
        closed = true;
        id.current = null;
        if (disconnectReason) {
          // The reason was already printed and is shown in the status bar;
          // keep the pane in the disconnected state so 重新连接 stays reachable.
          instance.writeln("\r\n\x1b[90m── 连接已断开 ──\x1b[0m");
        } else {
          setStatus("closed");
          instance.writeln("\r\n\x1b[90m── 会话已结束 ──\x1b[0m");
        }
      } else if (event.type === "status") {
        // Keep intermediate connection progress out of the terminal buffer.
        if (!event.data.includes("connected")) return;
        instance.writeln(`\x1b[90m${event.data}\x1b[0m`);
        if (
          event.data.includes("ssh session connected") ||
          event.data.includes("local shell connected")
        )
          setStatus("connected");
      } else {
        if (commandCapture.current) commandCapture.current.failure = event.data;
        instance.writeln(`\x1b[31m${event.data}\x1b[0m`);
        // Stop input immediately, before the session thread reports closure.
        disconnectReason = event.data;
        id.current = null;
        setFailure(event.data);
        setStatus("error");
      }
    }

    // One connection attempt. Reused by the mount path and by the 重新连接
    // button: the xterm instance, its scrollback and the pane size survive,
    // while authentication, jump hosts and host-key checks run again from
    // scratch because the backend opens a brand new session.
    function connect(reconnect: boolean) {
      if (disposed || connecting) return;
      const attempt = ++generation;
      connecting = true;
      libraryPending.current = false;
      closed = false;
      disconnectReason = null;
      setFailure(null);
      setStatus("connecting");
      // A previous session may still be registered when the UI decided to
      // reconnect (for example after a failed input write); close it first so
      // two live sessions can never back the same tab.
      const stale = id.current;
      id.current = null;
      if (stale)
        void command("terminal_close", { id: stale }).catch(() => {});
      if (reconnect) {
        setReconnecting(true);
        // The new shell must opt into bracketed paste for itself.
        instance.write("\x1b[?2004l");
        // 只留一行分隔标记，说明"这之后是新会话"；具体说明走浮层提示，
        // 不要用彩色长句污染终端回滚缓冲。
        instance.writeln(
          `\r\n\x1b[90m── 重新连接 ${baseTitle} ──\x1b[0m`,
        );
      } else {
        const hint =
          target.mode === "shell"
            ? "Starting local shell..."
            : "Connecting to SSH host...";
        instance.writeln("Welcome to Pixiu Shell!");
        instance.writeln(`\x1b[36m${hint}\x1b[0m`);
        instance.writeln("");
      }
      void openTerminal(target, instance.cols, instance.rows, (event) => {
        if (generation === attempt) handleEvent(event);
      })
        .then((sessionId) => {
          if (disposed || closed || generation !== attempt) {
            void command("terminal_close", { id: sessionId }).catch(() => {});
            return;
          }
          id.current = sessionId;
          setStatus("connected");
          // The pane may have been resized while the tab was disconnected,
          // and xterm keeps the new size instead of the old PTY's.
          void command("terminal_input", {
            id: sessionId,
            input: {
              type: "resize",
              cols: instance.cols,
              rows: instance.rows,
            },
          }).catch(() => {});
          if (reconnect)
            setNotice({ tone: "success", text: "已重新连接" });
          if (activeRef.current && document.activeElement === document.body)
            instance.focus();
        })
        .catch((error) => {
          if (disposed || generation !== attempt) return;
          const message = errorMessage(error);
          disconnectReason = message;
          setFailure(message);
          setStatus("error");
          instance.writeln(`\r\n\x1b[31m${message}\x1b[0m`);
        })
        .finally(() => {
          connecting = false;
          if (!disposed) setReconnecting(false);
        });
    }

    reconnectRef.current = () => connect(true);
    // React development replay must not create two native SSH sessions.
    queueMicrotask(() => connect(false));
    return () => {
      disposed = true;
      reconnectRef.current = () => {};
      visibility.disconnect();
      observer.disconnect();
      onData.dispose();
      onResize.dispose();
      onSearchResults.dispose();
      onTerminalTitle.dispose();
      onWriteParsed.dispose();
      onCursorMove.dispose();
      if (suggestionFrame !== null) cancelAnimationFrame(suggestionFrame);
      highlighter.current?.dispose();
      highlighter.current = null;
      clearSuggestions();
      const current = id.current;
      id.current = null;
      if (current)
        void command("terminal_close", { id: current }).catch((error) =>
          toast.error(errorMessage(error)),
        );
      instance.dispose();
      terminal.current = null;
      fit.current = null;
      searchAddon.current = null;
    };
  }, [target, performTransfer, baseTitle, recordCommand, clearSuggestions]);

  useEffect(() => {
    if (searchOpen) {
      const frame = requestAnimationFrame(() => searchInput.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [searchOpen]);
  function closeSearch() {
    searchTextRef.current = "";
    setSearchText("");
    setSearchResult(null);
    setSearchOpen(false);
    searchAddon.current?.clearDecorations();
    terminal.current?.focus();
  }
  function updateSearch(
    value: string,
    direction: "next" | "previous" = "next",
  ) {
    searchTextRef.current = value;
    setSearchText(value);
    if (!value) {
      searchAddon.current?.clearDecorations();
      setSearchResult(null);
      return;
    }
    const options = {
      decorations: searchDecorations,
    } as const;
    const found =
      direction === "previous"
        ? searchAddon.current?.findPrevious(value, options)
        : searchAddon.current?.findNext(value, options);
    if (found === false) setSearchResult({ index: -1, count: 0 });
  }

  useLayoutEffect(() => {
    const alreadyVisible = visible && visibleRef.current;
    visibleRef.current = visible;
    terminalThemeRef.current = terminalTheme;
    const instance = terminal.current;
    if (!instance) return;
    instance.options.theme = terminalTheme;
    instance.options.fontSize = preferences.fontSize;
    instance.options.scrollback = preferences.scrollback;
    if (alreadyVisible) fit.current?.fit();
  }, [terminalTheme, preferences.fontSize, preferences.scrollback, visible]);

  useEffect(() => {
    highlighter.current?.configure(
      preferences.terminalHighlight ?? true,
      visible,
      terminalTheme,
      preferences.terminalHighlightRules,
    );
  }, [
    terminalTheme,
    preferences.terminalHighlight,
    preferences.terminalHighlightRules,
    visible,
  ]);

  useEffect(() => {
    const search = searchAddon.current;
    search?.clearDecorations();
    if (searchTextRef.current) {
      search?.findNext(searchTextRef.current, {
        incremental: true,
        decorations: searchDecorations,
      });
    }
  }, [searchDecorations]);

  useEffect(() => {
    if (
      active &&
      visible &&
      !document.activeElement?.closest(".terminal-search-bar")
    )
      terminal.current?.focus();
    syncSuggestionsRef.current();
  }, [active, visible]);
  const showSuggestions =
    active &&
    status === "connected" &&
    !searchOpen &&
    suggestions.length > 0 &&
    suggestionPosition !== null;
  useEffect(() => {
    suggestionsRef.current = showSuggestions ? suggestions : [];
  }, [showSuggestions, suggestions]);

  function renderHighlightedCommand(commandText: string, query: string) {
    const needle = query.trim();
    if (!needle) return commandText;
    const index = commandText.toLowerCase().indexOf(needle.toLowerCase());
    if (index < 0) return commandText;
    return (
      <>
        {commandText.slice(0, index)}
        <span className="terminal-history-suggest__match">
          {commandText.slice(index, index + needle.length)}
        </span>
        {commandText.slice(index + needle.length)}
      </>
    );
  }
  return (
    <div
      className="terminal-pane"
      onKeyDownCapture={(event) => {
        if (
          !event.nativeEvent.isComposing &&
          shortcutMatches(event.nativeEvent, terminalFindKey)
        ) {
          event.preventDefault();
          event.stopPropagation();
          setSearchOpen(true);
          // Repeated Find must focus an already-open input after shell input.
          searchInput.current?.focus();
        }
      }}
      data-font-size={preferences.fontSize}
      data-terminal-search-match={searchResult?.count ? "true" : "false"}
      style={
        {
          "--terminal-background": terminalTheme.background,
          background: "var(--terminal-background)",
        } as CSSProperties
      }
    >
      {review && (
        <TerminalInputReview
          kind={review.kind}
          initial={review.initial}
          targets={[reviewTarget]}
          bracketed={review.bracketed}
          onRestoreFocus={() => {
            if (
              activeRef.current &&
              visibleRef.current &&
              id.current === review.session &&
              statusRef.current === "connected" &&
              document.activeElement === document.body
            )
              terminal.current?.focus();
          }}
          onCancel={() => setReview(null)}
          onConfirm={(value, fillOnly) => {
            if (
              !active ||
              review.session !== id.current ||
              statusRef.current !== "connected" ||
              commandCapture.current
            ) {
              setReview(null);
              toast.error("终端会话已变化或正在自动排查，未发送内容");
              return;
            }
            // The foreground program can change modes while the dialog is open.
            if (
              fillOnly &&
              /[\r\n\t]/.test(value) &&
              (review.kind !== "粘贴" ||
                !supportsBracketedPaste(terminal.current))
            ) {
              setReview({ ...review, bracketed: false });
              return;
            }
            setReview(null);
            review.submit(value, fillOnly);
          }}
        />
      )}
      {searchOpen ? (
        <div
          className="terminal-search-bar"
          role="search"
          aria-label="搜索终端文本"
        >
          <Search />
          <input
            data-terminal-search="true"
            ref={searchInput}
            aria-label="搜索终端文本"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="搜索终端文本"
            value={searchText}
            onChange={(event) => updateSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape" || event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                if (event.key === "Escape") closeSearch();
                else
                  updateSearch(
                    searchText,
                    event.shiftKey ? "previous" : "next",
                  );
              }
            }}
          />
          <span className="terminal-search-count" aria-live="polite">
            {searchText
              ? searchResult?.count
                ? `${searchResult.index + 1}/${searchResult.count}`
                : "未找到"
              : ""}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="上一个匹配"
            onClick={() => updateSearch(searchText, "previous")}
          >
            <ChevronUp />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="下一个匹配"
            onClick={() => updateSearch(searchText)}
          >
            <ChevronDown />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="关闭终端搜索"
            onClick={closeSearch}
          >
            <X />
          </Button>
        </div>
      ) : null}
      <Dialog
        open={!!transferPath}
        onOpenChange={(open) => {
          if (!open) setTransferPath(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {transferPath?.direction === "upload" ? "上传文件" : "下载文件"}
            </DialogTitle>
            <DialogDescription>
              请确认远端绝对路径，然后选择本地文件。未识别出当前目录时需要手动指定。
            </DialogDescription>
          </DialogHeader>
          <Input
            aria-label="快捷传输远端路径"
            value={transferPath?.path ?? ""}
            onChange={(e) =>
              setTransferPath((current) =>
                current ? { ...current, path: e.target.value } : null,
              )
            }
          />
          <Button
            disabled={!transferPath?.path.startsWith("/")}
            onClick={() => {
              if (transferPath) {
                void performTransfer(transferPath);
                setTransferPath(null);
              }
            }}
          >
            选择本地文件
          </Button>
        </DialogContent>
      </Dialog>
      {status === "error" || status === "closed" || reconnecting ? (
        <div
          className="terminal-connection"
          data-state={reconnecting ? "reconnecting" : status}
          role="alert"
        >
          <span
            className="terminal-connection__text"
            title={reconnecting ? undefined : (failure ?? undefined)}
          >
            {reconnecting
              ? "正在重新连接，暂不接受输入…"
              : status === "error"
                ? (failure ?? "连接已断开")
                : target.mode === "shell"
                  ? "本机终端已退出"
                  : "远程会话已结束"}
          </span>
          {reconnecting ? null : (
            <button
              type="button"
              className="terminal-connection__action"
              onClick={() => reconnectRef.current()}
            >
              重新连接
            </button>
          )}
        </div>
      ) : null}
      <div
        ref={surfaceRef}
        className="terminal-surface"
        aria-label={target.mode === "shell" ? "本机终端" : "SSH 终端"}
        onPointerDown={() => {
          if (!searchOpen) return;
          requestAnimationFrame(() => terminal.current?.focus());
        }}
      >
        <TerminalCommandMenu
          terminal={terminal}
          session={id}
          active={active}
          shortcuts={preferences.shortcuts}
          onCommands={onCommands}
          onPaste={(text) => {
            const instance = terminal.current;
            if (!activeRef.current || review || !instance) return;
            if (inspectInput(text).preview)
              preview("粘贴", text, (value) => instance.paste(value));
            else instance.paste(text);
          }}
        >
          <div
            ref={container}
            className="terminal-host"
            onPasteCapture={(event) => {
              const text = event.clipboardData.getData("text/plain");
              if (!inspectInput(text).preview && active && !review) return;
              // Stop both xterm's textarea and root listeners before they send.
              event.preventDefault();
              event.stopPropagation();
              const instance = terminal.current;
              if (!active || review || !instance) return;
              preview("粘贴", text, (value) => instance.paste(value));
            }}
          />
        </TerminalCommandMenu>
        {notice ? (
          <div className="terminal-notice" data-tone={notice.tone} role="status">
            {notice.text}
          </div>
        ) : null}
        {showSuggestions && suggestionPosition ? (
          <div
            className="terminal-history-suggest"
            role="listbox"
            aria-label="历史命令快捷提示"
            data-placement={suggestionPosition.placement}
            style={{
              left: `${suggestionPosition.left}px`,
              maxWidth: `${suggestionPosition.maxWidth}px`,
              ...(suggestionPosition.top !== undefined
                ? { top: `${suggestionPosition.top}px` }
                : {}),
              ...(suggestionPosition.bottom !== undefined
                ? { bottom: `${suggestionPosition.bottom}px` }
                : {}),
            }}
            onMouseDown={(event) => event.preventDefault()}
          >
            <div className="terminal-history-suggest__list">
              {suggestions.map((entry, index) => {
                const selected = index === activeSuggestion;
                return (
                  <div
                    key={`${entry.id}-${entry.command}`}
                    role="option"
                    aria-selected={selected}
                    className="terminal-history-suggest__item"
                    onMouseEnter={() => {
                      activeSuggestionRef.current = index;
                      setActiveSuggestion(index);
                    }}
                    onClick={() => acceptSuggestion(entry, false)}
                    onDoubleClick={() => acceptSuggestion(entry, true)}
                  >
                    {entry.source === "preset" ? (
                      <Zap className="terminal-history-suggest__icon terminal-history-suggest__icon--preset" />
                    ) : (
                      <History className="terminal-history-suggest__icon" />
                    )}
                    <code
                      className="terminal-history-suggest__cmd"
                      title={entry.command}
                    >
                      {renderHighlightedCommand(entry.command, suggestionQuery)}
                    </code>
                    <span className="terminal-history-suggest__meta">
                      {entry.source === "preset" ? (
                        <>
                          {entry.description ? (
                            <span className="terminal-history-suggest__desc">
                              {entry.description}
                            </span>
                          ) : null}
                          <span className="terminal-history-suggest__badge">
                            常用
                          </span>
                        </>
                      ) : (
                        <>
                          {!entry.sameScope ? (
                            <span className="terminal-history-suggest__host">
                              {entry.hostName}
                            </span>
                          ) : null}
                          <span>
                            {entry.useCount > 1
                              ? `${entry.useCount}次`
                              : formatHistoryTime(entry.lastUsedAt)}
                          </span>
                        </>
                      )}
                    </span>
                    <span className="terminal-history-suggest__actions">
                      <button
                        type="button"
                        className="terminal-history-suggest__btn"
                        aria-label={`执行 ${entry.command}`}
                        title="填入并执行 (Shift+Enter)"
                        onClick={(event) => {
                          event.stopPropagation();
                          acceptSuggestion(entry, true);
                        }}
                      >
                        <CornerDownLeft />
                      </button>
                      {entry.source === "history" ? (
                        <button
                          type="button"
                          className="terminal-history-suggest__btn terminal-history-suggest__btn--delete"
                          aria-label={`移除 ${entry.command}`}
                          title="从历史中移除"
                          onClick={(event) => {
                            event.stopPropagation();
                            void deleteCommandHistory(
                              entry.id,
                              !entry.sameScope,
                            ).catch((error) =>
                              toast.error(errorMessage(error)),
                            );
                          }}
                        >
                          <X />
                        </button>
                      ) : null}
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="terminal-history-suggest__footer">
              <span>
                <kbd>Tab</kbd> / <kbd>→</kbd> 补全
              </span>
              <span>
                <kbd>↑</kbd>
                <kbd>↓</kbd> 切换
              </span>
              <span>
                <kbd>Shift+Enter</kbd> 执行
              </span>
              <span>
                <kbd>Esc</kbd> 关闭
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
