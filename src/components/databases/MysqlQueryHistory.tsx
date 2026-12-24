import { useMemo, useRef, useState } from "react";
import {
  Funnel,
  History,
  Maximize2,
  Minimize2,
  Search,
  Trash2,
} from "lucide-react";
import { HoverCard } from "radix-ui";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SearchInput } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { downloadMysqlFile } from "@/lib/mysql-data";
import { mysqlGridExport } from "@/lib/mysql-grid";
import { describeQuery, type QueryRecord } from "@/lib/mysql-history";
import { formatMysqlSql } from "@/lib/mysql-statements";
import { DatabaseListPagination } from "./DatabaseListPagination";
import { MysqlExportMenu, MysqlSortButton } from "./MysqlGridControls";
import { MysqlListSettings, type MysqlListColumn } from "./MysqlListSettings";
import { SqlPreview } from "./SqlEditor";

const column = (id: string, label: string, width = 0) => ({ id, label, width });
const baseColumns = [
  column("time", "执行时间", 160),
  column("duration", "执行耗时", 106),
  column("database", "数据库", 130),
  column("table", "主表", 116),
  column("source", "来源", 84),
  column("status", "状态", 80),
  column("sql", "SQL 摘要"),
];

const queryTime = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "short",
  timeStyle: "medium",
  hour12: false,
});

interface HistoryRow {
  item: QueryRecord;
  values: Record<string, string>;
}

function SqlSummary({ sql }: { sql: string }) {
  const code = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="mysql-history__sql">
      <HoverCard.Root
        open={open}
        openDelay={300}
        onOpenChange={(next) => {
          const el = code.current;
          setOpen(
            next &&
              !!el &&
              (el.scrollWidth > el.clientWidth || sql.includes("\n")),
          );
        }}
      >
        <HoverCard.Trigger asChild>
          <code ref={code} className="truncate">
            {sql}
          </code>
        </HoverCard.Trigger>
        <HoverCard.Portal>
          <HoverCard.Content
            align="start"
            sideOffset={5}
            collisionPadding={12}
            className="mysql-history-preview"
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <pre>{sql}</pre>
          </HoverCard.Content>
        </HoverCard.Portal>
      </HoverCard.Root>
      <span onDoubleClick={(event) => event.stopPropagation()}>
        <CopyButton value={sql} label="复制 SQL" />
      </span>
    </div>
  );
}

function QueryStatus({ status }: { status: string }) {
  return (
    <span
      className={status === "成功" ? "text-[var(--green)]" : "text-destructive"}
    >
      {status}
    </span>
  );
}

