import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Bot, ChevronRight, FileText, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { AiMarkdown } from "./AiMarkdown";
import { Choice } from "@/components/Choice";
import { AiToolCalls } from "./AiToolCalls";
import { DatabaseListPagination } from "./databases/DatabaseListPagination";
import { DeleteConfirmDialog } from "@/components/DeleteConfirmDialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import {
  deleteAiHistory,
  listAiHistory,
  readAiHistory,
  setAiHistoryRetention,
  type AiConversation,
  type AiConversationSummary,
} from "@/lib/ai-history";

function conversationSource(item: AiConversationSummary) {
  if (!item.target) return "独立问答";
  return `${item.target.mode === "mysql" ? "数据库 AI" : "主机 AI"} · ${item.hostName}`;
}

function ConversationNumber({ item }: { item: AiConversationSummary }) {
  if (item.sequence == null) return null;
  return (
    <b
      className="shrink-0 font-medium text-primary tabular-nums"
      title="会话编号"
    >
      #{item.sequence}
    </b>
  );
}

function useAiHistory(initialPage?: number) {
  const [result, setResult] = useState<
    Awaited<ReturnType<typeof listAiHistory>>
  >({
    days: 30,
    items: [],
    page: 1,
    total: 0,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(false);

  const revision = useRef(0);
  const load = useCallback((page?: number) => {
    const id = ++revision.current;
    return listAiHistory(page)
      .then((value) => {
        if (id === revision.current) setResult(value);
      })
      .catch((value) => {
        if (id === revision.current) setError(errorMessage(value));
      })
      .finally(() => {
        if (id === revision.current) setLoading(false);
      });
  }, []);
  useEffect(() => {
    void load(initialPage);
    const invalidate = () => {
      revision.current++;
    };
    return invalidate;
  }, [load, initialPage]);
  function refresh(page = initialPage ? result.page : undefined) {
    setLoading(true);
    setError("");
    return load(page);
  }
  async function open(
    item: AiConversationSummary,
    select: (item: AiConversation) => void,
  ) {
    if (opening || loading) return;
    const id = revision.current;
    setOpening(true);
    try {
      const conversation = await readAiHistory(item);
      if (id === revision.current) select(conversation);
    } catch (error) {
      if (id === revision.current) toast.error(errorMessage(error));
    } finally {
      setOpening(false);
    }
  }
  return { ...result, loading, error, refresh, open, opening };
}

const pageSize = 5;

export function AiHistoryView({
  currentId,
  restorePosition,
  onSelect,
}: {
  currentId: string;
  restorePosition: boolean;
  onSelect: (item: AiConversation) => void;
}) {
  const { items, loading, error, refresh, open, opening } = useAiHistory();
  const current = useRef<HTMLButtonElement>(null);
  const [extra, setExtra] = useState(0);
  const index = restorePosition
    ? items.findIndex((item) => item.id === currentId)
    : -1;
  const limit =
    (Math.floor(Math.max(index, 0) / pageSize) + 1) * pageSize + extra;
  useLayoutEffect(() => {
    if (index >= 0) current.current?.scrollIntoView({ block: "nearest" });
  }, [index]);
  return (
    <section
      aria-label="会话记录"
      className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3"
    >
      {error ? (
        <div className="text-center">
          <p role="alert" className="ai-history-error break-words">
            {error}
          </p>
          <Button variant="ghost" size="sm" onClick={() => void refresh()}>
            重试
          </Button>
        </div>
      ) : !items.length ? (
        <p role="status" className="identity-list__empty">
          {loading ? "正在加载会话…" : "暂无历史会话"}
        </p>
      ) : (
        items.slice(0, limit).map((item) => (
          <Button
            key={item.id}
            ref={item.id === currentId ? current : undefined}
            variant="ghost"
            aria-current={item.id === currentId}
            title={item.title}
            className="h-auto w-full justify-start border py-2.5 text-left text-xs aria-[current=true]:border-primary/50 aria-[current=true]:bg-primary/5"
            disabled={opening}
            onClick={() => void open(item, onSelect)}
          >
            <span className="grid min-w-0 flex-1 gap-1">
              <span className="flex min-w-0 items-center gap-2">
                <ConversationNumber item={item} />
                <span className="truncate font-semibold">{item.title}</span>
                {item.id === currentId && (
                  <span className="shrink-0 text-primary">当前</span>
                )}
              </span>
              <span className="truncate font-normal text-muted-foreground">
                {conversationSource(item)}
              </span>
              <time className="font-normal text-muted-foreground">
                {new Date(item.updatedAt * 1000).toLocaleString()}
              </time>
            </span>
            <ChevronRight className="size-3.5 text-muted-foreground" />
          </Button>
        ))
      )}
      {items.length > limit && (
        <Button
          variant="link"
          size="sm"
          className="w-full text-xs font-normal text-muted-foreground hover:text-primary hover:no-underline"
          onClick={() => setExtra(extra + pageSize)}
        >
          加载更多
        </Button>
      )}
    </section>
  );
}

export function AiHistoryManager({
  onContinue,
  toolbar,
}: {
  onContinue: (item: AiConversation) => void;
  toolbar?: HTMLElement | null;
}) {
  const { items, days, page, total, loading, error, refresh, open, opening } =
    useAiHistory(1);
  const [pendingDays, setPendingDays] = useState<number | null>(null);
  const [preview, setPreview] = useState<AiConversation | null>(null);
  const [removing, setRemoving] = useState<AiConversationSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const disabled = busy || opening || loading || !!error;
  const showRetention = !error && (!loading || items.length > 0);

  async function changeRetention(value: number) {
    setBusy(true);
    try {
      await setAiHistoryRetention(value);
      setPendingDays(null);
      await refresh(1);
      toast.success("会话保留期限已更新");
    } catch (value) {
      toast.error(errorMessage(value));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (!removing) return;
    setBusy(true);
    try {
      await deleteAiHistory(removing.id);
      setRemoving(null);
      if (preview?.id === removing.id) setPreview(null);
      await refresh();
      toast.success("AI 会话已删除");
    } catch (value) {
      toast.error(errorMessage(value));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ai-history-manager">
      {toolbar
        ? createPortal(
            <Choice
              label="会话保留期限"
              value={showRetention ? String(days) : ""}
              disabled={disabled}
              placeholder="保留期限"
              displayValue={showRetention ? `保留 ${days} 天` : undefined}
              triggerClassName="host-pagination__size"
              contentClassName="host-pagination__size-content"
              contentPosition="popper"
              options={[7, 30, 90, 180, 365].map((value) => ({
                value: String(value),
                label: `${value} 天`,
              }))}
              onChange={(value) => {
                const next = Number(value);
                if (next < days) setPendingDays(next);
                else void changeRetention(next);
              }}
            />,
            toolbar,
          )
        : null}
      {error ? (
        <p role="alert" className="ai-history-error">
          {error}
          <Button variant="link" size="sm" onClick={() => void refresh()}>
            重试
          </Button>
        </p>
      ) : null}
      <div className="identity-list">
        {items.map((item) => (
          <div className="identity-list__row ai-history-row" key={item.id}>
            <div className="identity-list__detail">
              <strong title={item.title}>
                <ConversationNumber item={item} /> {item.title}
              </strong>
              <span>
                {conversationSource(item)} ·{" "}
                {new Date(item.updatedAt * 1000).toLocaleString()}
              </span>
            </div>
            <div className="identity-list__actions">
              <Button
                variant="ghost"
                size="icon-sm"
                className="ai-history-action"
                aria-label={`查看 ${item.title}`}
                title="查看"
                disabled={disabled}
                onClick={() => void open(item, setPreview)}
              >
                <FileText />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                className="ai-history-action"
                aria-label={`删除 ${item.title}`}
                title="删除"
                disabled={disabled}
                onClick={() => setRemoving(item)}
              >
                <Trash2 />
              </Button>
            </div>
          </div>
        ))}
        {!items.length && !error ? (
          <p className="identity-list__empty">
            {loading ? "正在加载会话…" : "暂无 AI 会话记录"}
          </p>
        ) : null}
      </div>
      {total > 0 && (
        <DatabaseListPagination
          label="会话分页"
          total={total}
          page={page}
          pageSize={10}
          disabled={disabled}
          onPage={(next) => {
            if (next !== page) void refresh(next);
          }}
        />
      )}
      <Dialog
        open={!!preview}
        onOpenChange={(open) => {
          if (!open) setPreview(null);
        }}
      >
        <DialogContent className="ai-history-dialog">
          <DialogHeader>
            <DialogTitle>
              {preview && <ConversationNumber item={preview} />}{" "}
              {preview?.title}
            </DialogTitle>
            <DialogDescription>
              {preview && conversationSource(preview)}
            </DialogDescription>
          </DialogHeader>
          <div className="ai-history-dialog__messages">
            {preview?.messages.map((message) => (
              <div className="ai-history-dialog__message" key={message.id}>
                <strong>
                  {message.role === "user" ? (
                    "我"
                  ) : (
                    <>
                      <Bot /> AI
                    </>
                  )}
                </strong>
                <AiToolCalls message={message} />
                <div className="ai-markdown">
                  <AiMarkdown message={message} />
                </div>
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPreview(null)}>
              关闭
            </Button>
            <Button
              onClick={() => {
                if (preview) {
                  onContinue(preview);
                  setPreview(null);
                }
              }}
            >
              继续对话
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DeleteConfirmDialog
        open={!!removing}
        label={`确定删除会话 ${removing?.title ?? ""} 吗？`}
        hint="删除后无法恢复。"
        loading={busy}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        onConfirm={() => void remove()}
      >
        确定删除会话“<strong>{removing?.title}</strong>”吗？
      </DeleteConfirmDialog>
      <DeleteConfirmDialog
        open={pendingDays !== null}
        title="修改保留期限"
        label={`将保留期限更改为 ${pendingDays} 天？`}
        hint="超过新期限的会话将立即删除，且无法恢复。"
        confirmText="确认修改"
        loading={busy}
        onOpenChange={(open) => {
          if (!open) setPendingDays(null);
        }}
        onConfirm={() => {
          if (pendingDays !== null) void changeRetention(pendingDays);
        }}
      >
        确定将会话保留期限改为 <strong>{pendingDays} 天</strong>吗？
      </DeleteConfirmDialog>
    </div>
  );
}
