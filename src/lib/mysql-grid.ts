import { RE2JS } from "re2js";
import {
  mysqlCsv,
  databaseDialect,
  type DatabaseEngine,
  type MysqlResult,
} from "./databases";
import { mysqlValueSql, type MysqlEditTarget } from "./mysql-data";

export const mysqlFilterLabels = {
  equals: "等于",
  notEquals: "不等于",
  like: "包含",
  notLike: "不包含",
  regex: "正则匹配",
  in: "在集合中",
  isNull: "为 NULL",
  isNotNull: "不为 NULL",
};
export type MysqlGridFilter = {
  column: string;
  op: keyof typeof mysqlFilterLabels;
  value: string;
  values?: string[];
};
export function mysqlColumnFilterSql(
  filters: MysqlGridFilter[],
  engine: DatabaseEngine,
) {
  const { quote, pg } = databaseDialect(engine);
  const literal = (value: string) => mysqlValueSql(value, "", engine);
  return filters
    .map(({ column, op, value, values }) => {
      const name = quote(column);
      if (op === "isNull") return `${name} IS NULL`;
      if (op === "isNotNull") return `${name} IS NOT NULL`;
      if (op === "in")
        return `${name} IN (${(values ?? value.split(/\r?\n/)).map(literal).join(", ")})`;
      const text = pg ? `CAST(${name} AS TEXT)` : name;
      if (op === "like" || op === "notLike") {
        const pattern = `%${value.replace(/[=%_]/g, "=$&")}%`;
        return `${text} ${op === "like" ? "LIKE" : "NOT LIKE"} ${literal(pattern)} ESCAPE '='`;
      }
      if (op === "regex")
        return `${text} ${pg ? "~" : "REGEXP"} ${literal(value)}`;
      return `${name} ${op === "equals" ? "=" : "<>"} ${literal(value)}`;
    })
    .map((condition) => `(${condition})`)
    .join(" AND ");
}
export function mysqlGridCompare(
  left: string | null,
  right: string | null,
  direction: "ASC" | "DESC",
) {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  const numeric = (text: string) => {
    const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(
      text.trim(),
    );
    if (
      !match ||
      !(match[2] || match[3]) ||
      !Number.isSafeInteger(Number(match[4] ?? 0))
    )
      return null;
    const raw = match[2] + (match[3] ?? "");
    const digits = raw.replace(/^0+/, "");
    return {
      sign: digits && match[1] === "-" ? -1 : 1,
      digits: digits || "0",
      place: digits
        ? match[2].length + Number(match[4] ?? 0) - (raw.length - digits.length)
        : 0,
      zero: !digits,
    };
  };
  const a = numeric(left),
    b = numeric(right);
  let compared: number;
  if (a && b) {
    if (a.zero || b.zero)
      compared = a.zero && b.zero ? 0 : a.zero ? -b.sign : a.sign;
    else if (a.sign !== b.sign) compared = a.sign - b.sign;
    else {
      const length = Math.max(a.digits.length, b.digits.length);
      const x = a.digits.padEnd(length, "0"),
        y = b.digits.padEnd(length, "0");
      compared =
        (a.place !== b.place
          ? Math.sign(a.place - b.place)
          : x === y
            ? 0
            : x < y
              ? -1
              : 1) * a.sign;
    }
  } else
    compared = left.localeCompare(right, undefined, {
      numeric: true,
      sensitivity: "base",
    });
  return compared * (direction === "ASC" ? 1 : -1);
}
export function mysqlPasteRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = "",
    quoted = false;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (ch === '"' && (quoted || !cell)) {
      if (quoted && text[index + 1] === '"') {
        cell += '"';
        index++;
      } else quoted = !quoted;
    } else if (!quoted && (ch === "\t" || ch === "\r" || ch === "\n")) {
      row.push(cell);
      cell = "";
      if (ch !== "\t") {
        rows.push(row);
        row = [];
        if (ch === "\r" && text[index + 1] === "\n") index++;
      }
    } else cell += ch;
  }
  if (quoted) throw new Error("粘贴内容中的引号未闭合");
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}
export function mysqlGridPredicate(filter: MysqlGridFilter) {
  const pattern =
    filter.op === "regex"
      ? RE2JS.compile(filter.value, RE2JS.CASE_INSENSITIVE)
      : null;
  const values = new Set(filter.values ?? filter.value.split(/\r?\n/));
  const needle = filter.value.toLowerCase();
  return (value: string | null) => {
    const text = value ?? "NULL";
    switch (filter.op) {
      case "isNull":
        return value === null;
      case "isNotNull":
        return value !== null;
      case "equals":
        return text === filter.value;
      case "notEquals":
        return text !== filter.value;
      case "like":
        return text.toLowerCase().includes(needle);
      case "notLike":
        return !text.toLowerCase().includes(needle);
      case "regex":
        return pattern!.matcher(text).find();
      case "in":
        return values.has(text);
    }
  };
}

export const mysqlExportFormats = [
  ["csv", "CSV"],
  ["json", "JSON"],
  ["tsv", "TSV"],
  ["md", "Markdown"],
  ["sql", "SQL INSERT"],
] as const;

export function mysqlGridExport(
  result: Pick<MysqlResult, "columns" | "rows">,
  format: string,
  target?: MysqlEditTarget,
) {
  const { columns, rows } = result;
  if (format === "json")
    return JSON.stringify(
      rows.map((row) =>
        Object.fromEntries(columns.map((name, index) => [name, row[index]])),
      ),
      null,
      2,
    );
  if (format === "tsv")
    return [columns, ...rows]
      .map((row) =>
        row
          .map((value) => {
            let text = value ?? "NULL";
            if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
            return /[\t\r\n"]/.test(text)
              ? `"${text.replace(/"/g, '""')}"`
              : text;
          })
          .join("\t"),
      )
      .join("\r\n");
  if (format === "md")
    return [columns, columns.map(() => "---"), ...rows]
      .map(
        (row) =>
          `| ${row.map((value) => (value ?? "NULL").replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>")).join(" | ")} |`,
      )
      .join("\n");
  if (format === "sql") {
    if (!target) throw new Error("当前结果无法确定来源表，不能导出 SQL INSERT");
    const { quote } = databaseDialect(target.engine);
    return rows
      .map(
        (row) =>
          `INSERT INTO ${quote(target.database)}.${quote(target.table)} (${columns.map(quote).join(", ")}) VALUES (${row
            .map((value, index) =>
              mysqlValueSql(
                value,
                target.columns.find((column) => column.name === columns[index])
                  ?.type,
                target.engine,
              ),
            )
            .join(", ")});`,
      )
      .join("\n");
  }
  return mysqlCsv(result);
}
