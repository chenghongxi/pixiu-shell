import type { Host } from "./api";

export type InputTarget = ReturnType<typeof inputTarget>;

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
