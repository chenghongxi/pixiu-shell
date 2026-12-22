import { useEffect, useRef, useState } from "react";
import { Pencil, RefreshCw, X } from "lucide-react";
import { errorMessage } from "@/lib/api";
import {
  mysqlInspect,
  type MysqlResult,
  type MysqlTableView,
} from "@/lib/databases";
import { Button } from "@/components/ui/button";
import { MysqlColumnsViewer } from "./MysqlColumnsViewer";
import { MysqlDdlViewer } from "./MysqlDdlViewer";
import { MysqlIndexesViewer } from "./MysqlIndexesViewer";
import {
  MysqlForeignKeysViewer,
  MysqlPartitionsViewer,
  MysqlTriggersViewer,
} from "./MysqlMetaTableViewer";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription } from "@/components/ui/alert";

export type MysqlProperty = "overview" | Exclude<MysqlTableView, "data">;

function formatMysqlBytes(value: string | null | undefined) {
  const amount = Number(value);
  if (value === null || value === undefined || value === "" || !Number.isFinite(amount))
    return "—";
  if (Math.abs(amount) < 1024) return `${Math.round(amount)} B`;
  if (Math.abs(amount) < 1048576) return `${(amount / 1024).toFixed(2)} KB`;
  if (Math.abs(amount) < 1073741824) return `${(amount / 1048576).toFixed(2)} MB`;
  return `${(amount / 1073741824).toFixed(2)} GB`;
}

const overviewFields = [
  ["name", "表"],
  ["database", "数据库"],
  ["estimatedRows", "估算行数"],
  ["sizeBytes", "总大小"],
  ["dataBytes", "数据长度"],
  ["engine", "引擎"],
  ["createdAt", "创建日期"],
  ["collation", "排序规则"],
  ["rowFormat", "行格式"],
  ["avgRowBytes", "平均长度"],
  ["maxDataBytes", "最大数据长度"],
  ["indexBytes", "索引长度"],
  ["autoIncrement", "自动递增"],
  ["dataFreeBytes", "数据可用空间"],
  ["comment", "注释"],
] as const;

const byteFields = new Set<string>([
  "sizeBytes",
  "dataBytes",
  "avgRowBytes",
  "maxDataBytes",
  "indexBytes",
  "dataFreeBytes",
]);

const labels: Record<string, string> = {
  engine: "引擎",
  estimatedRows: "估算行数",
  sizeBytes: "总大小",
  createdAt: "创建日期",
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
  onEdit,
}: {
  connectionId: string;
  database: string;
  table: string;
  enabled?: boolean;
  initialTab?: MysqlProperty;
  revision?: number;
  onClose: () => void;
  onEdit?: () => void;
}) {
  const [tab, setTab] = useState(initialTab);
  const [refresh, setRefresh] = useState(0);
  const [width, setWidth] = useState(380);
  const scope = JSON.stringify([connectionId, database, table, refresh, revision]);
  const [cache, setCache] = useState<{
    scope: string;
    tabs: Partial<Record<MysqlProperty, { result?: MysqlResult; error?: string }>>;
  }>({ scope: "", tabs: {} });
  const pages = cache.scope === scope ? cache.tabs : {};
  const current = pages[tab];
  const tabRef = useRef(tab);
  tabRef.current = tab;
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    setCache({ scope, tabs: {} });
    const tabs: MysqlProperty[] = [
      "overview",
      "ddl",
      "columns",
      "indexes",
      "foreignKeys",
      "tableTriggers",
      "partitions",
    ];
    const active = tabRef.current;
    for (const item of [active, ...tabs.filter((tab) => tab !== active)]) {
      void mysqlInspect(
        connectionId,
        item === "overview" ? "tableStatus" : item,
        database,
        table,
      ).then(
        (result) => {
          if (disposed) return;
          setCache((current) =>
            current.scope !== scope
              ? current
              : { scope, tabs: { ...current.tabs, [item]: { result } } },
          );
        },
        (error) => {
          if (disposed) return;
          setCache((current) =>
            current.scope !== scope
              ? current
              : {
                  scope,
                  tabs: { ...current.tabs, [item]: { error: errorMessage(error) } },
                },
          );
        },
      );
    }
    return () => {
      disposed = true;
    };
  }, [scope, enabled, connectionId, database, table]);
  const result = current?.result;
  const ddlIndex =
    result?.columns.findIndex((column) => /^Create /i.test(column)) ?? -1;
  const ddl = result?.rows.map((row) => row[ddlIndex] ?? "").join("\n") ?? "";
  const overview = result?.rows[0];
  return (
    <aside
      className="mysql-table-inspector"
      aria-label={`${table} 表属性`}
      style={{ width }}
    >
      <div
        className="mysql-inspector-resizer"
        role="separator"
        aria-label="表属性栏宽度"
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
          event.currentTarget.dataset.dragging = "true";
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const right =
            event.currentTarget.parentElement!.getBoundingClientRect().right;
          setWidth(Math.max(280, Math.min(720, right - event.clientX)));
        }}
        onPointerUp={(event) => {
          event.currentTarget.dataset.dragging = "false";
        }}
        onPointerCancel={(event) => {
          event.currentTarget.dataset.dragging = "false";
        }}
      />
      <header className="mysql-inspector-header">
        <div>
          <strong title={table}>{table}</strong>
        </div>
        {onEdit ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="mysql-inspector-tool"
            title="编辑表结构"
            aria-label="编辑表结构"
            onClick={onEdit}
          >
            <Pencil />
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="icon-sm"
          className="mysql-inspector-tool"
          title="刷新表属性"
          aria-label="刷新表属性"
          onClick={() => setRefresh((value) => value + 1)}
        >
          <RefreshCw />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className="mysql-inspector-tool"
          title="关闭表属性"
          aria-label="关闭表属性"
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
              ["ddl", "DDL"],
              ["columns", "字段"],
              ["indexes", "索引"],
              ["foreignKeys", "外键"],
              ["tableTriggers", "触发器"],
              ["partitions", "分区"],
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
            {Object.keys(pages).length ? "" : "正在加载..."}
          </div>
        ) : tab === "ddl" ? (
          <MysqlDdlViewer value={ddl} />
        ) : tab === "columns" ? (
          <MysqlColumnsViewer result={result} />
        ) : tab === "indexes" ? (
          <MysqlIndexesViewer result={result} />
        ) : tab === "foreignKeys" ? (
          <MysqlForeignKeysViewer result={result} database={database} />
        ) : tab === "tableTriggers" ? (
          <MysqlTriggersViewer result={result} />
        ) : tab === "partitions" ? (
          <MysqlPartitionsViewer result={result} />
        ) : tab === "overview" ? (
          <dl className="mysql-inspector-facts">
            {overviewFields.map(([name, label]) => {
              const index = result.columns.indexOf(name);
              const value =
                index >= 0
                  ? overview?.[index]
                  : name === "name"
                    ? table
                    : name === "database"
                      ? database
                      : null;
              const empty = value === null || value === undefined || value === "";
              return (
                <div className="contents" key={name}>
                  <dt>{label}</dt>
                  <dd>
                    {empty
                      ? "—"
                      : byteFields.has(name)
                        ? formatMysqlBytes(value)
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
