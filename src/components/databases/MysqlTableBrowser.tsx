import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import {
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  Code2,
  Funnel,
  Search,
} from "lucide-react";
import { errorMessage } from "@/lib/api";
import { startQueryTimer } from "@/lib/mysql-history";
import {
  mysqlInspect,
  quoteMysqlIdentifier,
  type DatabaseTarget,
  type MysqlResult,
  type MysqlTableView,
} from "@/lib/databases";
import {
  mysqlColumns,
  mysqlPreviewSql,
  type MysqlColumn,
} from "@/lib/mysql-data";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { CopyButton } from "@/components/ui/copy-button";
import { SearchableChoice } from "@/components/SearchableChoice";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { DatabaseListPagination } from "./DatabaseListPagination";
import {
  MysqlDataGrid,
  MysqlRowStatusSelect,
  type MysqlRunSql,
} from "./MysqlDataGrid";
import { MysqlTableInspector } from "./MysqlTableInspector";
import { MysqlQueryBuilderDialog } from "./MysqlQueryBuilderDialog";

function MysqlConditionInput({
  label,
  value,
  applied,
  historyKey,
  placeholder,
  disabled,
  icon,
  iconLabel,
  iconActive,
  builderOpen = false,
  builderPanel,
  onBuilderOpenChange,
  onChange,
  onSearch,
}: {
  label: string;
  value: string;
  applied: string;
  historyKey: string;
  placeholder: string;
  disabled: boolean;
  icon: ReactNode;
  iconLabel: string;
  iconActive: boolean;
  builderOpen?: boolean;
  builderPanel?: ReactNode;
  onBuilderOpenChange?: (open: boolean) => void;
  onChange: (value: string) => void;
  onSearch: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [history, setHistory] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(
        localStorage.getItem(historyKey) ?? "[]",
      );
      return Array.isArray(saved)
        ? saved
            .filter((item): item is string => typeof item === "string")
            .slice(0, 20)
        : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    const condition = applied.trim();
    if (!condition) return;
    queueMicrotask(() =>
      setHistory((items) =>
        items[0] === condition
          ? items
          : [condition, ...items.filter((item) => item !== condition)].slice(
              0,
              20,
            ),
      ),
    );
  }, [applied]);
  useEffect(() => {
    try {
      localStorage.setItem(historyKey, JSON.stringify(history));
    } catch {
      // History remains available for this tab if local storage is unavailable.
    }
  }, [historyKey, history]);
  return (
    <div
      className={`mysql-condition${label === "ORDER BY" ? " mysql-condition--order" : ""}`}
    >
      <label htmlFor={id}>{label}</label>
      <div className="mysql-condition__input">
        <Popover open={builderOpen} onOpenChange={onBuilderOpenChange}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="mysql-condition__builder hover:bg-transparent dark:hover:bg-transparent"
              data-active={iconActive}
              aria-label={iconLabel}
              title={iconLabel}
              disabled={disabled}
            >
              {icon}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="mysql-query-builder-popover"
            onOpenAutoFocus={(event) => event.preventDefault()}
            onPointerDownOutside={(event) => {
              const target = event.target as HTMLElement | null;
              if (
                target?.closest(
                  "[data-slot='select-content'], .mysql-query-value__content",
                )
              ) {
                event.preventDefault();
              }
            }}
            onFocusOutside={(event) => {
              const target = event.target as HTMLElement | null;
              if (
                target?.closest(
                  "[data-slot='select-content'], .mysql-query-value__content",
                )
              ) {
                event.preventDefault();
              }
            }}
          >
            {builderPanel}
          </PopoverContent>
        </Popover>
        <Input
          ref={input}
          id={id}
          aria-label={`${label} 条件`}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onSearch();
          }}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="mysql-condition__history hover:bg-transparent dark:hover:bg-transparent"
              aria-label={`${label} 历史记录`}
              title={`${label} 历史记录`}
              disabled={disabled}
            >
              <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="mysql-condition__history-menu"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              input.current?.focus();
            }}
          >
            {history.length ? (
              history.map((item) => (
                <DropdownMenuItem
                  key={item}
                  title={item}
                  onSelect={() => onChange(item)}
                >
                  {item}
                </DropdownMenuItem>
              ))
            ) : (
              <div className="mysql-condition__history-empty" role="status">
                暂无历史记录
              </div>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

export function MysqlTableBrowser({
  connectionId,
  connectionName,
  database,
  table,
  tables,
  enabled,
  visible = true,
  view = "data",
  viewRevision = 0,
  onBrowse,
  onApply,
  onDirty,
  onOpen,
  onEdit,
  readOnly = false,
}: {
  connectionId: string;
  connectionName: string;
  database: string;
  table: string;
  tables: string[];
  enabled: boolean;
  visible?: boolean;
  view?: MysqlTableView;
  viewRevision?: number;
  onBrowse: (sql: string, elapsedMs: number, error?: string) => void;
  onApply: MysqlRunSql;
  onDirty: (dirty: boolean) => void;
  onOpen: (target: DatabaseTarget) => void;
  onEdit?: () => void;
  readOnly?: boolean;
}) {
  const [result, setResult] = useState<MysqlResult | null>(null);
  const [columns, setColumns] = useState<MysqlColumn[]>([]);
  const [completeStructure, setCompleteStructure] = useState(false);
  const editTarget = useMemo(
    () =>
      readOnly || !completeStructure ? undefined : { database, table, columns },
    [readOnly, completeStructure, database, table, columns],
  );
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const size = pageSize;
  const [total, setTotal] = useState("0");
  const [where, setWhere] = useState("");
  const [order, setOrder] = useState("");
  const [filter, setFilter] = useState({ where: "", order: "" });
  const [appliedFilter, setAppliedFilter] = useState({ where: "", order: "" });
  const [builder, setBuilder] = useState<"where" | "order" | null>(null);
  const [rowStatus, setRowStatus] = useState("all");
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [countError, setCountError] = useState("");
  const [showSql, setShowSql] = useState(false);
  const [properties, setProperties] = useState(view !== "data");
  const [property, setProperty] = useState(view === "data" ? "columns" : view);
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  const [gridVersion, setGridVersion] = useState(0);
  const [toolbarContainer, setToolbarContainer] =
    useState<HTMLDivElement | null>(null);
  const [queryActionsContainer, setQueryActionsContainer] =
    useState<HTMLDivElement | null>(null);
  const [changesContainer, setChangesContainer] =
    useState<HTMLDivElement | null>(null);
  const historyKey = `pixiu-mysql-conditions:${JSON.stringify([connectionId, database, table])}`;
  const dirty = useRef(false);
  const generation = useRef(0);
  const structure = useRef<{
    key: string;
    promise: Promise<MysqlResult>;
  } | null>(null);
  const available = useRef(enabled);
  const onApplyRef = useRef(onApply);
  const onDirtyRef = useRef(onDirty);
  const whereRef = useRef(where);
  const busyRef = useRef(busy);
  const enabledRef = useRef(enabled);
  const loadedData = useRef("");
  const loadedCount = useRef("");
  const appliedStructure = useRef("");
  const dataKey = JSON.stringify([
    connectionId,
    database,
    table,
    page,
    size,
    filter.where,
    filter.order,
    revision,
  ]);
  const countKey = JSON.stringify([
    connectionId,
    database,
    table,
    filter.where,
    revision,
  ]);
  const lastSql = mysqlPreviewSql(
    database,
    table,
    page,
    size,
    filter.where,
    filter.order,
  );
  useLayoutEffect(() => {
    available.current = enabled;
    onApplyRef.current = onApply;
    onDirtyRef.current = onDirty;
    whereRef.current = where;
    busyRef.current = busy;
    enabledRef.current = enabled;
  }, [enabled, onApply, onDirty, where, busy]);
  const runSql = useCallback<MysqlRunSql>(
    (sql, options) => onApplyRef.current(sql, options),
    [],
  );
  const handleDirty = useCallback((value: boolean) => {
    dirty.current = value;
    onDirtyRef.current(value);
  }, []);
  const runGuarded = useCallback((action: () => void) => {
    if (busyRef.current || !enabledRef.current) return;
    if (dirty.current) setDiscard(() => action);
    else action();
  }, []);
  const loadFilterValues = useCallback(
    async (column: string) => {
      const name = quoteMysqlIdentifier(column);
      const output = await runSql(
        `SELECT ${name}, COUNT(*) FROM ${quoteMysqlIdentifier(database)}.${quoteMysqlIdentifier(table)} GROUP BY ${name} ORDER BY COUNT(*) DESC LIMIT 500;`,
        { maxRows: 500 },
      );
      if (!output?.[0]) throw new Error("筛选值未能加载，请重试");
      return output[0].rows
        .map((row) => row[0])
        .filter((value): value is string => value !== null);
    },
    [runSql, database, table],
  );
  function guard(action: () => void) {
    if (busy || !enabled) return;
    if (dirty.current) setDiscard(() => action);
    else action();
  }
  const refreshGrid = useCallback(() => {
    runGuarded(() => setRevision((value) => value + 1));
  }, [runGuarded]);
  const handleSort = useCallback(
    (name: string, direction: "ASC" | "DESC") => {
      runGuarded(() => {
        const next = `${quoteMysqlIdentifier(name)} ${direction}`;
        setOrder(next);
        setFilter((value) => ({ ...value, order: next }));
        setPage(1);
      });
    },
    [runGuarded],
  );
  const handleFilter = useCallback(
    (expression: string) => {
      runGuarded(() => {
        const current = whereRef.current;
        const next = current.trim()
          ? `(${current.trim()}) AND (${expression})`
          : expression;
        setWhere(next);
        setFilter((value) => ({ ...value, where: next }));
        setPage(1);
      });
    },
    [runGuarded],
  );
  const reportBrowse = useEffectEvent(onBrowse);
  useEffect(() => {
    if (!enabled || !visible || dirty.current) return;
    if (loadedData.current === dataKey) return;
    const id = ++generation.current;
    let disposed = false;
    let followUpFrame = 0;
    let followUpTimer = 0;
    const options = {
      whereClause: filter.where,
      orderBy: filter.order,
    };
    queueMicrotask(() => {
      if (!disposed) {
        setBusy(true);
        setError("");
      }
    });
    const structureKey = JSON.stringify([connectionId, database, table]);
    if (structure.current?.key !== structureKey) {
      structure.current = null;
      appliedStructure.current = "";
      setCompleteStructure(false);
    }
    const elapsed = startQueryTimer();
    void mysqlInspect(
      connectionId,
      "data",
      database,
      table,
      page - 1,
      size,
      options,
    )
      .then((data) => {
        if (!disposed && available.current && id === generation.current) {
          loadedData.current = dataKey;
          reportBrowse(lastSql, data.elapsedMs);
          setResult(data);
          setAppliedFilter({ where: filter.where, order: filter.order });
        }
        return data;
      })
      .catch((value) => {
        if (!disposed && id === generation.current) {
          const message = errorMessage(value);
          reportBrowse(lastSql, elapsed(), message);
          setResult(null);
          setError(message);
        }
        throw value;
      })
      .finally(() => {
        if (!disposed && id === generation.current) setBusy(false);
      })
      .then(() => {
        if (disposed || id !== generation.current) return;
        if (
          appliedStructure.current === structureKey &&
          loadedCount.current === countKey
        ) {
          return;
        }
        const runFollowUps = async () => {
          if (disposed || id !== generation.current) return;
          if (structure.current?.key !== structureKey) {
            const promise = mysqlInspect(
              connectionId,
              "columns",
              database,
              table,
            ).catch((error) => {
              if (structure.current?.promise === promise)
                structure.current = null;
              throw error;
            });
            structure.current = { key: structureKey, promise };
          }
          const structureRequest = structure.current;
          if (
            structureRequest &&
            appliedStructure.current !== structureKey
          ) {
            try {
              const details = await structureRequest.promise;
              if (
                !disposed &&
                available.current &&
                structureRequest.key === structureKey &&
                appliedStructure.current !== structureKey
              ) {
                appliedStructure.current = structureKey;
                setColumns(mysqlColumns(details));
                setCompleteStructure(!details.truncated);
              }
            } catch {
              if (!disposed && structureRequest.key === structureKey) {
                setCompleteStructure(false);
              }
            }
          }
          if (disposed || id !== generation.current) return;
          if (loadedCount.current === countKey) return;
          try {
            const count = await mysqlInspect(
              connectionId,
              "count",
              database,
              table,
              0,
              100,
              { whereClause: filter.where },
            );
            if (!disposed) {
              loadedCount.current = countKey;
              setTotal(count.rows[0]?.[0] ?? "0");
              setCountError("");
            }
          } catch (value) {
            if (!disposed) {
              setTotal("0");
              setCountError(errorMessage(value));
            }
          }
        };
        const startFollowUps = () => {
          followUpTimer = window.setTimeout(() => {
            void runFollowUps();
          }, 0);
        };
        if (typeof requestAnimationFrame === "function") {
          followUpFrame = requestAnimationFrame(startFollowUps);
        } else {
          startFollowUps();
        }
      }, () => {});
    return () => {
      disposed = true;
      if (followUpFrame) cancelAnimationFrame(followUpFrame);
      if (followUpTimer) window.clearTimeout(followUpTimer);
    };
  }, [connectionId, database, table, page, size, filter.where, filter.order, revision, enabled, visible, dataKey, countKey, lastSql]);
  useEffect(() => {
    if (view === "data") return;
    queueMicrotask(() => {
      setProperties(true);
      setProperty(view);
    });
  }, [view, viewRevision]);
  const paginationTotal = countError
    ? (page - 1) * size + (result?.rows.length ?? 0) + (result?.hasMore ? 1 : 0)
    : Math.min(Number.MAX_SAFE_INTEGER, Number(total) || 0);
  function search() {
    guard(() => {
      const next = { where, order };
      const reload =
        filter.where === next.where && filter.order === next.order && page === 1;
      setFilter(next);
      setPage(1);
      if (reload) setRevision((value) => value + 1);
    });
  }
  const controls = (
    <>
      <MysqlRowStatusSelect
        value={rowStatus}
        onChange={setRowStatus}
        disabled={!enabled || !result}
      />
      <MysqlConditionInput
        label="WHERE"
        placeholder="status = 1 AND created_at > '2026-01-01'"
        value={where}
        applied={appliedFilter.where}
        historyKey={`${historyKey}:where`}
        disabled={!enabled}
        icon={<Funnel />}
        iconLabel="可视化筛选"
        iconActive={Boolean(appliedFilter.where)}
        builderOpen={visible && builder === "where"}
        onBuilderOpenChange={(open) => setBuilder(open ? "where" : null)}
        builderPanel={
          <MysqlQueryBuilderDialog
            kind="where"
            columns={columns
              .filter((column) => !/binary|blob|bit/i.test(column.type))
              .map((column) => column.name)}
            hasExisting={Boolean(appliedFilter.where)}
            pageValues={(column) => {
              if (!result) return [];
              const index = result.columns.indexOf(column);
              if (index < 0) return [];
              return [
                ...new Set(
                  result.rows
                    .map((row) => row[index])
                    .filter((value): value is string => value !== null),
                ),
              ];
            }}
            loadValues={async (column) => {
              const name = quoteMysqlIdentifier(column);
              const output = await runSql(
                `SELECT ${name}, COUNT(*) FROM ${quoteMysqlIdentifier(database)}.${quoteMysqlIdentifier(table)} GROUP BY ${name} ORDER BY COUNT(*) DESC LIMIT 500;`,
                { maxRows: 500 },
              );
              if (!output?.[0]) throw new Error("筛选值未能加载，请重试");
              return output[0].rows
                .map((row) => row[0])
                .filter((value): value is string => value !== null);
            }}
            onApply={(expression) => {
              guard(() => {
                setWhere(expression);
                setFilter((value) => ({ ...value, where: expression }));
                setPage(1);
              });
            }}
            onClear={() => {
              guard(() => {
                setWhere("");
                setFilter((value) => ({ ...value, where: "" }));
                setPage(1);
              });
            }}
            onClose={() => setBuilder(null)}
          />
        }
        onChange={setWhere}
        onSearch={search}
      />
      <MysqlConditionInput
        label="ORDER BY"
        placeholder="created_at DESC"
        value={order}
        applied={appliedFilter.order}
        historyKey={`${historyKey}:order`}
        disabled={!enabled}
        icon={<ArrowUpDown />}
        iconLabel="可视化排序"
        iconActive={Boolean(appliedFilter.order)}
        builderOpen={visible && builder === "order"}
        onBuilderOpenChange={(open) => setBuilder(open ? "order" : null)}
        builderPanel={
          <MysqlQueryBuilderDialog
            kind="order"
            columns={columns.map((column) => column.name)}
            hasExisting={Boolean(appliedFilter.order)}
            onApply={(expression) => {
              guard(() => {
                setOrder(expression);
                setFilter((value) => ({ ...value, order: expression }));
                setPage(1);
              });
            }}
            onClear={() => {
              guard(() => {
                setOrder("");
                setFilter((value) => ({ ...value, order: "" }));
                setPage(1);
              });
            }}
            onClose={() => setBuilder(null)}
          />
        }
        onChange={setOrder}
        onSearch={search}
      />
      <div className="mysql-query-commands">
        <Button
          className="mysql-list-tool"
          variant="ghost"
          size="sm"
          title="查询数据"
          aria-label="查询数据"
          disabled={busy || !enabled}
          onClick={search}
        >
          <Search />
          查询
        </Button>
        <div className="mysql-query-actions" ref={setQueryActionsContainer} />
      </div>
    </>
  );
  return (
    <section className="mysql-table-browser" aria-label={`表数据 ${table}`}>
      <header className="mysql-object-heading">
        <div className="mysql-object-heading__context">
          <nav className="mysql-object-heading__path" aria-label="数据库路径">
            <button
              type="button"
              title={`返回连接概览：${connectionName}`}
              onClick={() => onOpen({ kind: "connection", database: "" })}
            >
              {connectionName}
            </button>
            <ChevronRight aria-hidden="true" />
            <button
              type="button"
              title={`查看数据库：${database}`}
              onClick={() => onOpen({ kind: "database", database })}
            >
              {database}
            </button>
            <ChevronRight aria-hidden="true" />
            <SearchableChoice
              value={table}
              label={readOnly ? "视图" : "数据表"}
              className="mysql-object-heading__select"
              contentClassName="mysql-table-select-content"
              options={[...new Set([table, ...tables])].map((name) => ({
                value: name,
                label: name,
              }))}
              disabled={!enabled}
              onChange={(value) => {
                if (value !== table)
                  onOpen({
                    kind: readOnly ? "view" : "table",
                    database,
                    name: value,
                  });
              }}
            />
          </nav>
          <span className="mysql-object-heading__count">
            {columns.length} 个字段
          </span>
        </div>
        <div className="mysql-object-heading__actions">
          <div ref={setToolbarContainer} />
          <Button
            variant="ghost"
            size="sm"
            className="mysql-object-heading__properties"
            onClick={() => setProperties(true)}
          >
            表属性
          </Button>
        </div>
      </header>
      <div className="mysql-object-layout">
        <div className="mysql-table-main">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {countError && (
            <div role="status" className="text-muted-foreground">
              总行数读取失败：{countError}
            </div>
          )}
          <div className="mysql-query-conditions">{controls}</div>
          <div className="mysql-table-viewport">
            <div className="mysql-table-frame">
          <div className="mysql-table-content">
            {result ? (
              <MysqlDataGrid
                key={gridVersion}
                result={result}
                target={editTarget}
                filename={table}
                disabled={!enabled || busy}
                rowStatus={rowStatus}
                toolbarContainer={toolbarContainer}
                queryActionsContainer={queryActionsContainer}
                changesContainer={changesContainer}
                onRefresh={refreshGrid}
                onApply={runSql}
                onLoadFilterValues={loadFilterValues}
                onDirty={handleDirty}
                onSort={handleSort}
                onFilter={handleFilter}
                offset={(page - 1) * size}
              />
            ) : (
              <div className="table-empty flex-1">
                {busy ? "正在加载..." : "暂无数据"}
              </div>
            )}
          </div>
          <footer className="mysql-data-footer">
            <div className="mysql-table-status">
              <div className="mysql-data-timing">
                <span>{result?.elapsedMs ?? 0} ms</span>
                <span>{countError ? "行数未知" : `共 ${total} 行`}</span>
                <Popover open={showSql && visible} onOpenChange={setShowSql}>
                  <PopoverTrigger asChild>
                    <button type="button" className="host-link">
                      <Code2 />
                      查看 SQL
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    side="top"
                    align="start"
                    className="mysql-sql-popover"
                  >
                    <div className="mysql-sql-popover__header">
                      <span>查询 SQL</span>
                      <CopyButton label="复制 SQL" value={lastSql} />
                    </div>
                    <pre>{lastSql}</pre>
                  </PopoverContent>
                </Popover>
              </div>
              <div ref={setChangesContainer} />
            </div>
            <DatabaseListPagination
              total={paginationTotal}
              page={page}
              pageSize={size}
              pageSizes={[50, 100, 500, 1000]}
              label="表数据分页"
              showTotal={false}
              disabled={busy || !enabled}
              onPage={(next) => {
                if (next !== page) guard(() => setPage(next));
              }}
              onPageSize={(next) =>
                guard(() => {
                  setPageSize(next);
                  setPage(1);
                })
              }
            />
          </footer>
            </div>
          </div>
        </div>
        {properties && (
          <MysqlTableInspector
            key={`${property}:${viewRevision}`}
            connectionId={connectionId}
            database={database}
            table={table}
            enabled={enabled}
            initialTab={property}
            revision={revision}
            onClose={() => setProperties(false)}
            onEdit={readOnly ? undefined : onEdit}
          />
        )}
      </div>
      <Dialog
        open={!!discard && visible}
        onOpenChange={(open) => {
          if (!open) setDiscard(null);
        }}
      >
        <DialogContent className="mysql-table-dialog">
          <DialogHeader>
            <DialogTitle>放弃未提交的变更？</DialogTitle>
            <DialogDescription>
              继续将丢弃当前表的待提交数据。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDiscard(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                const action = discard;
                setDiscard(null);
                dirty.current = false;
                onDirty(false);
                setGridVersion((value) => value + 1);
                action?.();
              }}
            >
              放弃并继续
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
