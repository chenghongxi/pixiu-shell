import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { errorMessage } from "@/lib/api";
import {
  mysqlFilterLabels,
  mysqlGridPredicate,
  type MysqlGridFilter,
} from "@/lib/mysql-grid";
import { Button } from "@/components/ui/button";
import { Input, SearchInput } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export function MysqlColumnFilterDialog({
  column,
  initial,
  values,
  loadValues,
  onApply,
  onClear,
  onClose,
}: {
  column: string;
  initial: MysqlGridFilter[];
  values: string[];
  loadValues?: () => Promise<string[]>;
  onApply: (filters: MysqlGridFilter[]) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const [conditions, setConditions] = useState(() =>
    (initial.length
      ? initial
      : [{ column, op: "like" as const, value: "" }]
    ).map((filter) => ({ ...filter, id: crypto.randomUUID(), search: "" })),
  );
  const [distinct, setDistinct] = useState(values);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const request = useRef<Promise<string[]> | null>(null);
  const hasSet = conditions.some((condition) => condition.op === "in");
  const fetchValues = useEffectEvent(
    () => loadValues?.() ?? Promise.resolve(values),
  );
  useEffect(() => {
    if (!hasSet) return;
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) {
        setLoading(true);
        setLoadError("");
      }
    });
    request.current ??= fetchValues().catch((error) => {
      request.current = null;
      throw error;
    });
    void request.current
      .then((items) => {
        if (!disposed) setDistinct(items);
      })
      .catch((error) => {
        if (!disposed) setLoadError(errorMessage(error));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [hasSet, retry]);
  const options = useMemo(() => [...new Set(distinct)], [distinct]);
  function update(
    id: string,
    patch: Partial<MysqlGridFilter> & { search?: string },
  ) {
    setConditions((items) =>
      items.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
    setError("");
  }
  function apply() {
    const filters: MysqlGridFilter[] = [];
    for (const condition of conditions) {
      const { op, value, values } = condition;
      if (op === "in" && !values?.length) {
        setError("请至少勾选一个值");
        return;
      }
      if (!["in", "isNull", "isNotNull"].includes(op) && !value.trim()) {
        setError("请输入筛选值");
        return;
      }
      const filter = {
        column,
        op,
        value: ["in", "isNull", "isNotNull"].includes(op) ? "" : value,
        ...(op === "in" ? { values } : {}),
      };
      try {
        mysqlGridPredicate(filter);
      } catch (error) {
        setError(errorMessage(error));
        return;
      }
      filters.push(filter);
    }
    onApply(filters);
    onClose();
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="mysql-table-dialog mysql-column-filter">
        <DialogHeader>
          <DialogTitle>筛选 · {column}</DialogTitle>
          <DialogDescription className="sr-only">
            设置列的筛选条件
          </DialogDescription>
        </DialogHeader>
        <div className="mysql-column-filter__conditions">
          {conditions.map((condition, index) => {
            const filtered = options
              .filter((value) =>
                value.toLowerCase().includes(condition.search.toLowerCase()),
              )
              .slice(0, 500);
            return (
              <div
                key={condition.id}
                className="mysql-column-filter__condition"
              >
                <div className="mysql-column-filter__field">
                  <span>条件</span>
                  <Select
                    value={condition.op}
                    onValueChange={(op) =>
                      update(condition.id, { op: op as MysqlGridFilter["op"] })
                    }
                  >
                    <SelectTrigger aria-label={`筛选条件 ${index + 1}`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper" className="mysql-table-select-content">
                      {Object.entries(mysqlFilterLabels).map(
                        ([value, label]) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ),
                      )}
                    </SelectContent>
                  </Select>
                  {conditions.length > 1 && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`删除条件 ${index + 1}`}
                      title="删除条件"
                      onClick={() =>
                        setConditions((items) =>
                          items.filter((item) => item.id !== condition.id),
                        )
                      }
                    >
                      <X />
                    </Button>
                  )}
                </div>
                {condition.op === "in" ? (
                  <>
                    <label className="mysql-column-filter__field">
                      <span>搜索值</span>
                      <SearchInput
                        aria-label={`搜索筛选值 ${index + 1}`}
                        placeholder="过滤可选值"
                        value={condition.search}
                        onChange={(event) =>
                          update(condition.id, { search: event.target.value })
                        }
                      />
                    </label>
                    <div className="mysql-column-filter__field">
                      <span>值</span>
                      <div
                        className="mysql-column-filter__values"
                        aria-label={`可选值 ${index + 1}`}
                        aria-busy={loading}
                      >
                        {loading ? (
                          <span role="status">正在加载...</span>
                        ) : loadError ? (
                          <div role="alert">
                            {loadError}
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setRetry((value) => value + 1)}
                            >
                              重试
                            </Button>
                          </div>
                        ) : filtered.length ? (
                          filtered.map((value) => (
                            <label key={value} title={value}>
                              <input
                                type="checkbox"
                                checked={(condition.values ?? []).includes(
                                  value,
                                )}
                                onChange={(event) =>
                                  update(condition.id, {
                                    values: event.target.checked
                                      ? [...(condition.values ?? []), value]
                                      : (condition.values ?? []).filter(
                                          (item) => item !== value,
                                        ),
                                  })
                                }
                              />
                              <span>{value || '""'}</span>
                            </label>
                          ))
                        ) : (
                          <span role="status">暂无可选值</span>
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <label className="mysql-column-filter__field">
                    <span>值</span>
                    <Input
                      aria-label={`筛选值 ${index + 1}`}
                      value={condition.value}
                      autoFocus={index === 0}
                      placeholder="输入筛选值"
                      disabled={["isNull", "isNotNull"].includes(condition.op)}
                      onChange={(event) =>
                        update(condition.id, { value: event.target.value })
                      }
                      onKeyDown={(event) => {
                        if (event.key === "Enter") apply();
                      }}
                    />
                  </label>
                )}
              </div>
            );
          })}
        </div>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <DialogFooter className="mysql-column-filter__footer">
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              setConditions((items) => [
                ...items,
                {
                  id: crypto.randomUUID(),
                  column,
                  op: "like",
                  value: "",
                  search: "",
                },
              ])
            }
          >
            <Plus />
            添加筛选
          </Button>
          {initial.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                onClear();
                onClose();
              }}
            >
              清除筛选
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button size="sm" onClick={apply}>
            确定
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
