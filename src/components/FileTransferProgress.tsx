import { useState } from "react";
import { Pause, Play, RotateCw, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import {
  actOnTransfers,
  transferBytes,
  type TransferOperation,
  type TransferStatus,
} from "@/lib/file-transfers";
import type { FileTransferRow } from "@/lib/file-transfer-rows";

export function FileTransferProgress({ row }: { row: FileTransferRow }) {
  const [pending, setPending] = useState(false);
  const active = row.tasks.some((task) =>
    ["queued", "running"].includes(task.status),
  );
  const resumable = row.tasks.some((task) =>
    ["paused", "failed"].includes(task.status),
  );
  const settled = row.tasks.every((task) =>
    ["completed", "skipped", "cancelled"].includes(task.status),
  );
  const labels: Partial<Record<TransferStatus, string>> = {
    queued: "等待中",
    pausing: "正在暂停",
    paused: "已暂停",
    cancelling: "正在取消",
    cancelled: "已取消",
    failed: "传输失败",
    completed: row.tasks.every((task) => task.direction === "upload")
      ? "已上传"
      : "已下载",
    skipped: "已跳过",
  };
  const label =
    labels[row.status] ??
    (row.total > 0 && row.transferred >= row.total
      ? "正在校验…"
      : `${row.percent}%`);
  async function action(value: "pause" | "resume" | "cancel" | "remove") {
    setPending(true);
    try {
      const operations: TransferOperation[] = [];
      for (const task of row.tasks) {
        if (value === "pause" && !["queued", "running"].includes(task.status))
          continue;
        if (value === "resume" && !["paused", "failed"].includes(task.status))
          continue;
        const done = ["completed", "skipped", "cancelled"].includes(
          task.status,
        );
        operations.push({
          id: task.id,
          action:
            value === "resume" && task.status === "failed"
              ? "retry"
              : value === "cancel" && done
                ? "remove"
                : value,
        });
      }
      await actOnTransfers(operations);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="file-transfer-actions">
      <span
        className="file-transfer-state"
        role="status"
        title={
          row.error ||
          `${transferBytes(row.transferred)} / ${transferBytes(row.total)}${row.bytesPerSecond ? ` · ${transferBytes(row.bytesPerSecond)}/s` : ""}`
        }
      >
        {label}
      </span>
      {active ? (
        <Button
          variant="ghost"
          size="icon-xs"
          title="暂停"
          aria-label={`暂停 ${row.name}`}
          disabled={pending}
          onClick={() => void action("pause")}
        >
          <Pause />
        </Button>
      ) : null}
      {resumable ? (
        <Button
          variant="ghost"
          size="icon-xs"
          title={row.status === "paused" ? "继续" : "重试"}
          aria-label={`${row.status === "paused" ? "继续" : "重试"} ${row.name}`}
          disabled={pending}
          onClick={() => void action("resume")}
        >
          {row.status === "paused" ? <Play /> : <RotateCw />}
        </Button>
      ) : null}
      <Button
        variant="ghost"
        size="icon-xs"
        title={settled ? "移除记录" : "取消"}
        aria-label={`${settled ? "移除记录" : "取消"} ${row.name}`}
        disabled={pending || row.status === "cancelling"}
        onClick={() => void action(settled ? "remove" : "cancel")}
      >
        <X />
      </Button>
    </div>
  );
}
