import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { command } from "./api";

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

/**
 * 标签页切走会卸载内容，把最近一次成功的结果留在模块内存里，切回来还能看到；
 * 失败不缓存，用户点重试时一定重新请求。
 */
let cached: UpdateOutcome | null = null;
/** 同一时刻只允许一个在途请求：重复点击直接复用，不会打出一串并发查询。 */
let inflight: Promise<UpdateOutcome> | null = null;

export function cachedUpdate() {
  return cached;
}

/** 正在进行的请求，供切回页面时重新接上，不用再点一次。 */
export function pendingUpdate() {
  return inflight;
}

export function checkUpdate(): Promise<UpdateOutcome> {
  if (inflight) return inflight;
  inflight = command<UpdateOutcome>("update_check")
    .then((value) => {
      cached = value;
      return value;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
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

/**
 * 下载、校验签名并安装，然后由后端重启应用。成功路径上进程会被替换，这个 Promise 不会
 * resolve；失败会 reject（例如官方还没为本平台发布可自动安装的包），调用方要显示原因并
 * 给出「打开发布页面」的退路。
 *
 * 安装状态放在模块里：切走标签页会卸载组件，回来时不该显示成“还没开始”或允许再点一次。
 */
let installing = false;
let installer: Promise<void> | null = null;
let lastProgress: UpdateProgress | null = null;

export function installUpdate() {
  if (installer) return installer;
  installing = true;
  lastProgress = { phase: "downloading", downloaded: 0, total: null };
  installer = command<void>("update_install").finally(() => {
    installing = false;
    installer = null;
  });
  return installer;
}

/** 是否有安装正在进行，供重新挂载的页面恢复按钮状态。 */
export function pendingInstall() {
  return installing;
}

/** 最近一次进度，供重新挂载的页面把进度条接回去。 */
export function cachedProgress() {
  return lastProgress;
}

/** 订阅安装进度。事件名与后端 `ipc/update.rs` 里 emit 的一致。 */
export function onUpdateProgress(
  handler: (progress: UpdateProgress) => void,
): Promise<UnlistenFn> {
  return listen<UpdateProgress>("update-progress", (event) => {
    lastProgress = event.payload;
    handler(event.payload);
  });
}
