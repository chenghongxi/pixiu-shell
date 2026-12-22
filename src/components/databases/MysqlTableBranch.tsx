import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ContextMenu } from "radix-ui";
import {
  ChevronRight,
  Columns3,
  FolderTree,
  KeyRound,
  Link2,
  Table2,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { errorMessage } from "@/lib/api";
import {
  mysqlInspect,
  mysqlTableSql,
  quoteMysqlIdentifier,
  type DatabaseConnection,
  type DatabaseOpenOptions,
  type MysqlResult,
  type MysqlTableView,
} from "@/lib/databases";
import { downloadMysqlFile } from "@/lib/mysql-data";
import type { DatabaseConnectionsState } from "@/lib/use-database-connections";
import { Button } from "@/components/ui/button";
import { MysqlTreeBranch } from "./MysqlTreeBranch";

const groups = [
  { kind: "columns", label: "字段", icon: Columns3, nameColumn: "Field" },
  { kind: "indexes", label: "索引", icon: KeyRound, nameColumn: "Key_name" },
  {
    kind: "foreignKeys",
    label: "外键",
    icon: Link2,
    nameColumn: "Constraint_name",
  },
  { kind: "tableTriggers", label: "触发器", icon: Zap, nameColumn: "Name" },
  { kind: "partitions", label: "分区", icon: FolderTree, nameColumn: "Name" },
] as const;

function MetadataBranch({
  connectionId,
  database,
  table,
  depth,
  group,
  revision,
  onOpen,
}: {
  connectionId: string;
  database: string;
  table: string;
  depth: number;
  group: (typeof groups)[number];
  revision: number;
  onOpen: (view: MysqlTableView) => void;
}) {
  const [requested, setRequested] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    key: string;
    result?: MysqlResult;
    error?: string;
  }>();
  const key = JSON.stringify([
    connectionId,
    database,
    table,
    group.kind,
    revision,
    attempt,
  ]);
  const current = loaded?.key === key ? loaded : undefined;
  useEffect(() => {
    if (!requested) return;
    let cancelled = false;
    void mysqlInspect(connectionId, group.kind, database, table).then(
      (result) => {
        if (!cancelled) setLoaded({ key, result });
      },
      (error) => {
        if (!cancelled) setLoaded({ key, error: errorMessage(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [connectionId, database, table, group.kind, requested, key]);
  const result = current?.result;
  const column = result?.columns.indexOf(group.nameColumn) ?? -1;
  const names = [
    ...new Set(
      result?.rows.flatMap((row) => (row[column] ? [row[column]!] : [])) ?? [],
    ),
  ];
  const Icon = group.icon;
  return (
    <MysqlTreeBranch
      label={group.label}
      depth={depth}
      icon={<Icon />}
      selected={false}
      count={
        result ? `${names.length}${result.truncated ? "+" : ""}` : undefined
      }
      onSelect={() => onOpen(group.kind)}
      onExpand={() => setRequested(true)}
    >
      {current?.error ? (
        <div className="mysql-tree-status" role="alert">
          {current.error}
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setAttempt((value) => value + 1)}
          >
            重试
          </Button>
        </div>
      ) : !result ? (
        <div className="mysql-tree-status" role="status">
          加载中...
        </div>
      ) : !names.length ? (
        <div className="mysql-tree-status">暂无{group.label}</div>
      ) : (
        names.map((name) => (
          <button
            className="host-row"
            type="button"
            key={name}
            title={name}
            onClick={() => onOpen(group.kind)}
          >
            <Icon />
            <span>
              <strong>{name}</strong>
            </span>
          </button>
        ))
      )}
    </MysqlTreeBranch>
  );
}

function tableBranchPropsEqual(
  prev: Readonly<TableBranchProps>,
  next: Readonly<TableBranchProps>,
) {
  return (
    prev.table === next.table &&
    prev.database === next.database &&
    prev.connection.id === next.connection.id &&
    prev.depth === next.depth &&
    prev.selected === next.selected
  );
}

interface TableBranchProps {
  connection: DatabaseConnection;
  database: string;
  table: string;
  depth: number;
  selected: boolean;
  state: DatabaseConnectionsState;
  onNavigate: () => void;
}

export const MysqlTableBranch = memo(function MysqlTableBranch({
  connection,
  database,
  table,
  depth,
  selected,
  state,
  onNavigate,
}: TableBranchProps) {
  const stateRef = useRef(state);
  const onNavigateRef = useRef(onNavigate);
  useLayoutEffect(() => {
    stateRef.current = state;
    onNavigateRef.current = onNavigate;
  });
  const [revision, setRevision] = useState(0);
  const ddlBusy = useRef(false);
  const target = { kind: "table" as const, database, name: table };
  const qualified = `${quoteMysqlIdentifier(database)}.${quoteMysqlIdentifier(table)}`;
  function open(options?: DatabaseOpenOptions) {
    onNavigateRef.current();
    stateRef.current.openResource(connection, target, options);
  }
  function query(draft: string) {
    onNavigateRef.current();
    stateRef.current.openResource(connection, { kind: "query", database }, { draft });
  }
  function copy(text: string) {
    void navigator.clipboard
      .writeText(text)
      .catch((error) => toast.error(errorMessage(error)));
  }
  async function ddl(exportFile: boolean) {
    if (ddlBusy.current) return;
    ddlBusy.current = true;
    try {
      const result = await mysqlInspect(connection.id, "ddl", database, table);
      const index = result.columns.findIndex((name) => /^Create /i.test(name));
      const text = result.rows[0]?.[index];
      if (!text || result.truncated) throw new Error("未获取到完整的建表语句");
      if (exportFile) downloadMysqlFile(`${table}.sql`, `${text};\n`);
      else await navigator.clipboard.writeText(text);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      ddlBusy.current = false;
    }
  }
  const itemClass = "mysql-tree-menu-item";
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div className="mysql-table-node">
          <MysqlTreeBranch
            label={table}
            ariaLabel={`打开表 ${database}.${table}`}
            depth={depth}
            icon={<Table2 />}
            selected={selected}
            onSelect={() => open()}
          >
            {groups.map((group) => (
              <MetadataBranch
                key={group.kind}
                connectionId={connection.id}
                database={database}
                table={table}
                depth={depth + 1}
                group={group}
                revision={revision}
                onOpen={(view) => open({ view })}
              />
            ))}
          </MysqlTreeBranch>
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="dropdown-menu-content mysql-tree-menu">
          <ContextMenu.Item className={itemClass} onSelect={() => open()}>
            查看数据
          </ContextMenu.Item>
          <ContextMenu.Item
            className={itemClass}
            onSelect={() => open({ newTab: true })}
          >
            新标签页查看
          </ContextMenu.Item>
          <ContextMenu.Item
            className={itemClass}
            onSelect={() => open({ edit: true })}
          >
            编辑表结构
          </ContextMenu.Item>
          <ContextMenu.Item
            className={itemClass}
            onSelect={() => query(mysqlTableSql(database, table))}
          >
            新建查询
          </ContextMenu.Item>
          <ContextMenu.Item
            className={itemClass}
            onSelect={() => {
              setRevision((value) => value + 1);
              void stateRef.current.catalog.load(connection.id, database, true);
            }}
          >
            刷新
          </ContextMenu.Item>
          <ContextMenu.Item
            className={itemClass}
            onSelect={() => open({ view: "columns" })}
          >
            查看表结构
          </ContextMenu.Item>
          <ContextMenu.Item
            className={itemClass}
            onSelect={() => open({ view: "ddl" })}
          >
            查看 DDL
          </ContextMenu.Item>
          <ContextMenu.Item
            className={itemClass}
            onSelect={() => void ddl(true)}
          >
            导出建表 SQL
          </ContextMenu.Item>
          <ContextMenu.Separator className="mysql-tree-menu-separator" />
          <ContextMenu.Sub>
            <ContextMenu.SubTrigger className={itemClass}>
              复制
              <ChevronRight />
            </ContextMenu.SubTrigger>
            <ContextMenu.Portal>
              <ContextMenu.SubContent className="dropdown-menu-content mysql-tree-menu">
                <ContextMenu.Item
                  className={itemClass}
                  onSelect={() => copy(table)}
                >
                  表名
                </ContextMenu.Item>
                <ContextMenu.Item
                  className={itemClass}
                  onSelect={() => copy(qualified)}
                >
                  完整表名
                </ContextMenu.Item>
                <ContextMenu.Item
                  className={itemClass}
                  onSelect={() => copy(mysqlTableSql(database, table))}
                >
                  SELECT 语句
                </ContextMenu.Item>
                <ContextMenu.Item
                  className={itemClass}
                  onSelect={() => void ddl(false)}
                >
                  建表语句
                </ContextMenu.Item>
              </ContextMenu.SubContent>
            </ContextMenu.Portal>
          </ContextMenu.Sub>
          <ContextMenu.Sub>
            <ContextMenu.SubTrigger className={`${itemClass} text-destructive`}>
              危险操作
              <ChevronRight />
            </ContextMenu.SubTrigger>
            <ContextMenu.Portal>
              <ContextMenu.SubContent className="dropdown-menu-content mysql-tree-menu">
                <ContextMenu.Item
                  className={`${itemClass} text-destructive`}
                  onSelect={() => query(`TRUNCATE TABLE ${qualified};`)}
                >
                  清空表
                </ContextMenu.Item>
                <ContextMenu.Item
                  className={`${itemClass} text-destructive`}
                  onSelect={() => query(`DROP TABLE ${qualified};`)}
                >
                  删除表
                </ContextMenu.Item>
              </ContextMenu.SubContent>
            </ContextMenu.Portal>
          </ContextMenu.Sub>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}, tableBranchPropsEqual);
