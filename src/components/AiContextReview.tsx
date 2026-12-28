import { useState } from "react";
import { Send } from "lucide-react";
import {
  approvedSnapshot,
  redactContext,
  type AiSnapshot,
} from "@/lib/terminal-ai";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

export function AiContextReview({
  initial,
  source,
  finish,
}: {
  initial: AiSnapshot;
  source: string;
  finish: (value: AiSnapshot | null) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [notice, setNotice] = useState("");
  const returning = initial.include.evidence;
  const explain = draft.action === "explain";
  const recent = draft.scope === "recent";
  const selection = draft.scope === "selection";
  const texts =
    draft.attachments?.flatMap((file) => ("text" in file ? [file.text] : [])) ??
    [];
  const tooLarge = new Blob(texts).size > 48 * 1024;
  const overflow =
    new Blob([draft.selectedText]).size > 32000 ||
    new Blob([draft.prompt]).size >
      (draft.action === "diagnose" ? 64000 : 16000);
  const invalid =
    tooLarge ||
    overflow ||
    texts.some((text) => !text.trim()) ||
    !draft.prompt.trim() ||
    (selection && !draft.selectedText.trim()) ||
    (recent && !draft.recentOutput.trim()) ||
    (returning && !draft.evidence.trim());

  function field(
    key:
      | "prompt"
      | "selectedText"
      | "recentOutput"
      | "hostName"
      | "hostIp"
      | "currentCommand"
      | "cwd"
      | "history"
      | "evidence",
    label: string,
  ) {
    return (
      <label className="grid min-w-0 gap-1.5">
        <span className="text-xs">{label}</span>
        <Textarea
          aria-label={label}
          className="max-h-44 min-h-9 resize-y font-mono md:text-xs"
          value={draft[key]}
          spellCheck={false}
          onChange={(event) => {
            setDraft({ ...draft, [key]: event.target.value });
            setNotice("");
          }}
        />
      </label>
    );
  }

  function option(
    key: "host" | "cwd" | "currentCommand" | "history",
    label: string,
    enabled: boolean,
  ) {
    return (
      <label className="flex items-center gap-1.5 text-xs has-disabled:text-muted-foreground">
        <input
          type="checkbox"
          disabled={!enabled}
          checked={draft.include[key]}
          onChange={(e) =>
            setDraft({
              ...draft,
              include: { ...draft.include, [key]: e.target.checked },
            })
          }
        />
        {label}
      </label>
    );
  }

  function confirm() {
    if (invalid) return;
    const approved = approvedSnapshot(draft);
    if (texts.some((text) => text !== redactContext(text))) {
      setDraft({ ...draft, attachments: approved.attachments });
      setNotice("已遮蔽附件中新输入的敏感内容，请再次确认");
      return;
    }
    for (const key of Object.keys(approved) as (keyof AiSnapshot)[]) {
      if (
        approved[key] &&
        typeof approved[key] === "string" &&
        approved[key] !== draft[key]
      ) {
        setDraft({ ...draft, [key]: approved[key] });
        setNotice("已遮蔽新输入的敏感内容，请再次确认");
        return;
      }
    }
    finish(approved);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) finish(null);
      }}
    >
      <DialogContent className="flex max-h-[85vh] flex-col gap-4 sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {explain
              ? "确认发送执行计划"
              : returning
                ? "确认回传排查结果"
                : "发送前预览"}
          </DialogTitle>
          <DialogDescription className="break-all text-xs">
            网关：{draft.gatewayUrl} · 模型：{draft.model}
            <br />
            来源（仅本地）：{redactContext(source)}
            {selection ? " · 仅选区" : recent ? " · 最近输出" : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 gap-3 overflow-y-auto pr-1">
          {returning &&
            field("evidence", explain ? "MySQL 执行计划" : "待授权的排查结果")}
          {(!returning || explain) && (
            <>
              {field(
                "prompt",
                explain
                  ? "SQL"
                  : draft.action === "diagnose"
                    ? "排查目标"
                    : "问题",
              )}
              {draft.attachments?.map((file, index) =>
                "text" in file ? (
                  <label key={index} className="grid min-w-0 gap-1.5 text-xs">
                    {draft.commandIntent
                      ? "命令库原文"
                      : `文本附件 ${index + 1}`}
                    <Textarea
                      className="max-h-44 resize-y font-mono md:text-xs"
                      value={file.text}
                      spellCheck={false}
                      onChange={(event) => {
                        setDraft({
                          ...draft,
                          attachments: draft.attachments?.map((entry, i) =>
                            i === index ? { text: event.target.value } : entry,
                          ),
                        });
                        setNotice("");
                      }}
                    />
                  </label>
                ) : (
                  <img
                    key={index}
                    src={file.image}
                    alt={`图片附件 ${index + 1}`}
                    className="max-h-32 max-w-full object-contain"
                  />
                ),
              )}
              {tooLarge && (
                <p role="alert" className="text-xs text-destructive">
                  文本附件合计不能超过 48 KiB
                </p>
              )}
              {selection && field("selectedText", "选中文本")}
              {recent && field("recentOutput", "最近输出")}
              {overflow && (
                <p role="alert" className="text-xs text-destructive">
                  问题或选区过长，请删减后再确认
                </p>
              )}
              {!explain && !selection && (recent || !!initial.history) && (
                <div className="flex flex-wrap gap-x-4 gap-y-2">
                  {draft.action !== "chat" && (
                    <>
                      {option("host", "主机标识", recent)}
                      {option("cwd", "当前目录", recent && !!initial.cwd)}
                      {option(
                        "currentCommand",
                        "当前命令",
                        recent && !!initial.currentCommand,
                      )}
                    </>
                  )}
                  {option(
                    "history",
                    "历史对话",
                    !!initial.history && !selection,
                  )}
                </div>
              )}
              {draft.include.host && (
                <>
                  {field("hostName", "主机名")}
                  {field("hostIp", "主机地址")}
                </>
              )}
              {draft.include.cwd && field("cwd", "当前目录内容")}
              {draft.include.currentCommand &&
                field("currentCommand", "命令内容")}
              {draft.include.history && field("history", "对话内容")}
            </>
          )}
          {notice && (
            <p className="text-xs text-destructive" role="alert">
              {notice}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button size="sm" variant="ghost" onClick={() => finish(null)}>
            {returning ? "拒绝并停止" : "取消"}
          </Button>
          <Button size="sm" disabled={invalid} onClick={confirm}>
            <Send />
            {returning ? "允许回传" : "确认发送"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
