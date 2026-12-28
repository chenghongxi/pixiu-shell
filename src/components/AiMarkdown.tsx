import Markdown, { type Components } from "react-markdown";
import { createContext, useContext, useState } from "react";
import { Pencil, Check, Library, TerminalSquare } from "lucide-react";
import { commandBlock, unsafeTemplate } from "@/lib/terminal-ai";
import { isAutomaticReadOnly } from "@/lib/diagnosis";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";
import { Textarea } from "./ui/textarea";
import { MessageFooter } from "./ui/message";
import remarkGfm from "remark-gfm";
import type { Root, RootContent, Table } from "mdast";
import type { AiHistoryMessage } from "@/lib/ai-history";
import { formatAiReply } from "@/lib/ai-markdown";

// Recover compact records such as "Job：api，离线：2；Job：worker，离线：1".
// Require an explicit, identical schema on every row. Never infer missing cells.
function comparisonTable(text: string): Table | undefined {
  const records = text
    .trim()
    .replace(/[；。]$/, "")
    .split(/；\s*|\r?\n/);
  if (records.length < 2) return;
  const rows: string[][] = [];
  for (const record of records) {
    const fields = record.split("，");
    if (fields.length < 2 || fields.length > 6) return;
    const labels: string[] = [];
    const values: string[] = [];
    for (const field of fields) {
      const pair =
        /^([\p{L}][\p{L}\d _%/-]{0,15})[:：]\s*([^：，。；\n]{1,80})$/u.exec(
          field.trim(),
        );
      if (!pair) return;
      labels.push(pair[1].trimEnd());
      values.push(pair[2]);
    }
    if (!rows.length && new Set(labels).size === labels.length)
      rows.push(labels);
    if (
      !rows.length ||
      rows[0].length !== labels.length ||
      labels.some((key, i) => key !== rows[0][i])
    )
      return;
    rows.push(values);
  }
  return tableFromRows(rows);
}

function tableFromRows(rows: string[][]): Table {
  return {
    type: "table",
    children: rows.map((row) => ({
      type: "tableRow",
      children: row.map((value) => ({
        type: "tableCell",
        children: [{ type: "text", value }],
      })),
    })),
  };
}

// Keep prose untouched unless the three explicit load windows have matching values.
function loadSummary(text: string): RootContent[] | undefined {
  const load =
    /^([^：:\n。]{1,40}负载[^：:\n。]{0,20})[：:]\s*(\d+\s*核(?:主机)?)\s*1\s*[/、]\s*5\s*[/、]\s*15\s*分钟(?:系统)?负载(?:为|是|[：:])?\s*(\d+(?:\.\d+)?)\s*[/、]\s*(\d+(?:\.\d+)?)\s*[/、]\s*(\d+(?:\.\d+)?)\s*[，,]\s*((?:整机\s*)?CPU[^，。\n（(]{0,20}\d+(?:\.\d+)?%)(?:[（(](采样[^）)\n]{1,48})[）)])?。(.*)$/i.exec(
      text,
    );
  if (!load) return;
  const [, verdict, host, one, five, fifteen, cpu, time, rest] = load;
  const blocks: RootContent[] = [
    {
      type: "paragraph",
      children: [
        { type: "strong", children: [{ type: "text", value: verdict }] },
      ],
    },
    {
      type: "paragraph",
      children: [{ type: "text", value: `${host} · ${cpu}` }],
    },
    tableFromRows([
      ["1 分钟", "5 分钟", "15 分钟"],
      [one, five, fifteen],
    ]),
  ];
  if (time)
    blocks.push({
      type: "paragraph",
      children: [
        { type: "emphasis", children: [{ type: "text", value: time }] },
      ],
    });
  if (rest.trim())
    blocks.push({
      type: "paragraph",
      children: [{ type: "text", value: rest.trim() }],
    });
  return blocks;
}

