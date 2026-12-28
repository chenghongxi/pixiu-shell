import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import { command, errorMessage } from "./api";

/** 当前安装包信息，版本来自安装包本身（Tauri `package_info`）。 */
export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  arch: string;
}

export interface UpdateDownload {
  name: string;
  url: string;
  size: number;
}

/**
 * 检查更新的结果。失败不在这个联合类型里：命令会 reject，调用方必须把它显示成
 * “检查失败 + 可重试”，不能当成 “已是最新”。
 */
export type UpdateOutcome =
  | {
      state: "available";
      current: string;
      latest: string;
      publishedAt: string | null;
      notes: string | null;
      releasePage: string;
      download: UpdateDownload | null;
    }
  | { state: "current"; current: string; latest: string }
  | { state: "ahead"; current: string; latest: string }
  | { state: "unstable"; current: string; latest: string; releasePage: string }
  | { state: "empty"; current: string; releasePage: string };

export function appInfo() {
  return command<AppInfo>("app_info");
}

export function openExternal(url: string) {
  return command<void>("update_open", { url });
}

const startupKey = "pixiu-shell:check-updates-on-startup";

export function checkOnStartup() {
  try {
    return (localStorage.getItem(startupKey) ?? "true") === "true";
  } catch {
    return false;
  }
}

export function setCheckOnStartup(enabled: boolean) {
  localStorage.setItem(startupKey, String(enabled));
}

// 工具栏与关于页共用状态，切换页面不会中断检查或安装。
interface UpdateState {
  outcome: UpdateOutcome | null;
  checkedAt: string;
  busy: boolean;
  failure: string;
  installing: boolean;
  installError: string;
  progress: UpdateProgress | null;
}

let state: UpdateState = {
  outcome: null,
  checkedAt: "",
  busy: false,
  failure: "",
  installing: false,
  installError: "",
  progress: null,
};
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(change: Partial<UpdateState>) {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

export function useUpdateState() {
  return useSyncExternalStore(subscribe, () => state);
}

export async function checkUpdate() {
  if (state.busy || state.installing) return;
  publish({ busy: true, failure: "", installError: "" });
  try {
    const outcome = await command<UpdateOutcome>("update_check");
    const checkedAt = new Date().toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    publish({ outcome, checkedAt, busy: false });
  } catch (error) {
    publish({ outcome: null, failure: errorMessage(error), busy: false });
  }
}

/**
 * 安装更新时的进度。`total` 为 null 表示服务端没给 `Content-Length`，此时只能显示已下载量；
 * `phase` 区分“还在下”和“已经开始装”，安装阶段进度条不可再按字节推进。
 */
export interface UpdateProgress {
  phase: "downloading" | "installing";
  downloaded: number;
  total: number | null;
}

/** 用户确认后才下载、验签并安装，成功后由后端重启应用。 */
export async function installUpdate() {
  if (
    state.installing ||
    state.busy ||
    state.outcome?.state !== "available" ||
    !state.outcome.download
  )
    return;
  publish({
    installing: true,
    installError: "",
    progress: { phase: "downloading", downloaded: 0, total: null },
  });
  let stop: UnlistenFn | undefined;
  try {
    stop = await listen<UpdateProgress>("update-progress", ({ payload }) => {
      publish({ progress: payload });
    }).catch(() => undefined);
    await command<void>("update_install");
  } catch (error) {
    publish({ installError: errorMessage(error) });
  } finally {
    stop?.();
    publish({ installing: false, progress: null });
  }
}
