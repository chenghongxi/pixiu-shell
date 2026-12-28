import { useEffect, useRef, useState } from "react";
import { Download, Pencil, Star, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { command, errorMessage } from "@/lib/api";
import {
  commandIntents,
  redactContext,
  type CommandTask,
} from "@/lib/terminal-ai";
import { AssistantIcon } from "./MonitorIcon";
import {
  listCommandHistory,
  type CommandHistoryEntry,
} from "@/lib/command-history";
import {
  commandSummary,
  matchesCommand,
  mergeCommands,
  nameKey,
  parameterNames,
  secretParameters,
  useCommandLibrary,
  type LibraryCommand,
} from "@/lib/command-library";
import { hasSensitiveLiteral, unsafeTemplate } from "@/lib/credentials";
import { Button } from "./ui/button";
import { Input, SearchInput } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { Alert, AlertDescription } from "./ui/alert";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Choice } from "./Choice";
import { DeleteConfirmDialog } from "./DeleteConfirmDialog";

const blank: LibraryCommand = {
  name: "",
  group: "",
  tags: [],
  command: "",
  favorite: false,
};
type Panel =
  | { kind: "edit"; draft: LibraryCommand; original?: LibraryCommand }
  | { kind: "delete"; item: LibraryCommand }
  | { kind: "import"; incoming: LibraryCommand[] };

