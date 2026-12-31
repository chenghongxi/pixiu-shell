import {
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { EditorState, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap } from "@codemirror/view";
import { history, historyKeymap, standardKeymap } from "@codemirror/commands";

class LogTag extends WidgetType {
  private readonly element: HTMLElement;
  constructor(element: HTMLElement) {
    super();
    this.element = element;
  }
  toDOM() {
    return this.element;
  }
}

const theme = EditorView.theme({
  "&": { height: "100%" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "inherit",
    fontSize: "12px",
    lineHeight: "20px",
    overflow: "auto",
  },
  ".cm-content": { padding: "10px 12px", caretColor: "var(--foreground)" },
  ".cm-line": { padding: "0" },
});

export default function LogPrompt({
  children,
  label,
  height,
  prompt,
  offset,
  onEdit,
  onSend,
  onReady,
}: {
  children: ReactNode;
  label: string;
  height: number;
  prompt: string;
  offset?: number;
  onEdit: (text: string, offset?: number) => void;
  onSend: () => void;
  onReady: (editor: EditorView | null) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [tag] = useState(() => {
    const node = document.createElement("span");
    node.className = "mx-1.5 inline-flex align-top select-none";
    return node;
  });
  const initial = useEffectEvent(() => ({
    prompt,
    offset: Math.min(offset ?? prompt.length, prompt.length),
  }));
  const edit = useEffectEvent(onEdit);
  const send = useEffectEvent(onSend);
  const ready = useEffectEvent(onReady);
  useLayoutEffect(() => {
    const start = initial();
    const pos = start.offset;
    // The tag occupies one editor position. Only the surrounding text is sent.
    const marker = StateField.define({
      create: () =>
        Decoration.set([
          Decoration.replace({ widget: new LogTag(tag) }).range(pos, pos + 1),
        ]),
      update: (value, tr) => value.map(tr.changes),
      provide: (field) => [
        EditorView.decorations.from(field),
        EditorView.atomicRanges.of((view) => view.state.field(field)),
      ],
    });
    const editor = new EditorView({
      parent: root.current!,
      doc: start.prompt.slice(0, pos) + " " + start.prompt.slice(pos),
      selection: { anchor: pos + 1 },
      extensions: [
        theme,
        marker,
        EditorView.lineWrapping,
        history(),
        EditorView.contentAttributes.of({
          role: "textbox",
          "aria-label": label,
          "aria-multiline": "true",
        }),
        EditorState.changeFilter.of((tr) => tr.newDoc.length <= 4001),
        keymap.of([
          {
            key: "Enter",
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
          const range = state.field(marker).iter();
          if (!range.value) edit(state.doc.toString());
          else
            edit(
              state.sliceDoc(0, range.from) + state.sliceDoc(range.to),
              range.from,
            );
        }),
      ],
    });
    ready(editor);
    editor.focus();
    return () => {
      ready(null);
      editor.destroy();
    };
  }, [label, tag]);

  return (
    <div ref={root} style={{ height }}>
      {createPortal(children, tag)}
    </div>
  );
}
