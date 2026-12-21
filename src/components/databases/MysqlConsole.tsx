import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { ContextMenu } from "radix-ui";
import { formatDialect, mysql } from "sql-formatter";
import { toast } from "sonner";
import { errorMessage } from "@/lib/api";
import {
  mysqlInspect,
  quoteMysqlIdentifier,
  type MysqlResult,
} from "@/lib/databases";
import {
  downloadMysqlFile,
  mysqlColumns,
  mysqlResultTarget,
  type MysqlEditTarget,
} from "@/lib/mysql-data";
import { mysqlExplainSql } from "@/lib/mysql-statements";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { ResizeHandle } from "@/components/ResizeHandle";
import { SqlEditor } from "./SqlEditor";
import { MysqlDataGrid, type MysqlRunSql } from "./MysqlDataGrid";
import { MysqlQueryTimeout } from "./MysqlQueryTimeout";
import { MysqlFilterSelect } from "./MysqlFilterSelect";

export function MysqlConsole({
  connectionId,
  database,
  databases,
  tables,
  sql,
  enabled,
  visible,
  busy,
  onChange,
  onDatabase,
  onRun,
  onDirty,
  onHistory,
}: {
  connectionId: string;
  database: string;
  databases: string[];
  tables: string[];
  sql: string;
  enabled: boolean;
  visible: boolean;
  busy: boolean;
  onChange: (sql: string) => void;
  onDatabase: (database: string) => void;
  onRun: MysqlRunSql;
  onDirty: (dirty: boolean) => void;
  onHistory: () => void;
}) {
  const [table, setTable] = useState("");
  const [limit, setLimit] = useState(500);
  const [timeout, setTimeout] = useState(60);
  const [results, setResults] = useState<MysqlResult[]>([]);
  const [resultIndex, setResultIndex] = useState(0);
  const [visitedResults, setVisitedResults] = useState(() => new Set([0]));
  const [targets, setTargets] = useState<Record<number, MysqlEditTarget>>({});
  const currentTargets = useEffectEvent(() => targets);
  const [error, setError] = useState("");
  const [executed, setExecuted] = useState("");
  const [split, setSplit] = useState(0.3);
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  const [version, setVersion] = useState(0);
  const dirty = useRef(new Map<number, boolean>());
  const generated = useRef("");
  const selection = useRef("");
  const panel = useRef<HTMLDivElement>(null);
  const active = useRef(enabled);
  const execution = useRef(0);
  const [fields, setFields] = useState<Record<string, string[]>>({});
  useEffect(() => {
    active.current = enabled;
    return () => {
      active.current = false;
    };
  }, [enabled]);
  useEffect(() => {
    if (!visible || !database || !table) return;
    let cancelled = false;
    void mysqlInspect(connectionId, "columns", database, table)
      .then((data) => {
        if (!cancelled)
          setFields({
            [table]: mysqlColumns(data).map((column) => column.name),
          });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [connectionId, database, table, visible]);
  const handleDirty = useCallback(
    (index: number, value: boolean) => {
      dirty.current.set(index, value);
      onDirty(Array.from(dirty.current.values()).some(Boolean));
    },
    [onDirty],
  );
  function guard(action: () => void) {
    if (busy || !enabled) return;
    if (Array.from(dirty.current.values()).some(Boolean))
      setDiscard(() => action);
    else action();
  }
  function sample(nextTable: string, nextLimit: number) {
    const next = nextTable
      ? `SELECT * FROM ${quoteMysqlIdentifier(database)}.${quoteMysqlIdentifier(nextTable)} LIMIT ${nextLimit};`
      : "";
    if (!sql.trim() || sql === generated.current) {
      onChange(next);
      generated.current = next;
    }
  }
  async function execute(text = selection.current || sql) {
    if (!text.trim() || !enabled || busy) return;
    const id = ++execution.current;
    try {
      setError("");
      const output = await onRun(text, {
        timeoutSeconds: timeout,
        maxRows: limit,
      });
      if (!output || !active.current || id !== execution.current) return;
      setResults(output);
      setResultIndex(0);
      setVisitedResults(new Set([0]));
      setExecuted(text);
      setTargets({});
      setVersion((value) => value + 1);
      dirty.current.clear();
      onDirty(false);
    } catch (value) {
      if (active.current && id === execution.current)
        setError(errorMessage(value));
    }
  }
  useEffect(() => {
    if (!visible || !results.length) return;
    let disposed = false;
    const known = currentTargets();
    void Promise.all(
      [...visitedResults].map(async (index) => {
        if (known[index]) return [index, known[index]] as const;
        const result = results[index];
        const origin = result && mysqlResultTarget(result);
        if (!origin) return null;
        try {
          const structure = await mysqlInspect(
            connectionId,
            "columns",
            origin.database,
            origin.table,
          );
          if (structure.truncated) return null;
          return [
            index,
            { ...origin, columns: mysqlColumns(structure) },
          ] as const;
        } catch {
          return null;
        }
      }),
    ).then((metadata) => {
      if (!disposed)
        setTargets(
          Object.fromEntries(metadata.filter((entry) => entry !== null)),
        );
    });
    return () => {
      disposed = true;
    };
  }, [connectionId, results, visitedResults, visible]);
  const tabs = (
    <Tabs
      className="mysql-result-tabs"
      value={String(resultIndex)}
      onValueChange={(value) => {
        const index = Number(value);
        setResultIndex(index);
        setVisitedResults((current) => new Set([...current, index]));
      }}
    >
      <TabsList variant="line">
        {results.map((_, index) => (
          <TabsTrigger key={index} value={String(index)}>
            结果 {index + 1}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
  return (
    <section className="mysql-console" aria-label="SQL 控制台">
      <div className="mysql-console-toolbar">
        <MysqlFilterSelect
          value={database}
          options={[
            ...new Set([...databases, ...(database ? [database] : [])]),
          ]}
          label="当前数据库"
          placeholder="执行库（可选，实例级）"
          empty="无匹配数据库"
          className="mysql-console-db"
          disabled={busy || !enabled}
          onChange={(value) =>
            guard(() => {
              onDatabase(value);
              setTable("");
            })
          }
        />
        <MysqlFilterSelect
          value={table}
          options={tables}
          label="选择表"
          placeholder="请选择表"
          empty="无匹配表"
          className="mysql-console-table"
          disabled={busy || !database || !enabled}
          onChange={(value) => {
            setTable(value);
            sample(value, limit);
          }}
        />
        <Select
          value={String(limit)}
          disabled={busy}
          onValueChange={(value) => {
            setLimit(Number(value));
            sample(table, Number(value));
          }}
        >
          <SelectTrigger
            className="mysql-console-limit"
            aria-label="结果行数限制"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            {[100, 500, 1000, 5000, 10000].map((value) => (
              <SelectItem key={value} value={String(value)}>
                最多 {value} 行
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="mysql-console-actions">
          <MysqlQueryTimeout
            value={timeout}
            onChange={setTimeout}
            disabled={busy}
          />
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !sql.trim()}
            onClick={() => {
              try {
                onChange(
                  formatDialect(sql, {
                    dialect: mysql,
                    keywordCase: "upper",
                    tabWidth: 2,
                  }),
                );
              } catch (value) {
                toast.error(errorMessage(value));
              }
            }}
          >
            格式化
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !sql.trim() || !enabled}
            title="EXPLAIN：查看优化器的执行计划"
            onClick={() => {
              try {
                const plan = mysqlExplainSql(selection.current || sql);
                guard(() => void execute(plan));
              } catch (value) {
                toast.error(errorMessage(value));
              }
            }}
          >
            执行计划
          </Button>
          <Button
            size="sm"
            disabled={busy || !sql.trim() || !enabled}
            onClick={() => guard(() => void execute())}
          >
            {busy ? "执行中" : "执行"}
          </Button>
        </div>
      </div>
      <div className="mysql-console-panels" ref={panel}>
        <ContextMenu.Root>
          <ContextMenu.Trigger asChild>
            <div
              className={`mysql-console-editor${results.length ? "" : " mysql-console-editor--full"}`}
              style={results.length ? { height: `${split * 100}%` } : undefined}
            >
              <SqlEditor
                value={sql}
                database={database}
                tables={tables}
                fields={fields}
                disabled={busy || !enabled}
                onChange={onChange}
                onSelection={(text) => {
                  selection.current = text;
                }}
                onExecute={(text) => guard(() => void execute(text || sql))}
              />
            </div>
          </ContextMenu.Trigger>
          <ContextMenu.Portal>
            <ContextMenu.Content className="dropdown-menu-content">
              <ContextMenu.Item
                className="dropdown-menu-item"
                onSelect={() =>
                  void navigator.clipboard
                    .writeText(sql)
                    .catch((error) => toast.error(errorMessage(error)))
                }
              >
                复制 SQL
              </ContextMenu.Item>
              <ContextMenu.Item
                className="dropdown-menu-item"
                onSelect={() => downloadMysqlFile("query.sql", sql)}
              >
                下载 SQL
              </ContextMenu.Item>
              <ContextMenu.Item
                className="dropdown-menu-item"
                onSelect={onHistory}
              >
                查询历史
              </ContextMenu.Item>
            </ContextMenu.Content>
          </ContextMenu.Portal>
        </ContextMenu.Root>
        {!!results.length && (
          <ResizeHandle
            axis="column"
            label="调整 SQL 编辑区高度"
            value={split}
            min={0.12}
            max={0.7}
            onChange={setSplit}
            style={{
              position: "relative",
              width: "100%",
              height: 6,
              flexShrink: 0,
            }}
            coordinate={(_, y) => {
              const rect = panel.current!.getBoundingClientRect();
              return (y - rect.top) / rect.height;
            }}
          />
        )}
        {error && (
          <Alert variant="destructive" className="shrink-0">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {results.map((result, index) =>
          visitedResults.has(index) ? (
            <div
              key={`${version}-${index}`}
              hidden={index !== resultIndex}
              className="mysql-console-result"
            >
              <MysqlDataGrid
                result={result}
                target={targets[index]}
                filename={`result-${index + 1}`}
                layoutKey={`mysql-query-layout:${connectionId}`}
                connectionId={connectionId}
                consoleMode
                disabled={busy || !enabled}
                showStatus={false}
                leading={tabs}
                onRefresh={() => guard(() => void execute(executed))}
                onApply={(text) =>
                  onRun(text, { timeoutSeconds: timeout, maxRows: limit })
                }
                onDirty={(value) => handleDirty(index, value)}
              />
            </div>
          ) : null,
        )}
      </div>
      <Dialog
        open={!!discard && visible}
        onOpenChange={(open) => {
          if (!open) setDiscard(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>放弃结果集中的变更？</DialogTitle>
            <DialogDescription>当前结果仍有未提交的行数据。</DialogDescription>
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
                dirty.current.clear();
                onDirty(false);
                setVersion((value) => value + 1);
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
