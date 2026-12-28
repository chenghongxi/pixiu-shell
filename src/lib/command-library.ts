import { useEffect, useState } from "react";
import { command, errorMessage } from "./api";
import { inspectInput, normalizeInput } from "./terminal-input";

export interface LibraryCommand {
  name: string;
  group: string;
  tags: string[];
  command: string;
  favorite: boolean;
  defaults?: Record<string, string>;
}

export function useCommandLibrary() {
  const [items, setItems] = useState<LibraryCommand[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    command<LibraryCommand[]>("command_library_load")
      .then((data) => {
        if (!cancelled) setItems(data);
      })
      .catch((e) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return { items: items ?? [], setItems, loaded: items !== null, error };
}

export function nameKey(name: string) {
  return name.trim().toLowerCase();
}

export function commandSummary(text: string) {
  return text.slice(0, 240).replace(/\r?\n/g, " ↵ ");
}

export function matchesCommand(item: LibraryCommand, needle: string) {
  return (
    !needle ||
    [item.name, item.command, item.group, ...item.tags].some((s) =>
      nameKey(s).includes(needle),
    )
  );
}

export function commandAction(item: LibraryCommand) {
  if (parameterNames(item.command).length) return "填写参数";
  const { preview, canFill } = inspectInput(item.command);
  return preview || !canFill ? "预览" : "填入";
}

export function mergeCommands(
  saved: LibraryCommand[],
  incoming: LibraryCommand[],
  overwrite: boolean,
) {
  const merged = new Map(saved.map((item) => [nameKey(item.name), item]));
  for (const item of incoming) {
    const key = nameKey(item.name);
    if (overwrite || !merged.has(key)) merged.set(key, item);
  }
  return [...merged.values()];
}

const placeholder = /\$\{([a-zA-Z_]\w*)\}/g;
export function parameterNames(template: string) {
  return [
    ...new Set(Array.from(template.matchAll(placeholder), (match) => match[1])),
  ];
}

export function secretParameters(template: string) {
  const names = new Set(
    parameterNames(template).filter((name) =>
      /pass|secret|token|key|credential|auth|pwd|cookie|session/i.test(name),
    ),
  );
  const positions =
    /(?:(?:password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|authorization|cookie|bearer)\b[\s:=]*|-[ap]\s*|:\/\/[^\s/]*:)["']?\$\{([a-z_]\w*)\}/gi;
  for (const match of template.matchAll(positions)) names.add(match[1]);
  return names;
}

export function renderTemplate(
  template: string,
  values: Map<string, string>,
  mask = false,
) {
  // Bound expansion before joining many copies of the same parameter.
  const limit = 60 * 1024;
  const secrets = mask ? secretParameters(template) : undefined;
  let remaining = limit;
  const text = normalizeInput(template)
    .replace(placeholder, (match, name: string) => {
      const value = values.get(name);
      if (!value) return match;
      const replacement = secrets?.has(name) ? "••••••" : value;
      remaining -= replacement.length;
      return remaining < 0 ? "" : replacement;
    })
    .replace(/\n+$/, "");
  return remaining < 0 || new TextEncoder().encode(text).length > limit
    ? null
    : text;
}
