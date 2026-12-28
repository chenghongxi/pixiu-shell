import { useRef, useState, type ReactElement, type RefObject } from "react";
import { ContextMenu } from "radix-ui";
import { ChevronRight, Clipboard, Copy, Library } from "lucide-react";
import { toast } from "sonner";
import type { Terminal } from "@xterm/xterm";
import { errorMessage } from "@/lib/api";
import {
  effectiveShortcuts,
  shortcutLabel,
  shortcutMatches,
} from "@/lib/shortcuts";
import {
  commandIntents,
  redactContext,
  type CommandTask,
} from "@/lib/terminal-ai";
import { useCommandLibrary, type LibraryCommand } from "@/lib/command-library";
import { AssistantIcon } from "./MonitorIcon";

const menuClass = "dropdown-menu-content terminal-command-menu";

function shortcutProps(binding: string) {
  if (!binding) return {};
  return {
    "aria-keyshortcuts": binding.replace("Ctrl", "Control"),
    title: shortcutLabel(binding),
  };
}

export function TerminalCommandMenu({
  terminal,
  session,
  active,
  shortcuts,
  onCommands,
  onAiCommand,
  onPaste,
  children,
}: {
  terminal: RefObject<Terminal | null>;
  session: RefObject<string | null>;
  active: boolean;
  shortcuts: Record<string, string>;
  onCommands: (item?: LibraryCommand) => void;
  onAiCommand: (task: CommandTask) => void;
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
  async function copy(text: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function paste(id: string | null, source?: HTMLElement) {
    try {
      const text = await navigator.clipboard.readText();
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
            <ContextMenu.Item
              className="dropdown-menu-item"
              disabled={!selection}
              {...shortcutProps(terminalCopy)}
              onSelect={() => void copy(selection)}
            >
              <Copy />
              复制
            </ContextMenu.Item>
            <ContextMenu.Item
              className="dropdown-menu-item"
              {...shortcutProps(terminalPaste)}
              onSelect={() => void paste(opened.current)}
            >
              <Clipboard />
              粘贴
            </ContextMenu.Item>
            <ContextMenu.Separator className="mx-1 my-1 h-px bg-border" />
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
                      onSelect={() => {
                        if (!valid() || !opened.current) return;
                        restore.current = false;
                        onAiCommand({
                          intent,
                          text: selection.trim()
                            ? redactContext(selection)
                            : "",
                          terminalId: opened.current,
                        });
                      }}
                    >
                      {intent}
                    </ContextMenu.Item>
                  ))}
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
