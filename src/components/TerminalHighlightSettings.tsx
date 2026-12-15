import { useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Highlighter,
  Pencil,
  RotateCcw,
  Terminal,
  Trash2,
} from "lucide-react";
import type { ITheme } from "@xterm/xterm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Choice } from "@/components/Choice";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { highlightSpans } from "@/lib/terminal-highlight";
import {
  compileHighlightRules,
  isBuiltinRule,
  isThemeHighlightColor,
  MAX_HIGHLIGHT_NAME,
  MAX_HIGHLIGHT_PATTERN,
  MAX_HIGHLIGHT_RULES,
  resolveHighlightRules,
  resolveHighlightColor,
  themeColorNames,
  validateHighlightRule,
  type HighlightRule,
} from "@/lib/terminal-highlight-rules";

const colorLabels: Record<string, string> = {
  red: "主题红",
  yellow: "主题黄",
  green: "主题绿",
  blue: "主题蓝",
  magenta: "主题洋红",
  cyan: "主题青",
};
const colorOptions = [
  ...themeColorNames.map((color) => ({
    value: color,
    label: colorLabels[color],
  })),
  { value: "custom", label: "自定义" },
];
const builtinSamples: Record<string, string> = {
  prompt: "root@server",
  url: "https://example.com",
  error: "ERROR / failed / denied",
  warning: "WARNING / timeout / retrying",
  success: "OK / success / connected",
  info: "INFO / notice",
  debug: "DEBUG / trace",
  ipv4: "192.168.1.1",
  mac: "00:1a:2b:3c:4d:5e",
  path: "/var/log / ~/workspace",
};

const newRule = (): HighlightRule => ({
  id: crypto.randomUUID(),
  name: "",
  pattern: "",
  regex: false,
  caseSensitive: false,
  color: "red",
  enabled: true,
});

