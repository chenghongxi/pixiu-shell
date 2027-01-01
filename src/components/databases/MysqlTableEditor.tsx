import { useEffect, useState } from "react";
import { LoaderCircle, Plus, Trash2 } from "lucide-react";
import { errorMessage } from "@/lib/api";
import {
  mysqlInspect,
  useDatabaseDialect,
  type MysqlResult,
} from "@/lib/databases";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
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

const columnTypes = [
  "BIGINT",
  "INT",
  "VARCHAR(255)",
  "TEXT",
  "DECIMAL(18,2)",
  "DATETIME",
  "TIMESTAMP",
  "JSON",
  "BLOB",
] as const;
interface NewColumn {
  id: string;
  name: string;
  type: string;
  nullable: boolean;
}

export function MysqlTableEditor({
  connectionId,
  database,
  table,
  onClose,
  onApply,
}: {
  connectionId: string;
  database: string;
  table: string;
  onClose: () => void;
  onApply: (sql: string) => void;
}) {
  const [name, setName] = useState(table);
  const { pg, quote } = useDatabaseDialect();
  const types = pg
    ? [
        "BIGINT",
        "INTEGER",
        "VARCHAR(255)",
        "TEXT",
        "NUMERIC(18,2)",
        "BOOLEAN",
        "DATE",
        "TIMESTAMP",
        "TIMESTAMPTZ",
        "JSONB",
        "UUID",
        "BYTEA",
      ]
    : columnTypes;
  const [metadata, setMetadata] = useState<MysqlResult | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [removed, setRemoved] = useState(new Set<string>());
  const [added, setAdded] = useState<NewColumn[]>([]);
  useEffect(() => {
    let cancelled = false;
    void mysqlInspect(connectionId, "columns", database, table)
      .then((result) => {
        if (cancelled) return;
        if (result.truncated) throw new Error("字段列表不完整，暂不能编辑此表");
        setMetadata(result);
      })
      .catch((error) => {
        if (!cancelled) setError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, database, table, attempt]);
  const fields =
    metadata?.rows.map((row) => ({
      name: row[metadata.columns.indexOf("Field")] ?? "",
      type: row[metadata.columns.indexOf("Type")] ?? "",
    })) ?? [];
  const identifierValid = (text: string) =>
    !!text.trim() &&
    (pg ? new TextEncoder().encode(text).length <= 63 : text.length <= 64) &&
    !/[\0\r\n]/.test(text);
  const normalize = (name: string) => (pg ? name : name.toLowerCase());
  const names = [
    ...fields
      .filter((field) => !removed.has(field.name))
      .map((field) => normalize(field.name)),
    ...added.map((column) => normalize(column.name)),
  ];
  const valid =
    identifierValid(name) &&
    added.every((column) => identifierValid(column.name)) &&
    names.length > 0 &&
    new Set(names).size === names.length;
  const clauses = [
    ...fields
      .filter((field) => removed.has(field.name))
      .map((field) => `DROP COLUMN ${quote(field.name)}`),
    ...added.map(
      (column) =>
        `ADD COLUMN ${quote(column.name)} ${column.type}${column.nullable ? " NULL" : " NOT NULL"}`,
    ),
    ...(!pg && name !== table
      ? [`RENAME TO ${quote(database)}.${quote(name)}`]
      : []),
  ];
  const alter = `ALTER TABLE ${quote(database)}.${quote(table)}`;
  const sql = [
    clauses.length ? `${alter}\n  ${clauses.join(",\n  ")};` : "",
    pg && name !== table ? `${alter} RENAME TO ${quote(name)};` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const patch = (id: string, update: Partial<NewColumn>) =>
    setAdded((items) =>
      items.map((column) =>
        column.id === id ? { ...column, ...update } : column,
      ),
    );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="mysql-table-editor">
        <DialogHeader>
          <DialogTitle>编辑表</DialogTitle>
          <DialogDescription>
            {database}.{table}
          </DialogDescription>
        </DialogHeader>
        <div className="mysql-table-editor__body mysql-list">
          <label className="mysql-table-editor__name">
            表名
            <Input
              aria-label="表名"
              value={name}
              maxLength={64}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>
                {error}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setError("");
                    setLoading(true);
                    setAttempt((value) => value + 1);
                  }}
                >
                  重试
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {loading ? (
            <div role="status" className="table-empty">
              <LoaderCircle className="size-4 animate-spin" />
              正在加载字段...
            </div>
          ) : metadata ? (
            <>
              <div className="data-table-wrap">
                <table
                  className="data-table mysql-table"
                  aria-label="编辑表字段"
                >
                  <thead>
                    <tr>
                      <th>字段名</th>
                      <th>类型</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fields.map((field) => (
                      <tr key={field.name}>
                        <td
                          className={
                            removed.has(field.name)
                              ? "line-through text-muted-foreground"
                              : ""
                          }
                        >
                          {field.name}
                        </td>
                        <td>{field.type}</td>
                        <td>
                          <button
                            type="button"
                            className="host-link"
                            onClick={() =>
                              setRemoved((current) => {
                                const next = new Set(current);
                                if (next.has(field.name))
                                  next.delete(field.name);
                                else next.add(field.name);
                                return next;
                              })
                            }
                          >
                            {removed.has(field.name) ? "恢复" : "删除"}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {added.map((column, index) => (
                <div key={column.id} className="mysql-table-editor__column">
                  <Input
                    aria-label={`新增字段 ${index + 1} 名称`}
                    placeholder="字段名"
                    maxLength={64}
                    value={column.name}
                    onChange={(event) =>
                      patch(column.id, { name: event.target.value })
                    }
                  />
                  <Select
                    value={column.type}
                    onValueChange={(type) =>
                      patch(column.id, { type: type as NewColumn["type"] })
                    }
                  >
                    <SelectTrigger aria-label={`新增字段 ${index + 1} 类型`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      {types.map((type) => (
                        <SelectItem key={type} value={type}>
                          {type}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <label>
                    <input
                      type="checkbox"
                      checked={column.nullable}
                      onChange={(event) =>
                        patch(column.id, { nullable: event.target.checked })
                      }
                    />
                    允许空值
                  </label>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title="移除新增字段"
                    aria-label={`移除新增字段 ${index + 1}`}
                    onClick={() =>
                      setAdded((items) =>
                        items.filter((item) => item.id !== column.id),
                      )
                    }
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  setAdded((items) => [
                    ...items,
                    {
                      id: crypto.randomUUID(),
                      name: "",
                      type: "VARCHAR(255)",
                      nullable: true,
                    },
                  ])
                }
              >
                <Plus />
                添加字段
              </Button>
              {sql ? (
                <pre
                  aria-label="表修改 SQL"
                  className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-xs"
                >
                  {sql}
                </pre>
              ) : null}
              {!valid ? (
                <p role="alert" className="text-destructive">
                  表名和字段名不能为空或重复，最多 64 字符，且至少保留一个字段。
                </p>
              ) : null}
            </>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button
            disabled={loading || !!error || !metadata || !valid || !sql}
            onClick={() => onApply(sql)}
          >
            生成 SQL
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
