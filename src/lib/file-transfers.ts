import { useEffect, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { command, desktop, errorMessage, type Target } from "./api";

export type ConflictPolicy = "skip" | "overwrite" | "rename";
export type TransferStatus =
  | "queued"
  | "running"
  | "pausing"
  | "paused"
  | "cancelling"
  | "cancelled"
  | "completed"
  | "skipped"
  | "failed";
export type TransferTask = {
  id: string;
  batchId: string;
  hostId: string;
  hostName: string;
  name: string;
  direction: "upload" | "download";
  localPath: string;
  remotePath: string;
  policy: ConflictPolicy;
  isDirectory: boolean;
  status: TransferStatus;
  transferred: number;
  total: number;
  bytesPerSecond: number;
  remainingSeconds: number | null;
  error: string | null;
};
export type TransferAction = "pause" | "resume" | "retry" | "cancel" | "remove";
export type TransferOperation = { id: string; action: TransferAction };

const listeners = new Set<() => void>();
const policyKey = "pixiu-shell-transfer-conflict";
function initialPolicy(): ConflictPolicy {
  try {
    const value = localStorage.getItem(policyKey);
    if (value === "overwrite" || value === "rename") return value;
  } catch {
    /* Storage can be unavailable in a restricted WebView. */
  }
  return "skip";
}
let snapshot = {
  tasks: [] as TransferTask[],
  policy: initialPolicy(),
  error: "",
};
function update(patch: Partial<typeof snapshot>) {
  const next = { ...snapshot, ...patch };
  if (
    next.tasks !== snapshot.tasks &&
    next.tasks.length === snapshot.tasks.length &&
    next.tasks.every((task, index) => {
      const previous = snapshot.tasks[index];
      const keys = Object.keys(task) as Array<keyof TransferTask>;
      return (
        keys.length === Object.keys(previous).length &&
        keys.every((key) => Object.is(task[key], previous[key]))
      );
    })
  )
    next.tasks = snapshot.tasks;
  if (
    next.tasks === snapshot.tasks &&
    next.policy === snapshot.policy &&
    next.error === snapshot.error
  )
    return;
  snapshot = next;
  listeners.forEach((listener) => listener());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useTransferQueue() {
  return useSyncExternalStore(subscribe, () => snapshot);
}
export function useTransferPolling() {
  useEffect(() => {
    if (!desktop) return;
    let stopped = false;
    let timer: number | undefined;
    function schedule() {
      if (
        stopped ||
        (!snapshot.error &&
          !snapshot.tasks.some((task) =>
            ["queued", "running", "pausing", "cancelling"].includes(
              task.status,
            ),
          ))
      ) {
        window.clearInterval(timer);
        timer = undefined;
        return;
      }
      timer ??= window.setInterval(() => void refreshTransfers(), 1000);
    }
    const unsubscribe = subscribe(schedule);
    void refreshTransfers().finally(schedule);
    return () => {
      stopped = true;
      unsubscribe();
      window.clearInterval(timer);
    };
  }, []);
}

export function getFileTransfers() {
  return snapshot.tasks;
}

export async function settleTransfers(ids: string[]) {
  if (!ids.length) return;
  await actOnTransfers(ids.map((id) => ({ id, action: "remove" })));
}
export function setTransferPolicy(policy: ConflictPolicy) {
  try {
    localStorage.setItem(policyKey, policy);
  } catch {
    /* Keep the session preference. */
  }
  update({ policy });
}

let refreshing: Promise<void> | null = null;
let refreshRequested = false;
export function refreshTransfers(): Promise<void> {
  if (!desktop) return Promise.resolve();
  refreshRequested = true;
  if (!refreshing) {
    refreshing = (async () => {
      while (refreshRequested) {
        refreshRequested = false;
        await readTransfers();
      }
    })().finally(() => {
      refreshing = null;
      if (refreshRequested) return refreshTransfers();
    });
  }
  return refreshing;
}

async function readTransfers() {
  try {
    const tasks = await command<TransferTask[]>("file_transfer_list");
    const previous = new Map(
      snapshot.tasks.map((task) => [task.id, task.status]),
    );
    update({ tasks, error: "" });
    for (const task of tasks) {
      if (previous.get(task.id) === task.status) continue;
      if (task.status === "failed") {
        toast.error(
          `${task.direction === "upload" ? "上传" : "下载"}「${task.name}」失败：${task.error || "传输失败"}`,
        );
      }
      if (task.direction === "download" && task.status === "completed") {
        toast.success(`已下载「${task.name}」`);
      }
      if (
        task.direction === "upload" &&
        (task.status === "completed" || task.status === "skipped")
      ) {
        window.dispatchEvent(
          new CustomEvent("pixiu-file-uploaded", { detail: task }),
        );
      }
    }
    const unfinishedDownloads = new Set(
      tasks
        .filter(
          (task) =>
            task.direction === "download" &&
            !["completed", "skipped"].includes(task.status),
        )
        .map((task) => task.batchId),
    );
    const finishedDownloads = tasks.filter(
      (task) =>
        task.direction === "download" && !unfinishedDownloads.has(task.batchId),
    );
    await performActions(
      finishedDownloads.map((task) => ({ id: task.id, action: "remove" })),
    );
  } catch (error) {
    update({ error: errorMessage(error) });
  }
}

export async function enqueueTransfer(options: {
  target: Target;
  direction: "upload" | "download";
  directory: string;
  paths?: string[];
  remotePaths?: string[];
  pickDirectory?: boolean;
}) {
  const ids = await command<string[]>("file_transfer_enqueue", {
    ...options,
    paths: options.paths ?? null,
    remotePaths: options.remotePaths ?? null,
    pickDirectory: options.pickDirectory ?? false,
    policy: snapshot.policy,
  });
  if (ids.length) {
    await refreshTransfers();
  }
  return ids;
}

async function performActions(actions: TransferOperation[]) {
  const removed = new Set<string>();
  let failure: unknown;
  for (const operation of actions) {
    try {
      await command("file_transfer_action", operation);
      if (operation.action === "remove") removed.add(operation.id);
    } catch (error) {
      failure ??= error;
    }
  }
  if (removed.size) {
    update({ tasks: snapshot.tasks.filter((task) => !removed.has(task.id)) });
  }
  if (failure) throw failure;
}

export async function actOnTransfers(actions: TransferOperation[]) {
  try {
    await performActions(actions);
  } finally {
    await refreshTransfers();
  }
}

export function transferBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}
