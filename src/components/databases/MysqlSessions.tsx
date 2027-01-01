import { useMemo, useState } from "react";
import { Funnel, RefreshCw, Search, Users } from "lucide-react";
import { toast } from "sonner";
import { DeleteConfirmDialog } from "@/components/DeleteConfirmDialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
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
import { command, errorMessage } from "@/lib/api";
import { mysqlInspect, useDatabaseDialect, type MysqlResult } from "@/lib/databases";
import { downloadMysqlFile } from "@/lib/mysql-data";
import { mysqlGridExport } from "@/lib/mysql-grid";
import { DatabaseListPagination } from "./DatabaseListPagination";
import { MysqlExportMenu, MysqlSortButton } from "./MysqlGridControls";
import { MysqlListSettings } from "./MysqlListSettings";
import { MysqlSqlDetail, SqlSummary } from "./MysqlSqlDetail";

const fields = [
  { id: "id", label: "会话 ID", width: 94 },
  { id: "user", label: "用户", width: 100 },
  { id: "host", label: "来源地址", width: 186 },
  { id: "db", label: "数据库", width: 116 },
  { id: "command", label: "命令", width: 104 },
  { id: "time", label: "持续时间", width: 116 },
  { id: "state", label: "状态", width: 130 },
  { id: "info", label: "当前 SQL", width: 0 },
];
const collator = new Intl.Collator("zh-CN", { numeric: true });
const modes = ["全部", "非空闲", "空闲"];

function duration(value: string) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return value;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours) return `${hours}时 ${minutes}分`;
  return minutes ? `${minutes}分 ${seconds % 60}秒` : `${seconds}秒`;
}

function sessionRows(result: MysqlResult | null) {
  if (!result) return [];
  const keys = result.columns.map((name) => name.toLowerCase());
  return result.rows.map((row, index) => {
    const values: Record<string, string | null> = Object.fromEntries(
      keys.map((key, i) => [key, row[i]]),
    );
    return { index, values, idle: values.command?.toLowerCase() === "sleep" };
  });
}

type Session = ReturnType<typeof sessionRows>[number];

function canTerminate({ values }: Session) {
  return (
    /^[1-9]\d*$/.test(values.id ?? "") &&
    !!values.user &&
    !!values.host &&
    !/^(system user|event_scheduler)$/i.test(values.user) &&
    !/^show\s+(?:full\s+)?processlist\s*;?$/i.test(values.info?.trim() ?? "")
  );
}

function cell({ values, idle }: Session, id: string) {
  const value = values[id];
  if (!value) return <span className="text-muted-foreground">-</span>;
  if (id === "info") return <SqlSummary sql={value} />;
  if (id === "time") return duration(value);
  if (id === "command") {
    return (
      <span
        className={`mysql-sessions__command ${idle ? "text-muted-foreground" : "text-[var(--green)]"}`}
      >
        {value}
      </span>
    );
  }
  return value;
}

