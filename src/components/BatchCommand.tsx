import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, Send, TerminalSquare, X } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { errorMessage } from "@/lib/api";
import { listCommandHistory } from "@/lib/command-history";
import { toast } from "sonner";
import type { TerminalHandle } from "@/lib/terminal-ai";
import type { InputTarget } from "@/lib/terminal-input";
import { TerminalInputReview } from "./TerminalInputReview";

type BatchWindow = InputTarget & { id: string };

export function BatchCommand({
  windows,
  scope,
  getTerminal,
  onClose,
}: {
  windows: BatchWindow[];
  scope: string;
  getTerminal: (id: string) => TerminalHandle | undefined;
  onClose: () => void;
}) {
  const [all, setAll] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{
    scope: string;
    initial: string;
    snapshot: (BatchWindow & { session: string | null })[];
  } | null>(null);
  if (review && review.scope !== scope) setReview(null);
  const sending = useRef(false);
  const historyRef = useRef<string[]>([]);
  const historyIndexRef = useRef(-1);
  const draftRef = useRef("");
  const refreshHistory = useCallback(() => {
    void listCommandHistory(undefined, undefined, 100)
      .then((entries) => {
        historyRef.current = entries.map((entry) => entry.command);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    refreshHistory();
  }, [refreshHistory]);
  const [results, setResults] = useState<
    { id: string; name: string; error?: string }[]
  >([]);
  const targets = windows.filter(
    (window) => all || selected.includes(window.id),
  );
  function preview(initial: string) {
    if (sending.current || !initial.trim() || !targets.length) return;
    setReview({
      scope,
      initial,
      snapshot: targets.map((item) => ({
        ...item,
        session: getTerminal(item.id)?.sessionId() ?? null,
      })),
    });
  }
  async function execute(value: string) {
    if (sending.current || !review) return;
    setReview(null);
    const { snapshot } = review;
    const ready: { terminal: TerminalHandle; id: string; name: string }[] = [];
    for (const [index, item] of snapshot.entries()) {
      const terminal = getTerminal(item.id);
      if (
        targets[index]?.id !== item.id ||
        targets[index].endpoint !== item.endpoint ||
        !item.session ||
        !terminal ||
        terminal.sessionId() !== item.session
      )
        break;
      ready.push({ terminal, id: item.id, name: item.name });
    }
    if (
      review.scope !== scope ||
      targets.length !== snapshot.length ||
      ready.length !== snapshot.length
    ) {
      toast.error("批量目标未连接或会话已变化，未发送任何命令");
      return;
    }
    sending.current = true;
    setBusy(true);
    setResults([]);
    try {
      const results = await Promise.all(
        ready.map(async ({ terminal, id, name }) => {
          try {
            await terminal.execute(value);
            return { id, name };
          } catch (error) {
            return { id, name, error: errorMessage(error) };
          }
        }),
      );
      setResults(results);
      setText("");
      historyIndexRef.current = -1;
      draftRef.current = "";
      refreshHistory();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  const failed = results.filter((result) => result.error);
  return (
    <section className="batch-command-bar" aria-label="批量命令栏">
      {review && (
        <TerminalInputReview
          kind="批量执行"
          initial={review.initial}
          targets={review.snapshot}
          onCancel={() => setReview(null)}
          onConfirm={(value) => void execute(value)}
        />
      )}
      <div className="batch-command-scope">
        <details className="batch-targets">
          <summary>
            <TerminalSquare />
            <strong>{all ? "全部窗口" : "指定窗口"}</strong>
            <span>
              {targets.length} / {windows.length}
            </span>
            <ChevronDown />
          </summary>
          <div className="batch-target-picker">
            <label>
              <input
                type="checkbox"
                disabled={busy}
                checked={all}
                onChange={(event) => {
                  setAll(event.target.checked);
                  setSelected([]);
                }}
              />
              全部窗口（包含新建窗口）
            </label>
            {windows.map((window) => (
              <label key={window.id}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={all || selected.includes(window.id)}
                  onChange={(event) => {
                    const current = all
                      ? windows.map((item) => item.id)
                      : selected;
                    setAll(false);
                    setSelected(
                      event.target.checked
                        ? [...new Set([...current, window.id])]
                        : current.filter((id) => id !== window.id),
                    );
                  }}
                />
                {window.name}
              </label>
            ))}
            {!windows.length ? <p>打开 SSH 终端后即可批量执行</p> : null}
          </div>
        </details>
        <span className="batch-command-hint">
          Enter 执行到{all ? "全部" : "选中的"} {targets.length} 个终端
        </span>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="收起批量命令"
          disabled={busy}
          onClick={onClose}
        >
          <X />
        </Button>
      </div>
      <form
        className="batch-command-input"
        onSubmit={(event) => {
          event.preventDefault();
          preview(text);
        }}
      >
        <span aria-hidden="true">$</span>
        <Input
          autoFocus
          aria-label="批量命令"
          placeholder={
            targets.length ? "输入命令，回车批量执行…" : "请先打开 SSH 终端"
          }
          value={text}
          disabled={busy || !targets.length}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData("text/plain");
            const { selectionStart, selectionEnd } = event.currentTarget;
            const next =
              text.slice(0, selectionStart ?? text.length) +
              pasted +
              text.slice(selectionEnd ?? text.length);
            if (/[\r\n]/.test(pasted) || next.length > 4000) {
              event.preventDefault();
              preview(next);
            }
          }}
          onChange={(event) => {
            historyIndexRef.current = -1;
            draftRef.current = event.target.value;
            setText(event.target.value);
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              (event.nativeEvent.isComposing || event.keyCode === 229)
            ) {
              event.preventDefault();
              return;
            }
            if (event.key === "ArrowUp" && historyRef.current.length) {
              event.preventDefault();
              if (historyIndexRef.current < 0) draftRef.current = text;
              const next = Math.min(
                historyRef.current.length - 1,
                historyIndexRef.current + 1,
              );
              historyIndexRef.current = next;
              setText(historyRef.current[next] ?? "");
            } else if (event.key === "ArrowDown" && historyIndexRef.current >= 0) {
              event.preventDefault();
              const next = historyIndexRef.current - 1;
              historyIndexRef.current = next;
              setText(next < 0 ? draftRef.current : (historyRef.current[next] ?? ""));
            }
          }}
          maxLength={4000}
        />
        <Button
          type="submit"
          size="icon-sm"
          aria-label={`执行到 ${targets.length} 个窗口`}
          title="回车执行"
          disabled={busy || !targets.length || !text.trim()}
        >
          <Send />
        </Button>
      </form>
      <div className="batch-command-result" aria-live="polite">
        {busy
          ? "正在发送…"
          : results.length
            ? `已发送 ${results.length - failed.length} / ${results.length} · 输出见对应终端`
            : "命令输出保留在各终端中"}
        {failed.length ? (
          <details>
            <summary>{failed.length} 个窗口发送失败</summary>
            {failed.map((result) => (
              <p key={result.id}>
                {result.name}：{result.error}
              </p>
            ))}
          </details>
        ) : null}
      </div>
    </section>
  );
}
