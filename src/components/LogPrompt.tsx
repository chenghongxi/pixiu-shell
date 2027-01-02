import {
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type Ref,
} from "react";
import {
  ChangeSet,
  EditorState,
  StateEffect,
  StateField,
  Transaction,
} from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap } from "@codemirror/view";
import { history, historyKeymap, insertNewline, standardKeymap } from "@codemirror/commands";

class PromptTag extends WidgetType {
  readonly element: HTMLElement;
  constructor(element: HTMLElement) {
    super();
    this.element = element;
  }
  toDOM() {
    return this.element;
  }
}

const tagChar = "\uFFFC";
const insertTags = StateEffect.define<{ at: number; node: HTMLElement }[]>();
const markers = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (!effect.is(insertTags)) continue;
      next = next.update({
        add: effect.value.map(({ at, node }) =>
          Decoration.replace({ widget: new PromptTag(node) }).range(at, at + 1),
        ),
      });
    }
    return next;
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of((view) => view.state.field(field)),
  ],
});

const theme = EditorView.theme({
  "&": { height: "100%", minWidth: "0" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "inherit",
    fontSize: "12px",
    lineHeight: "20px",
    overflowX: "hidden",
    overflowY: "auto",
    minWidth: "0",
  },
  ".cm-content": {
    padding: "10px 0",
    width: "100%",
    minWidth: "0",
    caretColor: "var(--foreground)",
  },
  ".cm-line": { padding: "0" },
});

// Undo can restore the placeholder text, but not a removed attachment.
// Apply the cleanup before the view or the prompt listener sees that text.
function dispatchTransactions(transactions: readonly Transaction[], view: EditorView) {
  const state = transactions.at(-1)?.state;
  if (!state || !transactions.some((tr) => tr.docChanged)) {
    view.update(transactions);
    return;
  }
  const tags = state.field(markers).iter();
  const text = state.doc.toString();
  const removed = [];
  for (let at = text.indexOf(tagChar); at >= 0; at = text.indexOf(tagChar, at + 1)) {
    if (tags.value && tags.from === at) tags.next();
    else removed.push({ from: at, to: at + 1 });
  }
  if (!removed.length) return view.update(transactions);
  view.update([...transactions, state.update({
    changes: removed,
    annotations: Transaction.addToHistory.of(false),
    filter: false,
  })]);
}

export default function LogPrompt({
  files,
  logs,
  label,
  height,
  prompt,
  placeholder,
  maxLength,
  onEdit,
  onSend,
  ref,
}: {
  files: readonly { node: HTMLElement }[];
  logs: readonly { node?: HTMLElement; promptOffset?: number }[];
  label: string;
  height: number;
  prompt: string;
  placeholder: string;
  maxLength: number;
  onEdit: (text: string, positions: Map<HTMLElement, number>) => void;
  onSend: () => void;
  ref: Ref<{ focus(): void }>;
}) {
  const root = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const currentText = useRef(prompt);
  const edit = useEffectEvent(onEdit);
  const send = useEffectEvent(onSend);
  useImperativeHandle(ref, () => ({ focus: () => view.current?.focus() }), []);
  const limit = useEffectEvent(() => maxLength);
  const createState = useEffectEvent(() => {
    currentText.current = prompt;
    return EditorState.create({
      doc: prompt,
      selection: { anchor: prompt.length },
      extensions: [
        theme,
        markers,
        EditorView.lineWrapping,
        EditorView.clipboardOutputFilter.of((text) => text.replaceAll(tagChar, "")),
        history(),
        EditorView.contentAttributes.of({
          role: "textbox",
          "aria-label": label,
          "aria-multiline": "true",
        }),
        EditorState.changeFilter.of(
          (tr) => tr.newDoc.length - tr.state.field(markers).size <= limit(),
        ),
        keymap.of([
          {
            key: "Enter",
            shift: insertNewline,
            run: () => {
              send();
              return true;
            },
          },
          ...standardKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of(({ state, docChanged }) => {
          if (!docChanged) return;
          // Strip the object replacement characters before sending the prompt.
          let text = "", from = 0;
          const positions = new Map<HTMLElement, number>();
          for (
            const range = state.field(markers).iter();
            range.value;
            range.next()
          ) {
            text += state.sliceDoc(from, range.from);
            positions.set(range.value.spec.widget.element, text.length);
            from = range.to;
          }
          currentText.current = text + state.sliceDoc(from);
          edit(currentText.current, positions);
        }),
      ],
    });
  });
  useLayoutEffect(() => {
    const editor = new EditorView({ parent: root.current!, state: createState(), dispatchTransactions });
    view.current = editor;
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, []);

  useLayoutEffect(() => {
    const editor = view.current!;
    // External resets and history changes must not retain the previous draft's undo stack.
    if (currentText.current !== prompt) editor.setState(createState());
    const added = new Map<HTMLElement, number | undefined>();
    for (const { node, promptOffset } of logs) {
      if (node) added.set(node, promptOffset);
    }
    for (const { node } of files) added.set(node, undefined);
    const removed: { from: number; to: number }[] = [];
    for (
      const range = editor.state.field(markers).iter();
      range.value;
      range.next()
    ) {
      if (!added.delete(range.value.spec.widget.element))
        removed.push({ from: range.from, to: range.to });
    }
    if (!added.size && !removed.length) return;
    const changes = editor.state.changes(removed);
    const cursor = changes.mapPos(editor.state.selection.main.head);
    // Restored logs keep their text offsets; newly attached items use the caret.
    const inserts = [...added].map(([node, offset]) => ({
      node, from: Math.min(offset ?? cursor, changes.newLength),
    })).sort((a, b) => a.from - b.from);
    const tags = inserts.map(({ node, from }, i) => ({ node, at: from + i }));
    editor.dispatch({
      changes: changes.compose(
        ChangeSet.of(
          inserts.map(({ from }) => ({ from, insert: tagChar })),
          changes.newLength,
        ),
      ),
      effects: insertTags.of(tags),
      selection: { anchor: tags.length ? tags[tags.length - 1].at + 1 : cursor },
      scrollIntoView: true,
      annotations: Transaction.addToHistory.of(false),
    });
  }, [files, logs, prompt]);

  return (
    <div className="relative min-w-0 px-3 text-xs" style={{ height }}>
      <div ref={root} className="h-full min-w-0" />
      {!prompt && !logs.some(({ node }) => node) && !files.length && (
        <span aria-hidden="true" className="pointer-events-none absolute inset-x-3 top-2.5 truncate leading-5 text-muted-foreground">
          {placeholder}
        </span>
      )}
    </div>
  );
}