export function MysqlSessions({
  connectionId,
  result,
  error,
  onRefresh,
}: {
  connectionId: string;
  result: MysqlResult | null;
  error: string;
  onRefresh: () => void;
}) {
  const [database, setDatabase] = useState("all");
  const { pg } = useDatabaseDialect();
  const [keyword, setKeyword] = useState("");
  const [mode, setMode] = useState(modes[0]);
  const [columns, setColumns] = useState(fields);
  const [hidden, setHidden] = useState(new Set<string>());
  const [appearance, setAppearance] = useState({
    stripe: true,
    border: false,
    header: false,
  });
  const [sort, setSort] = useState<{
    id: string;
    direction: "ASC" | "DESC";
  } | null>(null);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(20);
  const [detail, setDetail] = useState<Session | null>(null);
  const [pending, setPending] = useState<Session | null>(null);
  const [terminating, setTerminating] = useState(false);
  const [selected, setSelected] = useState(new Set<number>());
  const sessions = useMemo(() => sessionRows(result), [result]);
  const [previous, setPrevious] = useState(result);
  if (result !== previous) {
    setPrevious(result);
    setSelected(new Set());
    setDetail(null);
    setPending(null);
  }
  const visible = columns.filter(({ id }) => !hidden.has(id));
  const databases = [...new Set(sessions.map(({ values }) => values.db || ""))];
  const query = keyword.trim().toLowerCase();
  const rows = sessions.filter(
    ({ values, idle }) =>
      (database === "all" || database === `:${values.db || ""}`) &&
      (mode === "全部" || idle === (mode === "空闲")) &&
      (!query ||
        Object.values(values).some((value) =>
          value?.toLowerCase().includes(query),
        )),
  );
  if (sort) {
    const { id, direction } = sort;
    rows.sort((a, b) => {
      const cmp = collator.compare(a.values[id] ?? "", b.values[id] ?? "");
      return direction === "ASC" ? cmp : -cmp;
    });
  }
  const current = Math.min(page, Math.max(1, Math.ceil(rows.length / size)));
  const pageRows = rows.slice((current - 1) * size, current * size);
  const exportRows = selected.size
    ? rows.filter((row) => selected.has(row.index))
    : rows;
  function exportData() {
    return {
      columns: visible.map(({ id, label }) =>
        id === "time" ? "持续时间（秒）" : label,
      ),
      rows: exportRows.map(({ values }) =>
        visible.map(({ id }) => values[id] ?? null),
      ),
    };
  }
  function filter(set: (value: string) => void, value: string) {
    set(value);
    setSelected(new Set());
    setPage(1);
  }
  async function terminate() {
    if (!pending || terminating || error || !canTerminate(pending)) return;
    const { id, user, host } = pending.values;
    setTerminating(true);
    try {
      const latest = await mysqlInspect(connectionId, "sessions");
      const match = sessionRows(latest).find((row) => row.values.id === id);
      if (
        !match ||
        !canTerminate(match) ||
        match.values.user !== user ||
        match.values.host !== host
      ) {
        toast.warning("会话已结束或信息已变化，未执行终止操作");
        return;
      }
      await command("mysql_execute", {
        id: connectionId,
        database: "",
        sql: pg ? `SELECT pg_terminate_backend(${id})` : `KILL CONNECTION ${id}`,
        confirmed: true,
      });
      toast.success(`已发送会话 ${id} 的终止请求`);
    } catch (value) {
      toast.error(`终止会话失败：${errorMessage(value)}`);
    } finally {
      setPending(null);
      setTerminating(false);
      onRefresh();
    }
  }
  const empty = error
    ? "无法加载会话"
    : !result
      ? "正在加载会话…"
      : sessions.length
        ? "没有匹配的会话"
        : "暂无会话";
  return (
    <section className="mysql-history mysql-sessions" aria-label="会话">
      <header className="mysql-history__filters">
        <MysqlExportMenu
          align="start"
          empty={!exportRows.length}
          selected={!!selected.size}
          onExport={(format) =>
            downloadMysqlFile(
              `sessions.${format}`,
              mysqlGridExport(exportData(), format),
            )
          }
        />
        <Select
          value={database}
          onValueChange={(value) => filter(setDatabase, value)}
        >
          <SelectTrigger size="sm" aria-label="数据库筛选">
            <SelectValue>
              {database === "all"
                ? "全部数据库"
                : database.slice(1) || "未选择数据库"}
            </SelectValue>
          </SelectTrigger>
          <SelectContent position="popper" className="mysql-history-menu">
            <SelectItem value="all">全部数据库</SelectItem>
            {databases.map((db) => (
              <SelectItem key={db} value={`:${db}`}>
                {db || "未选择数据库"}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="mysql-history__search">
          <Search className="pointer-events-none absolute top-[9px] left-2.5 size-3.5 text-muted-foreground" />
          <SearchInput
            type="search"
            aria-label="搜索会话"
            placeholder="搜索会话 ID / 用户 / 来源地址 / SQL"
            value={keyword}
            onChange={(e) => filter(setKeyword, e.target.value)}
          />
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          className="mysql-list-tool"
          onClick={onRefresh}
          disabled={terminating}
          aria-label="刷新会话"
          title="刷新会话"
        >
          <RefreshCw />
        </Button>
        <MysqlListSettings
          columns={columns}
          hidden={hidden}
          appearance={appearance}
          onAppearance={(key, value) =>
            setAppearance({ ...appearance, [key]: value })
          }
          onHidden={(id, hide) => {
            if (hide && visible.length === 1) return;
            const next = new Set(hidden);
            if (hide) next.add(id);
            else next.delete(id);
            if (hide && sort?.id === id) setSort(null);
            setHidden(next);
          }}
          onMove={(id, delta) => {
            const next = [...columns];
            const from = next.findIndex((c) => c.id === id);
            if (from < 0 || !next[from + delta]) return;
            next.splice(from + delta, 0, ...next.splice(from, 1));
            setColumns(next);
          }}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="mysql-list-tool"
              data-filtered={mode !== "全部"}
              title={`会话筛选：${mode}`}
              aria-label="会话筛选"
            >
              <Funnel />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="mysql-history__more">
            <div className="mysql-history__group">
              <span>会话</span>
              {modes.map((option) => (
                <DropdownMenuItem
                  key={option}
                  data-active={mode === option}
                  onSelect={() => filter(setMode, option)}
                >
                  {option}
                </DropdownMenuItem>
              ))}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      <div className="mysql-catalog-viewport">
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {result?.truncated && (
          <p role="status" className="mb-2 text-muted-foreground">
            结果已截断，仅显示和导出已返回的会话。
          </p>
        )}
        <div className="mysql-catalog-frame">
          <div className="data-table-wrap">
            <table
              className="data-table mysql-table mysql-catalog-table"
              aria-label="会话列表"
              data-stripe={appearance.stripe}
              data-grid-border={appearance.border}
              data-header-background={appearance.header}
              style={{
                minWidth: visible.reduce(
                  (sum, c) => sum + (c.width || 220),
                  140,
                ),
              }}
            >
              <colgroup>
                <col style={{ width: 36 }} />
                {visible.map((c) => (
                  <col key={c.id} style={{ width: c.width || undefined }} />
                ))}
                <col style={{ width: 104 }} />
              </colgroup>
              <thead>
                <tr>
                  <th className="mysql-catalog-table__selection">
                    <input
                      type="checkbox"
                      aria-label="全选筛选结果"
                      disabled={!rows.length}
                      checked={!!rows.length && selected.size === rows.length}
                      onChange={(e) =>
                        setSelected(
                          new Set(
                            e.target.checked ? rows.map((r) => r.index) : [],
                          ),
                        )
                      }
                    />
                  </th>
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
                {pageRows.map((row) => (
                  <tr
                    key={row.index}
                    data-selected={selected.has(row.index)}
                    onDoubleClick={() => setDetail(row)}
                  >
                    <td
                      className="mysql-catalog-table__selection"
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        aria-label={`选择会话 ${row.values.id}`}
                        checked={selected.has(row.index)}
                        onChange={(e) => {
                          const next = new Set(selected);
                          if (e.target.checked) next.add(row.index);
                          else next.delete(row.index);
                          setSelected(next);
                        }}
                      />
                    </td>
                    {visible.map(({ id }) => (
                      <td
                        key={id}
                        title={
                          id === "info"
                            ? undefined
                            : row.values[id] || undefined
                        }
                      >
                        {cell(row, id)}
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
                          disabled={
                            !!error || terminating || !canTerminate(row)
                          }
                          title={
                            canTerminate(row)
                              ? `断开会话 ${row.values.id}`
                              : "此会话不支持终止"
                          }
                          onClick={() => setPending(row)}
                        >
                          终止
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {!pageRows.length && (
                  <tr>
                    <td colSpan={visible.length + 2}>
                      <div
                        role="status"
                        className="flex h-40 flex-col items-center justify-center gap-3 text-muted-foreground"
                      >
                        <Users
                          className="size-7 opacity-50"
                          strokeWidth={1.5}
                        />
                        {empty}
                      </div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <DatabaseListPagination
            label="会话分页"
            total={rows.length}
            page={current}
            pageSize={size}
            onPage={setPage}
            onPageSize={(value) => {
              setSize(value);
              setPage(1);
            }}
          />
        </div>
      </div>
      <DeleteConfirmDialog
        open={!!pending}
        title="终止会话"
        label={`终止会话 ${pending?.values.id}`}
        hint="将断开该连接并中断正在执行的语句，未提交的事务可能回滚。"
        confirmText="确认终止"
        loadingText="终止中…"
        loading={terminating}
        onOpenChange={() => setPending(null)}
        onConfirm={terminate}
      >
        确认终止会话 {pending?.values.id}（{pending?.values.user} ·{" "}
        {pending?.values.host}）？
      </DeleteConfirmDialog>
      <Dialog
        open={!!detail}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
      >
        {detail && (
          <MysqlSqlDetail title="会话详情" sql={detail.values.info}>
            <dl className="mysql-history-detail__facts">
              {fields
                .filter((c) => c.id !== "info")
                .map(({ id, label }) => (
                  <div key={id}>
                    <dt>{label}</dt>
                    <dd title={detail.values[id] || undefined}>
                      {id === "time" && detail.values.time
                        ? `${detail.values.time} 秒`
                        : cell(detail, id)}
                    </dd>
                  </div>
                ))}
            </dl>
            {!detail.values.info && (
              <p className="text-muted-foreground">当前无执行语句</p>
            )}
          </MysqlSqlDetail>
        )}
      </Dialog>
    </section>
  );
}