export function TerminalHighlightSettings({
  enabled,
  onEnabledChange,
  value,
  onChange,
  theme,
}: {
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  value: HighlightRule[] | null | undefined;
  onChange: (rules: HighlightRule[] | null) => void;
  theme: ITheme;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<HighlightRule | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const [sample, setSample] = useState(
    "root@server:~$ kubectl get pods\nERROR connection failed\nWARNING retrying in 3s\nINFO connected to 192.168.1.1\nOOMKilled Running\n/var/log/app.log",
  );
  const rules = useMemo(() => resolveHighlightRules(value), [value]);
  const error = useMemo(
    () => (editing ? validateHighlightRule(editing) : null),
    [editing],
  );
  const usesCustomColor = !!editing && !isThemeHighlightColor(editing.color);
  const previewRules = useMemo(() => {
    if (!editing || error) return rules;
    const index = rules.findIndex((rule) => rule.id === editing.id);
    if (index < 0) return [editing, ...rules];
    return rules.map((rule) => (rule.id === editing.id ? editing : rule));
  }, [rules, editing, error]);
  const compiledPreviewRules = useMemo(
    () => (open && enabled ? compileHighlightRules(previewRules, theme) : []),
    [open, enabled, previewRules, theme],
  );
  const preview = useMemo(() => {
    if (!compiledPreviewRules.length) return [];
    let offset = 0;
    return sample.split("\n").flatMap((line) => {
      const positions = Array.from({ length: line.length }, (_, x) => ({
        x,
        y: 0,
        width: 1,
        eligible: true,
      }));
      const spans = highlightSpans(
        line,
        positions,
        0,
        0,
        compiledPreviewRules,
      ).map((span) => ({ ...span, x: span.x + offset }));
      offset += line.length + 1;
      return spans;
    });
  }, [sample, compiledPreviewRules]);
  function updateRule(id: string, changes: Partial<HighlightRule>) {
    setEditing((current) =>
      current?.id === id ? { ...current, ...changes } : current,
    );
    onChange(
      rules.map((rule) => (rule.id === id ? { ...rule, ...changes } : rule)),
    );
  }
  function move(index: number, delta: number) {
    const next = [...rules];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  }
  function saveRule() {
    if (!editing || error) return;
    onChange(previewRules);
    setEditing(null);
  }
  const previewParts = preview.flatMap((span, index) => {
    const previous = preview[index - 1];
    const before = sample.slice(
      previous ? previous.x + previous.width : 0,
      span.x,
    );
    const highlighted = sample.slice(span.x, span.x + span.width);
    return [
      <span key={"plain-" + span.x}>{before}</span>,
      <span key={"color-" + span.x} style={{ color: span.color }}>
        {highlighted}
      </span>,
    ];
  });
  return (
    <>
      <Button
        type="button"
        variant="link"
        size="sm"
        className="highlight-text-action"
        onClick={() => setOpen(true)}
      >
        管理高亮规则
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setEditing(null);
        }}
      >
        <DialogContent
          ref={dialog}
          className="identity-dialog highlight-dialog"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            dialog.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <Highlighter />
              终端高亮规则
            </DialogTitle>
            <DialogDescription className="sr-only">
              靠前的规则优先，修改后请在设置页保存。
            </DialogDescription>
          </DialogHeader>
          <label className="highlight-enabled-toggle">
            <input
              id="terminal-highlight"
              type="checkbox"
              checked={enabled}
              onChange={(event) => onEnabledChange(event.target.checked)}
            />
            启用高亮
          </label>
          <div className="highlight-layout">
            <div className="highlight-rules">
              <div className="highlight-toolbar">
                <span className="highlight-section-title">
                  匹配规则 <small>{rules.length}</small>
                </span>
                <div className="highlight-toolbar-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant="link"
                    className="highlight-text-action"
                    onClick={() => setEditing(newRule())}
                    disabled={rules.length >= MAX_HIGHLIGHT_RULES}
                  >
                    添加规则
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    title="恢复内置规则"
                    aria-label="恢复内置规则"
                    onClick={() => {
                      onChange([
                        ...rules.filter((rule) => !isBuiltinRule(rule.id)),
                        ...resolveHighlightRules(null),
                      ]);
                      setEditing(null);
                    }}
                  >
                    <RotateCcw />
                  </Button>
                </div>
              </div>
              <div className="highlight-rule-list">
                {rules.map((rule, index) => (
                  <div
                    className="highlight-rule-row"
                    key={rule.id}
                    data-selected={editing?.id === rule.id}
                    data-enabled={rule.enabled}
                  >
                    <input
                      type="checkbox"
                      aria-label={"启用 " + rule.name}
                      checked={rule.enabled}
                      onChange={(event) =>
                        updateRule(rule.id, { enabled: event.target.checked })
                      }
                    />
                    <span
                      className="highlight-rule-swatch"
                      style={{
                        background: resolveHighlightColor(rule.color, theme),
                      }}
                    />
                    <button
                      type="button"
                      className="highlight-rule-name"
                      aria-label={"选择规则 " + rule.name}
                      onClick={() => setEditing({ ...rule })}
                    >
                      <span>
                        <strong>{rule.name}</strong>
                        <small className="highlight-rule-kind">
                          {isBuiltinRule(rule.id)
                            ? "内置"
                            : rule.regex
                              ? "正则"
                              : "文本"}
                        </small>
                      </span>
                      <small title={builtinSamples[rule.id] ?? rule.pattern}>
                        {builtinSamples[rule.id] ?? rule.pattern}
                      </small>
                    </button>
                    <div className="highlight-rule-actions">
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        title="上移"
                        aria-label={"上移 " + rule.name}
                        disabled={index === 0}
                        onClick={() => move(index, -1)}
                      >
                        <ArrowUp />
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        title="下移"
                        aria-label={"下移 " + rule.name}
                        disabled={index === rules.length - 1}
                        onClick={() => move(index, 1)}
                      >
                        <ArrowDown />
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        title="编辑"
                        aria-label={"编辑 " + rule.name}
                        onClick={() => setEditing({ ...rule })}
                      >
                        <Pencil />
                      </Button>
                      {!isBuiltinRule(rule.id) ? (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          className="highlight-rule-delete"
                          title="删除"
                          aria-label={"删除 " + rule.name}
                          onClick={() => {
                            onChange(
                              rules.filter((item) => item.id !== rule.id),
                            );
                            if (editing?.id === rule.id) setEditing(null);
                          }}
                        >
                          <Trash2 />
                        </Button>
                      ) : (
                        <span className="highlight-action-placeholder" />
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <div className="highlight-details">
              {editing && (
                <div className="highlight-editor">
                  <h3>
                    {isBuiltinRule(editing.id)
                      ? "编辑内置规则"
                      : rules.some((rule) => rule.id === editing.id)
                        ? "编辑规则"
                        : "添加规则"}
                  </h3>
                  {!isBuiltinRule(editing.id) && (
                    <>
                      <label>
                        名称
                        <Input
                          aria-label="规则名称"
                          value={editing.name}
                          maxLength={MAX_HIGHLIGHT_NAME}
                          onChange={(event) =>
                            setEditing({ ...editing, name: event.target.value })
                          }
                        />
                      </label>
                      <label>
                        匹配内容
                        <Input
                          aria-label="匹配内容"
                          value={editing.pattern}
                          maxLength={MAX_HIGHLIGHT_PATTERN}
                          onChange={(event) =>
                            setEditing({
                              ...editing,
                              pattern: event.target.value,
                            })
                          }
                        />
                      </label>
                      <div className="highlight-options">
                        <label>
                          <input
                            type="checkbox"
                            checked={editing.regex}
                            onChange={(event) =>
                              setEditing({
                                ...editing,
                                regex: event.target.checked,
                              })
                            }
                          />{" "}
                          正则表达式
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            checked={editing.caseSensitive}
                            onChange={(event) =>
                              setEditing({
                                ...editing,
                                caseSensitive: event.target.checked,
                              })
                            }
                          />{" "}
                          区分大小写
                        </label>
                      </div>
                    </>
                  )}
                  <div className="highlight-color-field">
                    <span>颜色</span>
                    <div className="highlight-color-picker">
                      <span
                        className="highlight-rule-swatch"
                        style={{
                          background: resolveHighlightColor(
                            editing.color,
                            theme,
                          ),
                        }}
                      />
                      <Choice
                        label="规则颜色"
                        value={usesCustomColor ? "custom" : editing.color}
                        onChange={(color) =>
                          setEditing({
                            ...editing,
                            color: color === "custom" ? "#ff5555" : color,
                          })
                        }
                        options={colorOptions}
                        triggerClassName="identity-dialog__select"
                        contentClassName="identity-dialog__select-content"
                        contentPosition="popper"
                      />
                      {usesCustomColor && (
                        <input
                          aria-label="自定义颜色"
                          type="color"
                          value={editing.color}
                          onChange={(event) =>
                            setEditing({
                              ...editing,
                              color: event.target.value,
                            })
                          }
                        />
                      )}
                    </div>
                  </div>
                  {error && (
                    <p className="highlight-error" role="status">
                      {error}
                    </p>
                  )}
                  {editing.regex && (
                    <small>使用 RE2 语法，不支持反向引用和环视。</small>
                  )}
                  <div className="highlight-editor-actions">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setEditing(null)}
                    >
                      取消
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={!!error}
                      onClick={saveRule}
                    >
                      应用规则
                    </Button>
                  </div>
                </div>
              )}
              <div className="highlight-preview">
                <div className="highlight-preview-heading">
                  <h3>
                    <Terminal />
                    终端预览
                  </h3>
                  <span>
                    {!enabled
                      ? "高亮已关闭"
                      : editing
                        ? "编辑中"
                        : `${rules.filter((rule) => rule.enabled).length} 条已启用`}
                  </span>
                </div>
                <pre
                  aria-label="高亮预览"
                  style={{
                    background: theme.background,
                    color: theme.foreground,
                  }}
                >
                  {previewParts}
                  {sample.slice(
                    preview.length
                      ? preview[preview.length - 1].x +
                          preview[preview.length - 1].width
                      : 0,
                  )}
                </pre>
                <details className="highlight-sample" open>
                  <summary>
                    <ChevronRight />
                    测试文本
                  </summary>
                  <Textarea
                    aria-label="预览文本"
                    id="highlight-sample"
                    value={sample}
                    maxLength={2048}
                    spellCheck={false}
                    onChange={(event) => setSample(event.target.value)}
                  />
                </details>
              </div>
            </div>
          </div>
          <DialogFooter>
            <span className="highlight-save-note">修改后请在设置页保存</span>
            <Button
              type="button"
              onClick={() => {
                setEditing(null);
                setOpen(false);
              }}
            >
              完成
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
