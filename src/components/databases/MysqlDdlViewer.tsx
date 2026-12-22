import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/input";
import { CopyButton } from "@/components/ui/copy-button";

const KEYWORDS = new Set([
  "ADD",
  "AFTER",
  "ALGORITHM",
  "ALTER",
  "ALWAYS",
  "AND",
  "AS",
  "ASC",
  "AUTO_INCREMENT",
  "AVG_ROW_LENGTH",
  "BEFORE",
  "BEGIN",
  "BTREE",
  "BY",
  "CASCADE",
  "CHARSET",
  "CHECK",
  "CHECKSUM",
  "COLLATE",
  "COLUMN",
  "COMMENT",
  "COMPRESSION",
  "CONSTRAINT",
  "CREATE",
  "CURRENT_TIMESTAMP",
  "DATA",
  "DATABASE",
  "DEFAULT",
  "DELAY_KEY_WRITE",
  "DELETE",
  "DESC",
  "DIRECTORY",
  "DISK",
  "DROP",
  "DYNAMIC",
  "ENCRYPTION",
  "ENGINE",
  "EXISTS",
  "FIRST",
  "FIXED",
  "FOREIGN",
  "FULL",
  "FULLTEXT",
  "GENERATED",
  "HASH",
  "IF",
  "IGNORE",
  "INDEX",
  "INSERT",
  "INVISIBLE",
  "KEY",
  "KEY_BLOCK_SIZE",
  "LIKE",
  "LINEAR",
  "LIST",
  "LOCK",
  "MATCH",
  "MAX_ROWS",
  "MEMORY",
  "MIN_ROWS",
  "MODIFY",
  "NO",
  "NOT",
  "NULL",
  "ON",
  "OR",
  "PACK_KEYS",
  "PARSER",
  "PARTIAL",
  "PARTITION",
  "PARTITIONS",
  "PRIMARY",
  "RANGE",
  "REFERENCES",
  "REPLACE",
  "RESTRICT",
  "ROW_FORMAT",
  "SECONDARY_ENGINE",
  "SELECT",
  "SET",
  "SIMPLE",
  "SPATIAL",
  "STORAGE",
  "STORED",
  "SUBPARTITION",
  "SUBPARTITIONS",
  "TABLE",
  "TABLESPACE",
  "TEMPORARY",
  "UNION",
  "UNIQUE",
  "UPDATE",
  "USING",
  "VALUES",
  "VIEW",
  "VISIBLE",
  "VIRTUAL",
  "WITH",
  "WITHOUT",
  "YES",
  "ZEROFILL",
]);

type Token = { type: "kw" | "num" | "str" | "id" | "comment" | "text"; text: string };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const current = source[index];
    const rest = source.slice(index);
    if (rest.startsWith("/*")) {
      const end = source.indexOf("*/", index + 2);
      const next = end === -1 ? source.length : end + 2;
      tokens.push({ type: "comment", text: source.slice(index, next) });
      index = next;
      continue;
    }
    if (rest.startsWith("--") || current === "#") {
      const end = source.indexOf("\n", index);
      const next = end === -1 ? source.length : end;
      tokens.push({ type: "comment", text: source.slice(index, next) });
      index = next;
      continue;
    }
    if (current === "'" || current === '"') {
      let cursor = index + 1;
      while (cursor < source.length) {
        if (source[cursor] === "\\") {
          cursor += 2;
          continue;
        }
        if (source[cursor] === current) {
          if (source[cursor + 1] === current) {
            cursor += 2;
            continue;
          }
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      tokens.push({ type: "str", text: source.slice(index, cursor) });
      index = cursor;
      continue;
    }
    if (current === "`") {
      let cursor = index + 1;
      while (cursor < source.length && source[cursor] !== "`") cursor += 1;
      if (cursor < source.length) cursor += 1;
      tokens.push({ type: "id", text: source.slice(index, cursor) });
      index = cursor;
      continue;
    }
    const word = rest.match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (word) {
      tokens.push({
        type: KEYWORDS.has(word[0].toUpperCase()) ? "kw" : "text",
        text: word[0],
      });
      index += word[0].length;
      continue;
    }
    const number = rest.match(/^\d+(?:\.\d+)?/);
    if (number) {
      tokens.push({ type: "num", text: number[0] });
      index += number[0].length;
      continue;
    }
    tokens.push({ type: "text", text: current });
    index += 1;
  }
  return tokens;
}

