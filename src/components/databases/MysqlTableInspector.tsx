import { useEffect, useState } from "react";
import { RefreshCw, X } from "lucide-react";
import { errorMessage } from "@/lib/api";
import {
  mysqlInspect,
  type MysqlResult,
  type MysqlTableView,
} from "@/lib/databases";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription } from "@/components/ui/alert";

export type MysqlProperty = "overview" | Exclude<MysqlTableView, "data">;

const labels: Record<string, string> = {
  engine: "引擎",
  estimatedRows: "行数（约）",
  sizeBytes: "体积",
  createdAt: "创建时间",
  comment: "注释",
  Field: "字段",
  Type: "类型",
  Null: "允许 NULL",
  Key: "键",
  Default: "默认值",
  Extra: "额外信息",
  Comment: "注释",
  Key_name: "索引名称",
  Non_unique: "非唯一",
  Seq_in_index: "字段顺序",
  Column_name: "字段",
  Index_type: "索引类型",
  Constraint_name: "外键",
  Referenced_table: "引用表",
  Referenced_database: "引用库",
  Referenced_column: "引用字段",
  Update_rule: "更新规则",
  Delete_rule: "删除规则",
  Name: "名称",
  Timing: "时机",
  Event: "事件",
  Statement: "定义",
  Method: "分区方式",
  Expression: "表达式",
  Description: "边界",
  Estimated_rows: "行数（约）",
  Subpartition: "子分区",
};

export function MysqlTableInspector({
  connectionId,
  database,
  table,
  enabled = true,
  initialTab = "overview",
  revision = 0,
  onClose,
}: {
  connectionId: string;
  database: string;
  table: string;
  enabled?: boolean;
  initialTab?: MysqlProperty;
  revision?: number;
  onClose: () => void;
}) {
  const [tab, setTab] = useState(initialTab);
  const [refresh, setRefresh] = useState(0);
  const [width, setWidth] = useState(380);
  const [loaded, setLoaded] = useState<{
    key: string;
    result?: MysqlResult;
    error?: string;
  } | null>(null);
  const key = JSON.stringify([
    connectionId,
    database,
    table,
    tab,
    refresh,
    revision,
  ]);
  const current = loaded?.key === key ? loaded : null;
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    void mysqlInspect(
      connectionId,
      tab === "overview" ? "objects" : tab,
      database,
      table,
    ).then(
      (result) => {
        if (!disposed) setLoaded({ key, result });
      },
      (error) => {
        if (!disposed) setLoaded({ key, error: errorMessage(error) });
      },
    );
    return () => {
      disposed = true;
    };
  }, [connectionId, database, table, tab, key, enabled]);
  const result = current?.result;
  const ddlIndex =
    result?.columns.findIndex((column) => /^Create /i.test(column)) ?? -1;
  const ddl = result?.rows.map((row) => row[ddlIndex] ?? "").join("\n") ?? "";
  const overview = result?.rows.find((row) => row[0] === table);
  return (
    <aside
      className="mysql-table-inspector"
      aria-label={`${table} 属性`}
      style={{ width }}
    >
      <div
        className="mysql-inspector-resizer"
        role="separator"
        aria-label="属性栏宽度"
        aria-orientation="vertical"
        aria-valuemin={280}
        aria-valuemax={720}
        aria-valuenow={width}
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            setWidth((value) =>
              Math.max(
                280,
                Math.min(720, value + (event.key === "ArrowLeft" ? 20 : -20)),
              ),
            );
          }
        }}
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const right =
            event.currentTarget.parentElement!.getBoundingClientRect().right;
          setWidth(Math.max(280, Math.min(720, right - event.clientX)));
        }}
      />
      <header className="mysql-inspector-header">
        <div>
          <strong title={table}>{table}</strong>
          <span title={database}>{database}</span>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          title="刷新属性"
          aria-label="刷新属性"
          onClick={() => setRefresh((value) => value + 1)}
        >
          <RefreshCw />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          title="关闭属性"
          aria-label="关闭属性"
          onClick={onClose}
        >
          <X />
        </Button>
      </header>
      <Tabs
        value={tab}
        onValueChange={(value) => setTab(value as MysqlProperty)}
      >
        <TabsList variant="line">
          {(
            [
              ["overview", "概览"],
              ["columns", "结构"],
              ["indexes", "索引"],
              ["foreignKeys", "外键"],
              ["tableTriggers", "触发器"],
              ["partitions", "分区"],
              ["ddl", "DDL"],
            ] as const
          ).map(([value, label]) => (
            <TabsTrigger key={value} value={value}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div
        className="mysql-inspector-body"
        role="tabpanel"
        aria-label={`${table} ${tab}`}
      >
        {current?.error ? (
          <Alert variant="destructive">
            <AlertDescription>{current.error}</AlertDescription>
          </Alert>
        ) : !result ? (
          <div className="table-empty" role="status">
            正在加载...
          </div>
        ) : tab === "ddl" ? (
          <>
            <div className="mysql-inspector-copy">
              <CopyButton label="复制 DDL" value={ddl} disabled={!ddl} />
            </div>
            <pre>{ddl || "暂无建表语句"}</pre>
          </>
        ) : tab === "overview" ? (
          <dl className="mysql-inspector-facts">
            <dt>表名</dt>
            <dd>{table}</dd>
            <dt>数据库</dt>
            <dd>{database}</dd>
            {Object.entries(labels)
              .filter(
                ([name]) =>
                  result.columns.includes(name) && !/^[A-Z]/.test(name),
              )
              .map(([name, label]) => {
                const value = overview?.[result.columns.indexOf(name)];
                return (
                  <div className="contents" key={name}>
                    <dt>{label}</dt>
                    <dd>
                      {value === null || value === undefined || value === ""
                        ? "—"
                        : name === "sizeBytes"
                          ? `${(Number(value) / 1048576).toFixed(2)} MB`
                          : value}
                    </dd>
                  </div>
                );
              })}
          </dl>
        ) : (
          <table
            className="data-table mysql-table mysql-inspector-table"
            aria-label="MySQL 结果"
          >
            <thead>
              <tr>
                {result.columns.map((name) => (
                  <th key={name} scope="col">
                    {labels[name] ?? name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {!result.rows.length && (
                <tr>
                  <td colSpan={result.columns.length} className="table-empty">
                    暂无数据
                  </td>
                </tr>
              )}
              {result.rows.map((row, index) => (
                <tr key={index}>
                  {row.map((value, column) => (
                    <td key={column}>
                      {value === null ? (
                        <span className="mysql-null">NULL</span>
                      ) : (
                        value || "—"
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {result?.truncated && (
          <p role="status">属性结果已截断，仅显示已返回的内容。</p>
        )}
      </div>
    </aside>
  );
}
