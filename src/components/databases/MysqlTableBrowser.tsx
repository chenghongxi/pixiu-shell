import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Code2, Search } from "lucide-react";
import { errorMessage } from "@/lib/api";
import {
  mysqlInspect,
  quoteMysqlIdentifier,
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
import { DatabaseListPagination } from "./DatabaseListPagination";
import { MysqlDataGrid, type MysqlRunSql } from "./MysqlDataGrid";
import { MysqlQueryTimeout } from "./MysqlQueryTimeout";
import { MysqlTableInspector } from "./MysqlTableInspector";

export function MysqlTableBrowser({
  connectionId,
  database,
  table,
  enabled,
  view = "data",
  viewRevision = 0,
  onApply,
  onDirty,
  readOnly = false,
}: {
  connectionId: string;
  database: string;
  table: string;
  enabled: boolean;
  view?: MysqlTableView;
  viewRevision?: number;
  onApply: MysqlRunSql;
  onDirty: (dirty: boolean) => void;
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
  const [timeout, setTimeout] = useState(60);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [countError, setCountError] = useState("");
  const [showSql, setShowSql] = useState(false);
  const [properties, setProperties] = useState(view !== "data");
  const [property, setProperty] = useState(view === "data" ? "columns" : view);
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  const [gridVersion, setGridVersion] = useState(0);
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
      timeoutSeconds: timeout,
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
  }, [
    connectionId,
    database,
    table,
    page,
    size,
    filter,
    timeout,
    revision,
    enabled,
  ]);
  useEffect(() => {
    if (!enabled || dirty.current) return;
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) setCountError("");
    });
    void mysqlInspect(connectionId, "count", database, table, 0, 100, {
      whereClause: filter.where,
      timeoutSeconds: timeout,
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
  }, [connectionId, database, table, filter.where, timeout, revision, enabled]);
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
      <label className="mysql-condition">
        <span>WHERE</span>
        <Input
          aria-label="WHERE 条件"
          placeholder="status = 1 AND created_at > '2026-01-01'"
          value={where}
          onChange={(event) => setWhere(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") search();
          }}
        />
      </label>
      <label className="mysql-condition mysql-condition--order">
        <span>ORDER BY</span>
        <Input
          aria-label="ORDER BY 条件"
          placeholder="created_at DESC"
          value={order}
          onChange={(event) => setOrder(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") search();
          }}
        />
      </label>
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
      <MysqlQueryTimeout
        value={timeout}
        disabled={busy}
        onChange={(value) => guard(() => setTimeout(value))}
      />
    </>
  );
  return (
    <section className="mysql-table-browser" aria-label={`表数据 ${table}`}>
      <header className="mysql-object-heading">
        <div className="mysql-object-heading__path">
          <span title={database}>{database}</span>
          <span>/</span>
          <strong title={table}>{table}</strong>
        </div>
        <span className="mysql-object-heading__count">
          {readOnly ? "视图" : "表"} · {columns.length} 个字段 ·{" "}
          {countError ? "行数未知" : `${total} 行`}
        </span>
        <button className="host-link" onClick={() => setProperties(true)}>
          属性
        </button>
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
                onRefresh={() => guard(() => setRevision((value) => value + 1))}
                onApply={(sql) => onApply(sql, { timeoutSeconds: timeout })}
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
                    setWhere(expression);
                    setFilter((value) => ({ ...value, where: expression }));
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
            <div className="mysql-data-timing">
              <span>{result?.elapsedMs ?? 0} ms</span>
              <button className="host-link" onClick={() => setShowSql(true)}>
                <Code2 />
                查看 SQL
              </button>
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
