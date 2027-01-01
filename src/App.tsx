import { ScreenLock } from "@/components/ScreenLock";
import { HostKeyPrompt } from "@/components/HostKeyPrompt";
import {
  effectiveShortcuts,
  isTerminalShortcut,
  shortcutMatches,
  userShortcutText,
} from "@/lib/shortcuts";
import type { LockStatus } from "@/lib/api";
import {
  animateAppTheme,
  applyWindowOpacity,
  resolveAppTheme,
  type ThemeTransitionOrigin,
} from "@/lib/themes";
import { HostSearch } from "@/components/HostSearch";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from "react";
import { flushSync } from "react-dom";
import { Tooltip } from "radix-ui";
import { Hint } from "@/components/ui/hint";
import {
  LockKeyhole,
  ArrowRightLeft,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Copy,
  Folder,
  FolderPlus,
  ListChecks,
  LoaderCircle,
  Moon,
  PackageSearch,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Sun,
  Tag,
  TerminalSquare,
  Trash2,
  UploadCloud,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input, SearchInput } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Toaster } from "@/components/ui/sonner";
import { ObjectStorageFolderIcon } from "@/components/ObjectStorageFolderIcon";
import { AssistantIcon, MonitorIcon } from "@/components/MonitorIcon";
import { HostEditor } from "@/components/HostEditor";
import { HomePage } from "@/components/HomePage";
import { connectionEntries } from "@/lib/connection-search";
import { SettingsPage } from "@/components/SettingsPage";
import { UpdateButton } from "@/components/UpdateButton";
import { WorkspaceMenu } from "@/components/WorkspaceMenu";
import { restoreTerminals, workspaceLayout, type ResolvedWorkspace } from "@/lib/workspaces";
import { SidebarResizeHandle } from "@/components/SidebarResizeHandle";
import { DatabasesPage } from "@/components/DatabasesPage";
import { DatabaseTree } from "@/components/databases/DatabaseTree";
import { DatabaseTreeMenus } from "@/components/databases/DatabaseTreeMenus";
import { useDatabaseConnections } from "@/lib/use-database-connections";
import { HostTree } from "@/components/HostTree";
import { GroupPath } from "@/components/GroupPath";
import { ResourceListNotice } from "@/components/ResourceListNotice";
import {
  APP_NAV,
  type AppNavItem,
  type AppView,
} from "@/lib/app-nav";
import { listAiHistory, type AiConversation } from "@/lib/ai-history";
import { BatchImportDialog } from "@/components/BatchImportDialog";
import { DeleteConfirmDialog } from "@/components/DeleteConfirmDialog";
import { FileManager } from "@/components/FileManager";
import { useTransferPolling } from "@/lib/file-transfers";
import {
  command,
  desktop,
  errorMessage,
  fromLocal,
  type Host,
  type LocalHost,
  type Preferences,
  type Target,
} from "@/lib/api";
import { cachePreferences } from "@/lib/preferences";
import { failStartup, finishStartup, trackStartupTasks } from "@/lib/startup";
import { cn } from "@/lib/utils";
import { getCurrentWindow } from "@tauri-apps/api/window";
const TerminalPane = lazy(() =>
  import("@/components/TerminalPane").then((module) => ({
    default: module.TerminalPane,
  })),
);
const AiAssistant = lazy(() =>
  import("@/components/AiAssistant").then((module) => ({
    default: module.AiAssistant,
  })),
);

/**
 * 终端面板的加载占位。正常情况下这个模块几百毫秒就绪；但开发时 Vite 重启过、
 * 或页面跨了一次构建还挂在那里，动态 import 会一直不 resolve —— 界面就永久停在
 * 「正在加载终端…」，看起来像连不上主机。超过 10 秒就明说并给一个重载入口。
 */
function TerminalLoading() {
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setStalled(true), 10_000);
    return () => window.clearTimeout(timer);
  }, []);
  if (!stalled) return <div className="table-empty">正在加载终端…</div>;
  return (
    <div className="table-empty terminal-loading">
      <span>终端组件没有加载出来，通常是开发服务器刚重启过。</span>
      <Button
        variant="outline"
        size="sm"
        onClick={() => window.location.reload()}
      >
        <RefreshCw />
        重新加载窗口
      </Button>
    </div>
  );
}
import type { AssistantTask, TerminalHandle } from "@/lib/terminal-ai";
import {
  activateTerminal,
  addTerminal,
  removeTerminal,
  terminalGroup,
  terminalGroups,
  type TerminalLayout,
} from "@/lib/terminal-layout";
import { TerminalWorkspace } from "@/components/TerminalWorkspace";
import { type TabNavigation, WorkspaceTab, WorkspaceTabBar } from "@/components/WorkspaceTabs";
import { PanelDock } from "@/components/PanelDock";
import { HostProfile, type HostProfileTab } from "@/components/HostProfile";
import { HostMonitor } from "@/components/HostMonitor";
import { MysqlMonitor } from "@/components/databases/MysqlMonitor";
import { PacketCapture } from "@/components/PacketCapture";
import { BatchCommand } from "@/components/BatchCommand";
import { CommandPicker } from "@/components/CommandPicker";
import { commandAction, type LibraryCommand } from "@/lib/command-library";
import { inputTarget } from "@/lib/terminal-input";

function WorkspaceTool({
  label, hint = label, enabled = true, reason = "请先连接 SSH 主机", active, onClick, children,
}: {
  label: string;
  hint?: string;
  enabled?: boolean;
  reason?: string;
  active?: boolean;
  onClick: () => void;
  children: ReactElement;
}) {
  return (
    <Hint side="left" text={enabled ? hint : `${label} · ${reason}`}>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={label}
        aria-pressed={enabled && active}
        disabled={!enabled}
        data-active={enabled && active}
        onClick={onClick}
      >
        {children}
      </Button>
    </Hint>
  );
}

interface Session {
  offline?: boolean;
  connected?: boolean;
  fontSize?: number;
  label?: string;
  terminalTitle?: string;
  cwd?: string;
  id: string;
  host: Host;
  target: Target;
}
function sessionTitle(session: Session) {
  return session.label || session.host.name;
}
function uniqueLocalHostCopyName(
  name: string,
  hosts: LocalHost[],
  group: string,
) {
  const taken = new Set(
    hosts
      .filter((host) => (host.group || "") === (group || ""))
      .map((host) => host.name),
  );
  const source = name.trim() || "主机";
  const base = `${source} 副本`;
  if (!taken.has(base)) return base;
  let index = 2;
  while (taken.has(`${source} 副本 ${index}`)) index += 1;
  return `${source} 副本 ${index}`;
}

