import Markdown, { type Components } from "react-markdown";
import { createContext, useContext, useMemo, useState } from "react";
import {
  ChevronRight,
  Library,
  TerminalSquare,
  WrapText,
  type LucideIcon,
} from "lucide-react";
import { commandBlock, unsafeTemplate } from "@/lib/terminal-ai";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";
import remarkGfm from "remark-gfm";
import type { Root, RootContent, Table } from "mdast";
import type { AiHistoryMessage } from "@/lib/ai-history";
import {
  diagnosisLayout,
  formatAiReply,
  metricSummary,
  observationList,
  reading,
  readingsInText,
  type DiagnosisAnswer,
  type DiagnosisMetric,
} from "@/lib/ai-markdown";
import type { EvidenceTarget } from "./AiToolCalls";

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
      if (node.type !== "paragraph") return [node];
      const parts = node.children;
      if (parts.length === 1 && parts[0].type === "text") {
        const text = parts[0].value;
        const table = comparisonTable(text);
        if (table) return [table];
        const summary =
          loadSummary(text) ?? metricSummary(text) ?? observationList(text);
        if (summary) return summary;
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
  disabled: boolean;
  save: (value: string) => void;
  fill?: (value: string) => void;
};
const Commands = createContext<{ content: string; actions?: CommandActions }>({
  content: "",
});

function CodeAction({
  icon: Icon,
  label,
  disabled,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon className="size-3.5" />
    </Button>
  );
}

const AskCodeBlock: Components["pre"] = ({ node, children }) => {
  const { content, actions } = useContext(Commands);
  const code = node?.children[0];
  if (code?.type !== "element" || code.tagName !== "code")
    return <pre>{children}</pre>;
  const position = node?.position;
  const commands =
    position &&
    commandBlock(content.slice(position.start.offset, position.end.offset));
  const classes = code.properties.className;
  const language = Array.isArray(classes)
    ? classes.find((name) => String(name).startsWith("language-"))
    : undefined;
  const name = String(language ?? "").slice("language-".length);
  if (commands)
    return commands.map((command, index) => (
      <CodePanel key={index} name={name} source={command} actions={actions} />
    ));
  const source = code.children[0];
  return (
    <CodePanel
      name={name}
      source={source?.type === "text" ? source.value.replace(/\n$/, "") : ""}
    />
  );
};

function CodePanel({
  name,
  source: text,
  actions,
}: {
  name: string;
  source: string;
  actions?: CommandActions;
}) {
  const [wrap, setWrap] = useState<boolean>();
  const plain = !name || /^(text|plaintext|txt)$/i.test(name);
  const wrapped = wrap ?? !plain;
  const invalid = actions?.disabled || !text.trim();
  return (
    <div className="ai-code-block">
      <div className="ai-code-toolbar">
        <span className="mr-auto truncate">{plain ? "纯文本" : name}</span>
        {actions && (
          <>
            <CodeAction
              icon={Library}
              label="存入命令库"
              disabled={invalid}
              onClick={() => actions.save(text)}
            />
            {actions.fill && (
              <CodeAction
                icon={TerminalSquare}
                label="填入终端"
                disabled={invalid || unsafeTemplate(text)}
                onClick={() => actions.fill?.(text)}
              />
            )}
          </>
        )}
        <CodeAction
          icon={WrapText}
          label={wrapped ? "关闭自动换行" : "开启自动换行"}
          onClick={() => setWrap(!wrapped)}
        />
        <CopyButton
          label={actions ? "复制命令" : "复制代码"}
          value={text}
          disabled={invalid}
        />
      </div>
      <pre data-wrap={wrapped}>
        <code>{text}</code>
      </pre>
    </div>
  );
}

// Stable component identities preserve table scroll position while tokens stream in.
const plugins = [remarkGfm];
const diagnosisPlugins = [remarkGfm, remarkDiagnosis];
const components: Components = {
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
const askComponents: Components = { ...components, pre: AskCodeBlock };

const Evidence = createContext<{
  messageId: string;
  layout: ReturnType<typeof diagnosisLayout>;
  onLocate?: (target: EvidenceTarget) => void;
} | null>(null);

function MetricReading({
  metric,
  compact,
}: {
  metric: DiagnosisMetric;
  compact?: boolean;
}) {
  const evidence = useContext(Evidence);
  const value = compact ? metric.value : reading(metric);
  if (!evidence?.onLocate) return <strong>{value}</strong>;
  return (
    <button
      type="button"
      title="定位采样证据"
      aria-label={`查看${metric.label}的采样证据：${reading(metric)}`}
      className="cursor-pointer font-semibold text-primary tabular-nums"
      onClick={(event) =>
        evidence.onLocate?.({
          messageId: evidence.messageId,
          metric,
          trigger: event.currentTarget,
        })
      }
    >
      {value}
    </button>
  );
}

const evidenceComponents: Components = {
  ...components,
  th: function EvidenceHeader({ node, children, ...props }) {
    const unit = useContext(Evidence)?.layout.headers.get(
      node?.position?.start.offset ?? -1,
    );
    return (
      <th {...props}>
        {children}
        {unit && (
          <span className="block text-[10px] font-normal text-muted-foreground">
            {unit}
          </span>
        )}
      </th>
    );
  },
  td: function EvidenceCell({ node, children, ...props }) {
    const cell = useContext(Evidence)?.layout.cells.get(
      node?.position?.start.offset ?? -1,
    );
    return <td {...props}>{cell ? <MetricReading {...cell} /> : children}</td>;
  },
};

export function AiMarkdown({
  message,
  commands,
  answer,
  onLocate,
}: {
  message: AiHistoryMessage;
  commands?: CommandActions;
  answer?: DiagnosisAnswer;
  onLocate?: (target: EvidenceTarget) => void;
}) {
  const diagnosis =
    message.action === "diagnose" && message.role === "assistant";
  const ask =
    message.role === "assistant" &&
    (message.action === "custom" || message.action === "chat");
  const layout = useMemo(() => answer && diagnosisLayout(answer), [answer]);
  const readings = !!layout?.metrics.length && (
    <ul>
      {layout.metrics.map((metric, index) => (
        <li key={index} className="wrap-anywhere">
          {metric.label}：
          <MetricReading metric={metric} />
        </li>
      ))}
    </ul>
  );
  return (
    <Commands.Provider value={{ content: message.content, actions: commands }}>
      <Evidence.Provider
        value={layout ? { messageId: message.id, layout, onLocate } : null}
      >
        <Markdown
          skipHtml
          remarkPlugins={diagnosis ? diagnosisPlugins : plugins}
          components={
            ask
              ? askComponents
              : layout?.cells.size
                ? evidenceComponents
                : components
          }
        >
          {answer?.content || formatAiReply(message) || "（无内容）"}
        </Markdown>
        {layout && readingsInText(layout.text, layout.metrics) ? (
          <details className="group/readings min-w-0">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
              <ChevronRight className="size-3.5 group-open/readings:rotate-90" />
              采样指标 · {layout.metrics.length}
            </summary>
            {readings}
          </details>
        ) : (
          readings
        )}
      </Evidence.Provider>
      {answer?.note && (
        <blockquote>
          <Markdown skipHtml remarkPlugins={plugins} components={components}>
            {answer.note}
          </Markdown>
        </blockquote>
      )}
    </Commands.Provider>
  );
}
