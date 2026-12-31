import type { Host, Target } from "./api";
import type { DatabaseConnection, DatabaseTarget, MysqlTableView } from "./databases";
import { terminalGroups, type TerminalLayout } from "./terminal-layout";

export interface MysqlTabRef {
  id: string;
  connectionId: string;
  target: DatabaseTarget | { kind: "history"; database: string; name?: never };
  title: string;
  view: MysqlTableView;
}

export interface MysqlTab extends MysqlTabRef {
  sql: string;
  dirty: boolean;
  dataDirty: boolean;
  execution?: { id: string; elapsed: () => number };
  viewRevision: number;
  offline?: boolean;
}

export interface WorkspaceLayout {
  terminals: { id: string; hostId: string | null }[];
  layout: TerminalLayout | null;
  active: string;
  mysql: MysqlTabRef[];
  selected: string;
  databaseFocused: boolean;
  panels: {
    files: boolean;
    monitor: boolean;
    mysqlMonitor: boolean;
    ai: boolean;
    width: number;
    sidebarHidden: boolean;
    sidebarWidth: number;
  };
}

export function workspaceLayout(
  sessions: { id: string; target: Target }[],
  tabs: MysqlTab[],
  state: Omit<WorkspaceLayout, "terminals" | "mysql">,
): WorkspaceLayout {
  return {
    ...state,
    terminals: sessions.map(({ id, target }) => ({
      id, hostId: target.mode === "shell" ? null : target.id,
    })),
    mysql: tabs.map(({ id, connectionId, target, title, view }) => ({
      id, connectionId, title, view,
      target: target.kind === "history"
        ? { kind: target.kind, database: target.database }
        : { kind: target.kind, database: target.database, name: target.name, category: target.category },
    })),
  };
}

export function resolveWorkspace(snapshot: WorkspaceLayout, hosts: Host[], connections: DatabaseConnection[]) {
  const terminals = snapshot.terminals.map((tab) => ({
    ...tab,
    host: hosts.find((host) => host.id === tab.hostId),
  }));
  const mysql = snapshot.mysql.map((tab) => ({
    tab,
    connection: connections.find((db) => db.id === tab.connectionId),
  }));
  return { snapshot, terminals, mysql };
}

export type ResolvedWorkspace = ReturnType<typeof resolveWorkspace>;

export function restoreTerminals(tree: TerminalLayout | null, ids: Map<string, string>) {
  function restore(node: TerminalLayout): TerminalLayout | null {
    if (node.kind === "group") {
      const tabs = node.tabs.flatMap((id) => ids.get(id) ?? []);
      return tabs.length ? { ...node, tabs, active: ids.get(node.active) ?? tabs[0] } : null;
    }
    const first = restore(node.first);
    const second = restore(node.second);
    return first && second ? { ...node, first, second } : first ?? second;
  }
  const layout = tree && restore(tree);
  return { layout, fallback: terminalGroups(layout)[0]?.active };
}
