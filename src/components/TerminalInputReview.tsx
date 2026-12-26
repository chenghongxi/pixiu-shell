import { useRef, useState } from "react";
import { ClipboardPaste, CornerDownLeft, Send, Terminal } from "lucide-react";
import {
  inspectInput,
  normalizeInput,
  type InputTarget,
} from "@/lib/terminal-input";
import "./TerminalInputReview.css";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

export type ReviewKind =
  "粘贴" | "快捷发送" | "命令建议" | "补全命令" | "批量执行";

export function InputReviewCode({
  label,
  lines,
  value,
  onChange,
}: {
  label: string;
  lines: number;
  value: string;
  onChange?: (value: string) => void;
}) {
  const gutter = useRef<HTMLDivElement>(null);
  return (
    <div className="input-review__code">
      <div ref={gutter} aria-hidden="true">
        {Array.from({ length: lines }, (_, i) => i + 1).join("\n")}
      </div>
      <textarea
        rows={Math.min(12, Math.max(3, lines))}
        aria-label={label}
        spellCheck={false}
        wrap="off"
        value={value}
        readOnly={!onChange}
        onScroll={(event) => {
          if (gutter.current)
            gutter.current.scrollTop = event.currentTarget.scrollTop;
        }}
        onChange={(event) => onChange?.(event.target.value)}
      />
    </div>
  );
}

export function TerminalInputReview({
  kind,
  initial,
  targets,
  bracketed = false,
  onRestoreFocus,
  onCancel,
  onConfirm,
}: {
  kind: ReviewKind;
  initial: string;
  targets: InputTarget[];
  bracketed?: boolean;
  onRestoreFocus?: () => void;
  onCancel: () => void;
  onConfirm: (text: string, fillOnly: boolean) => void;
}) {
  const [value, setValue] = useState(() => normalizeInput(initial));
  const { lines, trailing, long, controls, canFill } = inspectInput(value);
  const single =
    kind === "批量执行" || kind === "命令建议" || kind === "补全命令";
  const invalid = controls
    ? "包含不支持的控制字符，请删除后再发送。"
    : single && (!canFill || !value.trim() || long)
      ? "请输入不含控制符且不超过 4000 字符的单行命令。"
      : kind === "快捷发送" && long
        ? "快捷发送不能超过 4000 字符。"
        : "";
  const disabled = !value || !!invalid;
  const fillText = value.replace(/\n+$/, "");
  const fillBlocked = !bracketed && /[\n\t]/.test(fillText);
  let hint = "";
  if (invalid) hint = invalid;
  else if (fillBlocked && fillText.includes("\n"))
    hint = "换行可能直接执行，当前只能填入单行。";
  else if (fillBlocked) hint = "制表符可能触发补全，无法直接填入。";
  else if (trailing) hint = "末尾有换行，「仅填入」会自动移除。";
  else if (lines > 1) hint = "已开启括号粘贴，可填入多行。";
  else if (long) hint = "文本超过 4000 字符。";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent
        className="input-review"
        onCloseAutoFocus={(event) => {
          if (!onRestoreFocus) return;
          event.preventDefault();
          onRestoreFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {kind === "粘贴" ? <ClipboardPaste /> : <Terminal />}
            确认{kind}
          </DialogTitle>
          <DialogDescription className="sr-only">
            发送到 {targets.length} 个终端
          </DialogDescription>
        </DialogHeader>
        <div className="input-review__editor">
          <div className="input-review__meta">
            <ul>
              {targets.map((target, index) => (
                <li key={index}>
                  <Terminal size={14} />
                  {target.production && <strong>生产环境</strong>}
                  <span>{target.name}</span>
                  <code>{target.endpoint}</code>
                </li>
              ))}
            </ul>
            <span>
              {lines} 行 · {value.length} 字符
            </span>
          </div>
          <InputReviewCode
            label="发送内容"
            lines={lines}
            value={value}
            onChange={setValue}
          />
        </div>
        <DialogFooter>
          {hint && (
            <div className="input-review__hint">
              <span role={invalid ? "alert" : undefined}>
                <CornerDownLeft size={14} />
                {hint}
              </span>
              {trailing && (
                <button type="button" onClick={() => setValue(fillText)}>
                  移除末尾换行
                </button>
              )}
            </div>
          )}
          <div className="input-review__actions">
            <Button size="sm" variant="ghost" onClick={onCancel}>
              取消
            </Button>
            {kind !== "批量执行" && (
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || !fillText || fillBlocked}
                onClick={() => onConfirm(fillText, true)}
              >
                仅填入
              </Button>
            )}
            {kind !== "补全命令" && (
              <Button
                size="sm"
                disabled={disabled}
                onClick={() => onConfirm(value, false)}
              >
                <Send />
                {single ? "确认执行" : "确认发送"}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
