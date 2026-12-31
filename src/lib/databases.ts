import { command } from "./api";

export const DATABASE_ENGINES = [
  { id: "mysql", label: "MySQL", available: true },
  { id: "postgresql", label: "PostgreSQL", available: false },
  { id: "dameng", label: "达梦", available: false },
] as const;

export type DatabaseEngine = (typeof DATABASE_ENGINES)[number]["id"];

export interface DatabaseConnection {
  id: string;
  engine: DatabaseEngine;
  name: string;
  address: string;
  port: number;
  connectTimeoutSeconds: number;
  ioTimeoutSeconds: number;
  username: string;
  database: string;
  group: string;
  note: string;
  tls: boolean;
  tlsCa: string;
  hasPassword: boolean;
  tags: string[];
}

export type MysqlConnection = DatabaseConnection & { engine: "mysql" };

const mysqlSystemDatabases = new Set([
  "information_schema",
  "mysql",
  "performance_schema",
  "sys",
]);

export function isMysqlSystemDatabase(database: string) {
  return mysqlSystemDatabases.has(database.toLowerCase());
}

export function databaseEngineLabel(engine: DatabaseEngine) {
  return DATABASE_ENGINES.find((item) => item.id === engine)?.label ?? engine;
}

export function databaseGroupPath(group: string) {
  return group
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/");
}

export function databaseInGroup(
  connection: DatabaseConnection,
  group: string | null,
  groupBy: "group" | "tag" = "group",
) {
  if (group === null) return true;
  if (groupBy === "tag") {
    const tags = connection.tags.length ? connection.tags : ["无标签"];
    return tags.includes(group);
  }
  const path = databaseGroupPath(connection.group);
  return path === group || path.startsWith(`${group}/`);
}

export function databaseDriver(engine: DatabaseEngine) {
  if (engine !== "mysql")
    throw new Error(`${databaseEngineLabel(engine)} 驱动尚未接入`);
  return {
    list: async () =>
      (await command<MysqlConnection[]>("mysql_connections")).map((item) => ({
        ...item,
        engine: "mysql" as const,
        group: databaseGroupPath(item.group),
        tags: item.tags ?? [],
      })),
    save: (
      connection: DatabaseConnection,
      password: string | null = null,
      clearPassword = false,
    ) =>
      command<MysqlConnection>("mysql_connection_save", {
        connection: {
          ...connection,
          group: databaseGroupPath(connection.group),
        },
        password,
        clearPassword,
      }),
    remove: (id: string) => command("mysql_connection_delete", { id }),
    test: (
      connection: DatabaseConnection,
      password: string | null = null,
      clearPassword = false,
    ) =>
      command<MysqlResult>("mysql_connection_test", {
        connection,
        password,
        clearPassword,
      }),
  };
}

export interface MysqlResult {
  columns: string[];
  columnMetadata?: {
    database: string;
    table: string;
    name: string;
    originalName: string;
    columnType: string;
  }[];
  rows: (string | null)[][];
  affectedRows: string;
  lastInsertId: string | null;
  elapsedMs: number;
  truncated: boolean;
  hasMore: boolean;
}

export type MysqlInspectKind =
  | "databases"
  | "tables"
  | "objects"
  | "data"
  | "count"
  | "columns"
  | "indexes"
  | "foreignKeys"
  | "tableTriggers"
  | "partitions"
  | "tableStatus"
  | "ddl"
  | "procedureDdl"
  | "functionDdl"
  | "triggerDdl"
  | "eventDdl"
  | "overview"
  | "globalStatus"
  | "sessions"
  | "variables";

export type DatabaseObjectKind =
  "table" | "view" | "procedure" | "function" | "trigger" | "event";

export interface DatabaseTarget {
  kind:
    | DatabaseObjectKind
    | "connection"
    | "database"
    | "query"
    | "overview"
    | "sessions"
    | "variables";
  database: string;
  name?: string;
  category?: DatabaseObjectKind;
}

export type MysqlTableView =
  | "data"
  | "columns"
  | "indexes"
  | "foreignKeys"
  | "tableTriggers"
  | "partitions"
  | "ddl";

export interface DatabaseOpenOptions {
  view?: MysqlTableView;
  draft?: string;
  newTab?: boolean;
  edit?: boolean;
}

export const databaseObjectCategories = [
  { kind: "table", label: "表", type: "BASE TABLE" },
  { kind: "view", label: "视图", type: "VIEW" },
  { kind: "procedure", label: "存储过程", type: "PROCEDURE" },
  { kind: "function", label: "函数", type: "FUNCTION" },
  { kind: "trigger", label: "触发器", type: "TRIGGER" },
  { kind: "event", label: "事件", type: "EVENT" },
] as const;

export function databaseObjectCategory(type: string | null) {
  return databaseObjectCategories.find(
    (item) =>
      item.type === type || (item.kind === "view" && type === "SYSTEM VIEW"),
  );
}

export function mysqlTableSql(
  database: string,
  table: string,
  limit = 100,
  page = 0,
) {
  const size = Number.isFinite(limit)
    ? Math.min(1000, Math.max(1, Math.floor(limit)))
    : 100;
  const offset =
    (Number.isFinite(page)
      ? Math.max(0, Math.min(0xffffffff, Math.floor(page)))
      : 0) * size;
  return `SELECT * FROM ${quoteMysqlIdentifier(database)}.${quoteMysqlIdentifier(table)} LIMIT ${size}${offset ? ` OFFSET ${offset}` : ""};`;
}

const inspections = new Map<
  string,
  { connectionId: string; promise: Promise<MysqlResult> }
>();

export function invalidateMysqlInspections(connectionId: string) {
  for (const [key, request] of inspections) {
    if (request.connectionId === connectionId) inspections.delete(key);
  }
}

export function mysqlInspect(
  id: string,
  kind: MysqlInspectKind,
  database = "",
  table = "",
  page = 0,
  pageSize = 100,
  options?: { whereClause?: string; orderBy?: string },
) {
  const args = {
    id,
    request: { kind, database, table, page, pageSize, ...options },
  };
  const key = JSON.stringify(args);
  const existing = inspections.get(key);
  if (existing) return existing.promise;
  const promise = command<MysqlResult>("mysql_inspect", args).finally(() => {
    if (inspections.get(key)?.promise === promise) inspections.delete(key);
  });
  inspections.set(key, { connectionId: id, promise });
  return promise;
}

export function quoteMysqlIdentifier(value: string) {
  return `\`${value.replaceAll("`", "``")}\``;
}

export function compareMysqlCounts(left: string | null, right: string | null) {
  const a = left && /^\d+$/.test(left) ? BigInt(left) : null;
  const b = right && /^\d+$/.test(right) ? BigInt(right) : null;
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

export function formatMysqlCount(value: string | null) {
  return value && /^\d+$/.test(value)
    ? BigInt(value).toLocaleString("en-US")
    : value || "—";
}

export function mysqlCsv(result: Pick<MysqlResult, "columns" | "rows">) {
  const cell = (value: string | null) => {
    let text = value ?? "";
    // Spreadsheet formula prefixes must remain literal when opening an export.
    if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  };
  return (
    "\uFEFF" +
    [result.columns, ...result.rows]
      .map((row) => row.map(cell).join(","))
      .join("\r\n")
  );
}
