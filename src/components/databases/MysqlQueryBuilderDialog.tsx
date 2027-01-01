import { useMemo, useState } from "react";
import { Check, X } from "lucide-react";
import { errorMessage } from "@/lib/api";
import { useDatabaseDialect } from "@/lib/databases";
import {
  mysqlColumnFilterSql,
  mysqlFilterLabels,
  mysqlGridPredicate,
  type MysqlGridFilter,
} from "@/lib/mysql-grid";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { MysqlQueryValueSelect } from "./MysqlQueryValueSelect";

type WhereRow = MysqlGridFilter & { id: string; search: string };
type OrderRow = { id: string; column: string; direction: "ASC" | "DESC" };

export function MysqlQueryBuilderDialog({
  kind,
  columns,
  hasExisting,
  loadValues,
  pageValues,
  onApply,
  onClear,
  onClose,
}: {
  kind: "where" | "order";
  columns: string[];
  hasExisting: boolean;
  loadValues?: (column: string) => Promise<string[]>;
  pageValues?: (column: string) => string[];
  onApply: (expression: string) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const first = columns[0] ?? "";
  const [whereRows, setWhereRows] = useState<WhereRow[]>(() => [
    {
      id: crypto.randomUUID(),
      column: first,
      op: "like",
      value: "",
      search: "",
    },
  ]);
  const [orderRows, setOrderRows] = useState<OrderRow[]>(() => [
    { id: crypto.randomUUID(), column: first, direction: "ASC" },
  ]);
  const [error, setError] = useState("");
  const columnOptions = useMemo(
    () => [...new Set(columns.filter(Boolean))],
    [columns],
  );
  const { engine, quote } = useDatabaseDialect();
  function apply() {
    if (!columnOptions.length) {
      setError("暂无可用字段");
      return;
    }
    if (kind === "order") {
      for (const row of orderRows) {
        if (!row.column) {
          setError("请选择排序字段");
          return;
        }
      }
      onApply(
        orderRows
          .map((row) => `${quote(row.column)} ${row.direction}`)
          .join(", "),
      );
      onClose();
      return;
    }
    const filters: MysqlGridFilter[] = [];
    for (const row of whereRows) {
      if (!row.column) {
        setError("请选择筛选字段");
        return;
      }
      if (row.op === "in" && !row.values?.length) {
        setError("请至少勾选一个值");
        return;
      }
      if (
        !["in", "isNull", "isNotNull"].includes(row.op) &&
        !row.value.trim()
      ) {
        setError("请输入筛选值");
        return;
      }
      const filter = {
        column: row.column,
        op: row.op,
        value: ["in", "isNull", "isNotNull"].includes(row.op) ? "" : row.value,
        ...(row.op === "in" ? { values: row.values } : {}),
      };
      try {
        mysqlGridPredicate(filter);
      } catch (cause) {
        setError(errorMessage(cause));
        return;
      }
      filters.push(filter);
    }
    onApply(mysqlColumnFilterSql(filters, engine));
    onClose();
  }
  function addRow() {
    if (kind === "order") {
      setOrderRows((items) => [
        ...items,
        { id: crypto.randomUUID(), column: first, direction: "ASC" },
      ]);
      return;
    }
    setWhereRows((items) => [
      ...items,
      {
        id: crypto.randomUUID(),
        column: first,
        op: "like",
        value: "",
        search: "",
      },
    ]);
  }
  function removeWhere(id: string) {
    setWhereRows((items) => {
      const next = items.filter((item) => item.id !== id);
      if (next.length) return next;
      if (hasExisting) {
        onClear();
        onClose();
      }
      return [
        {
          id: crypto.randomUUID(),
          column: first,
          op: "like",
          value: "",
          search: "",
        },
      ];
    });
    setError("");
  }
  function removeOrder(id: string) {
    setOrderRows((items) => {
      const next = items.filter((item) => item.id !== id);
      if (next.length) return next;
      if (hasExisting) {
        onClear();
        onClose();
      }
      return [{ id: crypto.randomUUID(), column: first, direction: "ASC" }];
    });
    setError("");
  }
  const actions = (
    remove: () => void,
    applyLabel: string,
    removeLabel: string,
  ) => (
    <div className="mysql-query-builder__actions">
      <Button
        variant="ghost"
        size="icon-sm"
        className="mysql-query-builder__remove"
        aria-label={removeLabel}
        title={removeLabel}
        onClick={remove}
      >
        <X />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="mysql-query-builder__check"
        aria-label={applyLabel}
        title={applyLabel}
        onClick={apply}
      >
        <Check />
      </Button>
    </div>
  );
  return (
    <div className="mysql-query-builder">
      {kind === "order"
        ? orderRows.map((row, index) => (
            <div key={row.id} className="mysql-query-builder__item">
              <div className="mysql-query-builder__row">
                <MysqlQueryValueSelect
                  className="mysql-query-builder__column"
                  value={row.column}
                  options={columnOptions}
                  placeholder="选择字段"
                  searchPlaceholder="搜索列..."
                  label={`排序字段 ${index + 1}`}
                  onChange={(column) =>
                    setOrderRows((items) =>
                      items.map((item) =>
                        item.id === row.id ? { ...item, column } : item,
                      ),
                    )
                  }
                />
                <Select
                  value={row.direction}
                  onValueChange={(direction) =>
                    setOrderRows((items) =>
                      items.map((item) =>
                        item.id === row.id
                          ? {
                              ...item,
                              direction: direction as "ASC" | "DESC",
                            }
                          : item,
                      ),
                    )
                  }
                >
                  <SelectTrigger
                    size="sm"
                    className="mysql-query-builder__op"
                    aria-label={`排序方向 ${index + 1}`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    className="mysql-query-builder__op-menu z-[70]"
                  >
                    <SelectItem value="ASC">升序</SelectItem>
                    <SelectItem value="DESC">降序</SelectItem>
                  </SelectContent>
                </Select>
                {actions(
                  () => removeOrder(row.id),
                  "应用排序",
                  `删除排序 ${index + 1}`,
                )}
              </div>
              {index === orderRows.length - 1 && (
                <button
                  type="button"
                  className="mysql-query-builder__add"
                  onClick={addRow}
                >
                  添加排序
                </button>
              )}
            </div>
          ))
        : whereRows.map((row, index) => (
            <div key={row.id} className="mysql-query-builder__item">
              <div className="mysql-query-builder__row">
                <MysqlQueryValueSelect
                  className="mysql-query-builder__column"
                  value={row.column}
                  options={columnOptions}
                  placeholder="选择字段"
                  searchPlaceholder="搜索列..."
                  label={`筛选字段 ${index + 1}`}
                  onChange={(column) => {
                    setWhereRows((items) =>
                      items.map((item) =>
                        item.id === row.id
                          ? {
                              ...item,
                              column,
                              values: [],
                              search: "",
                              value: "",
                            }
                          : item,
                      ),
                    );
                    setError("");
                  }}
                />
                <Select
                  value={row.op}
                  onValueChange={(op) => {
                    setWhereRows((items) =>
                      items.map((item) =>
                        item.id === row.id
                          ? { ...item, op: op as MysqlGridFilter["op"] }
                          : item,
                      ),
                    );
                    setError("");
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="mysql-query-builder__op"
                    aria-label={`筛选条件 ${index + 1}`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    className="mysql-query-builder__op-menu z-[70]"
                  >
                    {Object.entries(mysqlFilterLabels).map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <MysqlQueryValueSelect
                  key={`${row.id}:${row.column}`}
                  value={row.value}
                  values={row.values}
                  pageOptions={pageValues?.(row.column) ?? []}
                  loadAll={
                    loadValues && row.column
                      ? () => loadValues(row.column)
                      : undefined
                  }
                  multiple={row.op === "in"}
                  disabled={["isNull", "isNotNull"].includes(row.op)}
                  scopeToggle
                  onChange={(value) => {
                    setWhereRows((items) =>
                      items.map((item) =>
                        item.id === row.id ? { ...item, value } : item,
                      ),
                    );
                    setError("");
                  }}
                  onChangeValues={(values) => {
                    setWhereRows((items) =>
                      items.map((item) =>
                        item.id === row.id ? { ...item, values } : item,
                      ),
                    );
                    setError("");
                  }}
                />
                {actions(
                  () => removeWhere(row.id),
                  "应用筛选",
                  `删除条件 ${index + 1}`,
                )}
              </div>
              {index === whereRows.length - 1 && (
                <button
                  type="button"
                  className="mysql-query-builder__add"
                  onClick={addRow}
                >
                  添加筛选
                </button>
              )}
            </div>
          ))}
      {error && (
        <p role="alert" className="mysql-query-builder__error">
          {error}
        </p>
      )}
    </div>
  );
}
