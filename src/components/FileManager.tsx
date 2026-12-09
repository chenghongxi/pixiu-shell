import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ArrowUp,
  ArrowRight,
  Download,
  File,
  FileCode2,
  FileArchive,
  FileText,
  Image,
  LoaderCircle,
  EllipsisVertical,
  RefreshCw,
  Trash2,
  Upload,
  Check,
  X,
} from "lucide-react";
import { DropdownMenu as Menu, Popover } from "radix-ui";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { DeleteConfirmDialog } from "./DeleteConfirmDialog";
import { FileCodeEditor } from "./FileCodeEditor";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { command, errorMessage, type FileItem, type Target } from "@/lib/api";
import { ObjectStorageFolderIcon } from "./ObjectStorageFolderIcon";
import {
  enqueueTransfer,
  getFileTransfers,
  settleTransfers,
  setTransferPolicy,
  transferBytes,
  useTransferQueue,
  type ConflictPolicy,
  type TransferTask,
} from "@/lib/file-transfers";
import { groupFileTransfers, transferRowPath } from "@/lib/file-transfer-rows";
import { FileTransferProgress } from "./FileTransferProgress";

const directory = (file: FileItem) => ["directory", "dir"].includes(file.kind);
function fileStyle(file: FileItem) {
  if (directory(file)) return { kind: "folder", Icon: ObjectStorageFolderIcon };
  if (/\.(zip|gz|tgz|tar|7z|xz|bz2)$/i.test(file.name))
    return { kind: "archive", Icon: FileArchive };
  if (/\.(png|jpg|jpeg|webp|svg|gif)$/i.test(file.name))
    return { kind: "image", Icon: Image };
  if (
    /\.(sh|bash|zsh|py|js|ts|tsx|jsx|json|yaml|yml|toml|conf|cfg|ini|env|rs|go|c|h|cpp|java|rb|php|pl|lua|sql|xml|html|htm|css|vue|ps1|bat|cmd)$/i.test(
      file.name,
    )
  )
    return { kind: "code", Icon: FileCode2 };
  if (/\.(log|txt|md|csv|rst)$/i.test(file.name) || /^\.[^.]+$/.test(file.name))
    return { kind: "text", Icon: FileText };
  return { kind: "file", Icon: File };
}
function canEdit(file: FileItem) {
  if (directory(file) || file.kind === "symlink" || file.size > 512 * 1024)
    return false;
  const { kind } = fileStyle(file);
  if (kind === "archive" || kind === "image") return false;
  return kind === "text" || kind === "code" || !file.name.includes(".");
}
function permissionDenied(detail: string) {
  return detail === "权限不足" || /permission denied/i.test(detail);
}

function listError(path: string, username: string | undefined, error: unknown) {
  const detail = errorMessage(error).trim();
  if (permissionDenied(detail)) {
    return username
      ? `${username} 无权访问 ${path}`
      : `当前登录用户无权访问 ${path}`;
  }
  return detail;
}

function fileActionError(
  action: string,
  name: string | undefined,
  error: unknown,
  username?: string,
) {
  const detail = errorMessage(error).trim();
  const generic =
    !detail ||
    detail === "操作失败" ||
    /^(failure|failed|error)$/i.test(detail);
  let reason = generic ? "服务器拒绝了该操作" : detail;
  if (/^请/.test(reason)) return reason;
  const colon = reason.lastIndexOf("：");
  if (colon >= 0 && reason.startsWith("无法")) {
    const tail = reason.slice(colon + 1).trim();
    if (tail) reason = tail;
  }
  if (permissionDenied(reason)) {
    reason = username ? `${username} 权限不足` : "当前登录用户权限不足";
  }
  const label = name?.trim();
  return label
    ? `${action}「${label}」失败：${reason}`
    : `${action}失败：${reason}`;
}

type Prompt =
  | { kind: "mkdir"; name: string }
  | { kind: "rename"; file: FileItem; name: string }
  | { kind: "chmod"; file: FileItem; mode: string }
  | { kind: "edit"; file: FileItem; content: string; original: string }
  | { kind: "delete"; file: FileItem };