function remarkDiagnosis() {
  return (tree: Root) => {
    tree.children = tree.children.flatMap((node): RootContent[] => {
      if (
        node.type !== "paragraph" ||
        node.children.length !== 1 ||
        node.children[0].type !== "text"
      )
        return [node];
      return loadSummary(node.children[0].value) ?? [node];
    });
    tree.children = tree.children.flatMap((node): RootContent[] => {
      if (node.type !== "paragraph") return [node];
      const parts = node.children;
      if (parts.length === 1 && parts[0].type === "text") {
        const table = comparisonTable(parts[0].value);
        if (table) return [table];
      }
      for (const [index, part] of parts.entries()) {
        if (part.type !== "text") continue;
        const match =
          /(?<![\w-])(jobs?|pods?|容器|节点|服务|进程|任务|告警名|实例)[ \t]*(依次为|依次是|分别为|分别是|包括|为|是|[:：])[ \t]*[:：]?[ \t]*([a-z0-9][\w./-]*(?:[ \t]*[、，,][ \t]*[a-z0-9][\w./-]*)+)[ \t]*([（(]各[^()（）\n]{1,20}[）)])?(?:[。；;]|[，,](?=均|都|其中)|$)/i.exec(
            part.value,
          );
        if (!match) continue;
        const [, label, relation, names, qualifier = ""] = match;
        const before = part.value.slice(0, match.index);
        const after = part.value
          .slice(match.index + match[0].length)
          .trimStart();
        const blocks: RootContent[] = [
          {
            type: "paragraph",
            children: [
              ...parts.slice(0, index),
              { type: "text", value: before },
              { type: "strong", children: [{ type: "text", value: label }] },
              { type: "text", value: `${qualifier}：` },
            ],
          },
          {
            type: "list",
            ordered: relation.startsWith("依次"),
            spread: false,
            children: names.split(/[、，,]/).map((name) => ({
              type: "listItem",
              spread: false,
              children: [
                {
                  type: "paragraph",
                  children: [{ type: "inlineCode", value: name.trim() }],
                },
              ],
            })),
          },
        ];
        if (after || index + 1 < parts.length) {
          blocks.push({
            type: "paragraph",
            children: [
              { type: "text", value: after },
              ...parts.slice(index + 1),
            ],
          });
        }
        return blocks;
      }
      return [node];
    });
  };
}

type CommandActions = {
  content: string;
  disabled: boolean;
  save: (value: string) => void;
  fill?: (value: string) => void;
  run?: (value: string) => void;
};
const Commands = createContext<CommandActions | undefined>(undefined);

const CodeBlock: Components["pre"] = ({ node, children }) => {
  const actions = useContext(Commands);
  const [edit, setEdit] = useState(false);
  const [value, setValue] = useState<string>();
  const position = node?.position;
  const block =
    actions &&
    position &&
    commandBlock(
      actions.content.slice(position.start.offset, position.end.offset),
    );
  if (!block || !actions) return <pre>{children}</pre>;
  const text = value ?? block.text;
  const invalid = actions.disabled || !text.trim();
  return (
    <>
      {edit ? (
        <Textarea
          autoFocus
          aria-label="编辑候选命令"
          className="my-2 max-h-64 font-mono md:text-xs"
          spellCheck={false}
          value={text}
          onChange={(e) => setValue(e.target.value)}
        />
      ) : (
        <pre>
          <code>{text}</code>
        </pre>
      )}
      <MessageFooter className="ai-command-actions">
        <span className="mr-auto text-xs text-muted-foreground">
          {block.shell}
        </span>
        <CopyButton label="复制命令" value={text} disabled={invalid} />
        <Button
          variant="ghost"
          size="icon-xs"
          title={edit ? "完成编辑" : "编辑命令"}
          aria-label={edit ? "完成编辑" : "编辑命令"}
          onClick={() => setEdit(!edit)}
        >
          {edit ? <Check /> : <Pencil />}
        </Button>
        <Button
          variant="ghost"
          size="xs"
          disabled={invalid}
          onClick={() => actions.save(text)}
        >
          <Library />
          存入命令库
        </Button>
        {actions.fill && (
          <Button
            variant="ghost"
            size="xs"
            disabled={invalid || unsafeTemplate(text)}
            onClick={() => actions.fill?.(text)}
          >
            <TerminalSquare />
            填入
          </Button>
        )}
        {actions.run && isAutomaticReadOnly(text) && (
          <Button
            variant="ghost"
            size="xs"
            disabled={invalid}
            onClick={() => actions.run?.(text)}
          >
            审批执行
          </Button>
        )}
      </MessageFooter>
    </>
  );
};

// Stable component identities preserve table scroll position while tokens stream in.
const plugins = [remarkGfm];
const diagnosisPlugins = [remarkGfm, remarkDiagnosis];
const components: Components = {
  pre: CodeBlock,
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => <span>{alt}</span>,
  table: ({ children }) => (
    <div
      className="data-table-wrap ai-markdown-table"
      role="region"
      aria-label="Markdown 表格"
      tabIndex={0}
    >
      <table className="data-table mysql-table">{children}</table>
    </div>
  ),
};

export function AiMarkdown({
  message,
  commands,
}: {
  message: AiHistoryMessage;
  commands?: CommandActions;
}) {
  const diagnosis =
    message.action === "diagnose" && message.role === "assistant";
  return (
    <Commands.Provider value={commands}>
      <Markdown
        skipHtml
        remarkPlugins={diagnosis ? diagnosisPlugins : plugins}
        components={components}
      >
        {formatAiReply(message) || "（无内容）"}
      </Markdown>
    </Commands.Provider>
  );
}
