import {
  startTransition,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { WorkspaceTab } from "@/components/WorkspaceTabs";
import {
  Database,
  FileCode2,
  Gauge,
  History,
  LoaderCircle,
  RefreshCw,
} from "lucide-react";
import { command, errorMessage } from "@/lib/api";
import {
  mysqlInspect,
  DatabaseEngineContext,
  databaseEngineLabel,
  type DatabaseConnection,
  type DatabaseTarget,
  type MysqlInspectKind,
  type MysqlResult,
  type MysqlTableView,
} from "@/lib/databases";
import { catalogKey } from "@/lib/use-mysql-catalog";
import { inspectSqlExecution } from "@/lib/sql-execution-risk";
import type { DatabaseConnectionsState } from "@/lib/use-database-connections";
import type { MysqlTab as WorkTab } from "@/lib/workspaces";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { MysqlQueryHistory } from "./MysqlQueryHistory";
import {
  createQueryRecord,
  startQueryTimer,
  type QueryRecord,
} from "@/lib/mysql-history";
import { MysqlResultTable } from "./MysqlResultTable";
import { MysqlOverview } from "./MysqlOverview";
import { MysqlSessions } from "./MysqlSessions";
import { MysqlCatalogPanel } from "./MysqlCatalogPanel";
import { MysqlTableBrowser } from "./MysqlTableBrowser";
import { MysqlConsole } from "./MysqlConsole";
import type { MysqlExecutionOptions } from "./MysqlDataGrid";
import { MysqlTableEditor } from "./MysqlTableEditor";
import { MysqlSqlConfirmation } from "./MysqlSqlConfirmation";

type View = MysqlTableView;
type WorkTarget = WorkTab["target"];
interface PendingSql {
  tabId: string;
  source: QueryRecord["source"];
  connection: DatabaseConnection;
  database: string;
  sql: string;
  options?: MysqlExecutionOptions;
  inspection: ReturnType<typeof inspectSqlExecution>;
  resolve: (results: MysqlResult[] | null) => void;
  reject: (error: Error) => void;
}
const instanceTitles: Record<string, string> = {
  history: "查询历史",
  overview: "概览",
  sessions: "会话",
  variables: "变量",
};
const objectDdl: Partial<Record<DatabaseTarget["kind"], MysqlInspectKind>> = {
  procedure: "procedureDdl",
  function: "functionDdl",
  trigger: "triggerDdl",
  event: "eventDdl",
};

export function MysqlWorkspace({
  state,
  enabled,
  tabSlot,
  actionSlot,
  onActivate,
}: {
  state: DatabaseConnectionsState;
  enabled: boolean;
  tabSlot: HTMLDivElement | null;
  actionSlot: HTMLDivElement | null;
  onActivate: () => void;
}) {
  const { tabs, setTabs, selected, setSelected } = state;
  const [editing, setEditing] = useState<{
    connection: DatabaseConnection;
    target: DatabaseTarget;
  } | null>(null);
  const [pending, setPending] = useState<PendingSql | null>(null);
  const [history, setHistory] = useState<QueryRecord[]>([]);
  const latest = useRef(tabs);
  useLayoutEffect(() => {
    latest.current = tabs;
  }, [tabs]);
  const processing = useRef(new Set<string>());
  const pendingRef = useRef<PendingSql | null>(null);
  const handled = useRef("");
  const sequence = useRef(0);
  const active = state.active;
  const current = tabs.find((tab) => tab.id === selected);
  const currentDatabase =
    current &&
    current.connectionId === active?.id &&
    current.target.kind !== "connection"
      ? current.target.database
      : (active?.engine === "postgresql" ? "" : active?.database ?? "");
  const catalogLoad = state.catalog.load;
  function record(item: Omit<QueryRecord, "id" | "time">) {
    const entry = createQueryRecord(item);
    setHistory((items) => [entry, ...items].slice(0, 50));
  }
  function patch(id: string, changes: Partial<WorkTab>) {
    setTabs((items) =>
      items.map((tab) =>
        tab.id === id &&
        Object.entries(changes).some(
          ([key, value]) => tab[key as keyof WorkTab] !== value,
        )
          ? { ...tab, ...changes }
          : tab,
      ),
    );
  }
  function selectTab(tab: WorkTab, connect = false) {
    setSelected(tab.id);
    const connection = state.connections.find(
      (item) => item.id === tab.connectionId,
    );
    if (!connection) return;
    if (tab.offline) {
      if (!connect) return state.focusOffline(connection);
      patch(tab.id, { offline: false });
    }
    const target = tab.target;
    if (target.kind === "history") {
      if (active?.id !== connection.id)
        state.selectResource(connection, { kind: "connection", database: "" });
      return;
    }
    const selection = state.selection;
    if (
      active?.id === connection.id &&
      selection?.connectionId === connection.id &&
      selection.target.kind === target.kind &&
      selection.target.database === target.database &&
      selection.target.name === target.name &&
      selection.target.category === target.category
    )
      return;
    startTransition(() => {
      state.selectResource(connection, target);
    });
  }
  function nextQueryTitle() {
    const titles = new Set(latest.current.map((tab) => tab.title));
    let title: string;
    do {
      title = `SQL 控制台 ${++sequence.current}`;
    } while (titles.has(title));
    return title;
  }
  function open(
    connection: DatabaseConnection,
    target: WorkTarget,
    draft?: string,
    view?: View,
    newTab = false,
  ) {
    const existing =
      target.kind !== "query" && !newTab
        ? latest.current.find(
            (tab) =>
              tab.connectionId === connection.id &&
              tab.target.kind === target.kind &&
              (target.kind === "history" ||
                tab.target.database === target.database) &&
              tab.target.name === target.name,
          )
        : undefined;
    if (existing) {
      if (target.kind === "history") {
        if (existing.target.database !== target.database)
          patch(existing.id, { target, viewRevision: existing.viewRevision + 1 });
        selectTab(existing, true);
        return;
      }
      patch(existing.id, {
        offline: false,
        target,
        view: view ?? "data",
        viewRevision: existing.viewRevision + 1,
      });
      setSelected(existing.id);
      state.selectResource(connection, target);
      return;
    }
    const title =
      target.kind === "query"
        ? nextQueryTitle()
        : target.kind === "connection"
          ? connection.name
          : target.kind === "database"
            ? target.database
            : target.name
              ? `${target.database}.${target.name}`
              : instanceTitles[target.kind];
    const tab: WorkTab = {
      id: crypto.randomUUID(),
      connectionId: connection.id,
      target,
      title,
      sql: draft ?? "",
      dirty: !!draft,
      dataDirty: false,
      view: view ?? "data",
      viewRevision: 0,
    };
    setTabs((items) => [...items, tab]);
    setSelected(tab.id);
    if (target.kind !== "history") state.selectResource(connection, target);
  }
  const synchronize = useEffectEvent(() => {
    if (!active || !enabled) return;
    const request = state.request;
    const pending = request && request.connection.id === active.id && request.id !== handled.current;
    if (state.offline && !pending) return;
    void state.catalog.load(active.id);
    if (pending) {
      handled.current = request.id;
      const { target, options } = request;
      if (options?.edit) setEditing({ connection: active, target });
      else open(active, target, options?.draft, options?.view, options?.newTab);
    } else {
      const existing = latest.current.filter(
        (tab) => tab.connectionId === active.id,
      );
      if (!existing.length) open(active, { kind: "connection", database: "" });
      else if (!existing.some((tab) => tab.id === selected))
        selectTab(existing[existing.length - 1]);
    }
  });
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) synchronize();
    });
    return () => {
      cancelled = true;
    };
  }, [active?.id, state.request?.id, state.offline, enabled]);
  useEffect(() => {
    const valid = new Set(state.connections.map((item) => item.id));
    queueMicrotask(() =>
      setTabs((items) =>
        items.some((tab) => !valid.has(tab.connectionId))
          ? items.filter((tab) => valid.has(tab.connectionId))
          : items,
      ),
    );
  }, [state.connections, setTabs]);
  useEffect(() => {
    if (current?.target.database && !current.offline && enabled)
      void catalogLoad(current.connectionId, current.target.database);
  }, [current?.connectionId, current?.target.database, current?.offline, catalogLoad, enabled]);
  useEffect(() => {
    const request = pendingRef.current;
    if (
      request &&
      (!enabled ||
        active?.id !== request.connection.id ||
        selected !== request.tabId ||
        current?.target.database !== request.database ||
        !state.connections.some(
          (connection) => connection.id === request.connection.id,
        ))
    ) {
      request.resolve(null);
      pendingRef.current = null;
      queueMicrotask(() => setPending(null));
    }
  }, [
    enabled,
    active?.id,
    selected,
    current?.target.database,
    state.connections,
  ]);
  useEffect(
    () => () => {
      pendingRef.current?.resolve(null);
    },
    [],
  );
  function finishPending(confirmed: boolean) {
    const request = pendingRef.current;
    if (!request) return;
    pendingRef.current = null;
    setPending(null);
    if (confirmed && enabled) void execute(request);
    else request.resolve(null);
  }
  function prepare(
    tab: WorkTab,
    sql: string,
    options?: MysqlExecutionOptions,
  ): Promise<MysqlResult[] | null> {
    const connection = state.connections.find(
      (item) => item.id === tab.connectionId,
    );
    if (
      !enabled ||
      !connection ||
      pendingRef.current ||
      processing.current.has(tab.id) ||
      !sql.trim()
    )
      return Promise.resolve(null);
    const inspection = inspectSqlExecution(sql, connection.engine === "postgresql" ? "postgres" : "mysql");
    if (!inspection.count && !inspection.operations.length)
      return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const request: PendingSql = {
        tabId: tab.id,
        source: tab.target.kind === "query" ? "SQL 控制台" : "数据表",
        connection,
        database: tab.target.database,
        sql,
        options,
        inspection,
        resolve,
        reject,
      };
      if (inspection.operations.length) {
        pendingRef.current = request;
        setPending(request);
      } else void execute(request);
    });
  }
  async function execute(request: PendingSql) {
    processing.current.add(request.tabId);
    const execution = { id: crypto.randomUUID(), elapsed: startQueryTimer() };
    patch(request.tabId, { execution });
    const entry = {
      connectionId: request.connection.id,
      connectionName: request.connection.name,
      engine: request.connection.engine,
      database: request.database,
      source: request.source,
      sql: request.sql,
    };
    try {
      const results = await command<MysqlResult[]>("mysql_execute", {
        id: request.connection.id,
        database: request.database,
        sql: request.sql,
        confirmed: true,
        options: { ...request.options, executionId: execution.id },
      });
      record({
        ...entry,
        elapsedMs: results.at(-1)?.elapsedMs ?? execution.elapsed(),
      });
      request.resolve(results);
      if (request.inspection.operations.length) {
        void state.catalog.load(request.connection.id, "", true);
        if (request.database)
          void state.catalog.load(
            request.connection.id,
            request.database,
            true,
          );
      }
    } catch (value) {
      const error = errorMessage(value);
      record({
        ...entry,
        error,
        elapsedMs: execution.elapsed(),
      });
      request.reject(new Error(error));
    } finally {
      processing.current.delete(request.tabId);
      patch(request.tabId, { execution: undefined });
    }
  }
  function close(id: string) {
    const tab = latest.current.find((item) => item.id === id);
    if (!tab || tab.execution || pending?.tabId === id) return;
    const remaining = latest.current.filter((item) => item.id !== id);
    setTabs(remaining);
    if (selected === id) {
      const next =
        remaining[Math.min(latest.current.indexOf(tab), remaining.length - 1)];
      setSelected(next?.id ?? "");
      if (active) {
        if (next) selectTab(next);
        else state.showList();
      }
    }
  }
  const workTabs = tabs.map((tab) => {
    return (
      <WorkspaceTab
        key={tab.id}
        active={enabled && !!active && tab.id === selected}
        title={`${tab.title}${tab.dirty || tab.dataDirty ? " *" : ""}`}
        tooltip={`${state.connections.find((item) => item.id === tab.connectionId)?.name} / ${tab.title}${tab.offline ? " · 待连接" : ""}`}
        icon={
          tab.execution ? (
            <LoaderCircle className="animate-spin" />
          ) : tab.target.kind === "query" ? (
            <FileCode2 />
          ) : tab.target.kind === "history" ? (
            <History />
          ) : (
            <Database />
          )
        }
        onActivate={() => {
          onActivate();
          selectTab(tab, true);
        }}
        closeLabel={`关闭 ${tab.title}`}
        closeDisabled={!!tab.execution || pending?.tabId === tab.id}
        onClose={() => close(tab.id)}
      />
    );
  });
  return (
    <section
      hidden={!active}
      aria-label={`${active ? databaseEngineLabel(active.engine) : "数据库"} 工作区 ${active?.name ?? ""}`}
      className="mysql-list absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden bg-background text-xs"
    >
      {tabSlot && createPortal(workTabs, tabSlot)}
      {actionSlot &&
        enabled &&
        active &&
        !state.offline &&
        createPortal(
          <>
            <DropdownMenu>
              <Hint side="left" text="实例管理">
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-sm" aria-label="实例管理">
                    <Gauge />
                  </Button>
                </DropdownMenuTrigger>
              </Hint>
              <DropdownMenuContent side="left" align="start">
                {(["overview", "sessions", "variables"] as const).map(
                  (kind) => (
                    <DropdownMenuItem
                      key={kind}
                      onSelect={() => open(active, { kind, database: "" })}
                    >
                      {instanceTitles[kind]}
                    </DropdownMenuItem>
                  ),
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            <Hint side="left" text="查询历史">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="查询历史"
                onClick={() => open(active, { kind: "history", database: currentDatabase })}
              >
                <History />
              </Button>
            </Hint>
            <Hint side="left" text="SQL 控制台">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="SQL 控制台"
                onClick={() => open(active, { kind: "query", database: currentDatabase })}
              >
                <FileCode2 />
              </Button>
            </Hint>
          </>,
          actionSlot,
        )}
      {tabs.map((tab) => {
        const { target } = tab;
        const visible = tab.id === selected;
        const live = enabled && !!active;
        const connection = state.connections.find(
          (item) => item.id === tab.connectionId,
        );
        if (!connection) return null;
        if (tab.offline) return visible ? (
          <div key={tab.id} className="grid h-full place-items-center">
            <Button variant="outline" size="sm" onClick={() => selectTab(tab, true)}>
              <Database /> 连接 {connection.name}
            </Button>
          </div>
        ) : null;
        const databases = state
          .databaseRows(connection.id)
          .flatMap(([name]) => (name ? [name] : []));
        const objects =
          state.catalog.entries[catalogKey(connection.id, target.database)]
            ?.data?.rows ?? [];
        const tables = objects.flatMap(([name, kind]) =>
          name && (kind === "BASE TABLE" || kind === "VIEW") ? [name] : [],
        );
        return (
          <DatabaseEngineContext key={tab.id} value={connection.engine}>
          <div
            hidden={!visible}
            inert={!visible}
            className="mysql-work-pane"
          >
            {target.kind === "history" ? (
              <MysqlQueryHistory
                key={tab.viewRevision}
                items={history}
                connectionId={connection.id}
                database={target.database}
                databases={databases}
                onDatabase={(database) =>
                  patch(tab.id, { target: { ...target, database } })
                }
                onClear={() => setHistory([])}
                onOpen={(item) => {
                  const original = state.connections.find(
                    (value) => value.id === item.connectionId,
                  );
                  if (original)
                    open(
                      original,
                      { kind: "query", database: item.database },
                      item.sql,
                    );
                }}
              />
            ) : target.kind === "connection" || target.kind === "database" ? (
              <MysqlCatalogPanel
                connection={connection}
                target={target}
                state={state}
                enabled={live}
                shown={visible}
                onOpen={(target, draft, view) =>
                  open(connection, target, draft, view)
                }
              />
            ) : target.kind === "table" || target.kind === "view" ? (
              <MysqlTableBrowser
                connectionId={connection.id}
                connectionName={connection.name}
                database={target.database}
                table={target.name!}
                tables={objects.flatMap(([name, kind]) =>
                  name &&
                  kind === (target.kind === "view" ? "VIEW" : "BASE TABLE")
                    ? [name]
                    : [],
                )}
                view={tab.view}
                viewRevision={tab.viewRevision}
                enabled={live}
                visible={visible}
                readOnly={target.kind === "view"}
                onBrowse={(sql, elapsedMs, error) =>
                  record({
                    connectionId: connection.id,
                    connectionName: connection.name,
                    engine: connection.engine,
                    database: target.database,
                    source: "数据表",
                    sql,
                    elapsedMs,
                    error,
                  })
                }
                onApply={(sql, options) => prepare(tab, sql, options)}
                onDirty={(dataDirty) => patch(tab.id, { dataDirty })}
                onOpen={(target) => open(connection, target)}
                onEdit={
                  target.kind === "view"
                    ? undefined
                    : () =>
                        setEditing({
                          connection,
                          target,
                        })
                }
              />
            ) : target.kind === "query" ? (
              <MysqlConsole
                connectionId={connection.id}
                database={target.database}
                databases={databases}
                tables={tables}
                sql={tab.sql}
                enabled={enabled}
                visible={live && visible}
                running={tab.execution}
                onChange={(sql) => patch(tab.id, { sql, dirty: true })}
                onDatabase={(database) => {
                  const next = { ...target, database };
                  patch(tab.id, { target: next });
                  if (tab.id === selected)
                    state.selectResource(connection, next);
                }}
                onRun={(sql, options) => prepare(tab, sql, options)}
                onDirty={(dataDirty) => patch(tab.id, { dataDirty })}
                onHistory={() =>
                  open(connection, {
                    kind: "history",
                    database: target.database,
                  })
                }
              />
            ) : (
              <MysqlObjectPanel
                connection={connection}
                catalog={state.catalog}
                target={target}
                enabled={live}
              />
            )}
          </div>
          </DatabaseEngineContext>
        );
      })}
      <MysqlSqlConfirmation
        request={enabled ? pending : null}
        onCancel={() => finishPending(false)}
        onConfirm={() => finishPending(true)}
      />
      {editing && enabled && (
        <DatabaseEngineContext value={editing.connection.engine}>
        <MysqlTableEditor
          connectionId={editing.connection.id}
          database={editing.target.database}
          table={editing.target.name ?? ""}
          onClose={() => setEditing(null)}
          onApply={(sql) => {
            open(
              editing.connection,
              { kind: "query", database: editing.target.database },
              sql,
            );
            setEditing(null);
          }}
        />
        </DatabaseEngineContext>
      )}
    </section>
  );
}

function MysqlObjectPanel({
  connection,
  catalog,
  target,
  enabled,
}: {
  connection: DatabaseConnection;
  catalog: DatabaseConnectionsState["catalog"];
  target: DatabaseTarget;
  enabled: boolean;
}) {
  const connectionId = connection.id;
  const [result, setResult] = useState<MysqlResult | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);
  const { load } = catalog;
  useEffect(() => {
    if (enabled && target.kind === "overview") void load(connectionId);
  }, [connectionId, enabled, target.kind, load]);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void mysqlInspect(
      connectionId,
      objectDdl[target.kind] ?? (target.kind as MysqlInspectKind),
      target.database,
      target.name,
    )
      .then((value) => {
        if (!cancelled) {
          setResult(value);
          setError("");
        }
      })
      .catch((value) => {
        if (!cancelled) setError(errorMessage(value));
      });
    return () => {
      cancelled = true;
    };
  }, [
    connectionId,
    target.kind,
    target.database,
    target.name,
    revision,
    enabled,
  ]);
  if (target.kind === "overview") {
    return (
      <MysqlOverview
        connection={connection}
        catalog={catalog.entries[catalogKey(connectionId)]}
        result={result}
        error={error}
      />
    );
  }
  if (target.kind === "sessions") {
    return (
      <MysqlSessions
        connectionId={connectionId}
        result={result}
        error={error}
        onRefresh={refresh}
      />
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
      <div className="flex shrink-0 items-center justify-between">
        <h2 className="text-sm">
          {target.name ?? instanceTitles[target.kind]}
        </h2>
        <Button
          variant="ghost"
          size="icon-sm"
          title="刷新结果"
          aria-label="刷新结果"
          onClick={refresh}
        >
          <RefreshCw />
        </Button>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {result ? (
        <MysqlResultTable
          result={result}
          filename={target.name ?? target.kind}
        />
      ) : (
        <div className="table-empty">正在加载...</div>
      )}
    </div>
  );
}
