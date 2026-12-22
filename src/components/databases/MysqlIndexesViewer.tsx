import { useMemo, useState } from "react";
import { KeyRound, Search, X } from "lucide-react";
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

function groupIndexes(result: MysqlResult) {
  const nameIndex = columnIndex(result, "Key_name");
  const seqIndex = columnIndex(result, "Seq_in_index");
  const columnIndexName = columnIndex(result, "Column_name");
  const typeIndex = columnIndex(result, "Index_type");
  const uniqueIndex = columnIndex(result, "Non_unique");
  const expressionIndex = columnIndex(result, "Expression");
  const subPartIndex = columnIndex(result, "Sub_part");
  const grouped = new Map<
    string,
    {
      name: string;
      type: string;
      unique: boolean;
      columns: { seq: number; name: string }[];
    }
  >();
  result.rows.forEach((row) => {
    const name = cell(row, nameIndex) ?? "";
    if (!name) return;
    const current = grouped.get(name) ?? {
      name,
      type: cell(row, typeIndex) ?? "BTREE",
      unique: cell(row, uniqueIndex) === "0",
      columns: [],
    };
    const column = cell(row, columnIndexName) || cell(row, expressionIndex) || "";
    const subPart = cell(row, subPartIndex);
    if (column) {
      current.columns.push({
        seq: Number(cell(row, seqIndex) ?? current.columns.length + 1),
        name: subPart ? `${column}(${subPart})` : column,
      });
    }
    grouped.set(name, current);
  });
  return [...grouped.values()].map((item, index) => ({
    index: index + 1,
    name: item.name,
    type: item.type || "BTREE",
    unique: item.unique,
    primary: item.name === "PRIMARY",
    columns: item.columns
      .sort((left, right) => left.seq - right.seq)
      .map((column) => column.name)
      .join(", "),
  }));
}

export function MysqlIndexesViewer({ result }: { result: MysqlResult }) {
  const [query, setQuery] = useState("");
  const indexes = useMemo(() => groupIndexes(result), [result]);
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? indexes.filter((item) =>
        [item.name, item.type, item.columns, item.unique ? "YES" : "NO"].some((value) =>
          value.toLowerCase().includes(needle),
        ),
      )
    : indexes;
  return (
    <div className="mysql-indexes-viewer">
      <div className="mysql-ddl-toolbar">
        <label className="mysql-ddl-search">
          <Search />
          <SearchInput
            value={query}
            placeholder="搜索..."
            aria-label="搜索索引"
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
      <div className="mysql-indexes-scroller">
        <table className="data-table mysql-table mysql-inspector-table mysql-indexes-table">
          <thead>
            <tr>
              <th scope="col" className="mysql-columns-index">
                #
              </th>
              <th scope="col">索引名</th>
              <th scope="col" className="mysql-indexes-unique">
                唯一
              </th>
              <th scope="col">列</th>
              <th scope="col" className="mysql-indexes-type">
                类型
              </th>
            </tr>
          </thead>
          <tbody>
            {!visible.length ? (
              <tr>
                <td colSpan={5} className="table-empty">
                  暂无索引
                </td>
              </tr>
            ) : (
              visible.map((item) => (
                <tr key={item.name}>
                  <td className="mysql-columns-index">{item.index}</td>
                  <td title={item.name}>
                    <span className="mysql-columns-name">
                      {item.primary ? <KeyRound aria-label="主键" /> : null}
                      <span>{display(item.name)}</span>
                    </span>
                  </td>
                  <td>{item.unique ? "YES" : "NO"}</td>
                  <td title={item.columns}>{display(item.columns)}</td>
                  <td>{display(item.type)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
