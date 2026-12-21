import { quoteMysqlIdentifier, type MysqlResult } from "./databases";

export interface MysqlColumn {
  name: string;
  type: string;
  nullable: boolean;
  key: string;
  extra: string;
  defaultValue: string | null;
}
export interface MysqlEditTarget {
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
export function mysqlValueSql(value: string | null, type = ""): string {
  if (value === null) return "NULL";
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
  const qualified = `${quoteMysqlIdentifier(target.database)}.${quoteMysqlIdentifier(target.table)}`;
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
          ? `INSERT INTO ${qualified} (${entries.map(({ column }) => quoteMysqlIdentifier(column.name)).join(", ")}) VALUES (${entries.map(({ column, value }) => mysqlValueSql(value, column.type)).join(", ")});`
          : `INSERT INTO ${qualified} () VALUES ();`,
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
          `${quoteMysqlIdentifier(column.name)} <=> ${mysqlValueSql(originalValue(column), column.type)}`,
      )
      .join(" AND ");
    if (change.deleted)
      statements.push(`DELETE FROM ${qualified} WHERE ${guard} LIMIT 1;`);
    else if (changed.length)
      statements.push(
        `UPDATE ${qualified} SET ${changed.map(({ column, value }) => `${quoteMysqlIdentifier(column.name)} = ${mysqlValueSql(value, column.type)}`).join(", ")} WHERE ${guard} LIMIT 1;`,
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
) {
  return `SELECT * FROM ${quoteMysqlIdentifier(database)}.${quoteMysqlIdentifier(table)}${where.trim() ? ` WHERE (${where.trim()})` : ""}${orderBy.trim() ? ` ORDER BY ${orderBy.trim()}` : ""} LIMIT ${size} OFFSET ${(page - 1) * size};`;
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
