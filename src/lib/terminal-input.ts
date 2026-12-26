import type { Host } from "./api";
import type { TerminalHandle } from "./terminal-ai";

export type InputTarget = ReturnType<typeof inputTarget>;
export type TerminalWindow = InputTarget & { id: string };
export type TerminalLookup = (id: string) => TerminalHandle | undefined;
export type TerminalSnapshot = TerminalWindow & { session: string | null };

export function snapshotTargets(
  targets: TerminalWindow[],
  lookup: TerminalLookup,
) {
  return targets.map((item) => ({
    ...item,
    session: lookup(item.id)?.sessionId() ?? null,
  }));
}

export function resolveTargets(
  snapshot: TerminalSnapshot[],
  targets: TerminalWindow[],
  lookup: TerminalLookup,
) {
  if (!snapshot.length || targets.length !== snapshot.length)
    throw new Error("目标列表已变化，请重新确认");
  return snapshot.map(({ id, name, endpoint, session }, index) => {
    const terminal = lookup(id);
    if (
      targets[index].id !== id ||
      targets[index].endpoint !== endpoint ||
      !session ||
      !terminal ||
      terminal.sessionId() !== session
    )
      throw new Error(`${name} 未连接或会话已变化，未发送任何命令`);
    return { terminal, id, name };
  });
}

export function inputTarget(host: Host, name: string, localUser?: string) {
  const address = host.port ? `${host.address}:${host.port}` : "本机";
  const user = host.local?.username || localUser || "未知用户";
  return {
    name,
    endpoint: `${user}@${address}`,
    production: [host.name, host.address, host.group, ...host.tags].some(
      (part) => /生产|线上|(?:^|[^a-z])prod(?:uction)?(?:[^a-z]|$)/i.test(part),
    ),
  };
}

export function normalizeInput(value: string) {
  return value.replace(/\r\n?/g, "\n");
}

export function inspectInput(value: string) {
  const text = normalizeInput(value);
  const lines = 1 + (text.match(/\n/g)?.length ?? 0);
  const trailing = text.endsWith("\n");
  const long = text.length > 4000;
  // Never forward embedded terminal sequences, even inside bracketed paste.
  // oxlint-disable-next-line eslint/no-control-regex
  const controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text);
  return {
    lines,
    trailing,
    long,
    controls,
    preview: lines > 1 || long || controls,
    canFill: !!text && lines === 1 && !controls && !text.includes("\t"),
  };
}