export default function App({ initialPreferences }: { initialPreferences: Preferences }) {
  useTransferPolling();
  const [preferences, setPreferences] = useState(initialPreferences);
  const [lockStatus, setLockStatus] = useState<LockStatus>({
    configured: false,
    locked: false,
  });
  const [systemUser, setSystemUser] = useState("当前系统用户");
  const [systemShell, setSystemShell] = useState(
    /Win/.test(navigator.platform)
      ? "cmd"
      : /Mac/.test(navigator.platform)
        ? "zsh"
        : "bash",
  );
  const [ready, setReady] = useState(!desktop);
  const [view, setView] = useState<AppView>("home");
  const databases = useDatabaseConnections(ready && !lockStatus.locked);
  const [settingsTab, setSettingsTab] = useState("appearance");
  const [settingsOrigin, setSettingsOrigin] = useState<AppView | null>(null);
  const [localHosts, setLocalHosts] = useState<LocalHost[]>([]);
  const [localGroups, setLocalGroups] = useState<string[]>([]);
  const [hostCreateGroup, setHostCreateGroup] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [resourcePage, setResourcePage] = useState(1);
  const [workspaceHostPageSize, setWorkspaceHostPageSize] = useState(10);
  const [workspaceHostPageJump, setWorkspaceHostPageJump] = useState("1");
  const [workspaceSelectedHosts, setWorkspaceSelectedHosts] = useState<
    string[]
  >([]);
  const [workspaceCheckingHosts, setWorkspaceCheckingHosts] = useState<
    Set<string>
  >(() => new Set());
  const [workspaceEditingHost, setWorkspaceEditingHost] =
    useState<LocalHost | null>(null);
  const [inlineEditingHostId, setInlineEditingHostId] = useState<string | null>(
    null,
  );
  const [workspaceDeleteHosts, setWorkspaceDeleteHosts] = useState<LocalHost[]>(
    [],
  );
  const [workspaceDeletingHosts, setWorkspaceDeletingHosts] = useState(false);
  const [workspaceHostKeyword, setWorkspaceHostKeyword] = useState("");
  const [workspaceHostNotice, setWorkspaceHostNotice] = useState(true);
  const [workspaceBatchImportOpen, setWorkspaceBatchImportOpen] =
    useState(false);
  const [resourceGroupFilter, setResourceGroupFilter] = useState<string | null>(
    null,
  );
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(
    () => new Set(),
  );
  const [hostTreeOpen, setHostTreeOpen] = useState(false);
  const hostTreeRef = useRef<HTMLDivElement>(null);
  const hostTreeMenuRef = useRef<HTMLDivElement>(null);
  const [hostTreeMenu, setHostTreeMenu] = useState<
    | { kind: "root"; x: number; y: number }
    | { kind: "group"; group: string; x: number; y: number }
    | { kind: "host"; host: LocalHost; x: number; y: number }
    | null
  >(null);
  const [folderDialog, setFolderDialog] = useState<
    | { kind: "create"; parent: string | null }
    | { kind: "rename"; path: string }
    | null
  >(null);
  const [folderName, setFolderName] = useState("");
  const [folderSaving, setFolderSaving] = useState(false);
  const [folderDeletePath, setFolderDeletePath] = useState<string | null>(null);
  const [folderDeleting, setFolderDeleting] = useState(false);
  const [movingHost, setMovingHost] = useState<LocalHost | null>(null);
  const [moveTarget, setMoveTarget] = useState("");
  const [movingHostSaving, setMovingHostSaving] = useState(false);
  const [revealRevision, setRevealRevision] = useState(0);
  const [searchMode, setSearchMode] = useState<"all" | "terminal" | null>(null);
  const [databaseTabSlot, setDatabaseTabSlot] =
    useState<HTMLDivElement | null>(null);
  const [databaseActions, setDatabaseActions] = useState<HTMLDivElement | null>(null);
  const [terminalTabSlot, setTerminalTabSlot] = useState<HTMLDivElement | null>(null);
  const navigateTabs = useRef<TabNavigation>(null);
  const homeSearch = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [hostsInitialized, setHostsInitialized] = useState(false);
  const [error, setError] = useState("");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [terminalLayout, setTerminalLayout] = useState<TerminalLayout | null>(
    null,
  );
  const [fullscreen, setFullscreen] = useState(false);
  const shellNumber = useRef(1);
  const [active, setActive] = useState("home");
  const [batchOpen, setBatchOpen] = useState(false);
  const [picker, setPicker] = useState<{ id: string; item?: LibraryCommand } | null>(null);
  if (picker && (view !== "workspace" || picker.id !== active || lockStatus.locked)) {
    setPicker(null);
  }
  const [aiOpen, setAiOpen] = useState(false);
  const [aiCommand, setAiCommand] = useState<{ destination: string; task: AssistantTask } | null>(null);
  const [libraryDraft, setLibraryDraft] = useState("");
  const consumeAiCommand = useCallback(() => setAiCommand(null), []);
  const consumeLibraryDraft = useCallback(() => setLibraryDraft(""), []);
  if (lockStatus.locked && aiCommand) setAiCommand(null);
  if (lockStatus.locked && libraryDraft) setLibraryDraft("");
  function askCommand(destination: string, task: AssistantTask) {
    setAiCommand({ destination, task });
    setAiOpen(true);
  }
  function saveCandidate(text: string) {
    setLibraryDraft(text);
    settings("commands");
  }
  const [aiDatabases, setAiDatabases] = useState<string[]>([]);
  const [aiResume, setAiResume] = useState<{
    destination: string;
    item: AiConversation;
  } | null>(null);
  const consumeAiResume = useCallback((item: AiConversation) => {
    setAiResume((current) => current?.item === item ? null : current);
  }, []);
  if (lockStatus.locked && aiResume) setAiResume(null);
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [mysqlMonitorId, setMysqlMonitorId] = useState<string | null>(null);
  const [captureOpen, setCaptureOpen] = useState(false);
  const terminalHandles = useRef(new Map<string, TerminalHandle>());
  const [profileFiles, setProfileFiles] = useState<Target | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [hostProfileTab, setHostProfileTab] =
    useState<HostProfileTab>("overview");
  const preferenceQueue = useRef<Promise<void>>(Promise.resolve());
  const prefsRef = useRef(preferences);
  const [resolvedTheme, setResolvedTheme] = useState(() =>
    resolveAppTheme(
      preferences.theme,
      window.matchMedia("(prefers-color-scheme: dark)").matches,
    ),
  );
  useEffect(() => {
    if (!desktop || !ready || lockStatus.locked) return;
    const clean = () => {
      void listAiHistory(1).catch((value) =>
        toast.error(`清理 AI 会话失败：${errorMessage(value)}`),
      );
    };
    clean();
    const timer = window.setInterval(clean, 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [ready, lockStatus.locked]);
  useLayoutEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const root = document.documentElement;
    let frame = 0;
    function apply() {
      const theme = resolveAppTheme(preferences.theme, media.matches);
      // Keep surfaces and controls on the same frame during a theme change.
      root.dataset.themeSwitching = "";
      root.classList.toggle("dark", theme === "dark");
      root.dataset.theme = theme;
      setResolvedTheme(theme);
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          delete root.dataset.themeSwitching;
        });
      });
    }
    apply();
    if (preferences.theme === "system") media.addEventListener("change", apply);
    return () => {
      media.removeEventListener("change", apply);
      window.cancelAnimationFrame(frame);
      delete root.dataset.themeSwitching;
    };
  }, [preferences.theme]);
  useEffect(() => {
    // Surface colors blend with the desktop via --window-opacity so text,
    // icons and borders stay opaque; dialogs follow --popup-opacity.
    applyWindowOpacity(
      document.documentElement,
      preferences.windowOpacity ?? 100,
    );
  }, [preferences.windowOpacity]);
  useLayoutEffect(() => {
    if (ready) finishStartup();
  }, [ready]);
  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    // Wait out React development replay before restoring native session state.
    queueMicrotask(() => {
      if (cancelled) return;
      void command<{ name: string; username?: string }>("system_shell_info")
        .then((shell) => {
          if (!cancelled && shell?.name) setSystemShell(shell.name);
          if (!cancelled && shell?.username) setSystemUser(shell.username);
        })
        .catch((error) => console.error("读取本机终端信息失败", error));
      const track = trackStartupTasks();
      void Promise.all([
        track(
          "正在初始化会话…",
          command("workspace_restore").catch((error) => {
            if (!cancelled) setError(errorMessage(error));
            return null;
          }),
        ),
        track("正在检查锁屏状态…", command<LockStatus>("lock_status")),
      ])
        .then(([, lock]) => {
          if (cancelled) return;
          if (lock) setLockStatus(lock);
          setReady(true);
        })
        .catch((error) => {
          if (!cancelled) {
            failStartup(error);
          }
        });
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const refreshLocal = useCallback(async () => {
    if (!desktop) return;
    setLoading(true);
    try {
      const [hosts, groups] = await Promise.all([
        command<LocalHost[]>("local_hosts"),
        command<string[]>("groups_list"),
      ]);
      setLocalHosts(
        hosts.map((host) => ({
          ...host,
          tags: host.tags ?? [],
          tunnels: host.tunnels ?? [],
          hasPassword: host.hasPassword ?? false,
        })),
      );
      setLocalGroups(groups);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setLoading(false);
      setHostsInitialized(true);
    }
  }, []);
  function isHostFolder(path: string) {
    return localGroups.some(
      (name) => name === path || name.startsWith(`${path}/`),
    );
  }
  function remapGroup(from: string, to: string | null) {
    const prefix = `local:group:${from}`;
    setExpandedGroups((current) => {
      const next = new Set<string>();
      for (const key of current) {
        if (key === prefix || key.startsWith(`${prefix}/`)) {
          if (to) next.add(`local:group:${to}${key.slice(prefix.length)}`);
        } else next.add(key);
      }
      return next;
    });
    setResourceGroupFilter((current) => {
      if (preferences.groupBy !== "group" || !current) return current;
      if (current === from) return to;
      if (current.startsWith(`${from}/`))
        return to ? `${to}${current.slice(from.length)}` : null;
      return current;
    });
  }
  function openFolderCreate(parent: string | null) {
    setHostTreeMenu(null);
    setFolderDialog({ kind: "create", parent });
    setFolderName("");
  }
  function openFolderRename(path: string) {
    setHostTreeMenu(null);
    setFolderDialog({ kind: "rename", path });
    setFolderName(path.split("/").at(-1) ?? path);
  }
  async function saveFolder() {
    if (!folderDialog || folderSaving) return;
    const name = folderName.trim();
    if (!name || name.includes("/")) {
      toast.error(!name ? "请输入文件夹名称" : "文件夹名称不能包含 /");
      return;
    }
    const previous = folderDialog.kind === "rename" ? folderDialog.path : null;
    const parent =
      folderDialog.kind === "create"
        ? folderDialog.parent
        : folderDialog.path.split("/").slice(0, -1).join("/");
    const path = parent ? `${parent}/${name}` : name;
    setFolderSaving(true);
    try {
      if (path !== previous) {
        await command("group_save", { previous, name: path });
        if (previous) remapGroup(previous, path);
        else if (parent)
          setExpandedGroups((current) =>
            new Set(current).add(`local:group:${parent}`),
          );
        await refreshLocal();
        toast.success(previous ? "文件夹已重命名" : "文件夹已创建");
      }
      setFolderDialog(null);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setFolderSaving(false);
    }
  }
  async function deleteFolder() {
    if (!folderDeletePath || folderDeleting) return;
    setFolderDeleting(true);
    try {
      await command("group_delete", { name: folderDeletePath });
      remapGroup(folderDeletePath, null);
      setFolderDeletePath(null);
      await refreshLocal();
      toast.success("文件夹已删除");
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setFolderDeleting(false);
    }
  }
  async function moveLocalHostToGroup(host: LocalHost, group: string) {
    await command("save_host", {
      host: { ...host, group },
      password: null,
    });
    await refreshLocal();
  }
  async function moveHostToGroup() {
    if (!movingHost || movingHostSaving) return;
    setMovingHostSaving(true);
    try {
      await moveLocalHostToGroup(
        movingHost,
        moveTarget === "__unassigned__" ? "" : moveTarget,
      );
      setMovingHost(null);
      toast.success("主机分组已更新");
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setMovingHostSaving(false);
    }
  }
  async function duplicateLocalHost(host: LocalHost) {
    setHostTreeMenu(null);
    if (!host.id) return;
    try {
      await command("duplicate_host", {
        id: host.id,
        name: uniqueLocalHostCopyName(host.name, localHosts, host.group),
      });
      if (host.group)
        setExpandedGroups((current) =>
          new Set(current).add(`local:group:${host.group}`),
        );
      await refreshLocal();
      toast.success("已在当前分组创建副本");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function dropHostIntoGroup(host: Host, group: string) {
    if (!host.local || host.group === group || preferences.groupBy !== "group")
      return;
    try {
      await moveLocalHostToGroup(
        host.local,
        group === "未分组" && !isHostFolder(group) ? "" : group,
      );
      toast.success(`已将“${host.name}”移动到“${group}”`);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function dropGroupIntoGroup(source: string, target: string) {
    if (
      preferences.groupBy !== "group" ||
      !isHostFolder(source) ||
      !isHostFolder(target)
    )
      return;
    const name = source.split("/").filter(Boolean).at(-1);
    const path = `${target}/${name}`;
    if (
      !name ||
      path === source ||
      source === target ||
      target.startsWith(`${source}/`)
    )
      return;
    try {
      await command("group_move", { source, target });
      remapGroup(source, path);
      setExpandedGroups((current) =>
        new Set(current).add(`local:group:${target}`),
      );
      await refreshLocal();
      toast.success(`已将“${name}”移动到“${target}”`);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  useEffect(() => {
    if (!hostTreeMenu) return;
    const close = () => setHostTreeMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [hostTreeMenu]);
  useLayoutEffect(() => {
    const menu = hostTreeMenuRef.current;
    if (!hostTreeMenu || !menu) return;
    menu.style.left = `${Math.max(8, Math.min(hostTreeMenu.x, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(hostTreeMenu.y, window.innerHeight - menu.offsetHeight - 8))}px`;
  }, [hostTreeMenu]);
  useEffect(() => {
    // Synchronize native SQLite data once bootstrap has completed.
    // oxlint-disable-next-line react/set-state-in-effect
    if (ready && !lockStatus.locked) void refreshLocal();
  }, [ready, refreshLocal, lockStatus.locked]);
  async function lockWorkspace() {
    if (!lockStatus.configured) {
      settings("security");
      toast.info("请先设置锁屏密码");
      return;
    }
    try {
      const value = await command<LockStatus>("screen_lock");
      setSearchMode(null);
      setHostTreeMenu(null);
      setLockStatus(value);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function unlockWorkspace() {
    setLockStatus((current) => ({ ...current, locked: false }));
    requestAnimationFrame(() => terminalHandles.current.get(active)?.focus());
  }
  const keyboardShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (lockStatus.locked || event.isComposing) return;
    if (document.documentElement.dataset.shortcutRecording === "true") return;
    if (document.querySelector('[data-terminal-dragging="true"]')) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const element = event.target instanceof Element ? event.target : null;
    if (element?.closest("[data-shortcut-recorder]")) return;
    const bindings = effectiveShortcuts(preferences.shortcuts);
    const action = Object.entries(bindings).find(
      ([id, binding]) => !isTerminalShortcut(id) && shortcutMatches(event, binding),
    )?.[0];
    const editing =
      element?.closest('input,textarea,[contenteditable="true"]') &&
      !element.closest(".terminal-surface");
    const dialogOpen = document.querySelector('[role="dialog"]');
    const workspaceAction =
      view === "workspace" ||
      action === "nextTab" || action === "previousTab" || action === "closeTab" ||
      ((view === "home" || mysqlConnection) &&
        (action === "newShell" || action === "fullscreen" || action === "commandLibrary"));
    const blocked = !workspaceAction || editing || dialogOpen;
    if (!action) {
      const custom = (preferences.userShortcuts ?? []).find(
        (item) => item.binding && shortcutMatches(event, item.binding),
      );
      if (!custom || blocked) return;
      event.preventDefault();
      event.stopPropagation();
      const terminal = terminalHandles.current.get(active);
      if (!terminal) {
        toast.info("请先打开一个终端");
        return;
      }
      void terminal.send(userShortcutText(custom)).catch((error) => {
        toast.error(errorMessage(error));
      });
      return;
    }
    if (!["search", "lock", "settings"].includes(action) && blocked) return;
    event.preventDefault();
    event.stopPropagation();
    if (action === "commandLibrary") {
      if (activeSession && view === "workspace") setPicker({ id: active });
      else settings("commands");
      return;
    }
    if (action === "search") {
      if (homeSearch.current) {
        if (dialogOpen) return;
        homeSearch.current.focus();
        homeSearch.current.select();
        return;
      }
      setSearchMode((mode) => (mode ? null : "all"));
      return;
    }
    if (action === "settings") {
      settings();
      return;
    }
    if (action === "lock") {
      void lockWorkspace();
      return;
    }
    if (action === "fullscreen") {
      void toggleFullscreen();
      return;
    }
    if (action === "newShell") {
      newSystemShell();
      return;
    }
    if (action === "closeTab" || action === "nextTab" || action === "previousTab") {
      navigateTabs.current?.(action);
      return;
    }
    if (action === "zoomReset") {
      setSessions((current) =>
        current.map((session) =>
          session.id === active ? { ...session, fontSize: undefined } : session,
        ),
      );
      return;
    }
    const delta = action === "zoomIn" ? 1 : -1;
    setSessions((current) =>
      current.map((session) =>
        session.id === active
          ? {
              ...session,
              fontSize: Math.max(
                10,
                Math.min(
                  24,
                  (session.fontSize ?? preferences.fontSize) + delta,
                ),
              ),
            }
          : session,
      ),
    );
  });
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => keyboardShortcut(event);
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  }, []);
  function patchPreferences(
    patch: Partial<Preferences>,
    themeOrigin?: ThemeTransitionOrigin,
  ): Promise<void> {
    const operation = preferenceQueue.current.then(async () => {
      const next = { ...prefsRef.current, ...patch };
      if (desktop) await command("preferences_save", { preferences: next });
      prefsRef.current = next;
      cachePreferences(next);
      if (themeOrigin) {
        await animateAppTheme(() => {
          // Commit React and the layout effect before the new snapshot is taken.
          flushSync(() => setPreferences(next));
        }, themeOrigin);
      } else {
        setPreferences(next);
      }
    });
    preferenceQueue.current = operation.catch(() => {});
    return operation;
  }
  function selectAiModel(gatewayId: string, model: string): Promise<void> {
    const current = prefsRef.current;
    if (!model.trim()) {
      return Promise.reject(new Error("请选择有效的模型"));
    }
    if (
      current.activeAiGatewayId !== gatewayId ||
      !current.aiGateways.some((gateway) => gateway.id === gatewayId)
    ) {
      return Promise.reject(new Error("当前网关已变更，请重新选择模型"));
    }
    return patchPreferences({
      aiGateways: current.aiGateways.map((gateway) =>
        gateway.id === gatewayId ? { ...gateway, model } : gateway,
      ),
    });
  }
  function settings(tab?: string) {
    if (view !== "settings") setSettingsOrigin(view);
    if (tab) setSettingsTab(tab === "hosts" ? "appearance" : tab);
    setView("settings");
  }
  function closeSettings() {
    if (view === "settings") setView(settingsOrigin ?? "home");
    else if (view === "workspace") terminalHandles.current.get(active)?.focus();
    setSettingsOrigin(null);
    setSettingsTab("appearance");
  }
  function openCommand(id: string, item?: LibraryCommand) {
    if (id !== active || lockStatus.locked || view !== "workspace") return;
    if (!item || commandAction(item) !== "填入") {
      setPicker({ id, item });
      return;
    }
    void fillTerminal(id, item.command);
  }
  async function fillTerminal(id: string, text: string, sourceSession?: string) {
    if (id !== active || lockStatus.locked || view !== "workspace") return;
    const terminal = getTerminal(id);
    if (!terminal || (sourceSession && terminal.sessionId() !== sourceSession)) {
      toast.error("来源会话已变化，请重新生成命令");
      return;
    }
    try {
      const write = terminal.prepareLibraryInput(text, false);
      terminal.focus();
      await write();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function testWorkspaceHost(host: LocalHost) {
    if (!host.id) {
      toast.error("无法检测未保存的主机");
      return;
    }
    const hostId = host.id;
    setWorkspaceCheckingHosts((current) => new Set(current).add(hostId));
    try {
      await command<{ message: string }>("local_connectivity_test", {
        host: { ...host, proxy: host.proxy ?? null },
        password: null,
        proxyPassword: null,
      });
      toast.success(`${host.address} SSH 连通正常`);
    } catch (error) {
      toast.error(
        `${host.name}（${host.address}:${host.port}）：${errorMessage(error)}`,
      );
    } finally {
      setWorkspaceCheckingHosts((current) => {
        const next = new Set(current);
        next.delete(hostId);
        return next;
      });
    }
  }
  async function deleteWorkspaceHost() {
    if (!workspaceDeleteHosts.length || workspaceDeletingHosts) return;
    setWorkspaceDeletingHosts(true);
    try {
      for (const host of workspaceDeleteHosts) {
        if (!host.id) continue;
        await command("delete_host", { id: host.id });
      }
      toast.success(
        workspaceDeleteHosts.length === 1
          ? `已删除 ${workspaceDeleteHosts[0].name}`
          : `已删除 ${workspaceDeleteHosts.length} 台主机`,
      );
      setWorkspaceDeleteHosts([]);
      setWorkspaceSelectedHosts([]);
      await refreshLocal();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setWorkspaceDeletingHosts(false);
    }
  }
  function revealHost(host: Host, select = true) {
    setInlineEditingHostId(null);
    if (select) {
      if (host.id !== selectedId) setHostProfileTab("overview");
      setSelectedId(host.id);
    }
    const paths =
      preferences.groupBy === "tag"
        ? host.tags.length
          ? host.tags
          : ["无标签"]
        : (host.groupPaths ?? [host.group]);
    setExpandedGroups((current) => {
      const next = new Set(current);
      for (const path of paths) {
        const parts = preferences.groupBy === "tag" ? [path] : path.split("/");
        for (let index = 1; index <= parts.length; index++) {
          next.add(
            `local:${preferences.groupBy}:${parts.slice(0, index).join("/")}`,
          );
        }
      }
      return next;
    });
    setRevealRevision((current) => current + 1);
  }
  function openHostProfile(host: Host) {
    revealHost(host);
    setView("workspace");
    setActive("home");
  }
  function closeHostProfile() {
    setInlineEditingHostId(null);
    setSelectedId(null);
    if (view !== "workspace" || active !== "home") return;
    const fallback = sessions.at(-1);
    if (fallback) activateSession(fallback);
  }
  function activateSession(session: Session) {
    setTerminalLayout((layout) => activateTerminal(layout, session.id));
    setActive(session.id);
    setView("workspace");
    if (session.target.mode === "shell") return;

    // Prefer fresh resource metadata after a host has moved to another group.
    const host = localHosts.find((host) => host.id === session.host.id);
    const current = host ? fromLocal(host) : session.host;
    revealHost(current, false);
  }
  function aiHistoryScope(session: Session) {
    return JSON.stringify(["local", session.host.local?.username ?? ""]);
  }
  function databaseAiScope(db: (typeof databases.connections)[number]) {
    return JSON.stringify([db.address, db.port, db.username, db.database]);
  }
  function continueAiConversation(item: AiConversation) {
    if (!item.target) {
      setSelectedId(null);
      setActive("home");
      setView("workspace");
      setAiResume({ destination: "chat", item });
      setAiOpen(true);
      return true;
    }
    const target = item.target;
    if (target.mode === "mysql") {
      const db = databases.connections.find((db) => db.engine === "mysql" && db.id === target.id && databaseAiScope(db) === target.historyScope);
      if (!db) {
        toast.error("原数据库连接已变更，无法恢复此会话");
        return false;
      }
      databases.openResource(db, { kind: "connection", database: "" });
      setView("databases");
      setAiResume({ destination: `database:${db.id}`, item });
      setAiOpen(true);
      return true;
    }
    const matches = sessions.filter(
      (session) =>
        session.target.mode === target.mode &&
        session.target.id === target.id &&
        session.host.address === target.hostAddress &&
        aiHistoryScope(session) === target.historyScope,
    );
    const match = matches.find((session) => session.id === active) ?? matches[0];
    if (!match) {
      toast.error(`请先使用原账号连接主机 ${item.hostName}，再继续此会话`);
      return false;
    }
    activateSession(match);
    setAiResume({ destination: match.id, item });
    setAiOpen(true);
    return true;
  }
  function closeSession(id: string) {
    const group = terminalGroup(terminalLayout, id);
    const layout = removeTerminal(terminalLayout, id);
    setTerminalLayout(layout);
    setSessions((current) => current.filter((session) => session.id !== id));
    if (!layout) setFilesOpen(false);
    if (active === id) {
      const groups = terminalGroups(layout);
      const next =
        groups.find((item) => item.id === group?.id)?.active ??
        groups[0]?.active;
      const survivor = sessions.find((session) => session.id === next);
      if (survivor) {
        if (view === "workspace") activateSession(survivor);
        else setActive(survivor.id);
      } else {
        setActive("home");
        setMonitorOpen(false);
        if (view === "workspace" && databases.active) setView("databases");
      }
    }
  }
  function updateTerminal<K extends "terminalTitle" | "cwd" | "connected">(id: string, key: K, value: Session[K]) {
    setSessions((current) => {
      const session = current.find((item) => item.id === id);
      if (!session || session[key] === value) return current;
      return current.map((item) =>
        item.id === id ? { ...item, [key]: value } : item,
      );
    });
  }
  function reviewTarget(session: Session) {
    return {
      id: session.id,
      ...inputTarget(
        session.host,
        sessionTitle(session),
        session.target.mode === "shell" ? systemUser : undefined,
      ),
    };
  }
  function getTerminal(id: string) {
    return terminalHandles.current.get(id);
  }
  function systemSession(id = crypto.randomUUID()): Session {
    return {
      id,
      label: `本机 ${systemShell} · ${shellNumber.current++}`,
      host: {
        id,
        name: `本机 ${systemShell}`,
        address: "本机",
        port: 0,
        group: "本机终端",
        mode: "local",
        tags: [],
      },
      target: { mode: "shell", id },
    };
  }
  async function toggleFullscreen() {
    if (!desktop) return;
    try {
      const window = getCurrentWindow();
      const next = !(await window.isFullscreen());
      await window.setFullscreen(next);
      setFullscreen(next);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function minimizeWindow() {
    if (!desktop) return;
    try {
      await getCurrentWindow().minimize();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function toggleMaximizeWindow() {
    if (!desktop) return;
    try {
      await getCurrentWindow().toggleMaximize();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function closeWindow() {
    if (!desktop) return;
    try {
      await getCurrentWindow().close();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  function newSystemShell() {
    appendSession(systemSession());
  }
  function openSession(session: Session) {
    if (session.offline) {
      setSessions((items) => items.map((item) =>
        item.id === session.id ? { ...item, offline: false } : item,
      ));
    }
    activateSession(session);
  }
  function restoreWorkspace({ snapshot, terminals, mysql }: ResolvedWorkspace, connect: boolean) {
    const ids = new Map<string, string>();
    const restored: Session[] = [];
    for (const { id, hostId, host } of terminals) {
      if (hostId !== null && !host) continue;
      const nextId = crypto.randomUUID();
      const session = host
        ? { id: nextId, host, target: { mode: host.mode, id: host.id } }
        : systemSession(nextId);
      ids.set(id, nextId);
      restored.push({ ...session, offline: !connect });
    }
    const { layout, fallback } = restoreTerminals(snapshot.layout, ids);
    const tabs = mysql.flatMap(({ connection, tab }) => connection ? [tab] : []);
    const databaseFocused = tabs.length > 0 && (snapshot.databaseFocused || !layout);
    const panels = snapshot.panels;
    closeHostFiles();
    setSelectedId(null);
    setSessions(restored);
    setTerminalLayout(layout);
    setActive(ids.get(snapshot.active) ?? fallback ?? "home");
    databases.restoreTabs(tabs, snapshot.selected, connect);
    setView(databaseFocused ? "databases" : "workspace");
    setMonitorOpen(panels.monitor);
    setFilesOpen(panels.files);
    setAiOpen(panels.ai);
    setCaptureOpen(false);
    setMysqlMonitorId(databaseFocused && panels.mysqlMonitor
      ? tabs.find((tab) => tab.id === snapshot.selected)?.connectionId ?? null : null);
    void patchPreferences({
      aiPanelWidth: panels.width,
      sidebarHidden: panels.sidebarHidden,
      sidebarWidth: panels.sidebarWidth,
    }).catch((error) => toast.error(errorMessage(error)));
  }
  function appendSession(session: Session) {
    setSessions((current) => [...current, session]);
    setTerminalLayout((layout) => addTerminal(layout, session.id, active));
    activateSession(session);
  }
  function openConnection(host: Host, purpose: "terminal" | "files") {
    const target: Target = { mode: host.mode, id: host.id };
    if (purpose === "files") {
      setProfileFiles(target);
      setView("workspace");
    } else {
      const id = crypto.randomUUID();
      appendSession({ id, host, target });
    }
  }
  const closeHostFiles = useCallback(() => {
    setProfileFiles((current) => {
      if (current) {
        void command("file_close", { target: current }).catch(
          () => undefined,
        );
      }
      return null;
    });
  }, []);
  async function connect(
    host: Host,
    purpose: "terminal" | "files" = "terminal",
  ) {
    if (!desktop) {
      toast.error("请在 Pixiu Shell 桌面应用中连接主机");
      return;
    }
    openConnection(host, purpose);
  }
  const hosts = useMemo(() => localHosts.map(fromLocal), [localHosts]);
  const selected = hosts.find((host) => host.id === selectedId);
  const openedSessions = sessions.filter((session) => !session.offline);
  const activeSession = openedSessions.find((session) => session.id === active);
  const terminalActive = view === "workspace" && !!activeSession;
  const sshActive = terminalActive && activeSession.target.mode !== "shell";
  const terminalReady = terminalActive && !!activeSession.connected;
  const sshReady = terminalReady && sshActive;
  const hostProfileOpen =
    view === "workspace" && active === "home" && !!selected;
  const fileSession = filesOpen && activeSession?.target.mode !== "shell" ? activeSession : null;
  const monitorPanelOpen = monitorOpen && sshActive;
  const mysqlConnection =
    ready && !lockStatus.locked && !databases.offline && view === "databases" && databases.active?.engine === "mysql"
      ? databases.active
      : null;
  const aiDatabaseId = aiOpen ? mysqlConnection?.id : undefined;
  if (lockStatus.locked && aiDatabases.length) setAiDatabases([]);
  else if (aiDatabaseId && !aiDatabases.includes(aiDatabaseId)) setAiDatabases([...aiDatabases, aiDatabaseId]);
  const monitoredMysql =
    mysqlMonitorId === mysqlConnection?.id ? mysqlConnection : null;
  if (mysqlMonitorId !== null && !monitoredMysql && !databases.offline) setMysqlMonitorId(null);
  const capturePanelOpen = captureOpen && sshActive;
  const normalizedWorkspaceHostKeyword = workspaceHostKeyword
    .trim()
    .toLowerCase();
  const keywordFiltered = hosts.filter(
    (host) =>
      !normalizedWorkspaceHostKeyword ||
      [host.name, host.address, host.group, ...(host.groupPaths ?? [])].some(
        (value) => value.toLowerCase().includes(normalizedWorkspaceHostKeyword),
      ),
  );
  const workspaceResourceFiltered = keywordFiltered.filter(
    (host) =>
      !resourceGroupFilter ||
      (preferences.groupBy === "tag"
        ? (host.tags.length ? host.tags : ["无标签"]).includes(
            resourceGroupFilter,
          )
        : (host.groupPaths ?? [host.group]).some(
            (path) =>
              path === resourceGroupFilter ||
              path.startsWith(`${resourceGroupFilter}/`),
          )),
  );
  const resourcePageCount = Math.max(
    1,
    Math.ceil(workspaceResourceFiltered.length / workspaceHostPageSize),
  );
  const safeWorkspaceHostPage = Math.min(resourcePage, resourcePageCount);
  const pagedResources = workspaceResourceFiltered.slice(
    (safeWorkspaceHostPage - 1) * workspaceHostPageSize,
    safeWorkspaceHostPage * workspaceHostPageSize,
  );
  function toggleHostGroup(key: string) {
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  function selectHostGroup(path: string | null) {
    setResourceGroupFilter(path);
    setInlineEditingHostId(null);
    setSelectedId(null);
    setWorkspaceSelectedHosts([]);
    setResourcePage(1);
    setWorkspaceHostPageJump("1");
    setActive("home");
    setView("workspace");
  }
  const workspaceHostPageNumbers = Array.from(
    { length: Math.min(resourcePageCount, 5) },
    (_, index) => {
      const first = Math.min(
        Math.max(1, safeWorkspaceHostPage - 2),
        Math.max(1, resourcePageCount - 4),
      );
      return first + index;
    },
  );
  function goToWorkspaceHostPage(page: number) {
    const next = Math.min(Math.max(1, page), resourcePageCount);
    setResourcePage(next);
    setWorkspaceHostPageJump(String(next));
  }
  const groups = new Map<string, Host[]>();
  if (preferences.groupBy === "group") {
    for (const name of localGroups) groups.set(name, []);
  }
  for (const host of hosts) {
    for (const name of preferences.groupBy === "tag"
      ? host.tags.length
        ? host.tags
        : ["无标签"]
      : (host.groupPaths ?? [host.group])) {
      const group = groups.get(name);
      if (group) group.push(host);
      else groups.set(name, [host]);
    }
  }
  useLayoutEffect(() => {
    if (!revealRevision || preferences.sidebarHidden || !hostTreeOpen) return;
    const tree = hostTreeRef.current;
    const id = activeSession?.host.id ?? selectedId;
    const row = [
      ...(tree?.querySelectorAll<HTMLElement>(".host-row") ?? []),
    ].find((element) => element.dataset.hostId === id);
    if (!tree || !row) return;
    const scroll = tree.closest<HTMLElement>(".app-nav__places") ?? tree;
    const bounds = scroll.getBoundingClientRect();
    const rowBounds = row.getBoundingClientRect();
    if (rowBounds.top < bounds.top)
      scroll.scrollTop += rowBounds.top - bounds.top;
    else if (rowBounds.bottom > bounds.bottom)
      scroll.scrollTop += rowBounds.bottom - bounds.bottom;
  }, [
    revealRevision,
    expandedGroups,
    preferences.sidebarHidden,
    hostTreeOpen,
    selectedId,
    activeSession?.host.id,
  ]);
  function searchEntries(terminalOnly = false) {
    return connectionEntries({
      hosts,
      databases: terminalOnly ? [] : databases.connections,
      sessions: sessions.map((session) => ({
        id: session.id,
        name: sessionTitle(session),
        host: session.host,
        local: session.target.mode === "shell",
        open: () => {
          openSession(session);
          requestAnimationFrame(() =>
            terminalHandles.current.get(session.id)?.focus(),
          );
        },
      })),
      onHost: (host) => void connect(host),
      onDatabase: (connection) => {
        databases.openResource(connection, { kind: "connection", database: "" });
        setView("databases");
      },
    });
  }
  function selectNav(item: AppNavItem) {
    if (item.id === "local-shell") {
      newSystemShell();
      return;
    }
    if (item.id === "lock") {
      void lockWorkspace();
      return;
    }
    if (item.id === "hosts") {
      if (!preferences.sidebarHidden) {
        setHostTreeOpen((current) => view !== "workspace" || !current);
      }
      selectHostGroup(null);
      return;
    }
    if (item.id === "databases") {
      if (!preferences.sidebarHidden) {
        databases.setTreeOpen((current) => view !== "databases" || !current);
      }
      if (view === "databases") databases.showList();
      setView("databases");
      return;
    }
    if (item.view) setView(item.view);
  }
  function renderNavItem(item: AppNavItem) {
    const Icon = item.icon;
    const active = view === item.view;
    return (
      <Button
        key={item.id}
        type="button"
        variant="ghost"
        className="app-nav__item"
        aria-label={item.label}
        title={
          (item.id === "hosts" || item.id === "databases") &&
          !preferences.sidebarHidden &&
          active
            ? (item.id === "hosts" ? hostTreeOpen : databases.treeOpen)
              ? `收起${item.label}树`
              : `展开${item.label}树`
            : item.label
        }
        aria-current={item.kind === "page" && active ? "page" : undefined}
        aria-expanded={
          item.id === "hosts"
            ? hostTreeOpen && !preferences.sidebarHidden
            : item.id === "databases"
              ? databases.treeOpen && !preferences.sidebarHidden
              : undefined
        }
        aria-controls={
          item.id === "hosts"
            ? "sidebar-host-tree"
            : item.id === "databases"
              ? "sidebar-database-tree"
              : undefined
        }
        data-active={active}
        onClick={() => selectNav(item)}
        onContextMenu={
          item.id === "hosts"
            ? (event) => {
                event.preventDefault();
                setHostTreeMenu({
                  kind: "root",
                  x: event.clientX,
                  y: event.clientY,
                });
              }
            : item.id === "databases"
              ? (event) => {
                  event.preventDefault();
                  databases.setTreeMenu({
                    kind: "root",
                    x: event.clientX,
                    y: event.clientY,
                  });
                }
              : undefined
        }
      >
        <Icon />
        <span className="app-nav__label">{item.label}</span>
      </Button>
    );
  }
  return (
    <>
      <div
        inert={lockStatus.locked}
        style={
          {
            "--sidebar-width": `${preferences.sidebarWidth ?? 214}px`,
            visibility: lockStatus.locked ? "hidden" : undefined,
          } as CSSProperties
        }
        className={cn(
          "app-shell",
          desktop && /Mac/.test(navigator.platform) && "native-macos",
        )}
        data-view={view}
        data-sidebar-hidden={preferences.sidebarHidden ? "true" : undefined}
        data-fullscreen={fullscreen}
      >
        <header
          className="window-toolbar"
          data-tauri-drag-region
        >
          <div className="window-leading" data-tauri-drag-region>
            <div className="traffic-light-space" aria-hidden="true" />
            <div className="traffic-lights" aria-label="窗口控制">
              <button
                type="button"
                className="traffic-light traffic-light--close"
                aria-label="关闭窗口"
                title="关闭"
                onClick={() => void closeWindow()}
              >
                <svg viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M3 3l4 4M7 3l-4 4" />
                </svg>
              </button>
              <button
                type="button"
                className="traffic-light traffic-light--min"
                aria-label="最小化窗口"
                title="最小化"
                onClick={() => void minimizeWindow()}
              >
                <svg viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M2.5 5h5" />
                </svg>
              </button>
              <button
                type="button"
                className="traffic-light traffic-light--max"
                aria-label="最大化或还原窗口"
                title="最大化 / 还原"
                onClick={() => void toggleMaximizeWindow()}
              >
                <svg viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M5 2.5v5M2.5 5h5" />
                </svg>
              </button>
            </div>
            <button
              type="button"
              className="window-brand"
              title="Pixiu Shell"
              aria-label="Pixiu Shell"
              onClick={() => setView("home")}
            >
              <span className="window-brand__name">Pixiu Shell</span>
            </button>
          </div>
          <WorkspaceTabBar ref={navigateTabs}>
            <div className="contents" ref={setTerminalTabSlot} />
            {selected && (
              <WorkspaceTab
                icon={<Server />}
                title="详情"
                tooltip="主机详情"
                closeLabel="关闭主机详情"
                active={view === "workspace" && active === "home"}
                onActivate={() => openHostProfile(selected)}
                onClose={closeHostProfile}
              />
            )}
            <div className="session-tab-group" ref={setDatabaseTabSlot} />
            {settingsOrigin && (
              <WorkspaceTab
                icon={<Settings />}
                title="设置"
                closeLabel="关闭设置"
                active={view === "settings"}
                onActivate={() => settings()}
                onClose={closeSettings}
              />
            )}
          </WorkspaceTabBar>
          <div className="window-actions">
            <WorkspaceMenu
              ready={desktop && ready && hostsInitialized && databases.initialized && !lockStatus.locked}
              hosts={hosts}
              connections={databases.connections}
              editing={databases.tabs.some((tab) => tab.execution || tab.dirty || tab.dataDirty)}
              current={workspaceLayout(sessions, databases.tabs, {
                layout: terminalLayout,
                active,
                selected: databases.selected,
                databaseFocused: view === "databases",
                panels: {
                  files: filesOpen, monitor: monitorOpen, ai: aiOpen,
                  mysqlMonitor: !!mysqlMonitorId,
                  width: preferences.aiPanelWidth,
                  sidebarHidden: preferences.sidebarHidden,
                  sidebarWidth: preferences.sidebarWidth,
                },
              })}
              onRestore={restoreWorkspace}
            />
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="切换主题"
              title={resolvedTheme === "dark" ? "切换亮色模式" : "切换深色模式"}
              onClick={(event) => {
                const bounds = event.currentTarget.getBoundingClientRect();
                const origin =
                  event.detail === 0
                    ? {
                        x: bounds.left + bounds.width / 2,
                        y: bounds.top + bounds.height / 2,
                      }
                    : { x: event.clientX, y: event.clientY };
                void patchPreferences(
                  { theme: resolvedTheme === "dark" ? "light" : "dark" },
                  origin,
                ).catch((error) => toast.error(errorMessage(error)));
              }}
            >
              {resolvedTheme === "dark" ? <Sun /> : <Moon />}
            </Button>
            <UpdateButton
              ready={desktop && ready && !lockStatus.locked}
              onOpen={() => settings("about")}
            />
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="设置"
              title="设置"
              data-active={view === "settings"}
              onClick={() => settings()}
            >
              <Settings />
            </Button>
          </div>
        </header>
        <aside className="sidebar app-nav" aria-label="主导航">
          <nav className="app-nav__list app-nav__places" aria-label="功能模块">
            {renderNavItem(APP_NAV.home)}
            <div className="app-nav__host-section">
              {renderNavItem(APP_NAV.hosts)}
              <div
                ref={hostTreeRef}
                id="sidebar-host-tree"
                className="host-tree app-nav__host-tree"
                role="region"
                aria-label="主机树"
                hidden={preferences.sidebarHidden || !hostTreeOpen}
              >
                <HostTree
                  groups={groups}
                  prefix={`local:${preferences.groupBy}:`}
                  expanded={expandedGroups}
                  onExpand={toggleHostGroup}
                  selected={activeSession?.host.id ?? selectedId}
                  selectedGroup={resourceGroupFilter}
                  tags={preferences.groupBy === "tag"}
                  onGroupSelect={selectHostGroup}
                  onSelect={openHostProfile}
                  onConnect={(host) => void connect(host)}
                  onRootContextMenu={(event) => {
                    setHostTreeMenu({
                      kind: "root",
                      x: event.clientX,
                      y: event.clientY,
                    });
                  }}
                  onGroupContextMenu={(group, event) => {
                    const isFolder =
                      preferences.groupBy === "group" && isHostFolder(group);
                    setHostTreeMenu(
                      isFolder
                        ? {
                            kind: "group",
                            group,
                            x: event.clientX,
                            y: event.clientY,
                          }
                        : { kind: "root", x: event.clientX, y: event.clientY },
                    );
                  }}
                  onHostContextMenu={(host, event) => {
                    if (!host.local) return;
                    setHostTreeMenu({
                      kind: "host",
                      host: host.local,
                      x: event.clientX,
                      y: event.clientY,
                    });
                  }}
                  onHostDrop={(host, group) =>
                    void dropHostIntoGroup(host, group)
                  }
                  onGroupDrop={(source, target) =>
                    void dropGroupIntoGroup(source, target)
                  }
                />
                {!hosts.length ? (
                  <div className="sidebar-empty">暂无主机</div>
                ) : null}
              </div>
            </div>
            {renderNavItem(APP_NAV.shell)}
            <div className="app-nav__host-section">
              {renderNavItem(APP_NAV.databases)}
              <div
                id="sidebar-database-tree"
                className="host-tree app-nav__host-tree"
                role="region"
                aria-label="数据库树"
                hidden={preferences.sidebarHidden || !databases.treeOpen}
              >
                <DatabaseTree
                  state={databases}
                  onNavigate={() => setView("databases")}
                />
              </div>
            </div>
          </nav>
          <div className="app-nav__spacer" />
          <nav className="app-nav__list" aria-label="快捷操作">
            {renderNavItem(APP_NAV.lock)}
            <Button
              type="button"
              variant="ghost"
              className="app-nav__item"
              aria-label={preferences.sidebarHidden ? "展开菜单" : "收起菜单"}
              title={preferences.sidebarHidden ? "展开菜单" : "收起菜单"}
              onClick={() =>
                void patchPreferences({
                  sidebarHidden: !preferences.sidebarHidden,
                }).catch((error) => toast.error(errorMessage(error)))
              }
            >
              {preferences.sidebarHidden ? (
                <PanelLeftOpen />
              ) : (
                <PanelLeftClose />
              )}
              <span className="app-nav__label">
                {preferences.sidebarHidden ? "展开" : "收起"}
              </span>
            </Button>
          </nav>
        </aside>
        {!preferences.sidebarHidden && (
          <SidebarResizeHandle
            width={preferences.sidebarWidth ?? 214}
            onResize={(sidebarWidth) =>
              patchPreferences({ sidebarWidth }).catch((error) => {
                toast.error(errorMessage(error));
                throw error;
              })
            }
          />
        )}
        <DatabaseTreeMenus
          state={databases}
          onCreateConnection={(group) => {
            databases.openCreate(group);
            setView("databases");
          }}
        />
        {hostTreeMenu ? (
          <div
            ref={hostTreeMenuRef}
            className="host-tree-menu"
            role="menu"
            style={{ left: hostTreeMenu.x, top: hostTreeMenu.y }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            {hostTreeMenu.kind === "host" ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setHostTreeMenu(null);
                    openHostProfile(fromLocal(hostTreeMenu.host));
                  }}
                >
                  <Server />
                  详情
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void duplicateLocalHost(hostTreeMenu.host)}
                >
                  <Copy />
                  拷贝
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMovingHost(hostTreeMenu.host);
                    setMoveTarget(hostTreeMenu.host.group || "__unassigned__");
                    setHostTreeMenu(null);
                  }}
                >
                  <ArrowRightLeft />
                  移动至分组
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setWorkspaceDeleteHosts([hostTreeMenu.host]);
                    setHostTreeMenu(null);
                  }}
                >
                  <Trash2 />
                  删除
                </button>
              </>
            ) : (
              <>
                {preferences.groupBy === "group" ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() =>
                        openFolderCreate(
                          hostTreeMenu.kind === "group"
                            ? hostTreeMenu.group
                            : null,
                        )
                      }
                    >
                      <FolderPlus />
                      创建文件夹
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setHostCreateGroup(
                          hostTreeMenu.kind === "group" ? hostTreeMenu.group : "",
                        );
                        setHostTreeMenu(null);
                      }}
                    >
                      <Plus />
                      新建连接
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setHostTreeMenu(null);
                        setWorkspaceBatchImportOpen(true);
                      }}
                    >
                      <UploadCloud />
                      批量导入
                    </button>
                    {hostTreeMenu.kind === "group" ? (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => openFolderRename(hostTreeMenu.group)}
                        >
                          <Pencil />
                          重命名
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setFolderDeletePath(hostTreeMenu.group);
                            setHostTreeMenu(null);
                          }}
                        >
                          <Trash2 />
                          删除
                        </button>
                      </>
                    ) : null}
                  </>
                ) : null}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setHostTreeMenu(null);
                    selectHostGroup(null);
                    void patchPreferences({
                      groupBy:
                        preferences.groupBy === "group" ? "tag" : "group",
                    }).catch((error) => toast.error(errorMessage(error)));
                  }}
                >
                  {preferences.groupBy === "group" ? <Tag /> : <Folder />}
                  {preferences.groupBy === "group"
                    ? "按标签分组"
                    : "按文件夹分组"}
                </button>
              </>
            )}
          </div>
        ) : null}
        <main className="workspace">
          {!desktop ? (
            <div className="preview-notice">
              浏览器预览 · 配色与布局可体验，SSH、SFTP
              和主机存储需在桌面应用中使用。
            </div>
          ) : null}
          {error ? (
            <div className="workspace-error">
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            </div>
          ) : null}
          <div className="terminal-workspace">
            <Tooltip.Provider delayDuration={180} disableHoverableContent>
            <div className="session-layout">
              {view === "home" && !lockStatus.locked && (
                <HomePage
                  entries={searchEntries()}
                  searchRef={homeSearch}
                  loading={loading || databases.loading || !ready}
                  onShell={newSystemShell}
                  onCreateHost={() => setHostCreateGroup("")}
                  onCreateDatabase={() => {
                    databases.openCreate();
                    setView("databases");
                  }}
                  onAllHosts={() => {
                    setHostTreeOpen(true);
                    selectHostGroup(null);
                  }}
                  onAllDatabases={() => {
                    databases.setTreeOpen(true);
                    databases.showList();
                    setView("databases");
                  }}
                  onImport={() => setWorkspaceBatchImportOpen(true)}
                  onKeys={() => settings("identities")}
                  onShortcuts={() => settings("shortcuts")}
                  onAssistant={() => setAiOpen(true)}
                />
              )}
              <div
                className="settings-container session-content"
                hidden={view !== "settings"}
              >
                <SettingsPage
                  hosts={localHosts}
                  visible={view === "settings"}
                  lockStatus={lockStatus}
                  onLockStatus={setLockStatus}
                  onLock={() => void lockWorkspace()}
                  preferences={preferences}
                  onSave={patchPreferences}
                  tab={settingsTab}
                  onTab={setSettingsTab}
                  onContinueAi={continueAiConversation}
                  onAiCommand={(task) => askCommand("chat", task)}
                  libraryDraft={libraryDraft}
                  onDraftHandled={consumeLibraryDraft}
                />
              </div>
              <div className="session-content" hidden={view !== "databases"}>
                <section className="connection-page" aria-label="数据库管理">
                  <DatabasesPage
                    state={databases}
                    tabSlot={databaseTabSlot}
                    onActivate={() => setView("databases")}
                    actionSlot={databaseActions}
                    enabled={
                      view === "databases" && ready && !lockStatus.locked
                    }
                  />
                </section>
              </div>
              <TerminalWorkspace
                sessions={sessions}
                layout={terminalLayout}
                active={active}
                visible={view === "workspace" && !lockStatus.locked}
                onLayoutChange={setTerminalLayout}
                onActivate={activateSession}
                onOpen={openSession}
                onClose={closeSession}
                title={(session) => session.host.name}
                tooltip={(session) => session.offline ? `${session.host.name} · 待连接` : session.terminalTitle || session.host.name}
                tabSlot={terminalTabSlot}
                renderSession={(session, visible) => session.offline ? (
                  <div className="grid h-full place-items-center">
                    <Button variant="outline" size="sm" onClick={() => openSession(session)}>
                      <TerminalSquare /> {session.target.mode === "shell" ? "打开本机终端" : `连接 ${session.host.name}`}
                    </Button>
                  </div>
                ) : (
                  <Suspense fallback={<TerminalLoading />}>
                    <TerminalPane
                      ref={(handle) => {
                        if (handle)
                          terminalHandles.current.set(session.id, handle);
                        else terminalHandles.current.delete(session.id);
                      }}
                      baseTitle={sessionTitle(session)}
                      hostName={session.host.name}
                      reviewTarget={reviewTarget(session)}
                      onCommands={(item) => void openCommand(session.id, item)}
                      onAiCommand={(task) => askCommand(session.id, task)}
                      onFill={(text, source) => void fillTerminal(session.id, text, source)}
                      onTitleUpdate={(title) =>
                        updateTerminal(session.id, "terminalTitle", title || undefined)
                      }
                      onDirectoryChange={(cwd) => updateTerminal(session.id, "cwd", cwd)}
                      onConnectedChange={(connected) => updateTerminal(session.id, "connected", connected)}
                      address={session.host.address}
                      target={session.target}
                      appTheme={resolvedTheme}
                      visible={visible}
                      active={visible && active === session.id}
                      preferences={{
                        ...preferences,
                        fontSize: session.fontSize ?? preferences.fontSize,
                      }}
                    />
                  </Suspense>
                )}
              >
                <section className="connection-page">
                  {!selected && workspaceHostNotice ? (
                    <ResourceListNotice
                      onClose={() => setWorkspaceHostNotice(false)}
                    >
                      管理主机，支持新增、编辑、删除、批量导入节点。节点可用于远程
                      SSH 连接。
                    </ResourceListNotice>
                  ) : null}
                  {selected ? (
                    <>
                      <HostProfile
                        host={selected}
                        visible={hostProfileOpen}
                        editing={inlineEditingHostId === selected.id}
                        onEdit={() => setInlineEditingHostId(selected.id)}
                        onCancelEdit={() => setInlineEditingHostId(null)}
                        onSaved={() => {
                          setInlineEditingHostId(null);
                          void refreshLocal();
                        }}
                        onConnect={() => void connect(selected)}
                        tab={hostProfileTab}
                        fileSession={
                          hostProfileOpen && profileFiles?.id === selected.id
                            ? { target: profileFiles, name: selected.name }
                            : null
                        }
                        onTabChange={setHostProfileTab}
                        onOpenFiles={() => void connect(selected, "files")}
                        onCloseFiles={closeHostFiles}
                      />
                    </>
                  ) : (
                    <div className="workspace-host-list">
                      <div className="workspace-stats">
                        {(
                          [
                            {
                              label: "可用主机",
                              value: hosts.length,
                              icon: <Server />,
                            },
                            {
                              label: "主机分组",
                              value: groups.size,
                              icon: (
                                <ObjectStorageFolderIcon className="storage-folder-icon" />
                              ),
                            },
                            {
                              label: "私钥认证",
                              value: hosts.filter(
                                (host) => host.local?.identityFile,
                              ).length,
                              icon: <LockKeyhole />,
                            },
                            {
                              label: "打开会话",
                              value: sessions.length,
                              icon: <TerminalSquare />,
                            },
                          ] as const
                        ).map((stat) => (
                          <div key={stat.label}>
                            <span>
                              {stat.label}
                              <strong>{stat.value}</strong>
                            </span>
                            <span
                              className="workspace-stats__icon"
                              aria-hidden="true"
                            >
                              {stat.icon}
                            </span>
                          </div>
                        ))}
                      </div>
                      <div className="host-toolbar workspace-host-list-toolbar">
                        {workspaceSelectedHosts.length ? (
                          <div className="host-toolbar__selected">
                            <span>已选 {workspaceSelectedHosts.length} 项</span>
                            <button
                              type="button"
                              className="host-link"
                              onClick={() => setWorkspaceSelectedHosts([])}
                            >
                              清空
                            </button>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                const selected = localHosts.filter(
                                  (host) =>
                                    !!host.id &&
                                    workspaceSelectedHosts.includes(host.id),
                                );
                                if (selected.length) {
                                  setWorkspaceDeleteHosts(selected);
                                }
                              }}
                            >
                              批量删除
                            </Button>
                          </div>
                        ) : null}
                        {workspaceSelectedHosts.length === 0 ? (
                          <div className="host-toolbar__links">
                            <button
                              type="button"
                              className="host-link"
                              onClick={() => setHostCreateGroup("")}
                            >
                              新增主机
                            </button>
                          </div>
                        ) : null}
                        <div className="host-toolbar__right">
                          <div className="host-toolbar__links">
                            <button
                              type="button"
                              className="host-link"
                              onClick={() => setWorkspaceBatchImportOpen(true)}
                            >
                              批量导入
                            </button>
                          </div>
                          <div className="host-toolbar__fields">
                            <label className="host-filter">
                              <Search />
                              <SearchInput
                                value={workspaceHostKeyword}
                                onChange={(event) => {
                                  setWorkspaceHostKeyword(event.target.value);
                                  setResourcePage(1);
                                  setWorkspaceHostPageJump("1");
                                }}
                                placeholder="请输入主机名称、IP 或分组"
                                aria-label="搜索主机"
                              />
                            </label>
                            <Button
                              variant="outline"
                              size="icon-sm"
                              aria-label="刷新主机列表"
                              title="刷新主机列表"
                              disabled={loading}
                              onClick={() => void refreshLocal()}
                            >
                              <RefreshCw
                                className={loading ? "animate-spin" : undefined}
                              />
                            </Button>
                          </div>
                        </div>
                      </div>
                      <div
                        id="workspace-host-content"
                        className="data-table-wrap"
                      >
                        <div className="workspace-host-table-scroll">
                          <table
                            className="data-table workspace-host-table"
                            aria-label="主机列表"
                          >
                            <colgroup>
                              <col className="workspace-host-table__col-check" />
                              <col className="workspace-host-table__col-name" />
                              <col className="workspace-host-table__col-address" />
                              <col className="workspace-host-table__col-port" />
                              <col className="workspace-host-table__col-auth" />
                              <col className="workspace-host-table__col-group" />
                              <col className="workspace-host-table__col-actions" />
                            </colgroup>
                            <thead>
                              <tr>
                                <th className="workspace-host-table__check">
                                  <input
                                    type="checkbox"
                                    aria-label="全选主机"
                                    checked={
                                      workspaceResourceFiltered.length > 0 &&
                                      workspaceResourceFiltered.every((host) =>
                                        workspaceSelectedHosts.includes(
                                          host.id,
                                        ),
                                      )
                                    }
                                    onChange={(event) =>
                                      setWorkspaceSelectedHosts(
                                        event.target.checked
                                          ? workspaceResourceFiltered.map(
                                              (host) => host.id,
                                            )
                                          : [],
                                      )
                                    }
                                  />
                                </th>
                                <th>主机名称</th>
                                <th>IP</th>
                                <th className="workspace-host-table__port">
                                  端口
                                </th>
                                <th>认证类型</th>
                                <th>分组</th>
                                <th className="workspace-host-table__actions-head">
                                  操作
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {pagedResources.map((host) => (
                                <tr
                                  key={host.id}
                                  className="workspace-host-row"
                                  data-selected={workspaceSelectedHosts.includes(
                                    host.id,
                                  )}
                                  onDoubleClick={() => void connect(host)}
                                >
                                  <td className="workspace-host-table__check">
                                    <input
                                      type="checkbox"
                                      aria-label={`选择 ${host.name}`}
                                      checked={workspaceSelectedHosts.includes(
                                        host.id,
                                      )}
                                      onChange={(event) =>
                                        setWorkspaceSelectedHosts((current) =>
                                          event.target.checked
                                            ? [...current, host.id]
                                            : current.filter(
                                                (id) => id !== host.id,
                                              ),
                                        )
                                      }
                                    />
                                  </td>
                                  <td className="workspace-host-table__name">
                                    {host.local ? (
                                      <button
                                        type="button"
                                        className="workspace-host-table__name-link"
                                        title={host.name}
                                        onClick={() =>
                                          setWorkspaceEditingHost(host.local!)
                                        }
                                      >
                                        {host.name}
                                      </button>
                                    ) : (
                                      host.name
                                    )}
                                  </td>
                                  <td className="mono">{host.address}</td>
                                  <td className="workspace-host-table__port mono">
                                    {host.port}
                                  </td>
                                  <td>
                                    {host.local?.identityFile
                                      ? "私钥"
                                      : host.local?.hasPassword
                                        ? "密码"
                                        : "交互"}
                                  </td>
                                  <td className="workspace-host-table__group">
                                    <GroupPath path={host.group} />
                                  </td>
                                  <td>
                                    {host.local ? (
                                      <div className="workspace-host-table__actions">
                                        <button
                                          type="button"
                                          className="host-link workspace-host-table__test"
                                          disabled={workspaceCheckingHosts.has(
                                            host.id,
                                          )}
                                          onClick={() =>
                                            void testWorkspaceHost(host.local!)
                                          }
                                        >
                                          {workspaceCheckingHosts.has(
                                            host.id,
                                          ) ? (
                                            <>
                                              <LoaderCircle
                                                className="animate-spin"
                                                aria-hidden="true"
                                              />
                                              检测中
                                            </>
                                          ) : (
                                            "检测连通性"
                                          )}
                                        </button>
                                        <button
                                          type="button"
                                          className="host-link"
                                          onClick={() => void connect(host)}
                                        >
                                          登录
                                        </button>
                                        <button
                                          type="button"
                                          className="host-link"
                                          onClick={() =>
                                            setWorkspaceEditingHost(host.local!)
                                          }
                                        >
                                          编辑
                                        </button>
                                        <DropdownMenu>
                                          <DropdownMenuTrigger asChild>
                                            <button
                                              type="button"
                                              className="host-link workspace-host-more__trigger"
                                            >
                                              更多
                                              <ChevronDown />
                                            </button>
                                          </DropdownMenuTrigger>
                                          <DropdownMenuContent align="end">
                                            <DropdownMenuItem
                                              onSelect={() =>
                                                setWorkspaceDeleteHosts([
                                                  host.local!,
                                                ])
                                              }
                                            >
                                              删除
                                            </DropdownMenuItem>
                                          </DropdownMenuContent>
                                        </DropdownMenu>
                                      </div>
                                    ) : (
                                      <button
                                        type="button"
                                        className="host-link"
                                        onClick={() => void connect(host)}
                                      >
                                        登录
                                      </button>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        {!workspaceResourceFiltered.length ? (
                          <div className="connection-empty">
                            <TerminalSquare />
                            <h3>
                              {hosts.length
                                ? "暂无匹配的主机"
                                : "准备好第一台主机"}
                            </h3>
                            <p>
                              {hosts.length
                                ? "当前分组或搜索条件下暂无主机。"
                                : "保存连接配置后，从这里打开终端或管理文件。无需登录。"}
                            </p>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setHostCreateGroup("")}
                            >
                              添加主机
                            </Button>
                          </div>
                        ) : null}
                        {workspaceResourceFiltered.length ? (
                          <div
                            className="host-pagination workspace-host-pagination"
                            role="navigation"
                            aria-label="主机列表分页"
                          >
                            <span className="host-pagination__total">
                              共 {workspaceResourceFiltered.length} 条
                            </span>
                            <Button
                              type="button"
                              variant="outline"
                              size="icon-sm"
                              aria-label="上一页"
                              disabled={safeWorkspaceHostPage <= 1}
                              onClick={() =>
                                goToWorkspaceHostPage(safeWorkspaceHostPage - 1)
                              }
                            >
                              <ChevronLeft />
                            </Button>
                            <div className="host-pagination__pages">
                              {workspaceHostPageNumbers.map((page) => (
                                <button
                                  type="button"
                                  key={page}
                                  className="host-pagination__page"
                                  data-active={page === safeWorkspaceHostPage}
                                  aria-current={
                                    page === safeWorkspaceHostPage
                                      ? "page"
                                      : undefined
                                  }
                                  onClick={() => goToWorkspaceHostPage(page)}
                                >
                                  {page}
                                </button>
                              ))}
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="icon-sm"
                              aria-label="下一页"
                              disabled={
                                safeWorkspaceHostPage >= resourcePageCount
                              }
                              onClick={() =>
                                goToWorkspaceHostPage(safeWorkspaceHostPage + 1)
                              }
                            >
                              <ChevronRight />
                            </Button>
                            <Select
                              value={String(workspaceHostPageSize)}
                              onValueChange={(value) => {
                                setWorkspaceHostPageSize(Number(value));
                                goToWorkspaceHostPage(1);
                              }}
                            >
                              <SelectTrigger
                                className="host-pagination__size"
                                aria-label="每页条数"
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent
                                className="host-pagination__size-content"
                                position="popper"
                                side="bottom"
                                align="start"
                                sideOffset={6}
                              >
                                {[10, 20, 30, 50, 100].map((size) => (
                                  <SelectItem key={size} value={String(size)}>
                                    {size}条/页
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <label className="host-pagination__jump">
                              前往
                              <SearchInput
                                inputMode="numeric"
                                aria-label="跳转页码"
                                value={workspaceHostPageJump}
                                onChange={(event) =>
                                  setWorkspaceHostPageJump(
                                    event.target.value.replace(/[^0-9]/g, ""),
                                  )
                                }
                                onKeyDown={(event) => {
                                  if (event.key === "Enter") {
                                    event.preventDefault();
                                    goToWorkspaceHostPage(
                                      Number(workspaceHostPageJump) || 1,
                                    );
                                  }
                                }}
                                onBlur={() =>
                                  goToWorkspaceHostPage(
                                    Number(workspaceHostPageJump) || 1,
                                  )
                                }
                              />
                              页
                            </label>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  )}
                </section>
              </TerminalWorkspace>
              <PanelDock
                width={preferences.aiPanelWidth ?? 400}
                onWidthChange={(aiPanelWidth) =>
                  void patchPreferences({ aiPanelWidth }).catch((error) =>
                    toast.error(errorMessage(error)),
                  )
                }
                hidden={
                  !aiOpen &&
                  !monitorPanelOpen &&
                  !monitoredMysql &&
                  !capturePanelOpen &&
                  !(fileSession && view === "workspace" && !hostProfileOpen)
                }
              >
                <div className="ai-panels" hidden={!aiOpen}>
                  {!lockStatus.locked && <Suspense
                    fallback={
                      <div className="table-empty">正在加载 AI…</div>
                    }
                  >
                    <AiAssistant
                      key="chat"
                      commandTask={aiCommand?.destination === "chat" ? aiCommand.task : undefined}
                      onTaskHandled={consumeAiCommand}
                      onSaveCommand={saveCandidate}
                      onResumeHandled={consumeAiResume}
                      preferences={preferences}
                      onSelectModel={selectAiModel}
                      resume={
                        aiResume?.destination === "chat" ? aiResume.item : null
                      }
                      historyScope=""
                      visible={aiOpen && !terminalActive && view !== "databases"}
                      onContinue={continueAiConversation}
                      getTerminal={() => undefined}
                      onClose={() => setAiOpen(false)}
                    />
                    {databases.connections.filter((db) => db.engine === "mysql" && aiDatabases.includes(db.id)).map((db) => (
                    <AiAssistant
                      key={`database:${db.id}:${databaseAiScope(db)}`}
                      onResumeHandled={consumeAiResume}
                      preferences={preferences}
                      onSelectModel={selectAiModel}
                      historyScope={databaseAiScope(db)}
                      resume={aiResume?.destination === `database:${db.id}` && aiResume.item.target?.historyScope === databaseAiScope(db) ? aiResume.item : null}
                      scope="database"
                      database={db}
                      visible={aiDatabaseId === db.id}
                      onContinue={continueAiConversation}
                      getTerminal={() => undefined}
                      onClose={() => setAiOpen(false)}
                    />
                    ))}
                    {openedSessions.map((session) => (
                        <AiAssistant
                          key={session.id}
                          commandTask={aiCommand?.destination === session.id ? aiCommand.task : undefined}
                          onTaskHandled={consumeAiCommand}
                          onSaveCommand={saveCandidate}
                          onFillCommand={(text, sourceSession) =>
                            void fillTerminal(session.id, text, sourceSession)
                          }
                          onResumeHandled={consumeAiResume}
                          preferences={preferences}
                          onSelectModel={selectAiModel}
                          resume={
                            aiResume?.destination === session.id
                              ? aiResume.item
                              : null
                          }
                          historyScope={aiHistoryScope(session)}
                          onContinue={continueAiConversation}
                          host={session.host}
                          target={session.target}
                          comparisonTargets={() => sessions.flatMap((peer, index) => {
                            if (peer.id === session.id || peer.target.mode === "shell") return [];
                            const current = () => terminalHandles.current.get(peer.id)?.sessionId();
                            const terminalId = current();
                            return terminalId ? [{ terminalId, label: `${peer.host.name} · ${index + 1}`, current }] : [];
                          })}
                          visible={
                            aiOpen &&
                            active === session.id &&
                            view === "workspace"
                          }
                          getTerminal={() =>
                            terminalHandles.current.get(session.id)
                          }
                          onClose={() => setAiOpen(false)}
                        />
                      ))}
                  </Suspense>}
                </div>
                <div className="ai-panels" hidden={!monitorPanelOpen}>
                  {openedSessions.map((session) => {
                    if (session.target.mode === "shell") return null;
                    const terminalId = terminalHandles.current.get(session.id)?.sessionId();
                    return (
                      <HostMonitor
                        key={terminalId ?? session.id}
                        onAnalyze={(task) => askCommand(session.id, task)}
                        host={session.host}
                        terminalId={terminalId ?? undefined}
                        visible={monitorPanelOpen && active === session.id}
                        onClose={() => setMonitorOpen(false)}
                      />
                    );
                  })}
                </div>
                {monitoredMysql && (
                  <div className="ai-panels">
                    <MysqlMonitor
                      key={monitoredMysql.id}
                      connection={monitoredMysql}
                      onClose={() => setMysqlMonitorId(null)}
                    />
                  </div>
                )}
                <div className="ai-panels" hidden={!capturePanelOpen}>
                  {openedSessions
                    .filter((session) => session.target.mode !== "shell")
                    .map((session) => (
                      <PacketCapture
                        key={session.id}
                        host={session.host}
                        target={session.target}
                        visible={capturePanelOpen && active === session.id}
                        preferences={preferences}
                        onSaveDefaults={patchPreferences}
                        onOpenSettings={() => settings("appearance")}
                        onClose={() => setCaptureOpen(false)}
                      />
                    ))}
                </div>
                {fileSession && !hostProfileOpen ? (
                  <FileManager
                    key={fileSession.id}
                    target={fileSession.target}
                    name={fileSession.host.name}
                    username={fileSession.host.local?.username}
                    cwd={fileSession.cwd}
                    hidden={view !== "workspace"}
                    onClose={() => setFilesOpen(false)}
                  />
                ) : null}
              </PanelDock>
            </div>
            <aside className="window-actions workspace-tools" aria-label="工作区工具">
              {mysqlConnection ? (
                <div role="group" aria-label="数据库工具">
                  <WorkspaceTool
                    label="终端"
                    hint="打开终端（SSH / 本机）"
                    onClick={() => setSearchMode("terminal")}
                  >
                    <TerminalSquare />
                  </WorkspaceTool>
                  <WorkspaceTool
                    label="MySQL 监控"
                    hint={`MySQL 监控：${mysqlConnection.name}`}
                    active={!!monitoredMysql}
                    onClick={() => setMysqlMonitorId(monitoredMysql ? null : mysqlConnection.id)}
                  >
                    <MonitorIcon viewBox="0 2.5 22 22" />
                  </WorkspaceTool>
                  <div className="contents" ref={setDatabaseActions} />
                </div>
              ) : (
                <>
                  <div role="group" aria-label="会话操作">
                    <WorkspaceTool label="批量命令" enabled={terminalReady} active={batchOpen}
                      reason="请先打开本机或 SSH 终端" onClick={() => setBatchOpen((open) => !open)}>
                      <ListChecks viewBox="1 1 22 22" />
                    </WorkspaceTool>
                    <WorkspaceTool label="文件管理" enabled={sshReady} active={!!fileSession}
                      onClick={() => setFilesOpen((open) => !open)}>
                      <ObjectStorageFolderIcon viewBox="1 0.5 22 22" />
                    </WorkspaceTool>
                  </div>
                  <div role="group" aria-label="主机诊断">
                    <WorkspaceTool label="主机监控" enabled={sshReady} active={monitorOpen}
                      onClick={() => setMonitorOpen((open) => !open)}>
                      <MonitorIcon viewBox="0 2.5 22 22" />
                    </WorkspaceTool>
                    <WorkspaceTool label="网络抓包" enabled={sshReady} active={capturePanelOpen}
                      onClick={() => setCaptureOpen((open) => !open)}>
                      <PackageSearch />
                    </WorkspaceTool>
                  </div>
                </>
              )}
              <div role="group" aria-label="智能助手">
                <WorkspaceTool
                  label={view === "databases" ? "数据库 AI" : terminalActive ? "主机 AI" : "AI 助手"}
                  active={aiOpen}
                  onClick={() => setAiOpen((value) => !value)}
                >
                  <AssistantIcon viewBox="0 -1 24 24" />
                </WorkspaceTool>
              </div>
            </aside>
            </Tooltip.Provider>
          </div>
          {picker && (
            <CommandPicker
              initial={picker.item}
              windows={openedSessions.map(reviewTarget)}
              active={active}
              getTerminal={getTerminal}
              onClose={() => setPicker(null)}
              onManage={() => settings("commands")}
            />
          )}
          <div hidden={view !== "workspace"} className="batch-command-dock">
            {batchOpen ? (
              <BatchCommand
                scope={JSON.stringify([active, view, lockStatus.locked])}
                windows={openedSessions.map(reviewTarget)}
                getTerminal={getTerminal}
                onClose={() => setBatchOpen(false)}
              />
            ) : null}
          </div>
          <footer className="status-bar">
            <span>
              {sessions.length} 个会话<span>UTF-8</span>
              <span title="终端类型">
                {activeSession?.target.mode === "shell" ? "本机" : "SSH2"} ·
                xterm-256color
              </span>
              <button onClick={() => settings("appearance")}>
                {preferences.terminalTheme === "pixiu-shell"
                  ? "Pixiu Shell"
                  : preferences.terminalTheme}{" "}
                · {activeSession?.fontSize ?? preferences.fontSize}px
              </button>
            </span>
          </footer>
        </main>
        {searchMode ? (
          <HostSearch
            entries={searchEntries(searchMode === "terminal")}
            onShell={searchMode === "terminal" ? newSystemShell : undefined}
            onClose={() => {
              setSearchMode(null);
              if (view === "workspace")
                requestAnimationFrame(() =>
                  terminalHandles.current.get(active)?.focus(),
                );
            }}
          />
        ) : null}
        <Toaster
          theme={resolvedTheme}
          position="top-right"
          closeButton
          offset={{ top: 48, right: 48 }}
        />
      </div>
      <Dialog
        open={!!folderDialog}
        onOpenChange={(open) => {
          if (!open && !folderSaving) setFolderDialog(null);
        }}
      >
        <DialogContent
          className="host-folder-dialog"
          showCloseButton={!folderSaving}
        >
          <DialogHeader>
            <DialogTitle>
              {folderDialog?.kind === "rename" ? "重命名文件夹" : "新建文件夹"}
            </DialogTitle>
            <DialogDescription>
              {folderDialog?.kind === "rename"
                ? "请输入新的文件夹名称。"
                : folderDialog?.parent
                  ? `将在“${folderDialog.parent}”下创建子文件夹。`
                  : "创建后的文件夹可用于整理本地主机。"}
            </DialogDescription>
          </DialogHeader>
          <div className="host-folder-form">
            <label htmlFor="host-folder-name">名称</label>
            <Input
              id="host-folder-name"
              autoFocus
              maxLength={120}
              placeholder="请输入文件夹名称"
              value={folderName}
              onChange={(event) => setFolderName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void saveFolder();
              }}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={folderSaving}
              onClick={() => setFolderDialog(null)}
            >
              取消
            </Button>
            <Button disabled={folderSaving} onClick={() => void saveFolder()}>
              {folderSaving ? "保存中..." : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DeleteConfirmDialog
        open={!!folderDeletePath}
        label={`确定要删除文件夹“${folderDeletePath}”吗？`}
        hint="子文件夹会一并删除，其中的主机将变为未分组。已打开的会话不受影响。"
        loading={folderDeleting}
        onOpenChange={(open) => {
          if (!open) setFolderDeletePath(null);
        }}
        onConfirm={() => void deleteFolder()}
      >
        确定要删除文件夹 “<strong>{folderDeletePath}</strong>” 吗？
      </DeleteConfirmDialog>
      <Dialog
        open={!!movingHost}
        onOpenChange={(open) => {
          if (!open && !movingHostSaving) setMovingHost(null);
        }}
      >
        <DialogContent
          className="host-move-dialog"
          showCloseButton={!movingHostSaving}
        >
          <DialogHeader>
            <DialogTitle>移动主机</DialogTitle>
            <DialogDescription>
              将“{movingHost?.name}”移动到指定的分组。
            </DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel>目标分组</FieldLabel>
            <Select value={moveTarget} onValueChange={setMoveTarget}>
              <SelectTrigger className="w-full">
                <SelectValue placeholder="选择分组" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__unassigned__">未分组</SelectItem>
                {localGroups.map((group) => (
                  <SelectItem key={group} value={group}>
                    {group}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={movingHostSaving}
              onClick={() => setMovingHost(null)}
            >
              取消
            </Button>
            <Button
              disabled={movingHostSaving}
              onClick={() => void moveHostToGroup()}
            >
              {movingHostSaving ? "移动中..." : "确认移动"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {hostCreateGroup !== null ? (
        <HostEditor
          defaultGroup={hostCreateGroup}
          onClose={() => setHostCreateGroup(null)}
          onSaved={() => {
            setHostCreateGroup(null);
            void refreshLocal();
          }}
        />
      ) : null}
      {workspaceEditingHost ? (
        <HostEditor
          key={workspaceEditingHost.id}
          host={workspaceEditingHost}
          onClose={() => setWorkspaceEditingHost(null)}
          onSaved={() => {
            setWorkspaceEditingHost(null);
            void refreshLocal();
          }}
        />
      ) : null}
      <DeleteConfirmDialog
        open={workspaceDeleteHosts.length > 0}
        label={
          workspaceDeleteHosts.length > 1
            ? `确定要删除选中的 ${workspaceDeleteHosts.length} 台主机吗？`
            : `确定要删除主机“${workspaceDeleteHosts[0]?.name}”吗？`
        }
        hint="本地配置和凭据会一起删除，已打开的会话不受影响。"
        loading={workspaceDeletingHosts}
        onOpenChange={(open) => {
          if (!open) setWorkspaceDeleteHosts([]);
        }}
        onConfirm={() => void deleteWorkspaceHost()}
      >
        {workspaceDeleteHosts.length > 1 ? (
          <>
            确定要删除选中的 <strong>{workspaceDeleteHosts.length}</strong>{" "}
            台主机吗？
          </>
        ) : (
          <>
            确定要删除主机 “<strong>{workspaceDeleteHosts[0]?.name}</strong>”
            吗？
          </>
        )}
      </DeleteConfirmDialog>
      <BatchImportDialog
        open={workspaceBatchImportOpen}
        onOpenChange={setWorkspaceBatchImportOpen}
        onImported={async () => {
          await refreshLocal();
          setResourcePage(1);
        }}
      />
      <HostKeyPrompt />
      {lockStatus.locked ? (
        <ScreenLock onUnlocked={() => void unlockWorkspace()} />
      ) : null}
    </>
  );
}
