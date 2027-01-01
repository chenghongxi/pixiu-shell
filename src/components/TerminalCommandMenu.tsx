import { useRef, useState, type ReactElement, type RefObject } from "react";
import { ContextMenu } from "radix-ui";
import { ChevronRight, Clipboard, Copy, FileText, Library, SquareTerminal, CircleAlert } from "lucide-react";
import { toast } from "sonner";
import type { Terminal } from "@xterm/xterm";
import { command, errorMessage } from "@/lib/api";
import {
  effectiveShortcuts,
  shortcutLabel,
  shortcutMatches,
} from "@/lib/shortcuts";
import {
  commandIntents,
  redactContext,
  type AssistantTask,
  type CommandTask,
} from "@/lib/terminal-ai";
import { useCommandLibrary, type LibraryCommand } from "@/lib/command-library";
import { AssistantIcon } from "./MonitorIcon";

const menuClass = "dropdown-menu-content terminal-command-menu";

function ClipboardItem({
  binding,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenu.Item> & { binding: string }) {
  return (
    <ContextMenu.Item
      {...props}
      className="dropdown-menu-item"
      aria-keyshortcuts={binding.replace("Ctrl", "Control") || undefined}
    >
      {children}
      {binding && (
        <kbd
          aria-hidden="true"
          className="ml-auto pl-3 font-sans text-[11px] text-muted-foreground"
        >
          {shortcutLabel(binding)}
        </kbd>
      )}
    </ContextMenu.Item>
  );
}

export function TerminalCommandMenu({
  terminal,
  recording,
  connected,
  session,
  active,
  shortcuts,
  onCommands,
  onBlock,
  onAiCommand,
  onPaste,
  children,
}: {
  terminal: RefObject<Terminal | null>;
  recording: boolean;
  connected: boolean;
  session: RefObject<string | null>;
  active: boolean;
  shortcuts: Record<string, string>;
  onCommands: (item?: LibraryCommand) => void;
  onBlock?: (failed: boolean) => void;
  onAiCommand: (task: AssistantTask) => void;
  onPaste: (text: string) => void;
  children: ReactElement;
}) {
  const { terminalCopy, terminalPaste } = effectiveShortcuts(shortcuts);
  const [selection, setSelection] = useState("");
  const opened = useRef<string | null>(null);
  const restore = useRef(true);
  function valid(id = opened.current) {
    if (active && id && id === session.current) return true;
    toast.error("终端未连接或会话已变化");
    return false;
  }
  function askAssistant(intent?: CommandTask["intent"]) {
    const terminalId = opened.current;
    if (!valid(terminalId) || !terminalId) return;
    restore.current = false;
    onAiCommand(
      intent
        ? {
            intent,
            terminalId,
            text: selection.trim() ? redactContext(selection) : "",
          }
        : { logs: { terminalId, selection } },
    );
  }
  async function copy(text: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function exportLog(selected: boolean) {
    const instance = terminal.current;
    if (!instance || session.current !== opened.current) return;
    try {
      let text = selection;
      if (!selected) {
        const buffer = instance.buffer.normal;
        const lines: string[] = [];
        let length = 0;
        for (let i = 0; i < buffer.length; i++) {
          const line = buffer.getLine(i);
          if (!line) continue;
          const part = line.translateToString(true);
          length += part.length + 1;
          if (length > 32 * 1024 * 1024)
            throw new Error("终端内容过大，请选择部分内容导出");
          if (line.isWrapped && lines.length) lines[lines.length - 1] += part;
          else lines.push(part);
        }
        text = lines.join("\n").trimEnd();
      }
      if (!text.trim()) throw new Error("没有可导出的终端内容");
      if (await command<boolean>("terminal_log_export", { text }))
        toast.success("已导出终端日志");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function paste(id: string | null, source?: HTMLElement) {
    if (!valid(id)) return;
    try {
      const text = await command<string>("terminal_clipboard_text");
      if (!document.hasFocus()) return;
      if (source && !source.contains(document.activeElement)) return;
      if (text && valid(id)) onPaste(text);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  return (
    <ContextMenu.Root
      onOpenChange={(open) => {
        if (!open) return;
        opened.current = session.current;
        restore.current = true;
        setSelection(terminal.current?.getSelection() ?? "");
      }}
    >
      <ContextMenu.Trigger
        asChild
        onKeyDownCapture={(event) => {
          const key = event.nativeEvent;
          if (!active || key.isComposing || key.defaultPrevented) return;
          const copying = shortcutMatches(key, terminalCopy);
          if (!copying && !shortcutMatches(key, terminalPaste)) return;
          if (
            copying &&
            shortcutMatches(key, "Ctrl+C") &&
            !terminal.current?.hasSelection()
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          if (key.repeat) return;
          if (copying) void copy(terminal.current?.getSelection() ?? "");
          else if (session.current)
            void paste(session.current, event.currentTarget);
        }}
      >
        {children}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        {active && (
          <ContextMenu.Content
            className={menuClass}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              if (
                restore.current &&
                active &&
                !document.querySelector('[role="dialog"]')
              )
                terminal.current?.focus();
            }}
          >
            <ClipboardItem
              binding={terminalCopy}
              disabled={!selection}
              onSelect={() => void copy(selection)}
            >
              <Copy />
              复制
            </ClipboardItem>
            <ClipboardItem
              binding={terminalPaste}
              disabled={!connected}
              onSelect={() => void paste(opened.current)}
            >
              <Clipboard />
              粘贴
            </ClipboardItem>
            <ContextMenu.Separator className="mx-1 my-1 h-px bg-border" />
            {connected && onBlock && <>
              <ContextMenu.Item className="dropdown-menu-item" onSelect={() => onBlock(false)}>
                <SquareTerminal />最近命令块
              </ContextMenu.Item>
              <ContextMenu.Item className="dropdown-menu-item" onSelect={() => onBlock(true)}>
                <CircleAlert />定位最近失败
              </ContextMenu.Item>
            </>}
            <ContextMenu.Sub>
              <ContextMenu.SubTrigger className="dropdown-menu-item">
                <AssistantIcon />
                AI 命令助手
                <ChevronRight className="ml-auto" />
              </ContextMenu.SubTrigger>
              <ContextMenu.Portal>
                <ContextMenu.SubContent className={menuClass}>
                  {commandIntents.map((intent) => (
                    <ContextMenu.Item
                      key={intent}
                      className="dropdown-menu-item"
                      disabled={intent !== "按目标生成" && !selection.trim()}
                      onSelect={() => askAssistant(intent)}
                    >
                      {intent}
                    </ContextMenu.Item>
                  ))}
                  <ContextMenu.Item
                    className="dropdown-menu-item"
                    disabled={!selection.trim() || !connected}
                    onSelect={() => askAssistant()}
                  >
                    分析选区
                  </ContextMenu.Item>
                </ContextMenu.SubContent>
              </ContextMenu.Portal>
            </ContextMenu.Sub>
            <ContextMenu.Sub>
              <ContextMenu.SubTrigger className="dropdown-menu-item">
                <Library />
                常用命令
                <ChevronRight className="ml-auto" />
              </ContextMenu.SubTrigger>
              <ContextMenu.Portal>
                <ContextMenu.SubContent className={menuClass}>
                  <Favorites
                    onSelect={(item) => {
                      if (!valid()) return;
                      restore.current = false;
                      onCommands(item);
                      requestAnimationFrame(() => {
                        if (
                          !document.querySelector('[role="dialog"]') &&
                          session.current === opened.current
                        )
                          terminal.current?.focus();
                      });
                    }}
                  />
                </ContextMenu.SubContent>
              </ContextMenu.Portal>
            </ContextMenu.Sub>
            <ContextMenu.Sub>
              <ContextMenu.SubTrigger className="dropdown-menu-item">
                <FileText />
                会话日志
                <ChevronRight className="ml-auto" />
              </ContextMenu.SubTrigger>
              <ContextMenu.Portal>
                <ContextMenu.SubContent className={menuClass}>
                  <ContextMenu.Item
                    className="dropdown-menu-item"
                    disabled={!connected}
                    onSelect={() => {
                      if (!valid()) return;
                      void command("terminal_recording", {
                        id: opened.current,
                        enabled: !recording,
                      }).catch((error) => toast.error(errorMessage(error)));
                    }}
                  >
                    {recording ? "停止记录" : "开始记录"}
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    className="dropdown-menu-item"
                    disabled={!selection.trim()}
                    onSelect={() => void exportLog(true)}
                  >
                    导出选区
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    className="dropdown-menu-item"
                    onSelect={() => void exportLog(false)}
                  >
                    导出滚动缓冲区
                  </ContextMenu.Item>
                </ContextMenu.SubContent>
              </ContextMenu.Portal>
            </ContextMenu.Sub>
          </ContextMenu.Content>
        )}
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

function Favorites({
  onSelect,
}: {
  onSelect: (item?: LibraryCommand) => void;
}) {
  const { items, loaded, error } = useCommandLibrary();
  const favorites = items.filter((item) => item.favorite).slice(0, 10);
  return (
    <>
      {!favorites.length && (
        <ContextMenu.Item className="dropdown-menu-item" disabled>
          {error || (loaded ? "暂无收藏" : "正在加载…")}
        </ContextMenu.Item>
      )}
      {favorites.map((item) => (
        <ContextMenu.Item
          key={item.name}
          title={item.name}
          className="dropdown-menu-item"
          onSelect={() => onSelect(item)}
        >
          {item.name.length > 22 ? `${item.name.slice(0, 22)}…` : item.name}
        </ContextMenu.Item>
      ))}
      <ContextMenu.Item
        className="dropdown-menu-item"
        onSelect={() => onSelect()}
      >
        全部命令…
      </ContextMenu.Item>
    </>
  );
}
