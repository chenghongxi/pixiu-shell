import { lazy, Suspense, useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Database,
  Layers,
  LoaderCircle,
  RefreshCw,
  Search,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { errorMessage } from "@/lib/api";
import {
  DATABASE_ENGINES,
  databaseDriver,
  databaseEngineLabel,
  databaseInGroup,
  type DatabaseConnection,
  type DatabaseEngine,
} from "@/lib/databases";
import type { DatabaseConnectionsState } from "@/lib/use-database-connections";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { DeleteConfirmDialog } from "./DeleteConfirmDialog";
import { ObjectStorageFolderIcon } from "./ObjectStorageFolderIcon";
import { GroupPath } from "./GroupPath";
import { ResourceListNotice } from "./ResourceListNotice";
import { MysqlConnectionEditor } from "./databases/MysqlConnectionEditor";
const MysqlWorkspace = lazy(() =>
  import("./databases/MysqlWorkspace").then((module) => ({
    default: module.MysqlWorkspace,
  })),
);

export function DatabasesPage({
  enabled = true,
  state,
  tabSlot,
  actionSlot,
  onActivate,
}: {
  enabled?: boolean;
  state: DatabaseConnectionsState;
  tabSlot: HTMLDivElement | null;
  actionSlot: HTMLDivElement | null;
  onActivate: () => void;
}) {
  const { connections, active, editor, remove, loading, error, refresh } =
    state;
  const [keyword, setKeyword] = useState("");
  const [visitedWorkspace, setVisitedWorkspace] = useState(false);
  useEffect(() => {
    if (!active || visitedWorkspace) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) setVisitedWorkspace(true);
    });
    return () => {
      cancelled = true;
    };
  }, [active, visitedWorkspace]);
  const [notice, setNotice] = useState(true);
  const [engine, setEngine] = useState<DatabaseEngine | "all">("all");
  const [deleting, setDeleting] = useState(false);
  const [checking, setChecking] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<string[]>([]);
  const [pagination, setPagination] = useState({
    group: state.group,
    page: 1,
    jump: "1",
  });
  const [pageSize, setPageSize] = useState(10);
  const page = pagination.group === state.group ? pagination.page : 1;
  const jump = pagination.group === state.group ? pagination.jump : "1";
  const needle = keyword.trim().toLowerCase();
  const filtered = connections.filter(
    (item) =>
      databaseInGroup(item, state.group, state.groupBy) &&
      (engine === "all" || item.engine === engine) &&
      [
        item.name,
        item.address,
        item.username,
        item.database,
        item.group,
        item.note,
        databaseEngineLabel(item.engine),
      ].some((value) => value.toLowerCase().includes(needle)),
  );
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, pageCount);
  const selectedConnections = filtered.filter((item) =>
    selected.includes(item.id),
  );
  const pageNumbers = Array.from(
    { length: Math.min(5, pageCount) },
    (_, index) => Math.max(1, Math.min(safePage - 2, pageCount - 4)) + index,
  );
  function goToPage(value: number) {
    const next = Math.min(pageCount, Math.max(1, value));
    setPagination({ group: state.group, page: next, jump: String(next) });
  }
  async function testConnection(connection: DatabaseConnection) {
    if (checking.has(connection.id)) return;
    setChecking((current) => new Set(current).add(connection.id));
    try {
      await databaseDriver(connection.engine).test(connection);
      toast.success(`${connection.name} 连接成功`);
    } catch (value) {
      toast.error(errorMessage(value));
    } finally {
      setChecking((current) => {
        const next = new Set(current);
        next.delete(connection.id);
        return next;
      });
    }
  }
  async function deleteConnections() {
    if (!remove.length || deleting) return;
    setDeleting(true);
    let removed = 0;
    try {
      for (const connection of remove) {
        await databaseDriver(connection.engine).remove(connection.id);
        state.catalog.invalidate(connection.id);
        removed++;
        setSelected((current) => current.filter((id) => id !== connection.id));
        if (active?.id === connection.id) state.setActive(null);
      }
      state.setRemove([]);
      toast.success("连接已删除");
    } catch (value) {
      state.setRemove(remove.slice(removed));
      toast.error(errorMessage(value));
    } finally {
      await refresh();
      setDeleting(false);
    }
  }

  return (
    <>
      {active || visitedWorkspace ? (
        <Suspense
          fallback={
            active ? (
              <div className="table-empty" role="status">
                加载工作区...
              </div>
            ) : null
          }
        >
          <MysqlWorkspace
            state={state}
            enabled={enabled}
            tabSlot={tabSlot}
            actionSlot={actionSlot}
            onActivate={onActivate}
            onClose={() => state.setActive(null)}
          />
        </Suspense>
      ) : null}
      {!active ? (
        <>
          {notice ? (
            <ResourceListNotice onClose={() => setNotice(false)}>
              连接配置仅保存在本机。删除连接不会删除服务器上的数据库。
            </ResourceListNotice>
          ) : null}
          <div className="workspace-host-list mysql-list">
            <div className="workspace-stats">
              {[
                {
                  label: "数据库连接",
                  value: connections.length,
                  icon: <Database />,
                },
                {
                  label: "连接分组",
                  value: [...state.groups.keys()].filter(Boolean).length,
                  icon: (
                    <ObjectStorageFolderIcon className="storage-folder-icon" />
                  ),
                },
                {
                  label: "数据库类型",
                  value: new Set(connections.map((item) => item.engine)).size,
                  icon: <Layers />,
                },
                {
                  label: "TLS 连接",
                  value: connections.filter((item) => item.tls).length,
                  icon: <ShieldCheck />,
                },
              ].map((stat) => (
                <div key={stat.label}>
                  <span>
                    {stat.label}
                    <strong>{stat.value}</strong>
                  </span>
                  <span className="workspace-stats__icon" aria-hidden="true">
                    {stat.icon}
                  </span>
                </div>
              ))}
            </div>
            <div className="host-toolbar workspace-host-list-toolbar">
              {selectedConnections.length ? (
                <div className="host-toolbar__selected">
                  <span>已选 {selectedConnections.length} 项</span>
                  <button
                    type="button"
                    className="host-link"
                    onClick={() => setSelected([])}
                  >
                    清空
                  </button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => state.setRemove(selectedConnections)}
                  >
                    批量删除
                  </Button>
                </div>
              ) : (
                <div className="host-toolbar__links">
                  <button
                    type="button"
                    className="host-link"
                    onClick={() => state.openCreate()}
                  >
                    新增连接
                  </button>
                </div>
              )}
              <div className="host-toolbar__right">
                <div className="host-toolbar__fields">
                  <Select
                    value={engine}
                    onValueChange={(value) => {
                      setEngine(value as DatabaseEngine | "all");
                      goToPage(1);
                    }}
                  >
                    <SelectTrigger
                      className="host-pagination__size"
                      aria-label="筛选数据库类型"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent
                      className="host-pagination__size-content"
                      position="popper"
                      side="bottom"
                      align="start"
                      sideOffset={6}
                    >
                      <SelectItem className="text-xs" value="all">
                        全部类型
                      </SelectItem>
                      {DATABASE_ENGINES.map((item) => (
                        <SelectItem
                          key={item.id}
                          className="text-xs"
                          value={item.id}
                          disabled={!item.available}
                        >
                          {item.label}
                          {!item.available ? "（待接入）" : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <label className="host-filter">
                    <Search />
                    <SearchInput
                      aria-label="搜索数据库连接"
                      placeholder="请输入连接名称、地址或分组"
                      value={keyword}
                      onChange={(event) => {
                        setKeyword(event.target.value);
                        goToPage(1);
                      }}
                    />
                  </label>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    title="刷新连接"
                    aria-label="刷新连接"
                    disabled={loading}
                    onClick={() => void refresh()}
                  >
                    <RefreshCw
                      className={loading ? "animate-spin" : undefined}
                    />
                  </Button>
                </div>
              </div>
            </div>
            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            <div className="data-table-wrap">
              <div className="workspace-host-table-scroll">
                <table
                  className="data-table workspace-host-table mysql-table"
                  aria-label="数据库连接列表"
                >
                  <colgroup>
                    <col className="workspace-host-table__col-check" />
                    <col className="workspace-host-table__col-name" />
                    <col className="workspace-host-table__col-address" />
                    <col className="workspace-host-table__col-port" />
                    <col className="workspace-host-table__col-auth" />
                    <col className="workspace-host-table__col-group" />
                    <col className="workspace-host-table__col-actions" />
                  </colgroup>
                  <thead>
                    <tr>
                      <th className="workspace-host-table__check">
                        <input
                          type="checkbox"
                          aria-label="全选连接"
                          checked={
                            filtered.length > 0 &&
                            filtered.every((item) => selected.includes(item.id))
                          }
                          onChange={(event) =>
                            setSelected(
                              event.target.checked
                                ? filtered.map((item) => item.id)
                                : [],
                            )
                          }
                        />
                      </th>
                      <th>连接名称</th>
                      <th>地址</th>
                      <th className="workspace-host-table__port">端口</th>
                      <th>数据库类型</th>
                      <th>分组</th>
                      <th className="workspace-host-table__actions-head">
                        操作
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered
                      .slice((safePage - 1) * pageSize, safePage * pageSize)
                      .map((item) => (
                        <tr
                          key={item.id}
                          className="workspace-host-row"
                          data-selected={selected.includes(item.id)}
                          onDoubleClick={() =>
                            state.openResource(item, {
                              kind: "connection",
                              database: "",
                            })
                          }
                        >
                          <td className="workspace-host-table__check">
                            <input
                              type="checkbox"
                              aria-label={`选择 ${item.name}`}
                              checked={selected.includes(item.id)}
                              onChange={(event) =>
                                setSelected((current) =>
                                  event.target.checked
                                    ? [...current, item.id]
                                    : current.filter((id) => id !== item.id),
                                )
                              }
                            />
                          </td>
                          <td className="workspace-host-table__name">
                            <button
                              type="button"
                              className="workspace-host-table__name-link"
                              title={item.name}
                              onClick={() => state.setEditor(item)}
                            >
                              {item.name}
                            </button>
                          </td>
                          <td className="mono" title={item.address}>
                            {item.address}
                          </td>
                          <td className="workspace-host-table__port mono">
                            {item.port}
                          </td>
                          <td>{databaseEngineLabel(item.engine)}</td>
                          <td
                            className="workspace-host-table__group"
                            title={item.group}
                          >
                            <GroupPath path={item.group} />
                          </td>
                          <td>
                            <div className="workspace-host-table__actions">
                              <button
                                type="button"
                                className="host-link workspace-host-table__test"
                                disabled={checking.has(item.id)}
                                aria-label={`检测 ${item.name}`}
                                onClick={() => void testConnection(item)}
                              >
                                {checking.has(item.id) ? (
                                  <>
                                    <LoaderCircle className="animate-spin" />
                                    检测中
                                  </>
                                ) : (
                                  "检测连通性"
                                )}
                              </button>
                              <button
                                type="button"
                                className="host-link"
                                aria-label={`连接 ${item.name}`}
                                onClick={() =>
                                  state.openResource(item, {
                                    kind: "connection",
                                    database: "",
                                  })
                                }
                              >
                                连接
                              </button>
                              <button
                                type="button"
                                className="host-link"
                                aria-label={`编辑 ${item.name}`}
                                onClick={() => state.setEditor(item)}
                              >
                                编辑
                              </button>
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <button
                                    type="button"
                                    className="host-link workspace-host-more__trigger"
                                    aria-label={`更多 ${item.name}`}
                                  >
                                    更多
                                    <ChevronDown />
                                  </button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem
                                    aria-label={`删除 ${item.name}`}
                                    onSelect={() => state.setRemove([item])}
                                  >
                                    删除
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
              {!filtered.length ? (
                <div className="connection-empty">
                  <Database />
                  <h3>
                    {loading
                      ? "正在加载..."
                      : connections.length
                        ? "暂无匹配的连接"
                        : "准备好第一个数据库连接"}
                  </h3>
                  {!loading ? (
                    <p>
                      {connections.length
                        ? "当前分组或搜索条件下暂无连接。"
                        : "尚未保存数据库连接。"}
                    </p>
                  ) : null}
                  {!loading ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => state.openCreate()}
                    >
                      添加连接
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div
                  className="host-pagination workspace-host-pagination"
                  role="navigation"
                  aria-label="数据库连接列表分页"
                >
                  <span className="host-pagination__total">
                    共 {filtered.length} 条
                  </span>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label="上一页"
                    disabled={safePage <= 1}
                    onClick={() => goToPage(safePage - 1)}
                  >
                    <ChevronLeft />
                  </Button>
                  <div className="host-pagination__pages">
                    {pageNumbers.map((value) => (
                      <button
                        type="button"
                        key={value}
                        className="host-pagination__page"
                        data-active={value === safePage}
                        aria-current={value === safePage ? "page" : undefined}
                        onClick={() => goToPage(value)}
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label="下一页"
                    disabled={safePage >= pageCount}
                    onClick={() => goToPage(safePage + 1)}
                  >
                    <ChevronRight />
                  </Button>
                  <Select
                    value={String(pageSize)}
                    onValueChange={(value) => {
                      setPageSize(Number(value));
                      goToPage(1);
                    }}
                  >
                    <SelectTrigger
                      className="host-pagination__size"
                      aria-label="每页条数"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent
                      className="host-pagination__size-content"
                      position="popper"
                      side="bottom"
                      align="start"
                      sideOffset={6}
                    >
                      {[10, 20, 30, 50, 100].map((size) => (
                        <SelectItem key={size} value={String(size)}>
                          {size}条/页
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <label className="host-pagination__jump">
                    前往
                    <SearchInput
                      inputMode="numeric"
                      aria-label="跳转页码"
                      value={jump}
                      onChange={(event) =>
                        setPagination({
                          group: state.group,
                          page: safePage,
                          jump: event.target.value.replace(/[^0-9]/g, ""),
                        })
                      }
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          goToPage(Number(jump) || 1);
                        }
                      }}
                      onBlur={() => goToPage(Number(jump) || 1)}
                    />
                    页
                  </label>
                </div>
              )}
            </div>
          </div>
        </>
      ) : null}
      {enabled && editor ? (
        <MysqlConnectionEditor
          connection={
            "defaultGroup" in editor || editor.engine !== "mysql"
              ? undefined
              : { ...editor, engine: "mysql" }
          }
          defaultGroup={"defaultGroup" in editor ? editor.defaultGroup : ""}
          groups={[...state.groups.keys()].filter(Boolean)}
          onClose={() => state.setEditor(null)}
          onSaved={state.saved}
        />
      ) : null}
      <DeleteConfirmDialog
        open={enabled && remove.length > 0}
        loading={deleting}
        label={
          remove.length === 1
            ? `删除连接 ${remove[0].name}`
            : `删除 ${remove.length} 个连接`
        }
        hint="只删除本地连接配置和系统凭据，不删除服务器上的数据库。"
        onOpenChange={(open) => {
          if (!open && !deleting) state.setRemove([]);
        }}
        onConfirm={() => void deleteConnections()}
      >
        {remove.length === 1 ? (
          <>
            确定删除连接“<strong>{remove[0].name}</strong>”吗？
          </>
        ) : (
          <>
            确定删除所选的 <strong>{remove.length}</strong> 个连接吗？
          </>
        )}
      </DeleteConfirmDialog>
    </>
  );
}
