import { useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import { SearchInput } from "@/components/ui/input";
import type { MysqlResult } from "@/lib/databases";

function columnIndex(result: MysqlResult, name: string) {
  return result.columns.findIndex((column) => column.toLowerCase() === name.toLowerCase());
}

function cell(row: (string | null)[], index: number) {
  return index >= 0 ? row[index] : null;
}

function display(value: string | null | undefined) {
  return value ? value : "-";
}

function MysqlMetaTableViewer({
  searchLabel,
  columns,
  rows,
}: {
  searchLabel: string;
  columns: { key: string; label: string; className?: string }[];
  rows: Record<string, string>[];
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? rows.filter((row) =>
        columns.some((column) => (row[column.key] ?? "").toLowerCase().includes(needle)),
      )
    : rows;
  return (
    <div className="mysql-meta-viewer">
      <div className="mysql-ddl-toolbar">
        <label className="mysql-ddl-search">
          <Search />
          <SearchInput
            value={query}
            placeholder="搜索..."
            aria-label={searchLabel}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="mysql-ddl-clear"
              aria-label="清除搜索"
              onClick={() => setQuery("")}
            >
              <X />
            </button>
          ) : null}
        </label>
      </div>
      {!visible.length ? (
        <div className="mysql-meta-empty">暂无数据</div>
      ) : (
        <div className="mysql-meta-scroller">
          <table className="data-table mysql-table mysql-inspector-table mysql-meta-table">
            <thead>
              <tr>
                <th scope="col" className="mysql-columns-index">
                  #
                </th>
                {columns.map((column) => (
                  <th key={column.key} scope="col" className={column.className}>
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => (
                <tr key={row.key || row.index}>
                  <td className="mysql-columns-index">{row.index}</td>
                  {columns.map((column) => (
                    <td key={column.key} title={row[column.key]}>
                      {display(row[column.key])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function MysqlForeignKeysViewer({
  result,
  database,
}: {
  result: MysqlResult;
  database: string;
}) {
  const rows = useMemo(() => {
    const nameIndex = columnIndex(result, "Constraint_name");
    const columnName = columnIndex(result, "Column_name");
    const refDb = columnIndex(result, "Referenced_database");
    const refTable = columnIndex(result, "Referenced_table");
    const refColumn = columnIndex(result, "Referenced_column");
    const updateRule = columnIndex(result, "Update_rule");
    const deleteRule = columnIndex(result, "Delete_rule");
    const grouped = new Map<
      string,
      {
        name: string;
        columns: string[];
        refDb: string;
        refTable: string;
        refColumns: string[];
        onUpdate: string;
        onDelete: string;
      }
    >();
    result.rows.forEach((row) => {
      const name = cell(row, nameIndex) ?? "";
      if (!name) return;
      const current = grouped.get(name) ?? {
        name,
        columns: [],
        refDb: cell(row, refDb) ?? "",
        refTable: cell(row, refTable) ?? "",
        refColumns: [],
        onUpdate: cell(row, updateRule) ?? "",
        onDelete: cell(row, deleteRule) ?? "",
      };
      const local = cell(row, columnName);
      const referenced = cell(row, refColumn);
      if (local) current.columns.push(local);
      if (referenced) current.refColumns.push(referenced);
      grouped.set(name, current);
    });
    return [...grouped.values()].map((item, index) => {
      const table =
        item.refDb && item.refDb !== database
          ? `${item.refDb}.${item.refTable}`
          : item.refTable;
      const reference = item.refColumns.length
        ? `${table}(${item.refColumns.join(", ")})`
        : table;
      return {
        key: item.name,
        index: String(index + 1),
        name: item.name,
        columns: item.columns.join(", "),
        reference,
        onUpdate: item.onUpdate,
        onDelete: item.onDelete,
      };
    });
  }, [result, database]);
  return (
    <MysqlMetaTableViewer
      searchLabel="搜索外键"
      rows={rows}
      columns={[
        { key: "name", label: "外键名" },
        { key: "columns", label: "本表列" },
        { key: "reference", label: "引用" },
        { key: "onUpdate", label: "更新" },
        { key: "onDelete", label: "删除" },
      ]}
    />
  );
}

export function MysqlTriggersViewer({ result }: { result: MysqlResult }) {
  const name = columnIndex(result, "Name");
  const timing = columnIndex(result, "Timing");
  const event = columnIndex(result, "Event");
  const statement = columnIndex(result, "Statement");
  const rows = useMemo(
    () =>
      result.rows.map((row, index) => ({
        key: cell(row, name) ?? String(index),
        index: String(index + 1),
        name: cell(row, name) ?? "",
        timing: cell(row, timing) ?? "",
        event: cell(row, event) ?? "",
        statement: cell(row, statement) ?? "",
      })),
    [result.rows, name, timing, event, statement],
  );
  return (
    <MysqlMetaTableViewer
      searchLabel="搜索触发器"
      rows={rows}
      columns={[
        { key: "name", label: "名称" },
        { key: "timing", label: "时机" },
        { key: "event", label: "事件" },
        { key: "statement", label: "定义" },
      ]}
    />
  );
}

export function MysqlPartitionsViewer({ result }: { result: MysqlResult }) {
  const name = columnIndex(result, "Name");
  const subpartition = columnIndex(result, "Subpartition");
  const method = columnIndex(result, "Method");
  const expression = columnIndex(result, "Expression");
  const description = columnIndex(result, "Description");
  const rowsCount = columnIndex(result, "Estimated_rows");
  const rows = useMemo(
    () =>
      result.rows.map((row, index) => ({
        key: `${cell(row, name) ?? ""}:${cell(row, subpartition) ?? ""}:${index}`,
        index: String(index + 1),
        name: cell(row, name) ?? "",
        subpartition: cell(row, subpartition) ?? "",
        method: cell(row, method) ?? "",
        expression: cell(row, expression) ?? "",
        description: cell(row, description) ?? "",
        rows: cell(row, rowsCount) ?? "",
      })),
    [result.rows, name, subpartition, method, expression, description, rowsCount],
  );
  return (
    <MysqlMetaTableViewer
      searchLabel="搜索分区"
      rows={rows}
      columns={[
        { key: "name", label: "名称" },
        { key: "subpartition", label: "子分区" },
        { key: "method", label: "分区方式" },
        { key: "expression", label: "表达式" },
        { key: "description", label: "边界" },
        { key: "rows", label: "行数" },
      ]}
    />
  );
}
