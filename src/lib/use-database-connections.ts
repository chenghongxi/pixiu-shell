import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { desktop, errorMessage } from "./api";
import {
  databaseDriver,
  databaseGroupPath,
  isMysqlSystemDatabase,
  type DatabaseConnection,
  type DatabaseTarget,
  type DatabaseOpenOptions,
} from "./databases";
import { catalogKey, useMysqlCatalog } from "./use-mysql-catalog";

export function useDatabaseConnections(enabled: boolean) {
  const [connections, setConnections] = useState<DatabaseConnection[]>([]);
  const [active, setActive] = useState<DatabaseConnection | null>(null);
  const [selection, setSelection] = useState<{
    connectionId: string;
    target: DatabaseTarget;
  } | null>(null);
  const [editor, setEditor] = useState<DatabaseConnection | "new" | null>(null);
  const [remove, setRemove] = useState<DatabaseConnection[]>([]);
  const [group, setGroup] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [treeOpen, setTreeOpen] = useState(true);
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
      const result = await databaseDriver("mysql").list();
      if (version === refreshVersion.current) setConnections(result);
    } catch (value) {
      if (version === refreshVersion.current) setError(errorMessage(value));
    } finally {
      if (version === refreshVersion.current) setLoading(false);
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
    for (const connection of connections) {
      const path = databaseGroupPath(connection.group);
      const items = groups.get(path) ?? [];
      items.push(connection);
      groups.set(path, items);
    }
    return groups;
  }, [connections]);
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
    connections,
    enabled,
    catalog,
    databaseRows(connectionId: string) {
      return (
        catalog.entries[catalogKey(connectionId)]?.data?.rows ?? []
      ).filter(([name]) => name && !isMysqlSystemDatabase(name));
    },
    request,
    selection,
    selectResource,
    openResource(
      connection: DatabaseConnection,
      target: DatabaseTarget,
      options?: DatabaseOpenOptions,
    ) {
      selectResource(connection, target);
      setRequest({ id: crypto.randomUUID(), connection, target, options });
    },
    active,
    setActive: activate,
    editor,
    setEditor,
    remove,
    setRemove,
    group,
    groups,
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
