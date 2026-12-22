import {
  startTransition,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ArrowLeft,
  Code2,
  Database,
  Gauge,
  History,
  LoaderCircle,
  Plus,
  RefreshCw,
  X,
} from "lucide-react";
import { command, errorMessage } from "@/lib/api";
import {
  mysqlInspect,
  type DatabaseConnection,
  type DatabaseTarget,
  type MysqlInspectKind,
  type MysqlResult,
  type MysqlTableView,
} from "@/lib/databases";
import { catalogKey } from "@/lib/use-mysql-catalog";
import { inspectSqlExecution } from "@/lib/sql-execution-risk";
import type { DatabaseConnectionsState } from "@/lib/use-database-connections";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MysqlResultTable } from "./MysqlResultTable";
import { MysqlCatalogPanel } from "./MysqlCatalogPanel";
import { MysqlTableBrowser } from "./MysqlTableBrowser";
import { MysqlConsole } from "./MysqlConsole";
import type { MysqlExecutionOptions } from "./MysqlDataGrid";
import { MysqlTableEditor } from "./MysqlTableEditor";
import { MysqlSqlConfirmation } from "./MysqlSqlConfirmation";

type View = MysqlTableView;
interface WorkTab {
  id: string;
  connectionId: string;
  target: DatabaseTarget;
  title: string;
  sql: string;
  dirty: boolean;
  dataDirty: boolean;
  busy: boolean;
  view: View;
  viewRevision: number;
}
interface SqlRequest {
  tabId: string;
  connection: DatabaseConnection;
  database: string;
  sql: string;
  options?: MysqlExecutionOptions;
}
interface PendingSql extends SqlRequest {
  inspection: ReturnType<typeof inspectSqlExecution>;
  resolve: (results: MysqlResult[] | null) => void;
  reject: (error: Error) => void;
}
interface HistoryItem extends SqlRequest {
  id: string;
  success: boolean;
  time: string;
}
const instanceTitles: Record<string, string> = {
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
  onClose,
}: {
  state: DatabaseConnectionsState;
  enabled: boolean;
  onClose: () => void;
}) {
  const [tabs, setTabs] = useState<WorkTab[]>([]);
  const [editing, setEditing] = useState<{
    connection: DatabaseConnection;
    target: DatabaseTarget;
  } | null>(null);
  const [selected, setSelected] = useState("");
  const [pending, setPending] = useState<PendingSql | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const latest = useRef(tabs);
  useLayoutEffect(() => {
    latest.current = tabs;
  }, [tabs]);
  const processing = useRef(false);
  const pendingRef = useRef(pending);
  useLayoutEffect(() => {
    pendingRef.current = pending;
  }, [pending]);
  const handled = useRef("");
  const sequence = useRef(0);
  const active = state.active;
  const current = tabs.find((tab) => tab.id === selected);
  const catalogLoad = state.catalog.load;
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
  function selectTab(tab: WorkTab) {
    setSelected(tab.id);
    const connection = state.connections.find(
      (item) => item.id === tab.connectionId,
    );
    if (!connection) return;
    const selection = state.selection;
    if (
      selection?.connectionId === connection.id &&
      selection.target.kind === tab.target.kind &&
      selection.target.database === tab.target.database &&
      selection.target.name === tab.target.name &&
      selection.target.category === tab.target.category
    )
      return;
    startTransition(() => {
      state.selectResource(connection, tab.target);
    });
  }
  function open(
    connection: DatabaseConnection,
    target: DatabaseTarget,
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
              tab.target.database === target.database &&
              tab.target.name === target.name,
          )
        : undefined;
    if (existing) {
      patch(existing.id, {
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
        ? `查询 ${++sequence.current}`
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
      busy: false,
      view: view ?? "data",
      viewRevision: 0,
    };
    setTabs((items) => [...items, tab]);
    setSelected(tab.id);
    state.selectResource(connection, target);
  }
  const synchronize = useEffectEvent(() => {
    if (!active || !enabled) return;
    void state.catalog.load(active.id);
    if (
      state.request &&
      state.request.connection.id === active.id &&
      state.request.id !== handled.current
    ) {
      handled.current = state.request.id;
      const { target, options } = state.request;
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
  }, [active?.id, state.request?.id, enabled]);
  useEffect(() => {
    const valid = new Set(state.connections.map((item) => item.id));
    queueMicrotask(() =>
      setTabs((items) =>
        items.some((tab) => !valid.has(tab.connectionId))
          ? items.filter((tab) => valid.has(tab.connectionId))
          : items,
      ),
    );
  }, [state.connections]);
  useEffect(() => {
    if (current?.target.database && enabled)
      void catalogLoad(current.connectionId, current.target.database);
  }, [current?.connectionId, current?.target.database, catalogLoad, enabled]);
  useEffect(() => {
    const request = pendingRef.current;
    if (
      request &&
      !processing.current &&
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
      if (!processing.current) pendingRef.current?.resolve(null);
    },
    [],
  );
  function cancelPending() {
    if (processing.current) return;
    pendingRef.current?.resolve(null);
    pendingRef.current = null;
    setPending(null);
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
      processing.current ||
      !sql.trim()
    )
      return Promise.resolve(null);
    const inspection = inspectSqlExecution(sql, "mysql");
    if (!inspection.count && !inspection.operations.length)
      return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const request: PendingSql = {
        tabId: tab.id,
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
    if (processing.current) return;
    if (!enabled) {
      request.resolve(null);
      return;
    }
    processing.current = true;
    patch(request.tabId, { busy: true });
    let success = false;
    try {
      const results = await command<MysqlResult[]>("mysql_execute", {
        id: request.connection.id,
        database: request.database,
        sql: request.sql,
        confirmed: true,
        options: request.options,
      });
      success = true;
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
      request.reject(new Error(errorMessage(value)));
    } finally {
      setHistory((items) =>
        [
          {
            tabId: request.tabId,
            connection: request.connection,
            database: request.database,
            sql: request.sql,
            options: request.options,
            id: crypto.randomUUID(),
            success,
            time: new Date().toLocaleTimeString(),
          },
          ...items,
        ].slice(0, 50),
      );
      processing.current = false;
      patch(request.tabId, { busy: false });
      if (pendingRef.current === request) {
        pendingRef.current = null;
        setPending(null);
      }
    }
  }
  function close(id: string) {
    const tab = latest.current.find((item) => item.id === id);
    if (!tab || tab.busy || pending?.tabId === id) return;
    const remaining = latest.current.filter((item) => item.id !== id);
    setTabs(remaining);
    if (selected === id) {
      const next =
        remaining[Math.min(latest.current.indexOf(tab), remaining.length - 1)];
      setSelected(next?.id ?? "");
      if (next) selectTab(next);
      else state.showList();
    }
  }
  const pendingBusy =
    !!pending && tabs.some((tab) => tab.id === pending.tabId && tab.busy);
  return (
    <section
      hidden={!active}
      aria-label={`MySQL 工作区 ${active?.name ?? ""}`}
      className="mysql-list absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden bg-background text-xs"
    >
      <div className="session-tabrow shrink-0 border-b border-border">
        <Button
          variant="ghost"
          size="icon-sm"
          title="连接列表"
          aria-label="连接列表"
          onClick={onClose}
        >
          <ArrowLeft />
        </Button>
        <div
          className="session-bar min-w-0 flex-1 overflow-x-auto"
          role="tablist"
          aria-label="数据库工作标签"
        >
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`session-tab shrink-0 ${tab.id === selected ? "active" : ""}`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab.id === selected}
                tabIndex={tab.id === selected ? 0 : -1}
                className="session-tab-label"
                title={`${state.connections.find((item) => item.id === tab.connectionId)?.name} / ${tab.title}`}
                onClick={() => selectTab(tab)}
                onKeyDown={(event) => {
                  if (
                    !["ArrowLeft", "ArrowRight", "Home", "End"].includes(
                      event.key,
                    )
                  )
                    return;
                  event.preventDefault();
                  const index = tabs.indexOf(tab);
                  const next =
                    tabs[
                      event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? tabs.length - 1
                          : (index +
                              (event.key === "ArrowLeft" ? -1 : 1) +
                              tabs.length) %
                            tabs.length
                    ];
                  selectTab(next);
                  event.currentTarget
                    .closest('[role="tablist"]')
                    ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                    [tabs.indexOf(next)]?.focus();
                }}
              >
                {tab.busy ? (
                  <LoaderCircle className="animate-spin" />
                ) : tab.target.kind === "query" ? (
                  <Code2 />
                ) : (
                  <Database />
                )}
                <span>
                  {tab.title}
                  {tab.dirty || tab.dataDirty ? " *" : ""}
                </span>
              </button>
              <Button
                variant="ghost"
                size="icon-xs"
                title={`关闭 ${tab.title}`}
                aria-label={`关闭 ${tab.title}`}
                disabled={tab.busy || pending?.tabId === tab.id}
                onClick={() => close(tab.id)}
              >
                <X />
              </Button>
            </div>
          ))}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              title="实例管理"
              aria-label="实例管理"
              disabled={!active}
            >
              <Gauge />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {(["overview", "sessions", "variables"] as const).map((kind) => (
              <DropdownMenuItem
                key={kind}
                onSelect={() => active && open(active, { kind, database: "" })}
              >
                {instanceTitles[kind]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          variant="ghost"
          size="icon-sm"
          title="查询历史"
          aria-label="查询历史"
          disabled={!active}
          onClick={() => setShowHistory(true)}
        >
          <History />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          title="新建查询"
          aria-label="新建查询"
          onClick={() =>
            active &&
            open(active, {
              kind: "query",
              database:
                current?.target.kind === "connection"
                  ? active.database
                  : (current?.target.database ?? active.database),
            })
          }
        >
          <Plus />
        </Button>
      </div>
      {tabs.map((tab) => {
        const visible = tab.id === selected;
        const live = enabled && !!active;
        const connection = state.connections.find(
          (item) => item.id === tab.connectionId,
        );
        if (!connection) return null;
        const databases = state
          .databaseRows(connection.id)
          .flatMap(([name]) => (name ? [name] : []));
        const objects =
          state.catalog.entries[catalogKey(connection.id, tab.target.database)]
            ?.data?.rows ?? [];
        const tables = objects.flatMap(([name, kind]) =>
          name && (kind === "BASE TABLE" || kind === "VIEW") ? [name] : [],
        );
        return (
          <div
            key={tab.id}
            hidden={tab.id !== selected}
            inert={tab.id !== selected ? true : undefined}
            className="mysql-work-pane"
          >
            {tab.target.kind === "connection" ||
            tab.target.kind === "database" ? (
              <MysqlCatalogPanel
                connection={connection}
                target={tab.target}
                state={state}
                enabled={live}
                shown={visible}
                onOpen={(target, draft, view) =>
                  open(connection, target, draft, view)
                }
              />
            ) : tab.target.kind === "table" || tab.target.kind === "view" ? (
              <MysqlTableBrowser
                connectionId={connection.id}
                connectionName={connection.name}
                database={tab.target.database}
                table={tab.target.name!}
                tables={objects.flatMap(([name, kind]) =>
                  name &&
                  kind === (tab.target.kind === "view" ? "VIEW" : "BASE TABLE")
                    ? [name]
                    : [],
                )}
                view={tab.view}
                viewRevision={tab.viewRevision}
                enabled={live}
                visible={visible}
                readOnly={tab.target.kind === "view"}
                onApply={(sql, options) => prepare(tab, sql, options)}
                onDirty={(dataDirty) => patch(tab.id, { dataDirty })}
                onOpen={(target) => open(connection, target)}
                onEdit={
                  tab.target.kind === "view"
                    ? undefined
                    : () =>
                        setEditing({
                          connection,
                          target: tab.target,
                        })
                }
              />
            ) : tab.target.kind === "query" ? (
              <MysqlConsole
                connectionId={connection.id}
                database={tab.target.database}
                databases={databases}
                tables={tables}
                sql={tab.sql}
                enabled={enabled}
                visible={live && visible}
                busy={tab.busy}
                onChange={(sql) => patch(tab.id, { sql, dirty: true })}
                onDatabase={(database) => {
                  const target = { ...tab.target, database };
                  patch(tab.id, { target });
                  if (tab.id === selected)
                    state.selectResource(connection, target);
                }}
                onRun={(sql, options) => prepare(tab, sql, options)}
                onDirty={(dataDirty) => patch(tab.id, { dataDirty })}
                onHistory={() => setShowHistory(true)}
              />
            ) : (
              <MysqlObjectPanel
                connectionId={connection.id}
                target={tab.target}
                enabled={live}
              />
            )}
          </div>
        );
      })}
      <MysqlSqlConfirmation
        request={enabled ? pending : null}
        busy={pendingBusy}
        onCancel={cancelPending}
        onConfirm={() => {
          if (pending) void execute(pending);
        }}
      />
      {editing && enabled && (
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
      )}
      <Dialog open={enabled && showHistory} onOpenChange={setShowHistory}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>查询历史</DialogTitle>
            <DialogDescription>本次会话最近 50 次查询</DialogDescription>
          </DialogHeader>
          <div className="max-h-96 overflow-auto">
            {history.length ? (
              history.map((item) => (
                <button
                  key={item.id}
                  className="block w-full border-b border-border p-3 text-left hover:bg-accent"
                  onClick={() => {
                    const connection = state.connections.find(
                      (value) => value.id === item.connection.id,
                    );
                    if (connection) {
                      open(
                        connection,
                        { kind: "query", database: item.database },
                        item.sql,
                      );
                      setShowHistory(false);
                    }
                  }}
                >
                  <span className="text-xs text-muted-foreground">
                    {item.time} · {item.connection.name} /{" "}
                    {item.database || "—"} · {item.success ? "成功" : "失败"}
                  </span>
                  <pre className="mt-2 truncate text-xs">{item.sql}</pre>
                </button>
              ))
            ) : (
              <div className="table-empty">暂无记录</div>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={!history.length}
              onClick={() => setHistory([])}
            >
              清空历史
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function MysqlObjectPanel({
  connectionId,
  target,
  enabled,
}: {
  connectionId: string;
  target: DatabaseTarget;
  enabled: boolean;
}) {
  const [result, setResult] = useState<MysqlResult | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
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
          onClick={() => setRevision((value) => value + 1)}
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
