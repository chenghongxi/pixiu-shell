import { useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronsUpDown,
  ChevronDown,
  ChevronRight,
  FileCode2,
  LoaderCircle,
  RefreshCw,
  Search,
} from "lucide-react";
import { toast } from "sonner";
import { errorMessage } from "@/lib/api";
import {
  compareMysqlCounts,
  databaseObjectCategory,
  databaseObjectCategories,
  formatMysqlCount,
  isMysqlSystemDatabase,
  mysqlCsv,
  mysqlInspect,
  quoteMysqlIdentifier,
  type DatabaseConnection,
  type DatabaseTarget,
} from "@/lib/databases";
import { catalogKey } from "@/lib/use-mysql-catalog";
import type { DatabaseConnectionsState } from "@/lib/use-database-connections";
import { downloadMysqlFile } from "@/lib/mysql-data";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { DatabaseListPagination } from "./DatabaseListPagination";
import {
  MysqlListSettings,
  type MysqlListAppearance,
  type MysqlListColumn,
} from "./MysqlListSettings";
import { MysqlTableEditor } from "./MysqlTableEditor";
import { MysqlTableInspector, type MysqlProperty } from "./MysqlTableInspector";

type Row = (string | null)[];
const databaseColumns: MysqlListColumn[] = [
  { id: "name", label: "数据库名称", width: 220 },
  { id: "charset", label: "字符集", width: 120 },
  { id: "collation", label: "排序规则", width: 190 },
  { id: "tableCount", label: "表数量", width: 110 },
  { id: "sizeBytes", label: "占用空间", width: 130 },
];
const tableColumns: MysqlListColumn[] = [
  { id: "name", label: "表名", width: 220 },
  { id: "engine", label: "引擎", width: 100 },
  { id: "estimatedRows", label: "行数（约）", width: 110 },
  { id: "sizeBytes", label: "体积", width: 110 },
  { id: "createdAt", label: "创建时间", width: 168 },
  { id: "comment", label: "注释", width: 200 },
];
const objectColumns: MysqlListColumn[] = [
  { id: "name", label: "名称", width: 220 },
  { id: "kind", label: "类型", width: 110 },
  { id: "createdAt", label: "创建时间", width: 168 },
  { id: "comment", label: "注释", width: 200 },
];
const rowKey = (row: Row) => JSON.stringify([row[0], row[1]]);