export function FileManager({
  target,
  name,
  username,
  onClose,
  embedded = false,
}: {
  target: Target;
  name: string;
  username?: string;
  onClose?: () => void;
  embedded?: boolean;
}) {
  const local = target.mode === "local";
  const [path, setPath] = useState("");
  const [shownPath, setShownPath] = useState("");
  const [input, setInput] = useState("");
  const [files, setFiles] = useState<FileItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [skippedNames, setSkippedNames] = useState(0);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [morePath, setMorePath] = useState<string | null>(null);
  const [enqueueing, setEnqueueing] = useState(false);
  const [locatedFile, setLocatedFile] = useState<{
    path: string;
    generation: number;
  } | null>(null);
  const { tasks, policy, error: transferError } = useTransferQueue();
  const panelRef = useRef<HTMLElement>(null);
  const generation = useRef(0);
  const fileItemsRef = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef<
    ({ generation: number } & ({ top: number } | { path: string })) | null
  >(null);
  const load = useCallback(
    async (restoreScrollTop?: number, locateUploaded = false) => {
      if (!path) return;
      const current = ++generation.current;
      pendingScroll.current = null;
      setLoading(true);
      setError("");
      setFiles([]);
      setSkippedNames(0);
      setLocatedFile(null);
      const completed = [
        ...groupFileTransfers(getFileTransfers(), target.id, path).values(),
      ].filter((row) =>
        row.tasks.every(
          (task) =>
            task.direction === "upload" &&
            ["completed", "skipped"].includes(task.status),
        ),
      );
      try {
        const result = await command<
          FileItem[] | { items: FileItem[]; skipped: number }
        >("file_list", { target, path });
        const files = Array.isArray(result) ? result : result.items;
        if (current === generation.current) {
          if (restoreScrollTop !== undefined) {
            pendingScroll.current = {
              generation: current,
              top: restoreScrollTop,
            };
          }
          setSkippedNames(Array.isArray(result) ? 0 : result.skipped);
          setFiles(
            files.sort(
              (a, b) =>
                Number(directory(b)) - Number(directory(a)) ||
                a.name.localeCompare(b.name),
            ),
          );
          const confirmed = new Set(files.map((file) => file.path));
          const published = completed.filter((row) => confirmed.has(row.path));
          try {
            await settleTransfers(
              published.flatMap((row) => row.tasks.map((task) => task.id)),
            );
          } catch (error) {
            toast.error(errorMessage(error));
          }
          if (current !== generation.current) return;
          const located = locateUploaded
            ? published.findLast((row) =>
                row.tasks.some((task) => task.status === "completed"),
              )
            : undefined;
          if (located) {
            pendingScroll.current = { generation: current, path: located.path };
            setLocatedFile({ path: located.path, generation: current });
          }
        }
      } catch (error) {
        if (current === generation.current)
          setError(listError(path, username, error));
      } finally {
        if (current === generation.current) setLoading(false);
      }
    },
    [target, path, username],
  );
  useLayoutEffect(() => {
    const pending = pendingScroll.current;
    if (!loading && pending && pending.generation === generation.current) {
      const list = fileItemsRef.current;
      if (!list) return;
      if ("top" in pending) {
        list.scrollTop = pending.top;
      } else {
        const row = Array.from(list.children).find(
          (element): element is HTMLElement =>
            element instanceof HTMLElement &&
            element.dataset.filePath === pending.path,
        );
        if (!row || row.hasAttribute("data-transfer-status")) return;
        const bounds = list.getBoundingClientRect();
        const rowBounds = row.getBoundingClientRect();
        list.scrollTop +=
          rowBounds.top -
          bounds.top -
          (list.clientHeight - rowBounds.height) / 2;
      }
      pendingScroll.current = null;
    }
  }, [files, loading, tasks]);
  useEffect(() => {
    if (!locatedFile) return;
    const timer = window.setTimeout(() => setLocatedFile(null), 3000);
    return () => window.clearTimeout(timer);
  }, [locatedFile]);
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void load();
    });
    return () => {
      cancelled = true;
      // Invalidate pending IO, not a DOM reference.
      // oxlint-disable-next-line react-hooks/exhaustive-deps
      generation.current++;
    };
  }, [load]);
  useEffect(() => {
    let cancelled = false;
    void command<string | { path: string; displayPath: string }>("file_home", {
      target,
    })
      .then((home) => {
        if (!cancelled) {
          const resolved = typeof home === "string" ? home : home.path;
          const displayed = typeof home === "string" ? home : home.displayPath;
          setInput(displayed);
          setShownPath(displayed);
          setPath(resolved);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setInput("/");
          setShownPath("/");
          setPath("/");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [target]);
  function navigate(next: string, displayed = next) {
    setInput(displayed);
    setShownPath(displayed);
    setPath(next);
  }
  const queueFiles = useCallback(
    async (
      operation: "upload" | "download",
      file?: FileItem,
      paths?: string[],
      pickDirectory = false,
    ) => {
      setEnqueueing(true);
      try {
        const ids = await enqueueTransfer({
          target,
          direction: operation,
          directory: path || "/",
          paths,
          pickDirectory,
          remotePaths:
            operation === "download" && file ? [file.path] : undefined,
        });
        if (ids.length && fileItemsRef.current)
          fileItemsRef.current.scrollTop = 0;
      } catch (error) {
        toast.error(
          fileActionError(
            operation === "upload" ? "上传" : "下载",
            file?.name,
            error,
            username,
          ),
        );
      } finally {
        setEnqueueing(false);
      }
    },
    [target, path, username],
  );
  useEffect(() => {
    let timer: number | undefined;
    const uploaded = (event: Event) => {
      const task = (event as CustomEvent<TransferTask>).detail;
      if (task.hostId === target.id && transferRowPath(task, path)) {
        window.clearTimeout(timer);
        timer = window.setTimeout(
          () => void load(fileItemsRef.current?.scrollTop, true),
          150,
        );
      }
    };
    window.addEventListener("pixiu-file-uploaded", uploaded);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pixiu-file-uploaded", uploaded);
    };
  }, [load, path, target.id]);
  useEffect(() => {
    if (!local || !path) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void (async () => {
      try {
        const { getCurrentWebview } = await import("@tauri-apps/api/webview");
        const unlisten = await getCurrentWebview().onDragDropEvent((event) => {
          if (
            disposed ||
            event.payload.type !== "drop" ||
            document.querySelector('[role="dialog"]')
          )
            return;
          const bounds = panelRef.current?.getBoundingClientRect();
          const { x, y } = event.payload.position;
          const scale = window.devicePixelRatio || 1;
          if (
            !bounds ||
            !bounds.width ||
            !bounds.height ||
            x / scale < bounds.left ||
            x / scale > bounds.right ||
            y / scale < bounds.top ||
            y / scale > bounds.bottom
          )
            return;
          void queueFiles("upload", undefined, event.payload.paths);
        });
        if (disposed) unlisten();
        else stop = unlisten;
      } catch {
        /* Browser preview does not provide native drop events. */
      }
    })();
    return () => {
      disposed = true;
      stop?.();
    };
  }, [local, path, queueFiles]);
  async function openEdit(file: FileItem) {
    if (file.kind === "symlink") {
      toast.error(`编辑「${file.name}」失败：这是符号链接，无法在线编辑`);
      return;
    }
    setBusy(true);
    try {
      const content = await command<string>("file_read", {
        target,
        path: file.path,
      });
      setPrompt({ kind: "edit", file, content, original: content });
    } catch (error) {
      toast.error(fileActionError("编辑", file.name, error, username));
    } finally {
      setBusy(false);
    }
  }
  async function submitPrompt() {
    if (!prompt) return;
    setBusy(true);
    try {
      if (prompt.kind === "mkdir") {
        const name = prompt.name.trim();
        if (!name) throw new Error("请输入目录名称");
        await command("file_mkdir", { target, directory: path, name });
        toast.success("目录已创建");
      } else if (prompt.kind === "rename") {
        const name = prompt.name.trim();
        if (!name) throw new Error("请输入新名称");
        if (name === prompt.file.name) throw new Error("新名称与原名称相同");
        await command("file_rename", { target, path: prompt.file.path, name });
        toast.success("已重命名");
      } else if (prompt.kind === "chmod") {
        await command("file_chmod", {
          target,
          path: prompt.file.path,
          mode: prompt.mode.trim(),
        });
        toast.success("权限已更新");
      } else if (prompt.kind === "edit") {
        await command("file_write", {
          target,
          path: prompt.file.path,
          content: prompt.content,
        });
        toast.success("文件已保存");
      } else {
        await command("file_delete", { target, path: prompt.file.path });
        toast.success(
          directory(prompt.file) ? "远程目录已删除" : "远程文件已删除",
        );
      }
      setPrompt(null);
      await load(
        prompt.kind === "delete" ? fileItemsRef.current?.scrollTop : undefined,
      );
    } catch (error) {
      const name = prompt.kind === "mkdir" ? prompt.name : prompt.file.name;
      const action =
        prompt.kind === "mkdir"
          ? "创建目录"
          : prompt.kind === "rename"
            ? "重命名"
            : prompt.kind === "chmod"
              ? "修改权限"
              : prompt.kind === "edit"
                ? "保存"
                : "删除";
      toast.error(fileActionError(action, name, error, username));
    } finally {
      setBusy(false);
    }
  }
  const promptTitle =
    prompt?.kind === "mkdir"
      ? "新建目录"
      : prompt?.kind === "rename"
        ? directory(prompt.file)
          ? "重命名目录"
          : "重命名文件"
        : prompt?.kind === "chmod"
          ? "修改权限"
          : prompt?.kind === "edit"
            ? `编辑 ${prompt.file.name}`
            : "";
  const nameCounts = new Map<string, number>();
  for (const file of files)
    nameCounts.set(file.name, (nameCounts.get(file.name) ?? 0) + 1);
  const opaquePath = path !== shownPath;
  const transferRows = groupFileTransfers(tasks, target.id, path);
  const serverFiles = new Map(files.map((file) => [file.path, file]));
  const displayedFiles = [
    ...[...transferRows.values()].map(
      (row): FileItem =>
        serverFiles.get(row.path) ?? {
          name: row.name,
          path: row.path,
          kind: row.isDirectory ? "directory" : "file",
          size: row.total,
          permissions: "",
        },
    ),
    ...files.filter((file) => !transferRows.has(file.path)),
  ];
  return (
    <aside
      ref={panelRef}
      className={embedded ? "file-panel file-panel--embedded" : "file-panel"}
    >
      {embedded ? null : (
        <header>
          <div>
            <ObjectStorageFolderIcon />
            <strong>文件管理</strong>
            <span>{name}</span>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="关闭文件面板"
            onClick={onClose}
          >
            <X />
          </Button>
        </header>
      )}
      <form
        className="file-path"
        onSubmit={(event) => {
          event.preventDefault();
          navigate(input);
        }}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={busy || !path || path === "/"}
          aria-label="上级目录"
          onClick={() =>
            navigate(
              path.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/",
              shownPath.replace(/\/+$/, "").split("/").slice(0, -1).join("/") ||
                "/",
            )
          }
        >
          <ArrowUp />
        </Button>
        <Input
          aria-label="远程目录"
          value={input}
          disabled={busy}
          readOnly={opaquePath}
          title={
            opaquePath
              ? "当前目录包含非 UTF-8 文件名，请通过列表或上级目录导航"
              : undefined
          }
          onChange={(event) => setInput(event.target.value)}
        />
        <Button
          type="submit"
          variant="ghost"
          size="icon-sm"
          disabled={busy || input === shownPath}
          aria-label="打开路径"
          title="打开路径"
        >
          <ArrowRight />
        </Button>
      </form>
      <div className="file-toolbar">
        <span>
          {loading
            ? "读取目录…"
            : `${files.filter(directory).length} 个目录 · ${files.filter((file) => !directory(file)).length} 个文件`}
          {username ? ` · 以 ${username} 访问` : ""}
          {skippedNames > 0
            ? ` · ${skippedNames} 个文件名无法安全显示，已跳过`
            : ""}
        </span>
        <div className="file-toolbar-actions">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="刷新文件列表"
            title="刷新文件列表"
            disabled={loading || busy}
            onClick={() => void load()}
          >
            <RefreshCw className={loading ? "animate-spin" : undefined} />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={enqueueing || busy || loading || !!error}
            aria-label="上传文件"
            title="上传文件"
            onClick={() => void queueFiles("upload")}
          >
            {enqueueing ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Upload />
            )}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="更多文件操作"
                title="更多"
                disabled={busy || loading || !!error}
              >
                <EllipsisVertical />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="file-toolbar-menu" align="end">
              {local ? (
                <DropdownMenuItem
                  onSelect={() => setPrompt({ kind: "mkdir", name: "" })}
                >
                  新建目录
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                disabled={enqueueing}
                onSelect={() =>
                  void queueFiles("upload", undefined, undefined, true)
                }
              >
                上传目录
              </DropdownMenuItem>
              <Menu.Sub>
                <Menu.SubTrigger className="dropdown-menu-item">
                  同名文件
                </Menu.SubTrigger>
                <Menu.Portal>
                  <Menu.SubContent
                    className="dropdown-menu-content file-toolbar-menu"
                    sideOffset={4}
                    collisionPadding={8}
                  >
                    <Menu.RadioGroup
                      value={policy}
                      onValueChange={(value) =>
                        setTransferPolicy(value as ConflictPolicy)
                      }
                    >
                      {(
                        [
                          ["skip", "跳过"],
                          ["overwrite", "覆盖"],
                          ["rename", "重命名"],
                        ] as const
                      ).map(([value, label]) => (
                        <Menu.RadioItem
                          key={value}
                          value={value}
                          className="dropdown-menu-item file-policy-option"
                        >
                          <span>
                            <Menu.ItemIndicator>
                              <Check size={14} />
                            </Menu.ItemIndicator>
                          </span>
                          {label}
                        </Menu.RadioItem>
                      ))}
                    </Menu.RadioGroup>
                  </Menu.SubContent>
                </Menu.Portal>
              </Menu.Sub>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {transferError ? (
        <div className="file-transfer-error" role="alert">
          无法更新传输进度：{transferError}
        </div>
      ) : null}
      <div
        ref={fileItemsRef}
        className="file-items"
        aria-busy={loading || busy}
      >
        {loading ? (
          <div className="table-empty">
            <LoaderCircle className="animate-spin" />
            读取远程文件…
          </div>
        ) : error ? (
          <div className="table-empty">{error}</div>
        ) : (
          displayedFiles.map((file) => {
            const { kind, Icon } = fileStyle(file);
            const transfer = transferRows.get(file.path);
            return (
              <div
                key={file.path}
                className="file-row"
                data-kind={kind}
                data-file-path={file.path}
                data-located={locatedFile?.path === file.path || undefined}
                data-transfer-status={transfer?.status}
              >
                <button
                  disabled={
                    busy ||
                    !directory(file) ||
                    (!!transfer && !serverFiles.has(file.path))
                  }
                  onClick={() =>
                    navigate(
                      file.path,
                      `${shownPath.replace(/\/+$/, "")}/${file.name}`,
                    )
                  }
                  title={file.name}
                >
                  <span className="file-type-icon">
                    <Icon />
                  </span>
                  <span>
                    <strong>{file.name}</strong>
                    <small>
                      {directory(file)
                        ? "目录"
                        : file.kind === "symlink"
                          ? "符号链接"
                          : transferBytes(file.size)}
                      {file.permissions ? ` · ${file.permissions}` : ""}
                      {(nameCounts.get(file.name) ?? 0) > 1 && file.nameBytes
                        ? ` · ${file.nameBytes.map((byte) => byte.toString(16).padStart(2, "0")).join(" ")}`
                        : ""}
                    </small>
                  </span>
                </button>
                {transfer ? (
                  <FileTransferProgress row={transfer} />
                ) : (
                  <div className="file-row-actions">
                    {file.kind !== "symlink" ? (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        disabled={busy || enqueueing}
                        aria-label={`下载 ${file.name}`}
                        title="下载"
                        onClick={() => void queueFiles("download", file)}
                      >
                        <Download />
                      </Button>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      disabled={busy}
                      aria-label={`删除${directory(file) ? "目录" : "文件"} ${file.name}`}
                      title="删除"
                      onClick={() => setPrompt({ kind: "delete", file })}
                    >
                      <Trash2 />
                    </Button>
                    <Popover.Root
                      open={morePath === file.path}
                      onOpenChange={(open) =>
                        setMorePath(open ? file.path : null)
                      }
                    >
                      <Popover.Trigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          className="file-row-more-trigger"
                          disabled={busy}
                          aria-label={`更多 ${file.name}`}
                          title="更多"
                        >
                          <EllipsisVertical />
                        </Button>
                      </Popover.Trigger>
                      <Popover.Portal>
                        <Popover.Content
                          className="file-row-more"
                          align="end"
                          side="bottom"
                          sideOffset={4}
                          collisionPadding={8}
                          style={{ zIndex: 80 }}
                          onOpenAutoFocus={(event) => event.preventDefault()}
                        >
                          {canEdit(file) ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setMorePath(null);
                                void openEdit(file);
                              }}
                            >
                              编辑
                            </button>
                          ) : null}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setMorePath(null);
                              setPrompt({
                                kind: "rename",
                                file,
                                name: file.name,
                              });
                            }}
                          >
                            重命名
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setMorePath(null);
                              setPrompt({
                                kind: "chmod",
                                file,
                                mode: file.permissions || "644",
                              });
                            }}
                          >
                            权限
                          </button>
                        </Popover.Content>
                      </Popover.Portal>
                    </Popover.Root>
                  </div>
                )}
                {transfer ? (
                  <progress
                    className="file-transfer-bar"
                    value={transfer.percent}
                    max={100}
                    aria-label={`${file.name} 传输进度`}
                    aria-valuetext={
                      transfer.status === "running" &&
                      transfer.total > 0 &&
                      transfer.transferred >= transfer.total
                        ? "正在校验"
                        : `${transfer.percent}%`
                    }
                  />
                ) : null}
              </div>
            );
          })
        )}
        {!loading && !error && !displayedFiles.length && !skippedNames ? (
          <div className="table-empty">此目录为空</div>
        ) : null}
      </div>
      {busy ? (
        <footer>
          <LoaderCircle className="animate-spin" />
          正在处理文件，请稍候…
        </footer>
      ) : null}
      <Dialog
        open={!!prompt && prompt.kind !== "delete"}
        onOpenChange={(open) => {
          if (!open && !busy) setPrompt(null);
        }}
      >
        <DialogContent
          className={
            prompt?.kind === "edit"
              ? "file-edit-dialog sm:max-w-[680px]"
              : prompt?.kind === "rename" ||
                  prompt?.kind === "mkdir" ||
                  prompt?.kind === "chmod"
                ? "file-form-dialog gap-0 p-0 sm:max-w-[460px]"
                : undefined
          }
        >
          <DialogHeader>
            <DialogTitle>{promptTitle}</DialogTitle>
            {prompt?.kind === "edit" ? (
              <DialogDescription className="sr-only">
                在线编辑远程文本文件
              </DialogDescription>
            ) : (
              <DialogDescription className="sr-only">
                {promptTitle}
              </DialogDescription>
            )}
          </DialogHeader>
          {prompt?.kind === "mkdir" ? (
            <div className="file-form">
              <div className="file-form-row">
                <span>名称</span>
                <div className="file-form-field">
                  <Input
                    autoFocus
                    placeholder="请输入目录名称"
                    value={prompt.name}
                    onChange={(event) =>
                      setPrompt({ kind: "mkdir", name: event.target.value })
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void submitPrompt();
                      }
                    }}
                  />
                </div>
              </div>
            </div>
          ) : null}
          {prompt?.kind === "rename" ? (
            <div className="file-form">
              <div className="file-rename-info">
                <p>
                  将{directory(prompt.file) ? "目录" : "文件"}{" "}
                  <code>{prompt.file.name}</code> 重命名为：
                </p>
              </div>
              <Input
                autoFocus
                placeholder="请输入新名称"
                value={prompt.name}
                onChange={(event) =>
                  setPrompt({ ...prompt, name: event.target.value })
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void submitPrompt();
                  }
                }}
              />
            </div>
          ) : null}
          {prompt?.kind === "chmod" ? (
            <div className="file-form">
              <div className="file-form-row">
                <span>路径</span>
                <span className="file-form-value" title={prompt.file.name}>
                  {prompt.file.name}
                </span>
              </div>
              <div className="file-form-row">
                <span>权限</span>
                <div className="file-form-field">
                  <Input
                    autoFocus
                    inputMode="numeric"
                    placeholder="八进制，例如 755"
                    value={prompt.mode}
                    onChange={(event) =>
                      setPrompt({ ...prompt, mode: event.target.value })
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void submitPrompt();
                      }
                    }}
                  />
                  <p className="file-form-hint">使用八进制，例如 644 或 755</p>
                </div>
              </div>
            </div>
          ) : null}
          {prompt?.kind === "edit" ? (
            <FileCodeEditor
              fileName={prompt.file.name}
              original={prompt.original}
              value={prompt.content}
              onChange={(content) => setPrompt({ ...prompt, content })}
              onSave={() => void submitPrompt()}
            />
          ) : null}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setPrompt(null)}
            >
              取消
            </Button>
            <Button disabled={busy} onClick={() => void submitPrompt()}>
              {prompt?.kind === "edit"
                ? "保存"
                : prompt?.kind === "rename"
                  ? "重命名"
                  : "确定"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {prompt?.kind === "delete" ? (
        <DeleteConfirmDialog
          open
          label={`确定要删除远程${directory(prompt.file) ? "目录" : "文件"}“${prompt.file.name}”吗？`}
          hint={
            directory(prompt.file)
              ? "目录及其全部内容将被永久删除，此操作无法撤销。"
              : "文件将被永久删除，此操作无法撤销。"
          }
          loading={busy}
          onOpenChange={(open) => {
            if (!open) setPrompt(null);
          }}
          onConfirm={() => void submitPrompt()}
        >
          确定要删除远程{directory(prompt.file) ? "目录" : "文件"} “
          <strong>{prompt.file.name}</strong>” 吗？
        </DeleteConfirmDialog>
      ) : null}
    </aside>
  );
}