export function CommandLibrary({
  draft,
  onDraftHandled,
  onAiCommand,
}: {
  draft: string;
  onDraftHandled: () => void;
  onAiCommand: (task: CommandTask) => void;
}) {
  const { items, setItems, loaded, error: loadError } = useCommandLibrary();
  const [history, setHistory] = useState<CommandHistoryEntry[]>([]);
  const [tab, setTab] = useState("all");
  const [group, setGroup] = useState("all");
  const [query, setQuery] = useState("");
  const [panel, setPanel] = useState<Panel | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const error = loadError || actionError;
  const pending = useRef(false);
  useEffect(() => {
    if (!draft) return;
    onDraftHandled();
    show({ kind: "edit", draft: { ...blank, command: draft } });
  }, [draft, onDraftHandled]);

  function assistantMenu(text: string) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={disabled}
            title="AI 命令助手"
            aria-label="AI 命令助手"
          >
            <AssistantIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {commandIntents.map((intent) => (
            <DropdownMenuItem
              key={intent}
              onSelect={() =>
                onAiCommand({ intent, text: redactContext(text) })
              }
            >
              {intent}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  function show(next: Panel | null) {
    setActionError("");
    setPanel(next);
  }
  async function run(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setActionError("");
    try {
      await task();
    } catch (e) {
      setActionError(errorMessage(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function save(next: LibraryCommand[]) {
    void run(async () => {
      await command("command_library_save", { items: next });
      setItems(next);
      if (panel?.kind === "import" || panel?.kind === "edit") {
        setQuery("");
        setTab("all");
        setGroup("all");
      } else if (!next.some((i) => `group:${i.group}` === group))
        setGroup("all");
      show(null);
    });
  }
  function switchTab(value: string) {
    setTab(value);
    setGroup("all");
    setQuery("");
    if (value === "history")
      void run(async () => {
        setHistory(await listCommandHistory(undefined, undefined, 500));
      });
  }
  const disabled = busy || !loaded;
  const groups = [...new Set(items.map((i) => i.group))];
  const needle = nameKey(query);
  const matches = items.filter(
    (i) =>
      (tab !== "favorites" || i.favorite) &&
      (group === "all" || `group:${i.group}` === group) &&
      matchesCommand(i, needle),
  );
  const recent = history.filter((i) =>
    [i.command, i.hostName, i.hostAddress].some((s) =>
      nameKey(s).includes(needle),
    ),
  );
  const alert = error && (
    <Alert variant="destructive">
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  );
  return (
    <div className="settings-section identity-manager shortcut-page">
      <div className="identity-manager__heading">
        <h2>命令库</h2>
        <p>
          {items.length} 条命令 · {items.filter((i) => i.favorite).length}{" "}
          条收藏 · {groups.filter(Boolean).length} 个分组
        </p>
      </div>
      {!panel && alert}
      <Tabs value={tab} onValueChange={switchTab}>
        <div className="shortcut-page__toolbar">
          <TabsList variant="line">
            <TabsTrigger value="all" disabled={disabled}>
              全部命令
            </TabsTrigger>
            <TabsTrigger value="favorites" disabled={disabled}>
              我的收藏
            </TabsTrigger>
            <TabsTrigger value="history" disabled={disabled}>
              历史记录
            </TabsTrigger>
          </TabsList>
          <div className="file-toolbar-actions mb-2">
            <Button
              variant="ghost"
              size="icon-xs"
              title="按目标生成"
              aria-label="按目标生成"
              onClick={() => onAiCommand({ intent: "按目标生成", text: "" })}
            >
              <AssistantIcon className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              disabled={disabled}
              title="导入"
              aria-label="导入"
              onClick={() =>
                run(async () => {
                  const incoming = await command<LibraryCommand[] | null>(
                    "command_library_import",
                  );
                  if (incoming) show({ kind: "import", incoming });
                })
              }
            >
              <Upload />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  disabled={disabled || !items.length}
                  title="导出"
                  aria-label="导出"
                >
                  <Download />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {["json", "yaml"].map((format) => (
                  <DropdownMenuItem
                    key={format}
                    onSelect={() =>
                      run(async () => {
                        if (
                          await command<boolean>("command_library_export", {
                            format,
                          })
                        )
                          toast.success("命令库已导出");
                      })
                    }
                  >
                    导出为 {format.toUpperCase()}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <div className="shortcut-page__toolbar-actions">
            <Button
              className="host-primary-action"
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={() =>
                show({
                  kind: "edit",
                  draft: {
                    ...blank,
                    group: group === "all" ? "" : group.slice(6),
                    favorite: tab === "favorites",
                  },
                })
              }
            >
              新建命令
            </Button>
          </div>
        </div>
        <div className="flex min-h-14 items-center gap-3 px-2">
          <SearchInput
            value={query}
            aria-label="搜索命令"
            placeholder={
              tab === "history" ? "搜索历史命令或主机" : "搜索名称、命令或标签"
            }
            onChange={(e) => setQuery(e.target.value)}
          />
          {tab !== "history" && !!groups.length && (
            <Choice
              label="命令分组"
              value={group}
              onChange={setGroup}
              triggerClassName="host-pagination__size ai-history-retention__choice"
              contentClassName="host-pagination__size-content"
              contentPosition="popper"
              options={[
                { value: "all", label: "全部分组" },
                ...groups.map((g) => ({
                  value: `group:${g}`,
                  label: g || "未分组",
                })),
              ]}
            />
          )}
        </div>
        <TabsContent value={tab}>
          <div className="identity-list">
            {tab === "history"
              ? recent.map((entry) => (
                  <div className="identity-list__row" key={entry.id}>
                    <div className="identity-list__detail">
                      <code title={entry.command}>{entry.command}</code>
                      <span>
                        {entry.hostName} · 使用 {entry.useCount} 次
                      </span>
                    </div>
                    {assistantMenu(entry.command)}
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      title="收藏到命令库"
                      aria-label="收藏到命令库"
                      disabled={disabled}
                      onClick={() =>
                        show({
                          kind: "edit",
                          draft: {
                            ...blank,
                            command: entry.command,
                            favorite: true,
                          },
                        })
                      }
                    >
                      <Star className="size-3.5" />
                    </Button>
                  </div>
                ))
              : matches.map((item) => (
                  <div className="identity-list__row" key={item.name}>
                    <div className="identity-list__detail">
                      <div className="ai-gateway-name">
                        <strong title={item.name}>{item.name}</strong>
                        <span>
                          {[item.group, ...item.tags.map((t) => `#${t}`)]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </div>
                      <code title={item.command}>
                        {commandSummary(item.command)}
                      </code>
                    </div>
                    <div className="identity-list__actions">
                      {assistantMenu(item.command)}
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        title={item.favorite ? "取消收藏" : "收藏"}
                        aria-label={`${item.favorite ? "取消收藏" : "收藏"} ${item.name}`}
                        aria-pressed={item.favorite}
                        disabled={disabled}
                        onClick={() =>
                          save(
                            items.map((i) =>
                              i === item ? { ...i, favorite: !i.favorite } : i,
                            ),
                          )
                        }
                      >
                        <Star
                          className="size-3.5"
                          fill={item.favorite ? "currentColor" : "none"}
                        />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        title="编辑"
                        aria-label={`编辑 ${item.name}`}
                        disabled={disabled}
                        onClick={() =>
                          show({ kind: "edit", draft: item, original: item })
                        }
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        title="删除"
                        aria-label={`删除 ${item.name}`}
                        disabled={disabled}
                        onClick={() => show({ kind: "delete", item })}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                ))}
            {!(tab === "history" ? recent.length : matches.length) &&
              !error && (
                <p className="identity-list__empty">
                  {disabled
                    ? "正在加载…"
                    : needle
                      ? "没有匹配的命令"
                      : tab === "history"
                        ? "暂无历史记录"
                        : tab === "favorites"
                          ? "暂无收藏"
                          : "暂无命令"}
                </p>
              )}
          </div>
        </TabsContent>
      </Tabs>
      {panel?.kind === "delete" && (
        <DeleteConfirmDialog
          open
          label={`删除 ${panel.item.name}`}
          loading={busy}
          hint={error || "删除后无法恢复。"}
          onOpenChange={() => show(null)}
          onConfirm={() => save(items.filter((i) => i !== panel.item))}
        >
          确定删除命令“<strong>{panel.item.name}</strong>”吗？
        </DeleteConfirmDialog>
      )}
      {panel && panel.kind !== "delete" && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!busy && !open) show(null);
          }}
        >
          <DialogContent className="identity-dialog ai-settings-dialog">
            <DialogHeader>
              <DialogTitle>
                {panel.kind === "import"
                  ? "导入预览"
                  : panel.original
                    ? "编辑命令"
                    : "新建命令"}
              </DialogTitle>
              <DialogDescription className="sr-only">命令库</DialogDescription>
            </DialogHeader>
            {alert}
            {panel.kind === "edit" ? (
              <Editor
                initial={panel.draft}
                groups={groups}
                busy={disabled}
                onCancel={() => show(null)}
                onSave={(entry) => {
                  if (
                    items.some(
                      (i) =>
                        i !== panel.original &&
                        nameKey(i.name) === nameKey(entry.name),
                    )
                  )
                    return setActionError("命令名称已存在，请更换名称");
                  save(
                    panel.original
                      ? items.map((i) => (i === panel.original ? entry : i))
                      : [entry, ...items],
                  );
                }}
              />
            ) : (
              <ImportReview
                incoming={panel.incoming}
                items={items}
                busy={busy}
                onCancel={() => show(null)}
                save={save}
              />
            )}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function Editor({
  initial,
  groups,
  busy,
  onCancel,
  onSave,
}: {
  initial: LibraryCommand;
  groups: string[];
  busy: boolean;
  onCancel: () => void;
  onSave: (entry: LibraryCommand) => void;
}) {
  const [item, setItem] = useState(initial);
  const [tags, setTags] = useState(initial.tags.join(", "));
  const names = parameterNames(item.command);
  const secrets = secretParameters(item.command);
  const defaults = Object.fromEntries(
    names.flatMap((name) => {
      const value = item.defaults?.[name];
      return !secrets.has(name) && typeof value === "string" && value.trim()
        ? [[name, value]]
        : [];
    }),
  );
  const unsafe =
    unsafeTemplate(item.command) ||
    [item.name, item.group, tags, ...Object.values(defaults)].some(hasSensitiveLiteral);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (unsafe || busy) return;
        onSave({
          ...item,
          defaults,
          name: item.name.trim(),
          group: item.group.trim(),
          tags: [
            ...new Set(
              tags
                .split(/[,，]/)
                .map((t) => t.trim())
                .filter(Boolean),
            ),
          ],
        });
      }}
    >
      <div className="identity-dialog__fields">
        <label>
          <span className="identity-dialog__label">
            <i aria-hidden="true">*</i>名称
          </span>
          <Input
            required
            aria-label="名称"
            autoFocus
            maxLength={100}
            value={item.name}
            placeholder="例如：查看容器日志"
            onChange={(e) => setItem({ ...item, name: e.target.value })}
          />
        </label>
        <label>
          <span className="identity-dialog__label">分组</span>
          <Input
            list="command-groups"
            maxLength={100}
            value={item.group}
            placeholder="未分组"
            onChange={(e) => setItem({ ...item, group: e.target.value })}
          />
        </label>
        <datalist id="command-groups">
          {groups.map((g) => (
            <option key={g} value={g} />
          ))}
        </datalist>
        <label>
          <span className="identity-dialog__label">标签</span>
          <Input
            value={tags}
            placeholder="多个标签用逗号分隔"
            onChange={(e) => setTags(e.target.value)}
          />
        </label>
        <label>
          <span className="identity-dialog__label">
            <i aria-hidden="true">*</i>命令或脚本
          </span>
          <Textarea
            required
            aria-label="命令或脚本"
            rows={5}
            value={item.command}
            spellCheck={false}
            placeholder={"kubectl logs ${pod} -n ${namespace}"}
            onChange={(e) =>
              setItem({ ...item, defaults, command: e.target.value })
            }
          />
        </label>
        <label>
          <span className="identity-dialog__label">加入收藏</span>
          <span className="identity-dialog__path">
            <input
              type="checkbox"
              checked={item.favorite}
              onChange={(e) => setItem({ ...item, favorite: e.target.checked })}
            />
          </span>
        </label>
        {names.map((name) => (
          <label key={name}>
            <span className="identity-dialog__label" title={name}>
              {name}
            </span>
            <Input
              aria-label={`${name} 默认值`}
              disabled={secrets.has(name)}
              autoComplete="off"
              maxLength={500}
              placeholder={
                secrets.has(name) ? "敏感参数，仅使用时填写" : "默认值（可选）"
              }
              value={Object.hasOwn(defaults, name) ? defaults[name] : ""}
              onChange={(e) =>
                setItem({
                  ...item,
                  defaults: { ...defaults, [name]: e.target.value },
                })
              }
            />
          </label>
        ))}
        {unsafe ? (
          <p role="alert" className="text-xs text-destructive">
            {"请将凭据或脱敏标记替换为 ${token} 等参数"}
          </p>
        ) : (
          <p className="input-review__hint">
            {"原文和默认值将保存并导出，敏感值请用 ${token} 等参数代替。"}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
        >
          取消
        </Button>
        <Button
          disabled={busy || unsafe || !item.name.trim() || !item.command.trim()}
        >
          保存
        </Button>
      </DialogFooter>
    </form>
  );
}

function ImportReview({
  items,
  incoming,
  busy,
  onCancel,
  save,
}: {
  items: LibraryCommand[];
  incoming: LibraryCommand[];
  busy: boolean;
  onCancel: () => void;
  save: (entries: LibraryCommand[]) => void;
}) {
  const [overwrite, setOverwrite] = useState(false);
  const existing = new Set(items.map((i) => nameKey(i.name)));
  const duplicates = incoming.filter((i) =>
    existing.has(nameKey(i.name)),
  ).length;
  const count = incoming.length - (overwrite ? 0 : duplicates);
  return (
    <>
      <div className="identity-dialog__fields">
        <strong>
          共 {incoming.length} 条，{duplicates} 条与本地重名
        </strong>
        {!!duplicates && (
          <label>
            <span className="identity-dialog__label">覆盖同名命令</span>
            <span className="identity-dialog__path">
              <input
                type="checkbox"
                checked={overwrite}
                onChange={(e) => setOverwrite(e.target.checked)}
              />
            </span>
          </label>
        )}
        {incoming.map((i) => (
          <details key={i.name}>
            <summary>
              {i.name}{" "}
              {existing.has(nameKey(i.name)) &&
                (overwrite ? "（将覆盖）" : "（将跳过）")}
            </summary>
            <Textarea readOnly value={i.command} aria-label={i.name} />
            {Object.entries(i.defaults ?? {}).map(([name, value]) => (
              <p key={name} className="text-xs break-all">
                {name}：{value}
              </p>
            ))}
          </details>
        ))}
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onCancel}>
          取消
        </Button>
        <Button
          disabled={busy || !count}
          onClick={() => save(mergeCommands(items, incoming, overwrite))}
        >
          确认导入 {count} 条
        </Button>
      </DialogFooter>
    </>
  );
}
