import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChevronDown, ChevronRight, Code2, Search } from "lucide-react";
import { errorMessage } from "@/lib/api";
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
import { DatabaseListPagination } from "./DatabaseListPagination";
import {
  MysqlDataGrid,
  MysqlRowStatusSelect,
  type MysqlRunSql,
} from "./MysqlDataGrid";
import { MysqlTableInspector } from "./MysqlTableInspector";

function MysqlConditionInput({
  label,
  value,
  applied,
  historyKey,
  placeholder,
  disabled,
  onChange,
  onSearch,
}: {
  label: string;
  value: string;
  applied: string;
  historyKey: string;
  placeholder: string;
  disabled: boolean;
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
              className="mysql-condition__history"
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
              <DropdownMenuItem disabled>暂无历史记录</DropdownMenuItem>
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
  view = "data",
  viewRevision = 0,
  onApply,
  onDirty,
  onOpen,
  readOnly = false,
}: {
  connectionId: string;
  connectionName: string;
  database: string;
  table: string;
  tables: string[];
  enabled: boolean;
  view?: MysqlTableView;
  viewRevision?: number;
  onApply: MysqlRunSql;
  onDirty: (dirty: boolean) => void;
  onOpen: (target: DatabaseTarget) => void;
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
  const lastSql = mysqlPreviewSql(
    database,
    table,
    page,
    size,
    filter.where,
    filter.order,
  );
  useEffect(() => {
    available.current = enabled;
  }, [enabled]);
  const handleDirty = useCallback(
    (value: boolean) => {
      dirty.current = value;
      onDirty(value);
    },
    [onDirty],
  );
  function guard(action: () => void) {
    if (busy || !enabled) return;
    if (dirty.current) setDiscard(() => action);
    else action();
  }
  useEffect(() => {
    if (!enabled || dirty.current) return;
    const id = ++generation.current;
    let disposed = false;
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
    const structureKey = JSON.stringify([
      connectionId,
      database,
      table,
      revision,
    ]);
    if (structure.current?.key !== structureKey) {
      const promise = mysqlInspect(
        connectionId,
        "columns",
        database,
        table,
      ).catch((error) => {
        if (structure.current?.promise === promise) structure.current = null;
        throw error;
      });
      structure.current = { key: structureKey, promise };
    }
    void Promise.all([
      mysqlInspect(
        connectionId,
        "data",
        database,
        table,
        page - 1,
        size,
        options,
      ),
      structure.current.promise,
    ])
      .then(([data, structure]) => {
        if (!disposed && available.current && id === generation.current) {
          setResult(data);
          setColumns(mysqlColumns(structure));
          setCompleteStructure(!structure.truncated);
          setAppliedFilter(filter);
        }
      })
      .catch((value) => {
        if (!disposed) {
          setResult(null);
          setError(errorMessage(value));
        }
      })
      .finally(() => {
        if (!disposed) setBusy(false);
      });
    return () => {
      disposed = true;
    };
  }, [connectionId, database, table, page, size, filter, revision, enabled]);
  useEffect(() => {
    if (!enabled || dirty.current) return;
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) setCountError("");
    });
    void mysqlInspect(connectionId, "count", database, table, 0, 100, {
      whereClause: filter.where,
    })
      .then((count) => {
        if (!disposed) setTotal(count.rows[0]?.[0] ?? "0");
      })
      .catch((value) => {
        if (!disposed) {
          setTotal("0");
          setCountError(errorMessage(value));
        }
      });
    return () => {
      disposed = true;
    };
  }, [connectionId, database, table, filter.where, revision, enabled]);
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
      setFilter({ where, order });
      setPage(1);
      setRevision((value) => value + 1);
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
            属性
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
                onRefresh={() => guard(() => setRevision((value) => value + 1))}
                onApply={onApply}
                onLoadFilterValues={async (column) => {
                  const name = quoteMysqlIdentifier(column);
                  const output = await onApply(
                    `SELECT ${name}, COUNT(*) FROM ${quoteMysqlIdentifier(database)}.${quoteMysqlIdentifier(table)} GROUP BY ${name} ORDER BY COUNT(*) DESC LIMIT 500;`,
                    { maxRows: 500 },
                  );
                  if (!output?.[0]) throw new Error("筛选值未能加载，请重试");
                  return output[0].rows
                    .map((row) => row[0])
                    .filter((value): value is string => value !== null);
                }}
                onDirty={handleDirty}
                onSort={(name, direction) =>
                  guard(() => {
                    const next = `${quoteMysqlIdentifier(name)} ${direction}`;
                    setOrder(next);
                    setFilter((value) => ({ ...value, order: next }));
                    setPage(1);
                  })
                }
                onFilter={(expression) =>
                  guard(() => {
                    const next = where.trim()
                      ? `(${where.trim()}) AND (${expression})`
                      : expression;
                    setWhere(next);
                    setFilter((value) => ({ ...value, where: next }));
                    setPage(1);
                  })
                }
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
                <button className="host-link" onClick={() => setShowSql(true)}>
                  <Code2 />
                  查看 SQL
                </button>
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
          />
        )}
      </div>
      <Dialog open={showSql && enabled} onOpenChange={setShowSql}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>查询 SQL</DialogTitle>
            <DialogDescription>当前表数据查询</DialogDescription>
          </DialogHeader>
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap text-xs">
            {lastSql}
          </pre>
          <CopyButton label="复制 SQL" value={lastSql} />
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!discard && enabled}
        onOpenChange={(open) => {
          if (!open) setDiscard(null);
        }}
      >
        <DialogContent>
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
