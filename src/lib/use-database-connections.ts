import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { command, desktop, errorMessage } from "./api";
import {
  databaseDriver,
  databaseGroupPath,
  isMysqlSystemDatabase,
  type DatabaseConnection,
  type DatabaseTarget,
  type DatabaseOpenOptions,
} from "./databases";
import { catalogKey, useMysqlCatalog } from "./use-mysql-catalog";
import { recordVisit } from "./recent-connections";
import type { MysqlTab, MysqlTabRef } from "./workspaces";

export function useDatabaseConnections(enabled: boolean) {
  const [connections, setConnections] = useState<DatabaseConnection[]>([]);
  const [active, setActive] = useState<DatabaseConnection | null>(null);
  const [tabs, setTabs] = useState<MysqlTab[]>([]);
  const [selected, setSelected] = useState("");
  const [initialized, setInitialized] = useState(false);
  const [selection, setSelection] = useState<{
    connectionId: string;
    target: DatabaseTarget;
  } | null>(null);
  const [editor, setEditor] = useState<
    DatabaseConnection | { defaultGroup: string } | null
  >(null);
  const [remove, setRemove] = useState<DatabaseConnection[]>([]);
  const [group, setGroup] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [treeOpen, setTreeOpen] = useState(false);
  const [groupBy, setGroupByState] = useState<"group" | "tag">(() => {
    try {
      return localStorage.getItem("pixiu-mysql-sidebar-group-by") === "tag"
        ? "tag"
        : "group";
    } catch {
      return "group";
    }
  });
  const [folders, setFolders] = useState<string[]>([]);
  const [treeMenu, setTreeMenu] = useState<
    | { kind: "root"; x: number; y: number }
    | { kind: "group"; group: string; x: number; y: number }
    | null
  >(null);
  const [folderDialog, setFolderDialog] = useState<
    | { kind: "create"; parent: string | null }
    | { kind: "rename"; path: string }
    | null
  >(null);
  const [folderName, setFolderName] = useState("");
  const [folderDeletePath, setFolderDeletePath] = useState<string | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const refreshVersion = useRef(0);
  const catalog = useMysqlCatalog(enabled);
  const [request, setRequest] = useState<{
    id: string;
    connection: DatabaseConnection;
    target: DatabaseTarget;
    options?: DatabaseOpenOptions;
  } | null>(null);
  const refresh = useCallback(async () => {
    if (!desktop) return;
    const version = ++refreshVersion.current;
    setLoading(true);
    setError("");
    try {
      const result = await databaseDriver().list();
      if (version === refreshVersion.current) {
        setConnections(result);
        setFolders(await command<string[]>("mysql_groups"));
      }
    } catch (value) {
      if (version === refreshVersion.current) setError(errorMessage(value));
    } finally {
      if (version === refreshVersion.current) {
        setLoading(false);
        setInitialized(true);
      }
    }
  }, []);
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (enabled && !cancelled) void refresh();
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, refresh]);

  const groups = useMemo(() => {
    const groups = new Map<string, DatabaseConnection[]>();
    if (groupBy === "tag") {
      for (const connection of connections) {
        const tags = connection.tags.length ? connection.tags : ["无标签"];
        for (const tag of tags) {
          const items = groups.get(tag) ?? [];
          items.push(connection);
          groups.set(tag, items);
        }
      }
      return groups;
    }
    for (const folder of folders) groups.set(folder, []);
    for (const connection of connections) {
      const path = databaseGroupPath(connection.group);
      const items = groups.get(path) ?? [];
      items.push(connection);
      groups.set(path, items);
    }
    return groups;
  }, [connections, folders, groupBy]);
  function setGroupBy(value: "group" | "tag") {
    setGroupByState(value);
    try {
      localStorage.setItem("pixiu-mysql-sidebar-group-by", value);
    } catch {
      // Keep the in-memory grouping if local storage is unavailable.
    }
  }
  function isFolder(path: string) {
    return folders.some(
      (name) => name === path || name.startsWith(`${path}/`),
    );
  }
  function closeFolderDialog() {
    if (!folderBusy) setFolderDialog(null);
  }
  function openFolderCreate(parent: string | null) {
    setTreeMenu(null);
    setFolderDialog({ kind: "create", parent });
    setFolderName("");
  }
  function openFolderRename(path: string) {
    setTreeMenu(null);
    setFolderDialog({ kind: "rename", path });
    setFolderName(path.split("/").at(-1) ?? path);
  }
  async function saveFolder() {
    if (!folderDialog || folderBusy) return false;
    const name = folderName.trim();
    if (!name || name.includes("/")) {
      throw new Error(!name ? "请输入文件夹名称" : "文件夹名称不能包含 /");
    }
    const previous = folderDialog.kind === "rename" ? folderDialog.path : null;
    const parent =
      folderDialog.kind === "create"
        ? folderDialog.parent
        : folderDialog.path.split("/").slice(0, -1).join("/");
    const path = parent ? `${parent}/${name}` : name;
    setFolderBusy(true);
    try {
      if (path !== previous) {
        await command("mysql_group_save", { previous, name: path });
        await refresh();
        if (parent)
          setExpanded((current) => new Set(current).add(parent));
        setGroup(path);
        setActive(null);
        setSelection(null);
      }
      setFolderDialog(null);
    } finally {
      setFolderBusy(false);
    }
    return true;
  }
  async function deleteFolder() {
    if (!folderDeletePath || folderBusy) return;
    setFolderBusy(true);
    try {
      await command("mysql_group_delete", { name: folderDeletePath });
      if (
        group === folderDeletePath ||
        group?.startsWith(`${folderDeletePath}/`)
      ) {
        setGroup(null);
        setActive(null);
        setSelection(null);
      }
      setFolderDeletePath(null);
      await refresh();
    } finally {
      setFolderBusy(false);
    }
  }
  function showList(path: string | null = null) {
    setGroup(path);
    setActive(null);
    setSelection(null);
  }
  function selectResource(
    connection: DatabaseConnection,
    target: DatabaseTarget,
  ) {
    activate(connection);
    setSelection((current) =>
      current?.connectionId === connection.id &&
      current.target.kind === target.kind &&
      current.target.database === target.database &&
      current.target.name === target.name &&
      current.target.category === target.category
        ? current
        : { connectionId: connection.id, target },
    );
  }
  function activate(connection: DatabaseConnection | null) {
    setActive(connection);
    if (!connection) setSelection(null);
    if (connection)
      setExpanded((current) => {
        const path = databaseGroupPath(connection.group);
        const needed = path
          ? path
              .split("/")
              .map((_, index, parts) => parts.slice(0, index + 1).join("/"))
          : [""];
        if (needed.every((item) => current.has(item))) return current;
        const next = new Set(current);
        for (const item of needed) next.add(item);
        return next;
      });
  }
  function focusOffline(connection: DatabaseConnection) {
    setActive(connection);
    setSelection(null);
  }
  async function saved(connection: DatabaseConnection) {
    const databases = Object.keys(catalog.entries)
      .map((key) => JSON.parse(key) as [string, string])
      .filter(([id]) => id === connection.id)
      .map(([, database]) => database);
    catalog.invalidate(connection.id);
    for (const database of databases)
      void catalog.load(connection.id, database);
    await refresh();
    if (active?.id === connection.id) setActive(connection);
    setExpanded((current) => {
      const next = new Set(current);
      const path = databaseGroupPath(connection.group);
      if (!path) next.add("");
      path
        .split("/")
        .forEach((_, index, segments) =>
          next.add(segments.slice(0, index + 1).join("/")),
        );
      return next;
    });
  }
  return {
    initialized,
    tabs,
    setTabs,
    selected,
    setSelected,
    offline: tabs.some((tab) => tab.id === selected && tab.connectionId === active?.id && tab.offline),
    restoreTabs(items: MysqlTabRef[], focus: string, connect: boolean) {
      setRequest(null);
      const restored = items.map((item) => ({
        ...item, id: crypto.randomUUID(), sql: "", dirty: false, dataDirty: false,
        viewRevision: 0, offline: !connect,
      }));
      setTabs(restored);
      const current = restored[items.findIndex((item) => item.id === focus)] ?? restored[0];
      setSelected(current?.id ?? "");
      if (!current) {
        showList();
        return;
      }
      const connection = connections.find((db) => db.id === current.connectionId)!;
      if (!connect) return focusOffline(connection);
      selectResource(connection, current.target.kind === "history"
        ? { kind: "connection", database: "" } : current.target);
      for (const id of new Set(items.map((tab) => tab.connectionId))) {
        catalog.invalidate(id);
        void catalog.load(id);
      }
    },
    connections,
    enabled,
    catalog,
    databaseRows(connectionId: string) {
      const engine = connections.find((item) => item.id === connectionId)?.engine;
      return (
        catalog.entries[catalogKey(connectionId)]?.data?.rows ?? []
      ).filter(([name]) => name && !isMysqlSystemDatabase(name, engine));
    },
    request,
    selection,
    selectResource,
    focusOffline,
    openResource(
      connection: DatabaseConnection,
      target: DatabaseTarget,
      options?: DatabaseOpenOptions,
    ) {
      recordVisit("database", connection.id);
      selectResource(connection, target);
      setRequest({ id: crypto.randomUUID(), connection, target, options });
    },
    active,
    setActive: activate,
    editor,
    setEditor,
    openCreate(defaultGroup = groupBy === "group" ? group ?? "" : "") {
      setEditor({ defaultGroup });
    },
    remove,
    setRemove,
    group,
    groupBy,
    setGroupBy,
    groups,
    isFolder,
    treeMenu,
    setTreeMenu,
    folderDialog,
    folderName,
    setFolderName,
    folderDeletePath,
    setFolderDeletePath,
    folderBusy,
    closeFolderDialog,
    openFolderCreate,
    openFolderRename,
    saveFolder,
    deleteFolder,
    showList,
    expanded,
    toggleGroup(path: string) {
      setExpanded((current) => {
        const next = new Set(current);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
    },
    treeOpen,
    setTreeOpen,
    loading,
    error,
    refresh,
    saved,
  };
}

export type DatabaseConnectionsState = ReturnType<
  typeof useDatabaseConnections
>;
