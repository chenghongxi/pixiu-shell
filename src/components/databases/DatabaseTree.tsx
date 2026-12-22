import { ChevronDown, Tag } from "lucide-react";
import type { CSSProperties, MouseEvent } from "react";
import { ObjectStorageFolderIcon } from "../ObjectStorageFolderIcon";
import { type DatabaseConnection } from "@/lib/databases";
import type { DatabaseConnectionsState } from "@/lib/use-database-connections";
import { MysqlResourceTree } from "./MysqlResourceTree";

interface Branch {
  path: string;
  label: string;
  connections: DatabaseConnection[];
  children: Map<string, Branch>;
}

export function DatabaseTree({
  state,
  onNavigate,
}: {
  state: DatabaseConnectionsState;
  onNavigate: () => void;
}) {
  const roots = new Map<string, Branch>();
  for (const [path, connections] of state.groups) {
    const segments =
      state.groupBy === "tag" ? [path] : path ? path.split("/") : [""];
    let siblings = roots;
    segments.forEach((segment, index) => {
      const currentPath = segments.slice(0, index + 1).join("/");
      let branch = siblings.get(segment);
      if (!branch) {
        branch = {
          path: currentPath,
          label: segment || "未分组",
          connections: [],
          children: new Map(),
        };
        siblings.set(segment, branch);
      }
      if (index === segments.length - 1) branch.connections = connections;
      siblings = branch.children;
    });
  }
  function openMenu(
    event: MouseEvent<HTMLElement>,
    path: string | null = null,
  ) {
    event.preventDefault();
    event.stopPropagation();
    state.setTreeMenu(
      state.groupBy === "group" && path && state.isFolder(path)
        ? { kind: "group", group: path, x: event.clientX, y: event.clientY }
        : { kind: "root", x: event.clientX, y: event.clientY },
    );
  }
  function render(branch: Branch, depth = 0) {
    return (
      <details
        key={branch.path}
        open={state.expanded.has(branch.path)}
        className="host-group"
        data-depth={depth}
        style={{ "--resource-depth": depth } as CSSProperties}
        data-selected={state.group === branch.path || undefined}
      >
        <summary
          onClick={(event) => {
            event.preventDefault();
            onNavigate();
            state.showList(branch.path);
            state.toggleGroup(branch.path);
          }}
          onContextMenu={(event) => openMenu(event, branch.path)}
        >
          <ChevronDown />
          {state.groupBy === "tag" ? (
            <Tag />
          ) : (
            <ObjectStorageFolderIcon className="storage-folder-icon" />
          )}
          <span>{branch.label}</span>
        </summary>
        <div className="host-group-children">
          {[...branch.children.values()].map((child) =>
            render(child, depth + 1),
          )}
          {branch.connections.map((connection) => (
            <MysqlResourceTree
              key={connection.id}
              connection={connection}
              depth={depth + 1}
              state={state}
              onNavigate={onNavigate}
            />
          ))}
        </div>
      </details>
    );
  }
  return (
    <div
      className="host-tree-content database-tree"
      onContextMenu={(event) => {
        if (event.target !== event.currentTarget) return;
        openMenu(event);
      }}
    >
      {[...roots.values()].map((branch) => render(branch))}
    </div>
  );
}
