import type { IDisposable, IMarker, ITheme, Terminal } from "@xterm/xterm";
import {
  compileHighlightRules,
  resolveHighlightRules,
  type CompiledHighlightRule,
  type HighlightRule,
} from "./terminal-highlight-rules";

type CellPosition = { y: number; x: number; width: number; eligible: boolean };
type Span = { y: number; x: number; width: number; color: string };
type HighlightRow = { marker: IMarker; signature: string };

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
  private theme: ITheme;
  private savedRules: HighlightRule[] | null | undefined;
  private rows = new Map<number, HighlightRow>();
  private lines = new Map<string, Span[]>();
  private eagerPositions = true;
  private subscriptions: IDisposable[];
  private frame: number | null = null;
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
    this.theme = theme;
    this.savedRules = rules;
    this.rules = compileHighlightRules(resolveHighlightRules(rules), theme);
    this.subscriptions = [
      terminal.onWriteParsed(() => this.schedule()),
      terminal.onScroll(() => this.schedule()),
      terminal.onResize(() => this.schedule()),
      terminal.buffer.onBufferChange(() => this.schedule()),
    ];
    const onVisibilityChange = () => this.schedule();
    document.addEventListener("visibilitychange", onVisibilityChange);
    this.subscriptions.push({
      dispose: () =>
        document.removeEventListener("visibilitychange", onVisibilityChange),
    });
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
    if (theme !== this.theme || rules !== this.savedRules) {
      this.theme = theme;
      this.savedRules = rules;
      this.rules = compileHighlightRules(resolveHighlightRules(rules), theme);
      this.lines.clear();
      this.eagerPositions = true;
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.disposed) return;
    if (
      !this.enabled ||
      !this.visible ||
      document.hidden ||
      this.terminal.buffer.active.type !== "normal" ||
      !this.rules.length
    ) {
      if (this.frame !== null) cancelAnimationFrame(this.frame);
      this.frame = null;
      this.clear();
      return;
    }
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.update();
    });
  }

  private clear(): void {
    for (const { marker } of this.rows.values()) marker.dispose();
    this.rows.clear();
    this.lines.clear();
    this.eagerPositions = true;
  }

  private update(): void {
    const terminal = this.terminal;
    const buffer = terminal.buffer.active;
    if (
      !this.enabled ||
      !this.visible ||
      document.hidden ||
      buffer.type !== "normal"
    ) {
      this.clear();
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
    const nextLines = new Map<string, Span[]>();
    const reusableCell = buffer.getNullCell();
    let hits = 0;
    let misses = 0;
    while (row <= last && spans.length < MAX_DECORATIONS) {
      const start = row;
      let text = "";
      let layout = "";
      let rows = 0;
      let wrapped = false;
      const positions: CellPosition[] = [];
      do {
        const line = buffer.getLine(row);
        if (!line) break;
        const columns = Math.min(terminal.cols, line.length);
        layout += `${columns};`;
        let contentEnd = text.length;
        for (let x = 0; x < columns; x++) {
          const cell = line.getCell(x, reusableCell);
          if (!cell) continue;
          const width = cell.getWidth();
          if (width === 0) {
            layout += `${rows},${x},0;`;
            continue;
          }
          const content = cell.getChars();
          const invisible = cell.isInvisible();
          const chars = invisible ? " " : content || " ";
          const eligible =
            cell.isFgDefault() && !cell.isInverse() && !invisible;
          if (width !== 1 || chars.length !== 1 || !eligible)
            layout += `${rows},${x},${width},${chars.length},${Number(eligible)};`;
          if (this.eagerPositions) {
            const position = { y: rows, x, width, eligible };
            for (let offset = 0; offset < chars.length; offset++)
              positions.push(position);
          }
          text += chars;
          if (content) contentEnd = text.length;
        }
        row++;
        rows++;
        wrapped = row < buffer.length && !!buffer.getLine(row)?.isWrapped;
        if (!wrapped) {
          text = text.slice(0, contentEnd);
        }
      } while (
        wrapped &&
        rows < MAX_LOGICAL_ROWS &&
        text.length < MAX_LOGICAL_CHARS
      );
      // Cache relative spans so unchanged lines survive scrolling and repeated output.
      const key = JSON.stringify([layout, text]);
      let matches = this.lines.get(key) ?? nextLines.get(key);
      if (!matches) {
        misses++;
        for (let y = start; !this.eagerPositions && y < row; y++) {
          const line = buffer.getLine(y);
          if (!line) continue;
          for (let x = 0; x < Math.min(terminal.cols, line.length); x++) {
            const cell = line.getCell(x, reusableCell);
            if (!cell || cell.getWidth() === 0) continue;
            const invisible = cell.isInvisible();
            const chars = invisible ? " " : cell.getChars() || " ";
            const position = {
              y: y - start,
              x,
              width: cell.getWidth(),
              eligible: cell.isFgDefault() && !cell.isInverse() && !invisible,
            };
            for (let offset = 0; offset < chars.length; offset++)
              positions.push(position);
          }
        }
        positions.length = text.length;
        matches = highlightSpans(text, positions, 0, rows - 1, this.rules);
      } else hits++;
      nextLines.set(key, matches);
      for (const match of matches) {
        const y = start + match.y;
        if (y >= first && y <= last) spans.push({ ...match, y });
      }
    }
    this.lines = nextLines;
    // Avoid a second cell scan during sustained full-screen output.
    this.eagerPositions = misses > hits;
    const limited = spans.slice(0, MAX_DECORATIONS);
    const grouped = new Map<number, Span[]>();
    for (const span of limited) {
      const line = grouped.get(span.y);
      if (line) line.push(span);
      else grouped.set(span.y, [span]);
    }
    const signatures = new Map(
      [...grouped].map(([y, line]) => [y, JSON.stringify(line)]),
    );
    for (const [y, current] of this.rows) {
      if (
        current.marker.isDisposed ||
        current.marker.line !== y ||
        current.signature !== signatures.get(y)
      ) {
        current.marker.dispose();
        this.rows.delete(y);
      }
    }
    const cursor = buffer.baseY + buffer.cursorY;
    for (const [y, line] of grouped) {
      if (this.rows.has(y)) continue;
      const marker = terminal.registerMarker(y - cursor);
      if (!marker) continue;
      this.rows.set(y, { marker, signature: signatures.get(y)! });
      for (const span of line) {
        terminal.registerDecoration({
          marker,
          x: span.x,
          width: span.width,
          foregroundColor: span.color,
          layer: "bottom",
        });
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    for (const subscription of this.subscriptions) subscription.dispose();
    this.clear();
  }
}
