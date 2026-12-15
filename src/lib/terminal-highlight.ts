import type { IDisposable, IMarker, ITheme, Terminal } from "@xterm/xterm";
import {
  compileHighlightRules,
  resolveHighlightRules,
  type CompiledHighlightRule,
  type HighlightRule,
} from "./terminal-highlight-rules";

type CellPosition = { y: number; x: number; width: number; eligible: boolean };
type Span = { y: number; x: number; width: number; color: string };

const MAX_LOGICAL_ROWS = 16;
const MAX_LOGICAL_CHARS = 8192;
const MAX_DECORATIONS = 400;

/** Find colors in priority order, mapping UTF-16 offsets back to terminal cells. */
export function highlightSpans(
  text: string,
  positions: Array<CellPosition | undefined>,
  firstRow: number,
  lastRow: number,
  rules: CompiledHighlightRule[],
): Span[] {
  const colors = new Map<string, { position: CellPosition; color: string }>();
  for (const rule of rules) {
    const color = rule.color;
    rule.visit(text, (start, end) => {
      for (let offset = start; offset < end; offset++) {
        const position = positions[offset];
        if (
          !position?.eligible ||
          position.y < firstRow ||
          position.y > lastRow
        )
          continue;
        const key = `${position.y}:${position.x}`;
        if (!colors.has(key)) colors.set(key, { position, color });
      }
    });
  }
  const cells = [...colors.values()].sort(
    (a, b) => a.position.y - b.position.y || a.position.x - b.position.x,
  );
  const spans: Span[] = [];
  for (const { position, color } of cells) {
    const previous = spans[spans.length - 1];
    if (
      previous &&
      previous.y === position.y &&
      previous.x + previous.width === position.x &&
      previous.color === color
    ) {
      previous.width += position.width;
    } else {
      spans.push({
        y: position.y,
        x: position.x,
        width: position.width,
        color,
      });
    }
  }
  return spans;
}

export class TerminalHighlighter implements IDisposable {
  private terminal: Terminal;
  private enabled: boolean;
  private visible: boolean;
  private rules: CompiledHighlightRule[];
  private markers = new Map<number, IMarker>();
  private subscriptions: IDisposable[];
  private frame: number | null = null;
  private signature = "";
  private disposed = false;

  constructor(
    terminal: Terminal,
    enabled: boolean,
    visible: boolean,
    theme: ITheme,
    rules?: HighlightRule[] | null,
  ) {
    this.terminal = terminal;
    this.enabled = enabled;
    this.visible = visible;
    this.rules = compileHighlightRules(resolveHighlightRules(rules), theme);
    this.subscriptions = [
      terminal.onWriteParsed(() => this.schedule()),
      terminal.onScroll(() => this.schedule()),
      terminal.onResize(() => this.schedule()),
      terminal.buffer.onBufferChange(() => this.schedule()),
    ];
    this.schedule();
  }

  configure(
    enabled: boolean,
    visible: boolean,
    theme: ITheme,
    rules?: HighlightRule[] | null,
  ): void {
    this.enabled = enabled;
    this.visible = visible;
    this.rules = compileHighlightRules(resolveHighlightRules(rules), theme);
    this.schedule();
  }

  private schedule(): void {
    if (this.disposed || this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.update();
    });
  }

  private clear(): void {
    for (const marker of this.markers.values()) marker.dispose();
    this.markers.clear();
    this.signature = "";
  }

  private update(): void {
    const terminal = this.terminal;
    const buffer = terminal.buffer.active;
    if (!this.enabled || !this.visible || buffer.type !== "normal") {
      if (this.markers.size) this.clear();
      return;
    }
    const first = buffer.viewportY;
    const last = Math.min(buffer.length - 1, first + terminal.rows - 1);
    let row = first;
    for (
      let n = 0;
      row > 0 && buffer.getLine(row)?.isWrapped && n < MAX_LOGICAL_ROWS - 1;
      n++
    )
      row--;
    const spans: Span[] = [];
    while (row <= last && spans.length < MAX_DECORATIONS) {
      let text = "";
      const positions: Array<CellPosition | undefined> = [];
      let rows = 0;
      let wrapped = false;
      do {
        const line = buffer.getLine(row);
        if (!line) break;
        let contentEnd = text.length;
        for (let x = 0; x < Math.min(terminal.cols, line.length); x++) {
          const cell = line.getCell(x);
          if (!cell || cell.getWidth() === 0) continue;
          const content = cell.getChars();
          const chars = cell.isInvisible() ? " " : content || " ";
          const position = {
            y: row,
            x,
            width: cell.getWidth(),
            eligible:
              cell.isFgDefault() && !cell.isInverse() && !cell.isInvisible(),
          };
          for (let offset = 0; offset < chars.length; offset++)
            positions.push(position);
          text += chars;
          if (content) contentEnd = text.length;
        }
        row++;
        rows++;
        wrapped = row < buffer.length && !!buffer.getLine(row)?.isWrapped;
        if (!wrapped) {
          text = text.slice(0, contentEnd);
          positions.length = contentEnd;
        }
      } while (
        wrapped &&
        rows < MAX_LOGICAL_ROWS &&
        text.length < MAX_LOGICAL_CHARS
      );
      spans.push(...highlightSpans(text, positions, first, last, this.rules));
    }
    const limited = spans.slice(0, MAX_DECORATIONS);
    const signature = JSON.stringify([first, last, terminal.cols, limited]);
    if (
      signature === this.signature &&
      [...this.markers].every(
        ([row, marker]) => !marker.isDisposed && marker.line === row,
      )
    )
      return;
    this.clear();
    this.signature = signature;
    const cursor = buffer.baseY + buffer.cursorY;
    for (const span of limited) {
      let marker = this.markers.get(span.y);
      if (!marker) {
        marker = terminal.registerMarker(span.y - cursor);
        if (!marker) continue;
        this.markers.set(span.y, marker);
      }
      terminal.registerDecoration({
        marker,
        x: span.x,
        width: span.width,
        foregroundColor: span.color,
        layer: "bottom",
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    for (const subscription of this.subscriptions) subscription.dispose();
    this.clear();
  }
}
