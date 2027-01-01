import {
  databaseDialect,
  type DatabaseEngine,
  type MysqlResult,
} from "./databases";

export interface MysqlColumn {
  name: string;
  type: string;
  nullable: boolean;
  key: string;
  extra: string;
  defaultValue: string | null;
}
export interface MysqlEditTarget {
  engine: DatabaseEngine;
  database: string;
  table: string;
  columns: MysqlColumn[];
}
export interface MysqlRowChange {
  id: string;
  row: number | null;
  values: Record<string, string | null>;
  deleted: boolean;
}

export function mysqlColumns(result: MysqlResult): MysqlColumn[] {
  const value = (row: (string | null)[], name: string) =>
    row[result.columns.indexOf(name)] ?? "";
  return result.rows.map((row) => ({
    name: value(row, "Field"),
    type: value(row, "Type"),
    nullable: value(row, "Null") === "YES",
    key: value(row, "Key"),
    extra: value(row, "Extra"),
    defaultValue: row[result.columns.indexOf("Default")] ?? null,
  }));
}

export function mysqlColumnWidth(name: string, type = "") {
  const base = Math.min(260, Math.max(120, name.length * 8 + 62));
  if (
    /^(tinyint|smallint|mediumint|int|integer|bigint|float|double|decimal|bit|bool)\b/i.test(
      type,
    )
  )
    return base;
  if (
    /^(text|mediumtext|longtext|tinytext|json|blob|mediumblob|longblob)\b/i.test(
      type,
    )
  )
    return 320;
  const length = /^(?:var)?(?:char|binary)\((\d+)\)/i.exec(type);
  return length && Number(length[1]) > 255 ? 320 : Math.max(180, base);
}

// Hex-encoded UTF-8 expressions do not depend on NO_BACKSLASH_ESCAPES or quote modes.
export function mysqlValueSql(
  value: string | null,
  type = "",
  engine: DatabaseEngine = "mysql",
): string {
  if (value === null) return "NULL";
  if (engine === "postgresql") return `'${value.replaceAll("'", "''")}'`;
  if (
    /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|year)\b/i.test(
      type,
    )
  ) {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value))
      throw new Error("数值字段必须填写有效数字");
    return value;
  }
  const bytes = new TextEncoder().encode(value);
  return `CONVERT(X'${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}' USING utf8mb4)`;
}

export function mysqlResultTarget(
  result: MysqlResult,
): { database: string; table: string } | null {
  const meta = result.columnMetadata;
  const first = meta?.[0];
  if (
    !first?.database ||
    !first.table ||
    meta?.length !== result.columns.length ||
    new Set(result.columns).size !== result.columns.length
  )
    return null;
  return meta.every(
    (column, index) =>
      column.database === first.database &&
      column.table === first.table &&
      column.originalName === result.columns[index] &&
      column.name === column.originalName,
  )
    ? { database: first.database, table: first.table }
    : null;
}

export function mysqlCanEdit(result: MysqlResult, target?: MysqlEditTarget) {
  if (
    !target ||
    result.truncated ||
    new Set(result.columns).size !== result.columns.length
  )
    return false;
  const keys = target.columns.filter((column) => column.key === "PRI");
  if (
    !keys.length ||
    keys.some(
      (column) =>
        !result.columns.includes(column.name) ||
        /blob|binary|bit/i.test(column.type),
    )
  )
    return false;
  const indexes = keys.map((key) => result.columns.indexOf(key.name));
  const identities = new Set<string>();
  return result.rows.every((row) => {
    const values = indexes.map((index) => row[index]);
    if (values.some((value) => value == null)) return false;
    const identity = JSON.stringify(values);
    if (identities.has(identity)) return false;
    identities.add(identity);
    return true;
  });
}

