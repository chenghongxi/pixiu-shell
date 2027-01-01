import {
  Database,
  Eye,
  FunctionSquare,
  LoaderCircle,
  Table2,
  Timer,
  Workflow,
  Zap,
} from "lucide-react";
import { catalogKey } from "@/lib/use-mysql-catalog";
import type { DatabaseConnectionsState } from "@/lib/use-database-connections";
import {
  databaseObjectCategories,
  type DatabaseConnection,
  type DatabaseTarget,
} from "@/lib/databases";
import { MysqlTreeBranch as ResourceBranch } from "./MysqlTreeBranch";
import { MysqlTableBranch } from "./MysqlTableBranch";

const categoryIcons = {
  table: Table2,
  view: Eye,
  procedure: Workflow,
  function: FunctionSquare,
  trigger: Zap,
  event: Timer,
};

function CatalogLoading() {
  return (
    <span className="mysql-tree-status flex items-center gap-1" role="status">
      <LoaderCircle className="size-3 animate-spin" />
      加载中
    </span>
  );
}

function DatabaseBranch({
  connection,
  depth,
  database,
  state,
  onNavigate,
}: {
  connection: DatabaseConnection;
  depth: number;
  database: string;
  state: DatabaseConnectionsState;
  onNavigate: () => void;
}) {
  const entry = state.catalog.entries[catalogKey(connection.id, database)];
  const selection =
    state.selection?.connectionId === connection.id
      ? state.selection.target
      : null;
  const here = selection?.database === database;
  const reveal = here ? JSON.stringify(selection) : "";
  function open(target: DatabaseTarget) {
    onNavigate();
    state.openResource(connection, target);
  }
  return (
    <ResourceBranch
      label={database}
      depth={depth}
      icon={<Database />}
      selected={here && selection?.kind === "database" && !selection.category}
      reveal={reveal}
      onSelect={() => open({ kind: "database", database })}
      onExpand={() => void state.catalog.load(connection.id, database)}
    >
      {entry?.loading && <CatalogLoading />}
      {entry?.data
        ? databaseObjectCategories.filter(({kind}) => connection.engine !== "postgresql" || kind !== "event").map(({ kind, label, type }) => {
            const Icon = categoryIcons[kind];
            const objects = entry.data!.rows.filter(
              (row) =>
                row[1] === type ||
                (kind === "view" && row[1] === "SYSTEM VIEW"),
            );
            const within =
              here &&
              (selection?.kind === kind || selection?.category === kind);
            return (
              <ResourceBranch
                key={kind}
                label={label}
                depth={depth + 1}
                icon={<Icon />}
                count={`${objects.length}${entry.data!.truncated ? "+" : ""}`}
                selected={
                  here &&
                  selection?.kind === "database" &&
                  selection.category === kind
                }
                reveal={within ? reveal : ""}
                onSelect={() =>
                  open({ kind: "database", database, category: kind })
                }
              >
                {objects.map(([name]) =>
                  name && kind === "table" ? (
                    <MysqlTableBranch
                      key={name}
                      connection={connection}
                      database={database}
                      table={name}
                      depth={depth + 2}
                      selected={
                        here &&
                        selection?.kind === kind &&
                        selection.name === name
                      }
                      state={state}
                      onNavigate={onNavigate}
                    />
                  ) : name ? (
                    <button
                      key={name}
                      type="button"
                      className={`host-row ${here && selection?.kind === kind && selection.name === name ? "selected" : ""}`}
                      title={`${database}.${name}`}
                      aria-label={`打开${label} ${database}.${name}`}
                      aria-current={
                        here &&
                        selection?.kind === kind &&
                        selection.name === name
                          ? "page"
                          : undefined
                      }
                      onClick={() => open({ kind, database, name })}
                    >
                      <Icon />
                      <span>
                        <strong>{name}</strong>
                      </span>
                    </button>
                  ) : null,
                )}
              </ResourceBranch>
            );
          })
        : null}
    </ResourceBranch>
  );
}

export function MysqlResourceTree({
  connection,
  depth,
  state,
  onNavigate,
}: {
  connection: DatabaseConnection;
  depth: number;
  state: DatabaseConnectionsState;
  onNavigate: () => void;
}) {
  const selection =
    state.selection?.connectionId === connection.id
      ? state.selection.target
      : null;
  const entry = state.catalog.entries[catalogKey(connection.id)];
  function open(target: DatabaseTarget) {
    onNavigate();
    state.openResource(connection, target);
  }
  return (
    <ResourceBranch
      label={connection.name}
      depth={depth}
      icon={<Database />}
      selected={selection?.kind === "connection"}
      reveal={selection ? JSON.stringify(selection) : ""}
      onSelect={() => open({ kind: "connection", database: "" })}
      onExpand={() => void state.catalog.load(connection.id)}
    >
      {entry?.loading && <CatalogLoading />}
      {state
        .databaseRows(connection.id)
        .map(([database]) =>
          database ? (
            <DatabaseBranch
              key={database}
              connection={connection}
              depth={depth + 1}
              database={database}
              state={state}
              onNavigate={onNavigate}
            />
          ) : null,
        )}
    </ResourceBranch>
  );
}
