import { useId, useState } from "react";
import {
  Search,
  Server,
  TerminalSquare,
  ArrowUpRight,
  Database,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "./ui/dialog";
import { SearchInput } from "./ui/input";
import { Button } from "./ui/button";
import {
  matchConnections,
  type ConnectionEntry,
} from "@/lib/connection-search";

const sections = {
  session: { icon: TerminalSquare, label: "已打开的终端", action: "切换终端" },
  host: { icon: Server, label: "主机", action: "离线主机" },
  database: { icon: Database, label: "数据库", action: "连接数据库" },
};

export function HostSearch({
  entries: resources,
  onShell,
  onClose,
}: {
  entries: ConnectionEntry[];
  onShell?: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(""),
    [index, setIndex] = useState(0);
  const id = useId();
  const entries = matchConnections(resources, query);
  const selected = Math.min(index, Math.max(0, entries.length - 1));
  function pick(position: number) {
    const entry = entries[position];
    if (entry) {
      onClose();
      entry.open();
    }
  }
  function move(next: number) {
    const position = (next + entries.length) % entries.length;
    setIndex(position);
    document
      .getElementById(`${id}-${position}`)
      ?.scrollIntoView({ block: "nearest" });
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="host-search-dialog"
        style={{
          position: "fixed",
          top: 24,
          right: "auto",
          bottom: 24,
          left: "50%",
          width: "min(700px, calc(100vw - 56px))",
          maxWidth: "min(700px, calc(100vw - 56px))",
          height: "auto",
          maxHeight: "calc(100dvh - 48px)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          transform: "translateX(-50%)",
          translate: "none",
          zIndex: 100,
        }}
        showCloseButton={false}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <DialogTitle className="sr-only">{onShell ? "打开终端" : "快速连接"}</DialogTitle>
        <DialogDescription className="sr-only">
          输入名称、IP、分组或标签，方向键选择，回车连接或切换已有终端。
        </DialogDescription>
        <div className="host-search-input">
          <Search />
          <SearchInput
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={`${id}-results`}
            aria-activedescendant={
              entries.length ? `${id}-${selected}` : undefined
            }
            aria-autocomplete="list"
            aria-label={onShell ? "搜索 SSH 主机与终端" : "搜索主机、数据库与终端"}
            placeholder={onShell
              ? "搜索 SSH 主机、IP、标签或已打开的终端…"
              : "搜索主机、数据库、IP、标签或已打开的终端…"}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (entries.length)
                  move(selected + (event.key === "ArrowDown" ? 1 : -1));
              } else if (event.key === "Enter") {
                event.preventDefault();
                pick(selected);
              }
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <div
          className="host-search-results"
          style={{
            flex: "1 1 auto",
            minHeight: 0,
            maxHeight: "none",
            overflowY: "auto",
          }}
          role="listbox"
          id={`${id}-results`}
          aria-label="搜索结果"
        >
          {entries.map((entry, i) => {
            const { icon: Icon, label, action } = sections[entry.kind];
            return (
              <div key={entry.key}>
                {i === 0 || entries[i - 1].kind !== entry.kind ? (
                  <div className="host-search-section">{label}</div>
                ) : null}
                <button
                  type="button"
                  role="option"
                  tabIndex={-1}
                  id={`${id}-${i}`}
                  aria-selected={i === selected}
                  className="host-search-result"
                  onMouseMove={() => setIndex(i)}
                  onClick={() => pick(i)}
                >
                  <span className={`host-search-symbol ${entry.kind}`}>
                    <Icon />
                  </span>
                  <span>
                    <strong>{entry.name}</strong>
                    <small>{entry.detail}</small>
                  </span>
                  <em>{onShell && entry.kind === "host" ? "连接 SSH" : action}</em>
                  <ArrowUpRight />
                </button>
              </div>
            );
          })}
          {!entries.length ? (
            <p className="host-search-empty">
              {onShell ? "没有匹配的主机或终端" : "没有匹配的主机、数据库或终端"}
            </p>
          ) : null}
        </div>
        <footer>
          {onShell && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                onClose();
                onShell();
              }}
            >
              <TerminalSquare className="size-3.5" />
              本机终端
            </Button>
          )}
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd>选择
          </span>
          <span>
            <kbd>Enter</kbd>连接 / 切换
          </span>
          <small>{entries.length} 个结果</small>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
