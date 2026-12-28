import { useId, useMemo, useRef, useState } from "react";
import {
  Braces,
  Eye,
  EyeOff,
  Library,
  ListChecks,
  Play,
  Search,
  Send,
  Star,
  Terminal,
} from "lucide-react";
import { errorMessage } from "@/lib/api";
import {
  commandAction,
  commandSummary,
  matchesCommand,
  nameKey,
  parameterNames,
  renderTemplate,
  secretParameters,
  useCommandLibrary,
  type LibraryCommand,
} from "@/lib/command-library";
import {
  inspectInput,
  resolveTargets,
  snapshotTargets,
  type TerminalLookup,
  type TerminalWindow,
} from "@/lib/terminal-input";
import { Button } from "./ui/button";
import { SearchInput } from "./ui/input";
import { Alert, AlertDescription } from "./ui/alert";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { InputReviewCode } from "./TerminalInputReview";

type Props = {
  windows: TerminalWindow[];
  active: string;
  getTerminal: TerminalLookup;
  initial?: LibraryCommand;
  sourceSession?: string;
  onClose: () => void;
  onManage: () => void;
};

export function CommandPicker({
  windows,
  active,
  getTerminal,
  initial,
  sourceSession,
  onClose,
  onManage,
}: Props) {
  const [snapshot] = useState(() =>
    sourceSession
      ? windows
          .filter((w) => w.id === active)
          .map((w) => ({ ...w, session: sourceSession }))
      : snapshotTargets(windows, getTerminal),
  );
  const [item, setItem] = useState(initial);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const managing = useRef(false);
  function cancel() {
    if (sending.current) return;
    if (!item || initial) onClose();
    else {
      setError("");
      setItem(undefined);
    }
  }
  async function send(text: string, ids: string[], execute: boolean) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      if (sourceSession && (execute || ids.length !== 1 || ids[0] !== active))
        throw new Error("仅允许填入原终端");
      const ready = resolveTargets(
        snapshot.filter((w) => ids.includes(w.id)),
        windows.filter((w) => ids.includes(w.id)),
        getTerminal,
      );
      const writes = ready.map(({ terminal, name }) => {
        try {
          return terminal.prepareLibraryInput(text, execute);
        } catch (e) {
          throw new Error(`${name}：${errorMessage(e)}，未发送任何命令`);
        }
      });
      const results = await Promise.allSettled(writes.map((write) => write()));
      const failed = ready.filter((_, i) => results[i].status === "rejected");
      if (failed.length) {
        if (!sourceSession) setItem(undefined);
        throw new Error(
          `已发送 ${ready.length - failed.length} / ${ready.length}，请核对失败窗口：${failed.map((t) => t.name).join("、")}`,
        );
      }
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        className={item ? "input-review" : "host-search-dialog"}
        showCloseButton={!!item}
        onEscapeKeyDown={(e) => {
          e.preventDefault();
          cancel();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          if (!managing.current) getTerminal(active)?.focus();
        }}
      >
        <DialogHeader className={item ? undefined : "sr-only"}>
          <DialogTitle>
            <Terminal />
            {item?.name ?? "常用命令"}
          </DialogTitle>
          <DialogDescription className="sr-only">终端命令库</DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {item ? (
          <Preview
            item={item}
            fillOnly={!!sourceSession}
            active={active}
            snapshot={snapshot}
            busy={busy}
            onCancel={cancel}
            send={send}
          />
        ) : (
          <SearchCommands
            query={query}
            onQuery={setQuery}
            busy={busy}
            target={snapshot.find((w) => w.id === active)}
            multiple={snapshot.length > 1}
            onManage={() => {
              managing.current = true;
              onClose();
              onManage();
            }}
            pick={(entry, mode) => {
              if (busy) return;
              if (mode !== "preview" && commandAction(entry) === "填入")
                void send(entry.command, [active], mode === "execute");
              else {
                setError("");
                setItem(entry);
              }
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SearchCommands({
  query,
  onQuery,
  target,
  multiple,
  pick,
  busy,
  onManage,
}: {
  query: string;
  onQuery: (value: string) => void;
  target?: TerminalWindow;
  multiple: boolean;
  pick: (item: LibraryCommand, mode: "fill" | "preview" | "execute") => void;
  busy: boolean;
  onManage: () => void;
}) {
  const id = useId();
  const { items, loaded, error } = useCommandLibrary();
  const [index, setIndex] = useState(0);
  const enter = useRef<"preview" | "pick" | null>(null);
  const needle = nameKey(query);
  const results = useMemo(
    () =>
      items
        .filter((item) => matchesCommand(item, needle))
        .sort((a, b) => Number(b.favorite) - Number(a.favorite)),
    [items, needle],
  );
  const status =
    error ||
    (!loaded ? "正在加载…" : items.length ? "没有匹配的命令" : "暂无命令");
  const selected = Math.min(index, results.length - 1);
  return (
    <>
      <div className="host-search-input">
        <Search />
        <SearchInput
          autoFocus
          role="combobox"
          aria-label="搜索命令"
          aria-expanded="true"
          aria-controls={id}
          aria-activedescendant={
            selected >= 0 ? `${id}-${selected}` : undefined
          }
          placeholder="搜索命令、分组或标签"
          value={query}
          onChange={(e) => {
            setIndex(0);
            onQuery(e.target.value);
          }}
          onBlur={() => {
            enter.current = null;
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              if (!results.length) return;
              const next =
                (selected + (e.key === "ArrowDown" ? 1 : -1) + results.length) %
                results.length;
              setIndex(next);
              document
                .getElementById(`${id}-${next}`)
                ?.scrollIntoView({ block: "nearest" });
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (!e.repeat && selected >= 0)
                enter.current = e.shiftKey ? "preview" : "pick";
            }
          }}
          onKeyUp={(e) => {
            // Don't restore terminal focus while Enter is still held.
            if (e.key !== "Enter" || !enter.current) return;
            const preview = enter.current === "preview";
            enter.current = null;
            if (selected < 0 || e.nativeEvent.isComposing) return;
            pick(results[selected], preview ? "preview" : "fill");
          }}
        />
      </div>
      <div
        className="host-search-results"
        role="listbox"
        id={id}
        aria-label="常用命令"
      >
        {results.map((entry, i) => {
          const action = commandAction(entry);
          const Icon = entry.favorite
            ? Star
            : action === "填写参数"
              ? Braces
              : Terminal;
          return (
            <div
              className="host-search-result"
              key={entry.name}
              role="option"
              aria-selected={selected === i}
              id={`${id}-${i}`}
              onMouseMove={() => setIndex(i)}
              onClick={() => pick(entry, "fill")}
            >
              <span className="host-search-symbol">
                <Icon />
              </span>
              <span>
                <strong>{entry.name}</strong>
                <small title={entry.command}>
                  {commandSummary(entry.command)}
                </small>
              </span>
              {action === "填入" ? (
                <div className="shortcut-binding-actions">
                  <Button
                    variant="ghost"
                    size="xs"
                    className="hover:bg-transparent dark:hover:bg-transparent"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      pick(entry, "fill");
                    }}
                  >
                    填入
                  </Button>
                  {multiple && (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      disabled={busy}
                      title="选择目标会话"
                      aria-label={`选择目标会话：${entry.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        pick(entry, "preview");
                      }}
                    >
                      <ListChecks />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      pick(entry, "execute");
                    }}
                  >
                    <Play />
                    执行
                  </Button>
                </div>
              ) : (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    pick(entry, "preview");
                  }}
                >
                  {action}
                </Button>
              )}
            </div>
          );
        })}
        {!results.length && <div className="host-search-empty">{status}</div>}
      </div>
      <footer>
        <Button size="xs" variant="ghost" disabled={busy} onClick={onManage}>
          <Library />
          管理命令库
        </Button>
        <small title={target?.endpoint}>
          {target?.production ? "生产 · " : ""}
          {target?.name}
        </small>
      </footer>
    </>
  );
}

function Preview({
  item,
  fillOnly,
  active,
  snapshot,
  busy,
  send,
  onCancel,
}: {
  item: LibraryCommand;
  fillOnly: boolean;
  active: string;
  snapshot: ReturnType<typeof snapshotTargets>;
  busy: boolean;
  send: (text: string, ids: string[], execute: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const [selected, setSelected] = useState(() =>
    snapshot.filter((w) => w.id === active && w.session).map((w) => w.id),
  );
  const secrets = secretParameters(item.command);
  const [values, setValues] = useState(
    () =>
      new Map(
        Object.entries(item.defaults ?? {}).filter(
          ([name]) => !secrets.has(name),
        ),
      ),
  );
  const [reveal, setReveal] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const names = parameterNames(item.command);
  const missing = names.filter((name) => !values.get(name)?.trim()).length;
  const text = renderTemplate(item.command, values);
  const { controls, lines } = inspectInput(text ?? "");
  const invalid =
    text === null ? "命令超过 60 KiB" : controls ? "参数包含控制字符" : "";
  const disabled = busy || !!invalid || !!missing || !selected.length || !text;
  return (
    <>
      {!confirm && !!names.length && (
        <div className="identity-dialog__fields">
          {names.map((name, i) => (
            <label key={name}>
              <span className="identity-dialog__label">{name}</span>
              <SearchInput
                required
                autoFocus={!i}
                disabled={busy}
                type={secrets.has(name) && !reveal ? "password" : "text"}
                value={values.get(name) ?? ""}
                placeholder="必填"
                onChange={(e) =>
                  setValues(new Map(values).set(name, e.target.value))
                }
              />
            </label>
          ))}
        </div>
      )}
      <div className="input-review__editor">
        <div className="input-review__meta">
          <ul>
            {snapshot
              .filter((w) => !confirm || selected.includes(w.id))
              .map((w) => (
                <li key={w.id}>
                  {!confirm && !fillOnly && (
                    <input
                      type="checkbox"
                      aria-label={w.name}
                      disabled={busy || !w.session}
                      checked={selected.includes(w.id)}
                      onChange={(e) =>
                        setSelected(
                          e.target.checked
                            ? [...selected, w.id]
                            : selected.filter((id) => id !== w.id),
                        )
                      }
                    />
                  )}
                  {w.production && <strong>生产环境</strong>}
                  <span>{w.name}</span>
                  <code>{w.endpoint}</code>
                  {!w.session ? "未连接" : w.id === active ? "当前" : null}
                </li>
              ))}
          </ul>
          <span>
            已选 {selected.length} · {lines} 行
          </span>
          {!!secrets.size && (
            <Button
              size="icon-xs"
              variant="ghost"
              title={reveal ? "隐藏敏感参数" : "显示敏感参数"}
              aria-label={reveal ? "隐藏敏感参数" : "显示敏感参数"}
              onClick={() => setReveal(!reveal)}
            >
              {reveal ? <EyeOff /> : <Eye />}
            </Button>
          )}
        </div>
        <InputReviewCode
          label="命令预览"
          lines={lines}
          value={
            invalid ||
            (reveal
              ? (text ?? "")
              : (renderTemplate(item.command, values, true) ??
                "预览超过 60 KiB"))
          }
        />
      </div>
      <DialogFooter>
        <div className="input-review__hint">
          {invalid ||
            (missing
              ? `还需填写 ${missing} 个参数`
              : !selected.length
                ? "请选择目标会话"
                : confirm
                  ? `将向 ${selected.length} 个终端发送并回车`
                  : names.length
                    ? "参数未转义，Shell 可能记录执行内容。"
                    : "")}
        </div>
        <div className="input-review__actions">
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => (confirm ? setConfirm(false) : onCancel())}
          >
            {confirm ? "返回" : "取消"}
          </Button>
          {!confirm && !fillOnly && (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => setConfirm(true)}
            >
              <Play />
              执行
            </Button>
          )}
          <Button
            size="sm"
            variant={confirm ? "default" : "link"}
            disabled={disabled}
            onClick={() => {
              if (text) void send(text, selected, confirm);
            }}
          >
            {confirm ? <Send /> : <Terminal />}
            {confirm ? "确认执行" : "填入终端"}
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}