// PostgreSQL executes the generated grid edits as one implicit transaction.
export function postgresChangeError(message: string) {
  const code = /\[([A-Z0-9]{5})\]$/.exec(message)?.[1];
  switch (code) {
    case "23503":
      return "未保存：关联记录不存在，或仍被其他记录引用。请检查外键。";
    case "23505":
      return "未保存：主键或唯一字段的值已存在。";
    case "23502":
      return "未保存：必填字段不能为 NULL。";
    case "23514":
      return "未保存：字段值不符合表的检查约束。";
    default:
      return code?.startsWith("22") ? `未保存：字段值无效。${message}` : null;
  }
}

export function mysqlChangesSql(
  result: MysqlResult,
  target: MysqlEditTarget,
  changes: MysqlRowChange[],
) {
  if (
    !mysqlCanEdit(result, target) &&
    changes.some((change) => change.row !== null)
  )
    throw new Error("此结果缺少可靠主键，不能修改已有行");
  const { quote, pg, equals, limitOne } = databaseDialect(target.engine);
  const qualified = `${quote(target.database)}.${quote(target.table)}`;
  const literal = (value: string | null, type: string) =>
    mysqlValueSql(value, type, target.engine);
  const primary = target.columns.filter((column) => column.key === "PRI");
  const statements: string[] = [];
  for (const change of changes) {
    const entries = Object.entries(change.values).map(([name, value]) => {
      const column = target.columns.find((item) => item.name === name);
      if (
        !column ||
        /generated|blob|binary|bit/i.test(`${column.extra} ${column.type}`)
      )
        throw new Error(`字段 ${name} 不支持回写`);
      if (value === null && !column.nullable)
        throw new Error(`字段 ${name} 不允许 NULL`);
      return { column, value };
    });
    if (change.row === null) {
      if (change.deleted) continue;
      statements.push(
        entries.length
          ? `INSERT INTO ${qualified} (${entries.map(({ column }) => quote(column.name)).join(", ")}) VALUES (${entries.map(({ column, value }) => literal(value, column.type)).join(", ")});`
          : `INSERT INTO ${qualified} ${pg ? "DEFAULT VALUES" : "() VALUES ()"};`,
      );
      continue;
    }
    const original = result.rows[change.row];
    if (!original) throw new Error("原始行已变化，请刷新后重试");
    const originalValue = (column: MysqlColumn) =>
      original[result.columns.indexOf(column.name)] ?? null;
    const changed = entries.filter(
      ({ column, value }) => value !== originalValue(column),
    );
    const guardColumns = [
      ...primary,
      ...changed.map(({ column }) => column),
    ].filter(
      (column, index, items) =>
        items.findIndex((item) => item.name === column.name) === index,
    );
    const guard = guardColumns
      .map(
        (column) =>
          `${quote(column.name)} ${equals} ${literal(originalValue(column), column.type)}`,
      )
      .join(" AND ");
    if (change.deleted)
      statements.push(`DELETE FROM ${qualified} WHERE ${guard}${limitOne};`);
    else if (changed.length)
      statements.push(
        `UPDATE ${qualified} SET ${changed.map(({ column, value }) => `${quote(column.name)} = ${literal(value, column.type)}`).join(", ")} WHERE ${guard}${limitOne};`,
      );
  }
  return statements.join("\n");
}

export function mysqlPreviewSql(
  database: string,
  table: string,
  page: number,
  size: number,
  where = "",
  orderBy = "",
  engine: DatabaseEngine = "mysql",
) {
  const { quote } = databaseDialect(engine);
  return `SELECT * FROM ${quote(database)}.${quote(table)}${where.trim() ? ` WHERE (${where.trim()})` : ""}${orderBy.trim() ? ` ORDER BY ${orderBy.trim()}` : ""} LIMIT ${size} OFFSET ${(page - 1) * size};`;
}

export function downloadMysqlFile(
  filename: string,
  content: string,
  type = "text/plain;charset=utf-8",
) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename.replace(/[<>:"/\\|?*]|\p{Cc}/gu, "_");
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
