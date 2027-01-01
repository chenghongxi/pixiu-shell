import { MySQL, PostgreSQL } from "@codemirror/lang-sql";
import { formatDialect, mysql, postgresql } from "sql-formatter";

export function formatMysqlSql(sql: string, pg = false) {
  return formatDialect(sql, {
    dialect: pg ? postgresql : mysql,
    keywordCase: "upper",
    tabWidth: 2,
  });
}

export function mysqlStatements(sql: string, pg = false) {
  const statements: { sql: string; from: number; to: number; line: number }[] =
    [];
  const tree = (pg ? PostgreSQL : MySQL).language.parser.parse(sql);
  let line = 1;
  let newline = sql.indexOf("\n");
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== "Statement") continue;
    const text = sql.slice(node.from, node.to).trim();
    if (!text || !node.firstChild || node.firstChild.name === ";") continue;
    while (newline >= 0 && newline < node.from) {
      line++;
      newline = sql.indexOf("\n", newline + 1);
    }
    statements.push({
      sql: text,
      from: node.from,
      to: node.to,
      line,
    });
  }
  return statements;
}

export function mysqlExplainSql(sql: string, pg = false) {
  const statements = mysqlStatements(sql, pg);
  if (
    statements.length !== 1 ||
    !/^(SELECT|WITH|INSERT|UPDATE|DELETE)\b/i.test(statements[0].sql.trim())
  )
    throw new Error(
      "执行计划仅支持一条 SELECT / WITH / INSERT / UPDATE / DELETE 语句",
    );
  return `EXPLAIN ${statements[0].sql}`;
}
