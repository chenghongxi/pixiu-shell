import { MySQL, PostgreSQL } from "@codemirror/lang-sql";
import type { DatabaseEngine } from "./databases";

export interface QueryRecord {
  id: string;
  connectionId: string;
  connectionName: string;
  engine: DatabaseEngine;
  database: string;
  source: "SQL 控制台" | "数据表";
  time: number;
  elapsedMs: number;
  sql: string;
  error?: string;
}

export function createQueryRecord(
  item: Omit<QueryRecord, "id" | "time">,
): QueryRecord {
  return { ...item, id: crypto.randomUUID(), time: Date.now() };
}

// Failed queries have no server timing. Measure their elapsed time locally.
export function startQueryTimer() {
  const start = performance.now();
  return () => Math.round(performance.now() - start);
}

// History tabs share immutable records. Evicted records need no explicit cache cleanup.
const descriptions = new WeakMap<
  QueryRecord,
  { database: string; table: string }
>();

export function describeQuery(item: QueryRecord) {
  const cached = descriptions.get(item);
  if (cached) return cached;
  const description = parseQuery(item);
  descriptions.set(item, description);
  return description;
}

function parseQuery({ sql, database, engine }: QueryRecord) {
  const pg = engine === "postgresql";
  const quote = pg ? '"' : "`";
  let table = "";
  let expectTable = false;
  let quotedEnd = -1;
  const cursor = (pg ? PostgreSQL : MySQL).language.parser.parse(sql).cursor();
  while (cursor.next()) {
    const { name, from, to } = cursor;
    if (name === "Statement") expectTable = false;
    if (name.endsWith("Comment") || cursor.node.firstChild) continue;
    const text = sql.slice(from, to);
    if (table) {
      // CodeMirror splits doubled quotes into adjacent quoted identifiers.
      if (from === quotedEnd && name === "QuotedIdentifier") {
        table += quote + text.slice(1, -1);
        quotedEnd = to;
      } else if (
        text === "." &&
        cursor.node.parent?.name === "CompositeIdentifier"
      ) {
        database ||= table;
        table = "";
        expectTable = true;
      } else break;
    } else if (
      expectTable &&
      (name.endsWith("Identifier") || name === "Keyword")
    ) {
      table = name === "QuotedIdentifier" ? text.slice(1, -1) : text;
      quotedEnd = name === "QuotedIdentifier" ? to : -1;
      expectTable = false;
    } else {
      expectTable =
        name === "Keyword" && /^(FROM|UPDATE|INTO|TABLE)$/i.test(text);
    }
  }
  return { database, table };
}
