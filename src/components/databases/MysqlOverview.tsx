import { useMemo } from "react";
import { Database, HardDrive, Layers, Table2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { CopyButton } from "@/components/ui/copy-button";
import {
  isMysqlSystemDatabase,
  databaseDialect,
  type DatabaseConnection,
  type MysqlResult,
} from "@/lib/databases";
import type { CatalogEntry } from "@/lib/use-mysql-catalog";

const fields = [
  ["hostname", "主机名"],
  ["port", "服务端口"],
  ["user", "当前账号"],
  ["max_connections", "最大连接数"],
  ["charset", "默认字符集"],
  ["collation", "排序规则"],
] as const;

function capacity(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${Number(bytes.toFixed(2))} ${units[unit]}`;
}

function summarize(data: MysqlResult | undefined, engine: DatabaseConnection["engine"]) {
  if (!data || data.truncated || data.hasMore) return null;
  const databases = [];
  let total = 0;
  let tables = 0;
  for (const [name, charset, collation, count, size] of data.rows) {
    if (!name || isMysqlSystemDatabase(name, engine)) continue;
    const tableCount = Number(count);
    const bytes = Number(size);
    if (
      !count ||
      !size ||
      !Number.isFinite(tableCount) ||
      !Number.isFinite(bytes)
    )
      return null;
    tables += tableCount;
    total += bytes;
    databases.push({ name, charset, collation, tables: tableCount, bytes });
  }
  databases.sort((a, b) => b.bytes - a.bytes);
  return { databases, total, tables };
}

function Facts({ items }: { items: [string, string | null][] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-5">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="mt-1.5 select-text [overflow-wrap:anywhere]">
            {value || "-"}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function MysqlOverview({
  connection,
  catalog,
  result,
  error,
}: {
  connection: DatabaseConnection;
  catalog?: CatalogEntry;
  result: MysqlResult | null;
  error: string;
}) {
  const { address, port, name } = connection;
  const host =
    address.includes(":") && !address.startsWith("[")
      ? `[${address}]`
      : address;
  const endpoint = `${host}:${port}`;
  const row = result?.rows[0];
  const value = (key: string) =>
    (result && row?.[result.columns.indexOf(key)]) || "-";
  const mode = value("read_only");
  const data = catalog?.data;
  const { pg, namespace, label } = databaseDialect(connection.engine);
  const summary = useMemo(() => summarize(data, connection.engine), [data, connection.engine]);
  const single = summary?.databases.length === 1 ? summary.databases[0] : null;
  const metrics = [
    { label: `${label} 版本`, icon: Database, text: value("version") },
    {
      label: pg ? "用户模式" : "用户库",
      icon: Layers,
      text: summary?.databases.length.toLocaleString() ?? "-",
    },
    {
      label: "数据表",
      icon: Table2,
      text: summary?.tables.toLocaleString() ?? "-",
    },
    {
      label: "占用空间",
      icon: HardDrive,
      text: summary ? capacity(summary.total) : "-",
    },
  ];

  return (
    <section
      aria-label="实例概览"
      className="@container min-h-0 flex-1 overflow-auto p-3"
    >
      <header className="mb-3 flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 px-1">
        <h2 className="truncate text-[13px] font-medium" title={name}>
          {name}
        </h2>
        <div className="flex min-w-0 items-center gap-1 text-muted-foreground">
          <span className="truncate tabular-nums select-text" title={endpoint}>
            {endpoint}
          </span>
          <CopyButton value={endpoint} label="复制连接地址" />
        </div>
        {!error && row && (
          <span title="读写模式" className="shrink-0 border-l pl-3">
            {/^(1|on|true)$/i.test(mode) ? (
              <span className="text-amber-700 dark:text-amber-400">只读</span>
            ) : /^(0|off|false)$/i.test(mode) ? (
              <span className="text-[var(--green)]">读写</span>
            ) : (
              mode
            )}
          </span>
        )}
      </header>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : !result || !row ? (
        <div role="status" className="table-empty">
          {result ? "暂无实例信息" : "正在加载实例信息…"}
        </div>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-3 @min-[680px]:grid-cols-4">
            {metrics.map(({ label, icon: Icon, text }) => (
              <div
                key={label}
                className="min-w-0 rounded-md border bg-card px-4 py-3"
              >
                <dt className="flex items-center justify-between gap-1 text-muted-foreground">
                  {label}
                  <Icon className="size-4 text-primary" />
                </dt>
                <dd
                  title={text}
                  className="mt-2 truncate text-sm font-medium tabular-nums select-text"
                >
                  {text}
                </dd>
              </div>
            ))}
          </dl>
          <div className="mt-6 grid gap-6 px-1 @min-[760px]:grid-cols-2 @min-[920px]:gap-10">
            <section>
              <h3 className="mb-4 border-b pb-3 text-[13px] font-medium">
                实例参数
              </h3>
              <Facts
                items={fields.map(([key, label]) => [label, value(key)])}
              />
            </section>
            <section className="min-w-0">
              <h3 className="mb-4 border-b pb-3 text-[13px] font-medium">
                {namespace}{single ? "信息" : "容量分布"}
                {summary && summary.databases.length > 5 && " · 前 5 名"}
              </h3>
              {single ? (
                <Facts
                  items={[
                    [`${namespace}名`, single.name],
                    ["数据表", `${single.tables.toLocaleString()} 张`],
                    ["字符集", single.charset],
                    ["排序规则", single.collation],
                    ["占用空间", capacity(single.bytes)],
                  ]}
                />
              ) : summary?.databases.length ? (
                <ol className="space-y-3">
                  {summary.databases
                    .slice(0, 5)
                    .map(({ name, tables, bytes }) => (
                      <li key={name}>
                        <div className="mb-1.5 flex items-center gap-2 tabular-nums">
                          <span className="truncate select-text" title={name}>
                            {name}
                          </span>
                          <span className="shrink-0 text-muted-foreground">
                            {tables.toLocaleString()} 张表
                          </span>
                          <span className="ml-auto shrink-0">
                            {capacity(bytes)}
                          </span>
                        </div>
                        <div className="h-1.5 overflow-hidden rounded-sm bg-secondary">
                          <div
                            className="h-full rounded-sm bg-primary/80"
                            style={{
                              width: `${summary.total ? (bytes / summary.total) * 100 : 0}%`,
                            }}
                          />
                        </div>
                      </li>
                    ))}
                </ol>
              ) : (
                <p role="status" className="text-muted-foreground">
                  {summary
                    ? "暂无用户库"
                    : catalog?.loading
                      ? "正在加载数据库…"
                      : "暂无完整的容量数据"}
                </p>
              )}
            </section>
          </div>
        </>
      )}
    </section>
  );
}
