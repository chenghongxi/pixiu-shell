export type SqlDialect = "mysql" | "postgres";

const writes = new Set(
  "ALTER ANALYSE ANALYZE CALL CLUSTER COMMENT COPY CREATE DELETE DO DROP EXECUTE GRANT IMPORT INSERT LOAD LOCK MERGE OPTIMIZE REFRESH REINDEX RENAME REPAIR REPLACE RESET REVOKE SET TRUNCATE UPDATE VACUUM".split(
    " ",
  ),
);
const readCommands = new Set(["SHOW", "DESC", "DESCRIBE", "VALUES", "TABLE"]);
const unknownOperation = "未识别的操作";

interface SqlToken {
  value: string;
  depth: number;
  identifier?: string;
}

function scanSql(sql: string, dialect: SqlDialect) {
  const statements: SqlToken[][] = [];
  let tokens: SqlToken[] = [];
  let depth = 0;
  let uncertain = false;
  let executableComment = false;
  const mysql = dialect === "mysql";
  const word = /[\w$\u0080-\uffff]+/y;
  const dollarQuote = /\$(?:[a-zA-Z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
  const finish = () => {
    if (tokens.length) statements.push(tokens);
    if (depth !== 0) uncertain = true;
    tokens = [];
    depth = 0;
  };

  for (let i = 0; i < sql.length;) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (
      (ch === "#" && mysql) ||
      (sql.startsWith("--", i) &&
        (!mysql || i + 2 === sql.length || sql.charCodeAt(i + 2) <= 32))
    ) {
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i++;
    } else if (sql.startsWith("/*", i)) {
      if (mysql && /^\/\*(?:!|M!)/i.test(sql.slice(i, i + 4)))
        executableComment = true;
      let level = 1;
      i += 2;
      while (i < sql.length && level) {
        if (sql.startsWith("*/", i)) {
          level--;
          i += 2;
        } else if (!mysql && sql.startsWith("/*", i)) {
          level++;
          i += 2;
        } else {
          i++;
        }
      }
      if (level) uncertain = true;
    } else if (ch === "'" || ch === '"' || (mysql && ch === "`")) {
      const start = i;
      const backslash =
        (mysql && ch !== "`") ||
        (!mysql &&
          ch === "'" &&
          tokens.at(-1)?.value === "E" &&
          /e/i.test(sql[i - 1] ?? ""));
      let closed = false;
      i++;
      while (i < sql.length) {
        if (backslash && sql[i] === "\\") i += 2;
        else if (sql[i++] === ch) {
          if (sql[i] === ch) i++;
          else {
            closed = true;
            break;
          }
        }
      }
      if (!closed) uncertain = true;
      const identifier =
        closed && ch === (mysql ? "`" : '"') ? sql.slice(start, i) : undefined;
      tokens.push({ value: "?", depth, identifier });
    } else {
      if (ch === "$" && !mysql) {
        dollarQuote.lastIndex = i;
        const tag = dollarQuote.exec(sql)?.[0];
        if (tag) {
          const end = sql.indexOf(tag, i + tag.length);
          tokens.push({ value: "?", depth });
          if (end < 0) uncertain = true;
          i = end < 0 ? sql.length : end + tag.length;
          continue;
        }
      }
      word.lastIndex = i;
      const match = word.exec(sql);
      if (match) {
        const value = match[0];
        tokens.push({
          value: value.toUpperCase(),
          depth,
          identifier: /^\d/.test(value) ? undefined : value,
        });
        i = word.lastIndex;
      } else {
        if (ch === ";") finish();
        else {
          if (ch === ")") depth--;
          tokens.push({ value: ch, depth });
          if (ch === "(") depth++;
          if (depth < 0) uncertain = true;
        }
        i++;
      }
    }
  }
  finish();
  return { statements, uncertain, executableComment };
}

function collectOperations(
  tokens: SqlToken[],
  report: (operation: string, targetStart?: number) => void,
) {
  const commandStarts = [0];
  for (const start of commandStarts) {
    const command = tokens[start]?.value;
    const depth = tokens[start]?.depth ?? 0;
    if (command === "WITH") {
      let i = start + (tokens[start + 1]?.value === "RECURSIVE" ? 2 : 1);
      for (;;) {
        i++;
        if (tokens[i]?.value === "(") {
          i++;
          while (i < tokens.length && tokens[i].depth > depth) i++;
          i++;
        }
        if (tokens[i++]?.value !== "AS") {
          report(unknownOperation);
          break;
        }
        if (tokens[i]?.value === "NOT") i++;
        if (tokens[i]?.value === "MATERIALIZED") i++;
        if (tokens[i++]?.value !== "(" || tokens[i]?.depth !== depth + 1) {
          report(unknownOperation);
          break;
        }
        commandStarts.push(i);
        while (i < tokens.length && tokens[i].depth > depth) i++;
        if (tokens[i++]?.value !== ")") {
          report(unknownOperation);
          break;
        }
        if (tokens[i]?.value === ",") i++;
        else {
          commandStarts.push(i);
          break;
        }
      }
    } else if (
      command === "EXPLAIN" ||
      command === "DESC" ||
      command === "DESCRIBE"
    ) {
      const next = tokens[start + 1];
      const analyze = (value?: string) =>
        value === "ANALYZE" || value === "ANALYSE";
      if (analyze(next?.value)) {
        report(
          "EXPLAIN ANALYZE",
          start + (tokens[start + 2]?.value === "VERBOSE" ? 3 : 2),
        );
      }
      if (next?.value === "(") {
        let i = start + 2;
        let runsStatement = false;
        for (; i < tokens.length && tokens[i].depth > depth; i++) {
          if (
            tokens[i].depth === depth + 1 &&
            analyze(tokens[i].value) &&
            !["FALSE", "OFF", "0"].includes(tokens[i + 1]?.value)
          )
            runsStatement = true;
        }
        if (runsStatement) report("EXPLAIN ANALYZE", i + 1);
      }
    } else if (command === "SELECT") {
      for (
        let i = start + 1;
        i < tokens.length && tokens[i].depth >= depth;
        i++
      ) {
        if (tokens[i].depth !== depth) continue;
        const value = tokens[i].value;
        if (value === "INTO") report("SELECT INTO");
        if (
          value === "FOR" &&
          ["UPDATE", "SHARE", "NO", "KEY"].includes(tokens[i + 1]?.value)
        )
          report("SELECT FOR …");
      }
    } else if (command && writes.has(command)) {
      report(command, start);
    } else if (!command || !readCommands.has(command)) {
      report(unknownOperation);
    }
  }
}

function readTargetTables(
  tokens: SqlToken[],
  start: number,
  dialect: SqlDialect,
): string[] {
  const command = tokens[start]?.value;
  const depth = tokens[start]?.depth;
  let i = start + 1;
  const at = () => (tokens[i]?.depth === depth ? tokens[i] : undefined);
  const consume = (value: string) => {
    if (at()?.value !== value) return false;
    i++;
    return true;
  };
  switch (command) {
    case "UPDATE":
      break;
    case "DELETE":
      if (!consume("FROM")) return [];
      break;
    case "INSERT":
      if (!consume("INTO")) return [];
      break;
    case "DROP":
    case "ALTER":
      if (!consume("TABLE")) return [];
      if (consume("IF") && !consume("EXISTS")) return [];
      break;
    case "TRUNCATE":
      consume("TABLE");
      break;
    default:
      return [];
  }
  const tables: string[] = [];
  do {
    if (dialect === "postgres" && command !== "INSERT") consume("ONLY");
    const parts: string[] = [];
    do {
      const part = at()?.identifier;
      if (!part) return [];
      parts.push(part);
      i++;
    } while (consume("."));
    if (parts.length > (dialect === "mysql" ? 2 : 3)) return [];
    if (
      dialect === "postgres" &&
      ["UPDATE", "DELETE", "ALTER", "TRUNCATE"].includes(command)
    )
      consume("*");
    tables.push(parts.join("."));
  } while (
    (command === "DROP" ||
      (command === "TRUNCATE" && dialect === "postgres")) &&
    consume(",")
  );

  if (["UPDATE", "DELETE", "INSERT"].includes(command) && consume("AS")) {
    if (!at()?.identifier) return [];
    i++;
  }
  const next = at()?.value;
  if (command === "UPDATE" && next !== "SET") return [];
  if (
    command === "DELETE" &&
    next &&
    !(
      dialect === "mysql"
        ? ["WHERE", "ORDER", "LIMIT"]
        : ["WHERE", "USING", "RETURNING"]
    ).includes(next)
  )
    return [];
  if (
    command === "INSERT" &&
    ![
      "(",
      "VALUES",
      "VALUE",
      "SELECT",
      "TABLE",
      "DEFAULT",
      "SET",
      "WITH",
      "OVERRIDING",
    ].includes(next ?? "")
  )
    return [];
  if (command === "DROP" && next && !["CASCADE", "RESTRICT"].includes(next))
    return [];
  if (
    command === "TRUNCATE" &&
    next &&
    !["CASCADE", "RESTRICT", "RESTART", "CONTINUE"].includes(next)
  )
    return [];
  if (command === "ALTER" && (!at()?.identifier || next === "?")) return [];
  return tables;
}

export function inspectSqlExecution(sql: string, dialect: SqlDialect) {
  const { statements, executableComment, uncertain } = scanSql(sql, dialect);
  const operations = new Set<string>();
  const tables = new Set<string>();
  let unknownTarget = uncertain || executableComment;
  for (const tokens of statements) {
    collectOperations(tokens, (operation, targetStart) => {
      operations.add(operation);
      if (uncertain || executableComment) return;
      const targets =
        targetStart === undefined
          ? []
          : readTargetTables(tokens, targetStart, dialect);
      for (const table of targets) tables.add(table);
      if (!targets.length) unknownTarget = true;
    });
  }
  if (executableComment) operations.add("可执行注释");
  if (uncertain) operations.add(unknownOperation);
  return {
    count: statements.length,
    operations: [...operations],
    tables: [...tables],
    unknownTarget,
  };
}
