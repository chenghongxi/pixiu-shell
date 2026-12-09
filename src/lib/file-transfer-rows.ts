import type { TransferStatus, TransferTask } from "./file-transfers";

export type FileTransferRow = {
  path: string;
  name: string;
  isDirectory: boolean;
  tasks: TransferTask[];
  total: number;
  transferred: number;
  status: TransferStatus;
  percent: number;
  bytesPerSecond: number;
  error: string | null;
};

const priority: TransferStatus[] = [
  "running",
  "queued",
  "pausing",
  "cancelling",
  "failed",
  "paused",
  "cancelled",
  "skipped",
  "completed",
];

export function transferRowPath(task: TransferTask, directory: string) {
  const prefix = `${directory.replace(/\/+$/, "")}/`;
  if (!task.remotePath.startsWith(prefix)) return;
  const relative = task.remotePath.slice(prefix.length);
  if (!relative) return;
  return prefix + relative.split("/")[0];
}

export function groupFileTransfers(
  tasks: TransferTask[],
  hostId: string,
  directory: string,
) {
  const groups = new Map<string, FileTransferRow>();
  for (const task of tasks) {
    if (task.hostId !== hostId) continue;
    const path = transferRowPath(task, directory);
    if (!path) continue;
    let group = groups.get(path);
    if (!group) {
      group = {
        path,
        name: path.slice(path.lastIndexOf("/") + 1),
        isDirectory: task.isDirectory || path !== task.remotePath,
        tasks: [],
        total: 0,
        transferred: 0,
        status: task.status,
        percent: 0,
        bytesPerSecond: 0,
        error: null,
      };
      groups.set(path, group);
    }
    group.tasks.push(task);
    group.total += task.total;
    group.transferred += task.transferred;
    group.bytesPerSecond += task.bytesPerSecond;
    group.error ||= task.error;
    if (priority.indexOf(task.status) < priority.indexOf(group.status))
      group.status = task.status;
  }
  for (const group of groups.values()) {
    const done = group.tasks.every((task) =>
      ["completed", "skipped"].includes(task.status),
    );
    group.percent = done
      ? 100
      : Math.max(
          0,
          Math.min(
            99,
            group.total
              ? Math.floor((group.transferred / group.total) * 100)
              : 0,
          ),
        );
  }
  return groups;
}
