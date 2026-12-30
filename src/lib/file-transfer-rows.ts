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
  verifying: boolean;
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
        verifying: false,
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
    if (group.status === "completed" || group.status === "skipped") {
      group.percent = 100;
      continue;
    }
    // Queued files have no byte total yet. Give each directory entry equal weight.
    const progress = group.isDirectory
      ? group.tasks.reduce((sum, task) => {
          if (task.status === "completed" || task.status === "skipped") return sum + 1;
          return sum + (task.total ? Math.min(1, task.transferred / task.total) : 0);
        }, 0) / group.tasks.length
      : group.total ? group.transferred / group.total : 0;
    group.percent = Math.min(99, Math.floor(progress * 100));
    group.verifying = !group.isDirectory && group.status === "running" && progress >= 1;
  }
  return groups;
}