export function MysqlCatalogPanel({
  connection,
  target,
  state,
  enabled,
  shown = true,
  onOpen,
}: {
  connection: DatabaseConnection;
  target: DatabaseTarget;
  state: DatabaseConnectionsState;
  enabled: boolean;
  shown?: boolean;
  onOpen: (
    target: DatabaseTarget,
    draft?: string,
    view?: "data" | "columns" | "ddl",
  ) => void;
}) {
  const [keyword, setKeyword] = useState("");
  const [pagination, setPagination] = useState({ key: "", page: 1, size: 10 });
  const pageSize = pagination.size;
  const [inspecting, setInspecting] = useState<{
    name: string;
    tab: MysqlProperty;
  } | null>(null);
  const [sort, setSort] = useState<"none" | "ascending" | "descending">("none");
  const [selection, setSelection] = useState({
    key: "",
    ids: new Set<string>(),
  });
  const [columnSettings, setColumnSettings] = useState<
    Record<string, { order: string[]; hidden: Set<string> }>
  >({});
  const [appearance, setAppearance] = useState<MysqlListAppearance>({
    stripe: true,
    border: false,
    header: false,
  });
  const [editing, setEditing] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const exportBusy = useRef(false);
  const isConnection = target.kind === "connection";
  const database = isConnection ? "" : target.database;
  const entry = state.catalog.entries[catalogKey(connection.id, database)];
  const data = entry?.data;
  const rows = isConnection
    ? state.databaseRows(connection.id)
    : (data?.rows ?? []);
  const category = target.category ?? (isConnection ? undefined : "table");
  const tableList = !isConnection && category === "table";
  const mode = isConnection ? "database" : tableList ? "table" : "object";
  const definitions = isConnection
    ? databaseColumns
    : tableList
      ? tableColumns
      : objectColumns;
  const setting = columnSettings[mode];
  const columns = setting
    ? setting.order.flatMap((id) =>
        definitions.filter((column) => column.id === id),
      )
    : definitions;
  const hidden = setting?.hidden ?? new Set<string>();
  const shownColumns = columns.filter((column) => !hidden.has(column.id));
  const raw = (row: Row, column: string) =>
    row[data?.columns.indexOf(column) ?? -1] ?? null;
  const value = (row: Row, column: string) => {
    if (column === "name") return row[0] ?? "—";
    if (column === "kind")
      return databaseObjectCategory(row[1])?.label ?? row[1] ?? "—";
    const text = raw(row, column);
    if (column === "comment") return text?.trim() ? text : "-";
    if (column === "sizeBytes")
      return text !== null && Number.isFinite(Number(text))
        ? `${(Number(text) / 1048576).toFixed(2)} MB`
        : "—";
    if (column === "estimatedRows" || column === "tableCount")
      return formatMysqlCount(text);
    return text || "—";
  };
  const filterKey = JSON.stringify([keyword, category, sort]);
  const selectionKey = JSON.stringify([category, keyword]);
  if (selection.key && selection.key !== selectionKey)
    setSelection({ key: selectionKey, ids: new Set() });
  const filtered = rows.filter((row) => {
    const object = databaseObjectCategory(row[1]);
    const searchValues = isConnection
      ? [row[0], raw(row, "charset"), raw(row, "collation")]
      : [row[0]];
    return (
      (isConnection || !category || object?.kind === category) &&
      searchValues.some((text) =>
        text?.toLowerCase().includes(keyword.trim().toLowerCase()),
      )
    );
  });
  if (sort !== "none")
    filtered.sort((a, b) => {
      const left = raw(a, "sizeBytes");
      const right = raw(b, "sizeBytes");
      const compared = compareMysqlCounts(left, right);
      // Missing metadata remains last in either direction.
      return left === null || right === null || sort === "ascending"
        ? compared
        : -compared;
    });
  const page = Math.min(
    pagination.key === filterKey ? pagination.page : 1,
    Math.max(1, Math.ceil(filtered.length / pageSize)),
  );
  const visible = filtered.slice((page - 1) * pageSize, page * pageSize);
  const selected =
    selection.key === selectionKey ? selection.ids : new Set<string>();
  const selectedRows = filtered.filter((row) => selected.has(rowKey(row)));
  const allChecked =
    visible.length > 0 && visible.every((row) => selected.has(rowKey(row)));
  const someChecked = visible.some((row) => selected.has(rowKey(row)));
  const refresh = () => void state.catalog.load(connection.id, database, true);
  const query = (sql?: string, db = database) =>
    onOpen({ kind: "query", database: db }, sql);
  function openRow(row: Row, view?: "data" | "columns" | "ddl") {
    const name = row[0];
    if (!name) return;
    if (isConnection) onOpen({ kind: "database", database: name });
    else {
      const object = databaseObjectCategory(row[1]);
      if (object)
        onOpen({ kind: object.kind, database, name }, undefined, view);
    }
  }
  function create() {
    query(
      isConnection
        ? "CREATE DATABASE `new_database` CHARACTER SET utf8mb4;"
        : `CREATE TABLE ${quoteMysqlIdentifier(database)}.\`new_table\` (\n  \`id\` BIGINT NOT NULL AUTO_INCREMENT,\n  PRIMARY KEY (\`id\`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`,
    );
  }
  function changeSelection(keys: string[], checked: boolean) {
    const next = new Set(selected);
    for (const key of keys) {
      if (checked) next.add(key);
      else next.delete(key);
    }
    setSelection({ key: selectionKey, ids: next });
  }
  function updateColumns(order: string[], nextHidden = hidden) {
    setColumnSettings((current) => ({
      ...current,
      [mode]: { order, hidden: nextHidden },
    }));
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("已复制");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function exportDdl(row: Row) {
    if (exportBusy.current) return;
    exportBusy.current = true;
    setExporting(true);
    try {
      const result = await mysqlInspect(
        connection.id,
        "ddl",
        database,
        row[0] ?? "",
      );
      const index = result.columns.findIndex((name) => /^Create /i.test(name));
      const ddl = result.rows[0]?.[index];
      if (!ddl || result.truncated) throw new Error("未获取到完整的建表语句");
      downloadMysqlFile(`${row[0]}.sql`, `${ddl};\n`);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      exportBusy.current = false;
      setExporting(false);
    }
  }

  return (
    <section
      aria-label={isConnection ? "连接概览" : `数据库对象 ${database}`}
      className="mysql-catalog-panel"
    >
      <header className="mysql-object-heading">
        <div className="mysql-object-heading__context">
          <nav className="mysql-object-heading__path" aria-label="数据库路径">
            <button
              type="button"
              title={
                isConnection
                  ? connection.name
                  : `返回连接概览：${connection.name}`
              }
              aria-current={isConnection ? "page" : undefined}
              onClick={() => {
                if (!isConnection) onOpen({ kind: "connection", database: "" });
              }}
            >
              {connection.name}
            </button>
            {isConnection ? null : (
              <>
                <ChevronRight aria-hidden="true" />
                <strong title={database} aria-current="page">
                  {database}
                </strong>
              </>
            )}
          </nav>
          <span className="mysql-object-heading__count">
            {isConnection
              ? "数据库"
              : (databaseObjectCategories.find((item) => item.kind === category)
                  ?.label ?? "对象")}
            <span>
              {filtered.length}
              {data?.truncated ? "+" : ""}
            </span>
          </span>
        </div>
        <Button variant="outline" size="sm" onClick={() => query()}>
          <FileCode2 />
          SQL 控制台
        </Button>
      </header>
      <div className="mysql-object-layout">
        <div className="mysql-catalog-list flex-1">
          <div className="mysql-list-toolbar">
            <div className="mysql-list-toolbar__left">
              {isConnection || !category || tableList ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="mysql-create-button"
                  onClick={create}
                >
                  {isConnection ? "新建库" : "创建表"}
                </Button>
              ) : null}
            </div>
            <form
              className="mysql-list-toolbar__right"
              onSubmit={(event) => {
                event.preventDefault();
                setPagination((current) => ({
                  ...current,
                  key: filterKey,
                  page: 1,
                }));
              }}
            >
              <SearchInput
                className="mysql-list-search"
                placeholder={
                  isConnection
                    ? "搜索数据库名称 / 字符集 / 排序规则"
                    : tableList
                      ? "请输入表名"
                      : "搜索数据库对象"
                }
                aria-label={isConnection ? "搜索数据库" : "搜索数据库对象"}
                value={keyword}
                onChange={(event) => {
                  const keyword = event.target.value;
                  setKeyword(keyword);
                  setPagination((current) => ({
                    ...current,
                    key: JSON.stringify([keyword, category, sort]),
                    page: 1,
                  }));
                  setSelection({ key: "", ids: new Set() });
                }}
              />
              <Button
                type="submit"
                variant="ghost"
                size="icon-sm"
                className="mysql-list-tool"
                title="搜索"
                aria-label="搜索"
              >
                <Search />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="mysql-list-tool"
                title="刷新资源"
                aria-label="刷新资源"
                disabled={entry?.loading}
                onClick={refresh}
              >
                <RefreshCw className={entry?.loading ? "animate-spin" : ""} />
              </Button>
              <MysqlListSettings
                columns={columns}
                hidden={hidden}
                onHidden={(id, checked) => {
                  const next = new Set(hidden);
                  if (checked) next.add(id);
                  else next.delete(id);
                  updateColumns(
                    columns.map((column) => column.id),
                    next,
                  );
                }}
                onMove={(id, offset) => {
                  const order = columns.map((column) => column.id);
                  const index = order.indexOf(id);
                  const next = index + offset;
                  if (next >= 0 && next < order.length) {
                    order.splice(next, 0, order.splice(index, 1)[0]);
                    updateColumns(order);
                  }
                }}
                appearance={appearance}
                onAppearance={(key, checked) =>
                  setAppearance((current) => ({ ...current, [key]: checked }))
                }
              />
            </form>
          </div>
          {entry?.error ? (
            <Alert variant="destructive" className="mb-3">
              <AlertDescription>
                {entry.error}
                <Button variant="ghost" size="sm" onClick={refresh}>
                  重试
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {data?.truncated ? (
            <p role="status" className="mb-3 text-muted-foreground">
              对象列表已截断，当前仅显示已返回的资源。
            </p>
          ) : null}
          <div className="mysql-catalog-viewport">
            <div className="mysql-catalog-frame">
              {selectedRows.length ? (
                <div className="mysql-catalog-selection" role="status">
                  <span>已选 {selectedRows.length} 项</span>
                  <button
                    type="button"
                    className="host-link"
                    onClick={() =>
                      void copy(selectedRows.map((row) => row[0]).join("\n"))
                    }
                  >
                    复制名称
                  </button>
                  <button
                    type="button"
                    className="host-link"
                    onClick={() =>
                      downloadMysqlFile(
                        `${database || connection.name}-catalog.csv`,
                        mysqlCsv({
                          columns: shownColumns.map((column) => column.label),
                          rows: selectedRows.map((row) =>
                            shownColumns.map((column) => value(row, column.id)),
                          ),
                          affectedRows: "0",
                          lastInsertId: null,
                          elapsedMs: 0,
                          truncated: false,
                          hasMore: false,
                        }),
                      )
                    }
                  >
                    导出选中 CSV
                  </button>
                  <button
                    type="button"
                    className="host-link"
                    onClick={() =>
                      setSelection({ key: selectionKey, ids: new Set() })
                    }
                  >
                    取消选择
                  </button>
                </div>
              ) : null}
              <div className="data-table-wrap">
                <table
                  className="data-table mysql-table mysql-catalog-table"
                  data-stripe={appearance.stripe}
                  data-grid-border={appearance.border}
                  data-header-background={appearance.header}
                  style={{
                    minWidth: shownColumns.reduce(
                      (width, column) => width + column.width,
                      tableList ? 210 : 170,
                    ),
                  }}
                  aria-label={
                    isConnection ? "连接数据库列表" : "数据库对象列表"
                  }
                  aria-busy={entry?.loading}
                >
                  <colgroup>
                    <col style={{ width: 30 }} />
                    {shownColumns.map((column) => (
                      <col key={column.id} style={{ width: column.width }} />
                    ))}
                    <col style={{ width: tableList ? 180 : 140 }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th
                        scope="col"
                        className="mysql-catalog-table__selection"
                      >
                        <input
                          type="checkbox"
                          aria-label="全选当前页"
                          checked={allChecked}
                          ref={(element) => {
                            if (element)
                              element.indeterminate =
                                someChecked && !allChecked;
                          }}
                          disabled={!visible.length}
                          onChange={(event) =>
                            changeSelection(
                              visible.map(rowKey),
                              event.target.checked,
                            )
                          }
                        />
                      </th>
                      {shownColumns.map((column) => (
                        <th
                          key={column.id}
                          scope="col"
                          aria-sort={
                            column.id === "sizeBytes" ? sort : undefined
                          }
                        >
                          {column.id === "sizeBytes" ? (
                            <button
                              type="button"
                              className="mysql-catalog-sort"
                              aria-label={`按${column.label}排序`}
                              onClick={() => {
                                const next =
                                  sort === "none"
                                    ? "ascending"
                                    : sort === "ascending"
                                      ? "descending"
                                      : "none";
                                setSort(next);
                                setPagination((current) => ({
                                  ...current,
                                  key: JSON.stringify([
                                    keyword,
                                    category,
                                    next,
                                  ]),
                                  page: 1,
                                }));
                              }}
                            >
                              {column.label}
                              {sort === "none" ? (
                                <ChevronsUpDown />
                              ) : sort === "ascending" ? (
                                <ArrowUp />
                              ) : (
                                <ArrowDown />
                              )}
                            </button>
                          ) : (
                            column.label
                          )}
                        </th>
                      ))}
                      <th scope="col">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((row) => {
                      const object = databaseObjectCategory(row[1]);
                      const name = row[0] ?? "";
                      const qualified = `${quoteMysqlIdentifier(database)}.${quoteMysqlIdentifier(name)}`;
                      const readOnly = isMysqlSystemDatabase(
                        isConnection ? name : database,
                      );
                      return (
                        <tr
                          key={rowKey(row)}
                          data-selected={
                            selected.has(rowKey(row)) ||
                            inspecting?.name === name
                          }
                          onClick={(event) => {
                            // Portal menu events must not select the underlying row.
                            if (
                              !event.currentTarget.contains(
                                event.target as Node,
                              )
                            )
                              return;
                            if (
                              (event.target as HTMLElement).closest(
                                "button, input, a",
                              )
                            )
                              return;
                            if (
                              object?.kind === "table" ||
                              object?.kind === "view"
                            )
                              setInspecting({ name, tab: "overview" });
                          }}
                          onDoubleClick={(event) => {
                            if (
                              !event.currentTarget.contains(
                                event.target as Node,
                              )
                            )
                              return;
                            if (
                              (event.target as HTMLElement).closest(
                                "input, .mysql-catalog-table__actions",
                              )
                            )
                              return;
                            openRow(row, "data");
                          }}
                        >
                          <td className="mysql-catalog-table__selection">
                            <input
                              type="checkbox"
                              aria-label={`选择 ${name}`}
                              checked={selected.has(rowKey(row))}
                              onChange={(event) =>
                                changeSelection(
                                  [rowKey(row)],
                                  event.target.checked,
                                )
                              }
                            />
                          </td>
                          {shownColumns.map((column) => (
                            <td
                              key={column.id}
                              title={
                                column.id === "estimatedRows"
                                  ? (raw(row, column.id) ?? "")
                                  : value(row, column.id)
                              }
                            >
                              {column.id === "name" ? (
                                <button
                                  type="button"
                                  className="host-link"
                                  title={name}
                                  aria-label={
                                    isConnection
                                      ? `打开数据库 ${name}`
                                      : `打开${object?.label ?? "对象"} ${database}.${name}`
                                  }
                                  onClick={() => {
                                    if (
                                      !isConnection &&
                                      (object?.kind === "table" ||
                                        object?.kind === "view")
                                    )
                                      setInspecting({ name, tab: "overview" });
                                    else openRow(row, "data");
                                  }}
                                >
                                  {name}
                                </button>
                              ) : (
                                value(row, column.id)
                              )}
                            </td>
                          ))}
                          <td>
                            <div className="mysql-catalog-table__actions">
                              <button
                                type="button"
                                className="host-link"
                                onClick={() => openRow(row, "data")}
                              >
                                {isConnection ? "管理" : "查看"}
                              </button>
                              {object?.kind === "table" && !isConnection ? (
                                <button
                                  type="button"
                                  className="host-link"
                                  disabled={readOnly}
                                  onClick={() => setEditing(name)}
                                >
                                  编辑
                                </button>
                              ) : null}
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <button
                                    type="button"
                                    className="host-link mysql-catalog-more"
                                    aria-label={`更多 ${name}`}
                                  >
                                    更多
                                    <ChevronDown />
                                  </button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem
                                    onSelect={() =>
                                      query(
                                        undefined,
                                        isConnection ? name : database,
                                      )
                                    }
                                  >
                                    SQL 控制台
                                  </DropdownMenuItem>
                                  {!isConnection &&
                                  (object?.kind === "table" ||
                                    object?.kind === "view") ? (
                                    <>
                                      <DropdownMenuItem
                                        onSelect={() =>
                                          setInspecting({
                                            name,
                                            tab: "columns",
                                          })
                                        }
                                      >
                                        表结构
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        onSelect={() =>
                                          setInspecting({ name, tab: "ddl" })
                                        }
                                      >
                                        DDL
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        disabled={exporting}
                                        onSelect={() => void exportDdl(row)}
                                      >
                                        导出结构 SQL
                                      </DropdownMenuItem>
                                    </>
                                  ) : null}
                                  <DropdownMenuItem
                                    onSelect={() => void copy(name)}
                                  >
                                    复制名称
                                  </DropdownMenuItem>
                                  {!isConnection && object?.kind === "table" ? (
                                    <DropdownMenuItem
                                      disabled={readOnly}
                                      onSelect={() =>
                                        query(`TRUNCATE TABLE ${qualified};`)
                                      }
                                    >
                                      清空表
                                    </DropdownMenuItem>
                                  ) : null}
                                  {isConnection || object ? (
                                    <DropdownMenuItem
                                      disabled={readOnly}
                                      onSelect={() =>
                                        query(
                                          isConnection
                                            ? `DROP DATABASE ${quoteMysqlIdentifier(name)};`
                                            : `DROP ${object!.kind.toUpperCase()} ${qualified};`,
                                          isConnection ? "" : database,
                                        )
                                      }
                                    >
                                      {isConnection
                                        ? "删除库"
                                        : `删除${object?.label}`}
                                    </DropdownMenuItem>
                                  ) : null}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {!visible.length ? (
                      <tr>
                        <td colSpan={shownColumns.length + 2}>
                          <div className="table-empty">
                            {entry?.loading ? (
                              <span
                                role="status"
                                className="inline-flex items-center gap-2"
                              >
                                <LoaderCircle className="size-3 animate-spin" />
                                正在加载...
                              </span>
                            ) : keyword.trim() ? (
                              "暂无匹配结果"
                            ) : isConnection ? (
                              "暂无可访问的数据库"
                            ) : (
                              "暂无对象"
                            )}
                          </div>
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={shownColumns.length + 2}>
                        <DatabaseListPagination
                          total={filtered.length}
                          page={page}
                          pageSize={pageSize}
                          label={
                            isConnection ? "数据库列表分页" : "对象列表分页"
                          }
                          onPage={(next) =>
                            setPagination({
                              ...pagination,
                              key: filterKey,
                              page: next,
                            })
                          }
                          onPageSize={(size) => {
                            setPagination({ key: filterKey, page: 1, size });
                          }}
                        />
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          </div>
        </div>
        {inspecting && (
          <MysqlTableInspector
            key={`${inspecting.name}:${inspecting.tab}`}
            connectionId={connection.id}
            database={database}
            table={inspecting.name}
            initialTab={inspecting.tab}
            enabled={enabled}
            onClose={() => setInspecting(null)}
            onEdit={() => setEditing(inspecting.name)}
          />
        )}
      </div>
      {shown && editing !== null ? (
        <MysqlTableEditor
          connectionId={connection.id}
          database={database}
          table={editing}
          onClose={() => setEditing(null)}
          onApply={(sql) => {
            setEditing(null);
            query(sql);
          }}
        />
      ) : null}
    </section>
  );
}
