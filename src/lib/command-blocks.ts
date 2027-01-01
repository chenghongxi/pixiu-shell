import type { IMarker, Terminal } from "@xterm/xterm";

export const longCommandSeconds = 30;

export interface CommandBlock {
  marker: IMarker;
  command: string;
  cwd?: string;
  started: number;
  duration?: number;
  code?: number;
  output: string;
  truncated: boolean;
}

export function blockStatus(block: CommandBlock) {
  if (block.duration == null) return "执行中";
  const time =
    block.duration < 1000
      ? `${block.duration} ms`
      : `${(block.duration / 1000).toFixed(1)} s`;
  return `${block.code == null ? "状态未知" : block.code === 0 ? "成功" : `退出码 ${block.code}`} · ${time}`;
}

// Snapshot at the boundary, before another prompt can overwrite or reflow these rows.
function readRange(
  terminal: Terminal,
  marker: IMarker,
  column: number,
  limit: number,
  continued?: Map<number, number>,
) {
  const buffer = terminal.buffer.normal;
  const end = buffer.baseY + buffer.cursorY;
  let text = "";
  if (marker.isDisposed || marker.line > end) return { text, truncated: true };
  for (let y = marker.line; y <= end; y++) {
    const line = buffer.getLine(y);
    if (!line) return { text, truncated: true };
    if (y > marker.line && !line.isWrapped) text += "\n";
    text += line.translateToString(
      true,
      y === marker.line ? column : (continued?.get(y - marker.line) ?? 0),
      y === end ? buffer.cursorX : undefined,
    );
    if (text.length > limit)
      return { text: text.slice(0, limit), truncated: true };
  }
  return { text: text.replace(/\n$/, ""), truncated: false };
}

export function trackCommands(
  terminal: Terminal,
  directory: () => string | undefined,
  changed: (items: CommandBlock[]) => void,
  finished: (block: CommandBlock) => void,
) {
  const items: CommandBlock[] = [];
  let prompt: { marker: IMarker; column: number } | undefined;
  const continued = new Map<number, number>();
  let running: CommandBlock | undefined;
  let output: IMarker | undefined;
  let column = 0;
  function finish(code?: number) {
    if (!running) return;
    const range = output && readRange(terminal, output, column, 256 * 1024);
    const block = {
      ...running,
      code,
      duration: Math.max(0, Date.now() - running.started),
      output: range?.text ?? "",
      truncated: range?.truncated ?? true,
    };
    items[items.length - 1] = block;
    running = undefined;
    output?.dispose();
    output = undefined;
    let size = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      size += items[i].command.length + items[i].output.length;
      if (size > 2 * 1024 * 1024 || items.length - i > 200) {
        for (const old of items.splice(0, i + 1)) old.marker.dispose();
        break;
      }
    }
    changed([...items]);
    if (code != null && block.duration >= longCommandSeconds * 1000) finished(block);
  }
  const handler = terminal.parser.registerOscHandler(133, (data) => {
    if (!data.endsWith(";pixiu")) return false;
    if (terminal.buffer.active.type !== "normal") return true;
    if (data === "B;pixiu") {
      finish();
      prompt?.marker.dispose();
      continued.clear();
      prompt = {
        marker: terminal.registerMarker(),
        column: terminal.buffer.normal.cursorX,
      };
    } else if (data === "B;more;pixiu" && prompt) {
      const buffer = terminal.buffer.normal;
      continued.set(
        buffer.baseY + buffer.cursorY - prompt.marker.line,
        buffer.cursorX,
      );
    } else if (data === "C;pixiu" && prompt) {
      const { marker, column: start } = prompt;
      prompt = undefined;
      const command = readRange(terminal, marker, start, 60 * 1024, continued);
      if (command.truncated || !command.text.trim()) {
        marker.dispose();
        return true;
      }
      running = {
        marker,
        command: command.text,
        cwd: directory(),
        started: Date.now(),
        output: "",
        truncated: false,
      };
      output = terminal.registerMarker();
      column = terminal.buffer.normal.cursorX;
      items.push(running);
      changed([...items]);
    } else if (data.startsWith("D;")) {
      const match = /^D;(\d{1,3});pixiu$/.exec(data);
      finish(match && Number(match[1]) <= 255 ? Number(match[1]) : undefined);
    }
    return true;
  });
  return () => {
    handler.dispose();
    prompt?.marker.dispose();
    output?.dispose();
    items.forEach((item) => item.marker.dispose());
  };
}
