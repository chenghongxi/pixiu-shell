import { useEffect, useEffectEvent, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChevronRight } from "lucide-react";
import { basicSetup } from "codemirror";
import { Compartment, EditorState, Prec, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { MySQL, PostgreSQL, sql } from "@codemirror/lang-sql";
import { useDatabaseDialect } from "@/lib/databases";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { mysqlStatements } from "@/lib/mysql-statements";

const statementField = (pg: boolean) =>
  StateField.define({
    create: (state) => mysqlStatements(state.doc.toString(), pg),
    update: (value, transaction) =>
      transaction.docChanged
        ? mysqlStatements(transaction.newDoc.toString(), pg)
        : value,
  });
const markerRoots = new WeakMap<Node, Root>();
class RunStatementMarker extends WidgetType {
  private readonly statement: string;
  private readonly run: (sql: string) => void;
  constructor(statement: string, run: (sql: string) => void) {
    super();
    this.statement = statement;
    this.run = run;
  }
  eq(other: RunStatementMarker) {
    return this.statement === other.statement;
  }
  toDOM(view: EditorView) {
    const marker = document.createElement("span");
    marker.className = "mysql-run-marker";
    const button = document.createElement("button");
    button.className = "mysql-run-statement";
    button.title = "执行此语句";
    button.setAttribute("aria-label", "执行此语句");
    button.type = "button";
    button.disabled = !view.state.facet(EditorView.editable);
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (view.state.facet(EditorView.editable)) this.run(this.statement);
    });
    const root = createRoot(button);
    root.render(<ChevronRight size={20} fill="currentColor" strokeWidth={0} />);
    marker.appendChild(button);
    markerRoots.set(marker, root);
    return marker;
  }
  destroy(dom: Node) {
    const root = markerRoots.get(dom);
    queueMicrotask(() => root?.unmount());
    markerRoots.delete(dom);
  }
}

const theme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--card)",
    color: "var(--foreground)",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "Menlo, Consolas, monospace",
    fontSize: "13px",
    lineHeight: "19px",
  },
  ".cm-gutters": {
    display: "none",
  },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-content": { caretColor: "var(--foreground)", padding: "8px 0" },
  ".cm-line": { padding: "0 8px" },
  ".dark &": {
    "--sql-selection":
      "color-mix(in srgb, var(--primary) 34%, var(--card-solid))",
  },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection":
    { backgroundColor: "var(--sql-selection, var(--active)) !important" },
  ".cm-cursor": { borderLeftColor: "var(--foreground)" },
  ".cm-tooltip": {
    backgroundColor: "var(--popover)",
    color: "var(--foreground)",
    borderColor: "var(--border)",
  },
  "&.cm-focused": { outline: "none" },
});
const highlighting = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.keyword, color: "var(--primary)" },
    { tag: tags.string, color: "var(--tone-teal)" },
    { tag: tags.number, color: "var(--tone-amber)" },
    {
      tag: tags.comment,
      color: "var(--muted-foreground)",
      fontStyle: "italic",
    },
  ]),
);

export function SqlPreview({ value }: { value: string }) {
  const { pg } = useDatabaseDialect();
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!root.current) return;
    const editor = new EditorView({
      parent: root.current,
      doc: value,
      extensions: [
        theme,
        highlighting,
        sql({ dialect: pg ? PostgreSQL : MySQL }),
        EditorView.lineWrapping,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
      ],
    });
    return () => editor.destroy();
  }, [value, pg]);
  return <div ref={root} className="min-h-0 flex-1 overflow-hidden" />;
}

export function SqlEditor({
  value,
  database,
  tables,
  fields,
  onChange,
  onExecute,
  disabled,
  onSelection,
}: {
  value: string;
  database: string;
  tables: string[];
  fields?: Record<string, string[]>;
  onChange: (value: string) => void;
  onExecute: (selection?: string) => void;
  disabled: boolean;
  onSelection?: (text: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const language = useRef(new Compartment());
  const { pg } = useDatabaseDialect();
  const dialect = pg ? PostgreSQL : MySQL;
  const editable = useRef(new Compartment());
  const change = useEffectEvent(onChange);
  const execute = useEffectEvent(onExecute);
  const selectionChange = useEffectEvent((text: string) => onSelection?.(text));
  const initial = useEffectEvent(() => ({ value, disabled }));
  const tableNames = JSON.stringify(tables);
  const tableFields = JSON.stringify(fields ?? {});
  useEffect(() => {
    if (!root.current) return;
    const start = initial();
    const statements = statementField(pg);
    const runWidgets = (state: EditorState) =>
      Decoration.set(
        state.field(statements).map((statement) =>
          Decoration.widget({
            widget: new RunStatementMarker(statement.sql, execute),
            side: 1,
          }).range(state.doc.lineAt(statement.from).to),
        ),
        true,
      );
    const runs = StateField.define({
      create: runWidgets,
      update: (decorations, transaction) =>
        transaction.docChanged ? runWidgets(transaction.state) : decorations,
      provide: (field) => EditorView.decorations.from(field),
    });
    const editor = new EditorView({
      parent: root.current,
      state: EditorState.create({
        doc: start.value,
        extensions: [
          basicSetup,
          theme,
          highlighting,
          statements,
          runs,
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({
            "aria-label": "SQL 编辑器",
            role: "textbox",
            "aria-multiline": "true",
          }),
          language.current.of(sql({ dialect })),
          editable.current.of(EditorView.editable.of(!start.disabled)),
          Prec.highest(
            keymap.of([
              {
                key: "Mod-Enter",
                run(editor) {
                  const selection = editor.state.sliceDoc(
                    editor.state.selection.main.from,
                    editor.state.selection.main.to,
                  );
                  execute(selection || undefined);
                  return true;
                },
              },
              indentWithTab,
            ]),
          ),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) change(update.state.doc.toString());
            if (update.selectionSet || update.docChanged) {
              const { from, to } = update.state.selection.main;
              selectionChange(update.state.sliceDoc(from, to));
            }
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, [pg, dialect]);
  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== value) {
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: value },
      });
    }
  }, [value]);
  useEffect(() => {
    const names: string[] = JSON.parse(tableNames);
    const fields: Record<string, string[]> = JSON.parse(tableFields);
    view.current?.dispatch({
      effects: language.current.reconfigure(
        sql({
          dialect,
          defaultSchema: database || undefined,
          schema: database
            ? {
                [database]: Object.fromEntries(
                  names.map((name) => [name, fields[name] ?? []]),
                ),
              }
            : {},
        }),
      ),
    });
  }, [database, tableNames, tableFields, dialect]);
  useEffect(() => {
    const editor = view.current;
    editor?.dispatch({
      effects: editable.current.reconfigure(EditorView.editable.of(!disabled)),
    });
    editor?.dom
      .querySelectorAll<HTMLButtonElement>(".mysql-run-statement")
      .forEach((button) => {
        button.disabled = disabled;
      });
  }, [disabled]);
  return <div ref={root} className="h-full min-h-0 overflow-hidden" />;
}
