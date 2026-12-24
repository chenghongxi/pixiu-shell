import type { Host } from "./api";
import { databaseEngineLabel, type DatabaseConnection } from "./databases";

function connectionSearchText(
  resource: Host | DatabaseConnection,
  alias?: string,
) {
  const fields =
    "engine" in resource
      ? [
          databaseEngineLabel(resource.engine),
          resource.database,
          resource.group,
        ]
      : [
          resource.port ? "SSH" : "本机终端",
          ...(resource.searchAddresses ?? []),
          ...(resource.groupPaths ?? [resource.group]),
        ];
  return [
    alias,
    resource.name,
    `${resource.address}:${resource.port}`,
    ...fields,
    ...resource.tags,
  ]
    .join(" ")
    .toLowerCase();
}

export function connectionEntries({
  hosts,
  databases,
  sessions,
  onHost,
  onDatabase,
}: {
  hosts: Host[];
  databases: DatabaseConnection[];
  sessions: {
    id: string;
    name: string;
    host: Host;
    local: boolean;
    open: () => void;
  }[];
  onHost: (host: Host) => void;
  onDatabase: (connection: DatabaseConnection) => void;
}) {
  return [
    ...sessions.map(({ id, name, host, local, open }) => ({
      kind: "session" as const,
      key: `session:${id}`,
      name,
      protocol: local ? "Local" : "SSH",
      address: local ? "本机" : `${host.address}:${host.port}`,
      detail: `${host.address} · ${host.group}`,
      text: connectionSearchText(host, name),
      open,
    })),
    ...hosts.map((host) => ({
      kind: "host" as const,
      key: `host:${host.id}`,
      name: host.name,
      protocol: "SSH",
      address: `${host.address}:${host.port}`,
      detail: `${host.address} · ${host.group}`,
      text: connectionSearchText(host),
      open: () => onHost(host),
    })),
    ...databases.map((db) => {
      const protocol = databaseEngineLabel(db.engine);
      const address = `${db.address}:${db.port}`;
      return {
        kind: "database" as const,
        key: `database:${db.id}`,
        name: db.name,
        protocol,
        address,
        detail: `${address} · ${protocol}`,
        text: connectionSearchText(db),
        open: () => onDatabase(db),
      };
    }),
  ];
}

export type ConnectionEntry = ReturnType<typeof connectionEntries>[number];

export function matchConnections(
  entries: ConnectionEntry[],
  query: string,
  kind: ConnectionEntry["kind"] | "all" = "all",
) {
  const keyword = query.trim().toLowerCase();
  if (!keyword && kind === "all") return entries;
  const words = keyword.split(/\s+/);
  return entries.filter(
    (entry) =>
      (kind === "all" || entry.kind === kind) &&
      words.every((word) => entry.text.includes(word)),
  );
}
