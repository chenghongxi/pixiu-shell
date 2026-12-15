import type { ITheme } from "@xterm/xterm";
import { RE2JS } from "re2js";

export type HighlightRule = {
  id: string;
  name: string;
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
  color: string;
  enabled: boolean;
};

type Builtin = {
  id: string;
  name: string;
  pattern: RegExp;
  color: string;
  group?: number;
};
const builtins: Builtin[] = [
  {
    id: "prompt",
    name: "提示符",
    pattern: /^(?:\([^)\n]+\)\s*)?\[?[\w.-]+@[\w.-]+(?=[:\s\]])/g,
    color: "green",
  },
  {
    id: "url",
    name: "网址",
    pattern: /\bhttps?:\/\/[^\s<>"']+/gi,
    color: "cyan",
  },
  {
    id: "error",
    name: "错误",
    pattern:
      /\b(?:error|errors|err|fail|failed|failure|fatal|panic|denied|refused|critical|exception|traceback)\b/gi,
    color: "red",
  },
  {
    id: "warning",
    name: "警告",
    pattern: /\b(?:warn|warning|warnings|deprecated|timeout|retrying)\b/gi,
    color: "yellow",
  },
  {
    id: "success",
    name: "成功",
    pattern:
      /\b(?:ok|success|successful|successfully|passed|completed|done|connected)\b/gi,
    color: "green",
  },
  { id: "info", name: "信息", pattern: /\b(?:info|notice)\b/gi, color: "blue" },
  {
    id: "debug",
    name: "调试",
    pattern: /\b(?:debug|trace)\b/gi,
    color: "magenta",
  },
  {
    id: "ipv4",
    name: "IPv4",
    pattern: /\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/g,
    color: "cyan",
  },
  {
    id: "mac",
    name: "MAC 地址",
    pattern: /\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/gi,
    color: "cyan",
  },
  {
    id: "path",
    name: "路径",
    pattern: /(?:^|[\s"'(])((?:\/|~\/)[^\s"'<>]+)/g,
    color: "magenta",
    group: 1,
  },
];

export const MAX_HIGHLIGHT_RULES = 64;
export const MAX_HIGHLIGHT_NAME = 80;
export const MAX_HIGHLIGHT_PATTERN = 256;
export const themeColorNames = [
  "red",
  "yellow",
  "green",
  "blue",
  "magenta",
  "cyan",
] as const;
type ThemeColor = (typeof themeColorNames)[number];
const hexColor = /^#[\da-f]{6}$/i;
const builtinRules = new Map(builtins.map((rule) => [rule.id, rule]));

export function isThemeHighlightColor(color: string): color is ThemeColor {
  return themeColorNames.includes(color as ThemeColor);
}

export function resolveHighlightColor(
  color: string,
  theme: ITheme,
): string | undefined {
  const resolved = isThemeHighlightColor(color) ? theme[color] : color;
  return resolved && hexColor.test(resolved) ? resolved : undefined;
}

const defaultHighlightRules: HighlightRule[] = builtins.map((rule) => ({
  id: rule.id,
  name: rule.name,
  pattern: "",
  regex: false,
  caseSensitive: false,
  color: rule.color,
  enabled: true,
}));

export function isBuiltinRule(id: string): boolean {
  return builtinRules.has(id);
}

function isHighlightRule(value: unknown): value is HighlightRule {
  if (!value || typeof value !== "object") return false;
  const rule = value as Partial<HighlightRule>;
  return (
    typeof rule.id === "string" &&
    typeof rule.name === "string" &&
    typeof rule.pattern === "string" &&
    typeof rule.color === "string" &&
    typeof rule.regex === "boolean" &&
    typeof rule.caseSensitive === "boolean" &&
    typeof rule.enabled === "boolean"
  );
}

function ruleFieldsError(rule: HighlightRule): string | null {
  if (!rule.id.trim() || rule.id.length > 80 || /\p{Cc}/u.test(rule.id))
    return "规则标识无效";
  if (!rule.name.trim()) return "请输入规则名称";
  if (rule.name.length > MAX_HIGHLIGHT_NAME)
    return "规则名称不能超过 80 个字符";
  if (/\p{Cc}/u.test(rule.name)) return "规则名称不能包含控制字符";
  if (!isThemeHighlightColor(rule.color) && !hexColor.test(rule.color))
    return "规则颜色无效";
  if (rule.pattern.length > MAX_HIGHLIGHT_PATTERN)
    return "匹配内容不能超过 256 个字符";
  if (!isBuiltinRule(rule.id) && !rule.pattern.trim()) return "请输入匹配内容";
  return null;
}

export function resolveHighlightRules(
  saved: HighlightRule[] | null | undefined,
): HighlightRule[] {
  if (!Array.isArray(saved))
    return defaultHighlightRules.map((rule) => ({ ...rule }));
  const seen = new Set<string>();
  const rules: HighlightRule[] = [];
  let customCount = 0;
  for (const rule of saved) {
    if (!isHighlightRule(rule) || ruleFieldsError(rule) || seen.has(rule.id))
      continue;
    if (
      !isBuiltinRule(rule.id) &&
      ++customCount > MAX_HIGHLIGHT_RULES - defaultHighlightRules.length
    )
      continue;
    seen.add(rule.id);
    rules.push(rule);
  }
  return [
    ...rules,
    ...defaultHighlightRules
      .filter((rule) => !seen.has(rule.id))
      .map((rule) => ({ ...rule })),
  ];
}

function compileCustomPattern(
  rule: HighlightRule,
): { pattern: RE2JS; error: null } | { pattern: null; error: string } {
  try {
    return {
      pattern: RE2JS.compile(
        rule.regex ? rule.pattern : RE2JS.quote(rule.pattern),
        rule.caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE,
      ),
      error: null,
    };
  } catch {
    return { pattern: null, error: "无效或不支持的正则表达式" };
  }
}

export function validateHighlightRule(rule: HighlightRule): string | null {
  if (!isHighlightRule(rule)) return "规则配置无效";
  const error = ruleFieldsError(rule);
  if (error || isBuiltinRule(rule.id)) return error;
  return compileCustomPattern(rule).error;
}

export type CompiledHighlightRule = {
  color: string;
  visit: (text: string, callback: (start: number, end: number) => void) => void;
};

export function compileHighlightRules(
  rules: HighlightRule[],
  theme: ITheme,
): CompiledHighlightRule[] {
  const compiled: CompiledHighlightRule[] = [];
  for (const rule of rules.slice(0, MAX_HIGHLIGHT_RULES)) {
    if (!isHighlightRule(rule) || !rule.enabled || ruleFieldsError(rule))
      continue;
    const color = resolveHighlightColor(rule.color, theme);
    if (!color) continue;
    const builtin = builtinRules.get(rule.id);
    if (builtin) {
      compiled.push({
        color,
        visit: (text, callback) => {
          for (const match of text.matchAll(builtin.pattern)) {
            const prefix = builtin.group
              ? match[0].length - match[builtin.group].length
              : 0;
            callback(match.index + prefix, match.index + match[0].length);
          }
        },
      });
    } else {
      const { pattern } = compileCustomPattern(rule);
      if (!pattern) continue;
      compiled.push({
        color,
        visit: (text, callback) => {
          const matcher = pattern.matcher(text);
          while (matcher.find()) {
            const start = matcher.start(),
              end = matcher.end();
            if (end > start) callback(start, end);
          }
        },
      });
    }
  }
  return compiled;
}