function findMatches(source: string, query: string) {
  if (!query) return [] as { start: number; end: number }[];
  const matches: { start: number; end: number }[] = [];
  const needle = query.toLowerCase();
  const haystack = source.toLowerCase();
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    matches.push({ start: at, end: at + needle.length });
    from = at + needle.length;
  }
  return matches;
}

function paint(source: string, query: string, current: number): ReactNode[] {
  const tokens = tokenize(source);
  const matches = findMatches(source, query);
  const nodes: ReactNode[] = [];
  let offset = 0;
  let key = 0;
  for (const token of tokens) {
    const end = offset + token.text.length;
    const pieces: ReactNode[] = [];
    let cursor = 0;
    for (let index = 0; index < matches.length; index += 1) {
      const match = matches[index];
      if (match.end <= offset || match.start >= end) continue;
      const from = Math.max(0, match.start - offset);
      const to = Math.min(token.text.length, match.end - offset);
      if (from > cursor) pieces.push(token.text.slice(cursor, from));
      pieces.push(
        <mark
          key={`m${key}-${index}`}
          className={index === current ? "mysql-ddl-match is-current" : "mysql-ddl-match"}
        >
          {token.text.slice(from, to)}
        </mark>,
      );
      cursor = to;
    }
    if (cursor < token.text.length) pieces.push(token.text.slice(cursor));
    nodes.push(
      <span key={key} className={token.type === "text" ? undefined : `mysql-ddl-${token.type}`}>
        {pieces}
      </span>,
    );
    key += 1;
    offset = end;
  }
  return nodes;
}

export function MysqlDdlViewer({ value }: { value: string }) {
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState(0);
  const scroller = useRef<HTMLPreElement>(null);
  const needle = query.trim();
  const matches = useMemo(() => findMatches(value, needle), [value, needle]);
  const active = matches.length ? Math.min(current, matches.length - 1) : 0;
  useEffect(() => {
    setCurrent(0);
  }, [needle, value]);
  useEffect(() => {
    scroller.current
      ?.querySelector(".mysql-ddl-match.is-current")
      ?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [active, needle, value]);
  function step(delta: number) {
    if (!matches.length) return;
    setCurrent((value) => (value + delta + matches.length) % matches.length);
  }
  return (
    <div className="mysql-ddl-viewer">
      <div className="mysql-ddl-toolbar">
        <label className="mysql-ddl-search">
          <Search />
          <SearchInput
            value={query}
            placeholder="搜索..."
            aria-label="搜索 DDL"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                step(event.shiftKey ? -1 : 1);
              }
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="mysql-ddl-clear"
              aria-label="清除搜索"
              onClick={() => setQuery("")}
            >
              <X />
            </button>
          ) : null}
        </label>
        <span className="mysql-ddl-count" aria-live="polite">
          {needle ? `${matches.length ? active + 1 : 0}/${matches.length}` : ""}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          title="上一个匹配"
          aria-label="上一个匹配"
          disabled={!matches.length}
          onClick={() => step(-1)}
        >
          <ChevronUp />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          title="下一个匹配"
          aria-label="下一个匹配"
          disabled={!matches.length}
          onClick={() => step(1)}
        >
          <ChevronDown />
        </Button>
        <CopyButton label="复制 DDL" value={value} disabled={!value} />
      </div>
      <pre ref={scroller} className="mysql-ddl-code">
        {value ? paint(value, needle, active) : "暂无建表语句"}
      </pre>
    </div>
  );
}
