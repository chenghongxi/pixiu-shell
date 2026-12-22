import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, KeyRound, Search, X } from "lucide-react";
import { SearchInput } from "@/components/ui/input";
import type { MysqlResult } from "@/lib/databases";

type ColumnKey = "name" | "type" | "nullable" | "defaultValue";

const COLUMNS: { key: ColumnKey; label: string }[] = [
  { key: "name", label: "列名" },
  { key: "type", label: "类型" },
  { key: "nullable", label: "可空" },
  { key: "defaultValue", label: "默认值" },
];

function columnIndex(result: MysqlResult, name: string) {
  return result.columns.findIndex((column) => column.toLowerCase() === name.toLowerCase());
}

function cell(row: (string | null)[], index: number) {
  return index >= 0 ? row[index] : null;
}

function compareValue(value: string | null, other: string | null) {
  if (value === other) return 0;
  if (value === null || value === "") return 1;
  if (other === null || other === "") return -1;
  return value.localeCompare(other, undefined, { numeric: true, sensitivity: "base" });
}

export function MysqlColumnsViewer({ result }: { result: MysqlResult }) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: ColumnKey; direction: "asc" | "desc" } | null>(
    null,
  );
  const field = columnIndex(result, "Field");
  const type = columnIndex(result, "Type");
  const nullable = columnIndex(result, "Null");
  const key = columnIndex(result, "Key");
  const defaultValue = columnIndex(result, "Default");
  const rows = useMemo(
    () =>
      result.rows.map((row, index) => ({
        index: index + 1,
        name: cell(row, field) ?? "",
        type: cell(row, type) ?? "",
        nullable: cell(row, nullable) ?? "",
        defaultValue: cell(row, defaultValue),
        key: cell(row, key) ?? "",
      })),
    [result.rows, field, type, nullable, defaultValue, key],
  );
  const needle = query.trim().toLowerCase();
  const visible = useMemo(() => {
    const filtered = needle
      ? rows.filter((row) =>
          [row.name, row.type, row.nullable, row.defaultValue ?? ""].some((value) =>
            value.toLowerCase().includes(needle),
          ),
        )
      : rows;
    if (!sort) return filtered;
    const next = [...filtered];
    next.sort((left, right) => {
      const result = compareValue(left[sort.key], right[sort.key]);
      return sort.direction === "asc" ? result : -result;
    });
    return next;
  }, [rows, needle, sort]);
  function toggle(column: ColumnKey) {
    setSort((current) =>
      current?.key !== column
        ? { key: column, direction: "asc" }
        : current.direction === "asc"
          ? { key: column, direction: "desc" }
          : null,
    );
  }
  return (
    <div className="mysql-columns-viewer">
      <div className="mysql-ddl-toolbar">
        <label className="mysql-ddl-search">
          <Search />
          <SearchInput
            value={query}
            placeholder="搜索..."
            aria-label="搜索字段"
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
      <div className="mysql-columns-scroller">
        <table className="data-table mysql-table mysql-inspector-table mysql-columns-table">
          <thead>
            <tr>
              <th scope="col" className="mysql-columns-index">
                #
              </th>
              {COLUMNS.map((column) => {
                const active = sort?.key === column.key;
                return (
                  <th key={column.key} scope="col">
                    <button
                      type="button"
                      className="mysql-columns-sort"
                      onClick={() => toggle(column.key)}
                    >
                      <span>{column.label}</span>
                      {active ? (
                        sort.direction === "asc" ? (
                          <ArrowUp />
                        ) : (
                          <ArrowDown />
                        )
                      ) : (
                        <ArrowUp className="mysql-columns-sort-idle" />
                      )}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {!visible.length ? (
              <tr>
                <td colSpan={5} className="table-empty">
                  暂无数据
                </td>
              </tr>
            ) : (
              visible.map((row) => (
                <tr key={row.index}>
                  <td className="mysql-columns-index">{row.index}</td>
                  <td>
                    <span className="mysql-columns-name">
                      {row.key === "PRI" ? (
                        <KeyRound aria-label="主键" />
                      ) : null}
                      {row.name || "-"}
                    </span>
                  </td>
                  <td>{row.type || "-"}</td>
                  <td>{row.nullable || "-"}</td>
                  <td>
                    {row.defaultValue === null || row.defaultValue === ""
                      ? "-"
                      : row.defaultValue}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