function QueryDetail({
  row: { item, values },
  onOpen,
}: {
  row: HistoryRow;
  onOpen: () => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const [expanded, setExpanded] = useState(false);
  const formatted = useMemo(() => {
    try {
      return formatMysqlSql(item.sql);
    } catch {
      return item.sql;
    }
  }, [item.sql]);
  const [original, setOriginal] = useState(false);
  const toggle = expanded ? "还原查询详情" : "展开查询详情";
  return (
    <DialogContent
      className="mysql-history-detail"
      data-expanded={expanded}
      aria-describedby={undefined}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        title.current?.focus();
      }}
    >
      <div className="flex items-center justify-between pr-7">
        <DialogTitle
          ref={title}
          tabIndex={-1}
          className="text-sm font-medium outline-none"
        >
          查询详情
        </DialogTitle>
        <Button
          variant="ghost"
          size="icon-xs"
          title={toggle}
          aria-label={toggle}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <Minimize2 /> : <Maximize2 />}
        </Button>
      </div>
      <dl className="mysql-history-detail__facts">
        <div>
          <dt>连接</dt>
          <dd title={item.connectionName}>{item.connectionName}</dd>
        </div>
        <div>
          <dt>数据库</dt>
          <dd title={item.database}>{item.database || "实例级"}</dd>
        </div>
        <div>
          <dt>来源</dt>
          <dd>{item.source}</dd>
        </div>
        <div>
          <dt>执行时间</dt>
          <dd>{values.time}</dd>
        </div>
        <div>
          <dt>执行耗时</dt>
          <dd>{values.duration}</dd>
        </div>
        <div>
          <dt>执行状态</dt>
          <dd>
            <QueryStatus status={values.status} />
          </dd>
        </div>
      </dl>
      {item.error && (
        <p className="max-h-24 overflow-auto break-all select-text text-destructive">
          {item.error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-medium">
          {original || formatted === item.sql ? "原始 SQL" : "格式化 SQL"}
        </h3>
        {formatted !== item.sql && (
          <button
            type="button"
            className="host-link"
            onClick={() => setOriginal(!original)}
          >
            {original ? "格式化" : "查看原文"}
          </button>
        )}
        <CopyButton className="ml-auto" label="复制原始 SQL" value={item.sql}>
          复制 SQL
        </CopyButton>
        <button type="button" className="host-link" onClick={onOpen}>
          在新查询中打开
        </button>
      </div>
      <div className="mysql-history-detail__sql">
        <SqlPreview value={original ? item.sql : formatted} />
      </div>
    </DialogContent>
  );
}

export function MysqlQueryHistory({
  items,
  connectionId,
  databases,
  database,
  onDatabase,
  onOpen,
  onClear,
}: {
  items: QueryRecord[];
  connectionId: string;
  databases: string[];
  database: string;
  onDatabase: (value: string) => void;
  onOpen: (item: QueryRecord) => void;
  onClear: () => void;
}) {
  const [keyword, setKeyword] = useState("");
  const [scope, setScope] = useState("当前连接");
  const [source, setSource] = useState("全部来源");
  const [status, setStatus] = useState("全部状态");
  const [detail, setDetail] = useState<HistoryRow | null>(null);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(10);
  const [sort, setSort] = useState<{
    id: string;
    direction: "ASC" | "DESC";
  } | null>(null);
  const [appearance, setAppearance] = useState({
    stripe: true,
    border: false,
    header: false,
  });
  const [columns, setColumns] = useState(baseColumns);
  const [hidden, setHidden] = useState(new Set<string>());
  const visible = columns.filter((c) => !hidden.has(c.id));
  const scoped = useMemo(
    () =>
      items
        .filter(
          (item) => scope === "全部连接" || item.connectionId === connectionId,
        )
        .map((item) => ({ item, ...describeQuery(item) })),
    [items, scope, connectionId],
  );
  const options = [
    ...new Set([
      database,
      ...databases,
      ...scoped.map((entry) => entry.database),
    ]),
  ];
  const query = keyword.trim().toLowerCase();
  const rows: HistoryRow[] = scoped
    .filter(
      ({ item, database: db, table }) =>
        db === database &&
        (source === "全部来源" || item.source === source) &&
        (status === "全部状态" ||
          (item.error === undefined) === (status === "执行成功")) &&
        (!query ||
          [item.sql, database, table, item.connectionName].some((text) =>
            text.toLowerCase().includes(query),
          )),
    )
    .map(({ item, table }) => {
      const db = database || "实例级";
      return {
        item,
        values: {
          time: queryTime.format(item.time),
          database:
            scope === "全部连接" ? `${item.connectionName} / ${db}` : db,
          table: table || "—",
          duration: `${Number(item.elapsedMs.toFixed(2))} ms`,
          source: item.source,
          status: item.error === undefined ? "成功" : "失败",
          sql: item.sql,
        },
      };
    });
  if (sort) {
    const { id, direction } = sort;
    rows.sort((a, b) => {
      const result =
        id === "time"
          ? a.item.time - b.item.time
          : id === "duration"
            ? a.item.elapsedMs - b.item.elapsedMs
            : a.values[id].localeCompare(b.values[id], "zh-CN", {
                numeric: true,
              });
      return direction === "ASC" ? result : -result;
    });
  }
  const currentPage = Math.min(
    page,
    Math.max(1, Math.ceil(rows.length / size)),
  );
  const offset = (currentPage - 1) * size;
  function change(set: (value: string) => void) {
    return (value: string) => {
      set(value);
      setPage(1);
    };
  }
  function exportFile(format: string) {
    const text = mysqlGridExport(
      {
        columns: visible.map((c) => c.label),
        rows: rows.map((row) => visible.map((c) => row.values[c.id])),
      },
      format,
    );
    downloadMysqlFile(`查询历史.${format}`, text);
  }
  function cell(row: HistoryRow, c: MysqlListColumn) {
    const text = row.values[c.id];
    if (c.id === "status") return <QueryStatus status={text} />;
    if (c.id === "sql") return <SqlSummary sql={text} />;
    if (c.id === "duration")
      return (
        <span
          className={
            row.item.elapsedMs >= 5000
              ? "text-destructive"
              : row.item.elapsedMs >= 2000
                ? "text-[var(--tone-amber)]"
                : ""
          }
        >
          {text}
        </span>
      );
    return text;
  }
  return (
    <section className="mysql-history" aria-label="查询历史">
      <header className="mysql-history__filters">
        <MysqlExportMenu
          align="start"
          empty={!rows.length}
          onExport={exportFile}
        />
        <Select
          value={`:${database}`}
          onValueChange={(value) => change(onDatabase)(value.slice(1))}
        >
          <SelectTrigger size="sm" aria-label="数据库筛选">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" className="mysql-history-menu">
            {options.map((db) => (
              <SelectItem key={db} value={`:${db}`}>
                {db || "实例级"}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="mysql-history__search">
          <Search className="pointer-events-none absolute top-[9px] left-2.5 size-3.5 text-muted-foreground" />
          <SearchInput
            type="search"
            value={keyword}
            onChange={(event) => change(setKeyword)(event.target.value)}
            placeholder="搜索表 / 连接 / SQL"
            aria-label="搜索查询历史"
          />
        </div>
        <MysqlListSettings
          columns={columns}
          hidden={hidden}
          appearance={appearance}
          onAppearance={(key, value) =>
            setAppearance({ ...appearance, [key]: value })
          }
          onHidden={(id, hide) => {
            const next = new Set(hidden);
            if (hide && visible.length <= 1) return;
            if (hide) next.add(id);
            else next.delete(id);
            if (hide && sort?.id === id) setSort(null);
            setHidden(next);
          }}
          onMove={(id, delta) => {
            const next = [...columns];
            const from = next.findIndex((c) => c.id === id);
            const to = from + delta;
            if (from < 0 || !next[to]) return;
            next.splice(to, 0, ...next.splice(from, 1));
            setColumns(next);
          }}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="mysql-list-tool"
              data-filtered={
                scope !== "当前连接" ||
                source !== "全部来源" ||
                status !== "全部状态"
              }
              title="更多筛选与操作"
              aria-label="更多筛选与操作"
            >
              <Funnel />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="mysql-history__more">
            {[
              {
                label: "连接",
                options: ["当前连接", "全部连接"],
                value: scope,
                set: setScope,
              },
              {
                label: "来源",
                options: ["全部来源", "控制台", "数据表"],
                value: source,
                set: setSource,
              },
              {
                label: "状态",
                options: ["全部状态", "执行成功", "执行失败"],
                value: status,
                set: setStatus,
              },
            ].map((group) => (
              <div key={group.label} className="mysql-history__group">
                <span>{group.label}</span>
                {group.options.map((option) => (
                  <DropdownMenuItem
                    key={option}
                    data-active={option === group.value}
                    onSelect={() => change(group.set)(option)}
                  >
                    {option}
                  </DropdownMenuItem>
                ))}
              </div>
            ))}
            <DropdownMenuItem
              className="mysql-history__clear"
              disabled={!items.length}
              onSelect={onClear}
            >
              <Trash2 size={14} />
              清空本次会话历史
              <span>全部 {items.length} 条</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      <div className="mysql-catalog-viewport">
        <div className="mysql-catalog-frame">
          <div className="data-table-wrap">
            <table
              className="data-table mysql-table mysql-catalog-table"
              aria-label="查询明细"
              data-stripe={appearance.stripe}
              data-grid-border={appearance.border}
              data-header-background={appearance.header}
              style={{
                minWidth: visible.reduce(
                  (sum, c) => sum + (c.width || 190),
                  116,
                ),
              }}
            >
              <colgroup>
                {visible.map((c) => (
                  <col key={c.id} style={{ width: c.width || undefined }} />
                ))}
                <col style={{ width: 116 }} />
              </colgroup>
              <thead>
                <tr>
                  {visible.map((c) => (
                    <th
                      key={c.id}
                      aria-sort={
                        sort?.id === c.id
                          ? sort.direction === "ASC"
                            ? "ascending"
                            : "descending"
                          : "none"
                      }
                    >
                      <span className="inline-flex items-center gap-1">
                        {c.label}
                        <MysqlSortButton
                          label={c.label}
                          direction={
                            sort?.id === c.id ? sort.direction : undefined
                          }
                          clearable
                          onSort={(direction) => {
                            setSort(direction ? { id: c.id, direction } : null);
                            setPage(1);
                          }}
                        />
                      </span>
                    </th>
                  ))}
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(offset, offset + size).map((row) => {
                  const { item } = row;
                  return (
                    <tr key={item.id} onDoubleClick={() => onOpen(item)}>
                      {visible.map((c) => (
                        <td
                          key={c.id}
                          title={c.id === "sql" ? undefined : row.values[c.id]}
                        >
                          {cell(row, c)}
                        </td>
                      ))}
                      <td onDoubleClick={(event) => event.stopPropagation()}>
                        <div className="mysql-catalog-table__actions">
                          <button
                            type="button"
                            className="host-link"
                            onClick={() => setDetail(row)}
                          >
                            详情
                          </button>
                          <button
                            type="button"
                            className="host-link"
                            onClick={() => onOpen(item)}
                          >
                            新建查询
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {!rows.length && (
                  <tr>
                    <td colSpan={visible.length + 1}>
                      <div
                        className="flex h-40 flex-col items-center justify-center gap-3 text-muted-foreground"
                        role="status"
                      >
                        <History
                          className="size-7 opacity-50"
                          strokeWidth={1.5}
                        />
                        {items.length ? "没有匹配的查询记录" : "暂无查询记录"}
                      </div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <DatabaseListPagination
            label="查询历史分页"
            total={rows.length}
            page={currentPage}
            pageSize={size}
            pageSizes={[10, 20, 30, 50]}
            onPage={setPage}
            onPageSize={(value) => {
              setSize(value);
              setPage(1);
            }}
          />
        </div>
      </div>
      <Dialog
        open={!!detail}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
      >
        {detail && (
          <QueryDetail
            row={detail}
            onOpen={() => {
              setDetail(null);
              onOpen(detail.item);
            }}
          />
        )}
      </Dialog>
    </section>
  );
}
