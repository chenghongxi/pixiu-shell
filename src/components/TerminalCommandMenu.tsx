import { useRef, useState, type ReactElement, type RefObject } from "react";
import { ContextMenu } from "radix-ui";
import { ChevronRight } from "lucide-react";
import { toast } from "sonner";
import type { Terminal } from "@xterm/xterm";
import { errorMessage } from "@/lib/api";
import { useCommandLibrary, type LibraryCommand } from "@/lib/command-library";

export function TerminalCommandMenu({
  terminal,
  session,
  active,
  onCommands,
  onPaste,
  children,
}: {
  terminal: RefObject<Terminal | null>;
  session: RefObject<string | null>;
  active: boolean;
  onCommands: (item?: LibraryCommand) => void;
  onPaste: (text: string) => void;
  children: ReactElement;
}) {
  const [selection, setSelection] = useState("");
  const opened = useRef<string | null>(null);
  const restore = useRef(true);
  function valid() {
    if (active && opened.current && opened.current === session.current)
      return true;
    toast.error("终端未连接或会话已变化");
    return false;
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
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        {active && (
          <ContextMenu.Content
            className="dropdown-menu-content"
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
              onSelect={() => {
                void navigator.clipboard
                  .writeText(selection)
                  .catch((e) => toast.error(errorMessage(e)));
              }}
            >
              复制
            </ContextMenu.Item>
            <ContextMenu.Item
              className="dropdown-menu-item"
              onSelect={() => {
                const id = opened.current;
                void navigator.clipboard
                  .readText()
                  .then((text) => {
                    if (text && id === opened.current && valid()) onPaste(text);
                  })
                  .catch((e) => toast.error(errorMessage(e)));
              }}
            >
              粘贴
            </ContextMenu.Item>
            <ContextMenu.Sub>
              <ContextMenu.SubTrigger className="dropdown-menu-item">
                常用命令
                <ChevronRight size={14} />
              </ContextMenu.SubTrigger>
              <ContextMenu.Portal>
                <ContextMenu.SubContent className="dropdown-menu-content">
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
