import { useSyncExternalStore } from "react";

function subscribeVisibility(listener: () => void) {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

export function usePageVisible() {
  return useSyncExternalStore(subscribeVisibility, () => !document.hidden);
}

export function clock(at: number) {
  return new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
}

export function uptime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days} 天 ${hours} 小时 ${minutes} 分`;
  if (hours) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分 ${total % 60} 秒`;
}

/** Keeps one unit for the whole card so the axis stays readable. */
export function rateScale<T>(samples: T[], values: (sample: T) => number[]) {
  const peak = Math.max(0, ...samples.flatMap(values));
  if (peak >= 1024 * 1024) {
    return {
      unit: "MB/s",
      convert: (bytes: number) => bytes / 1024 / 1024,
      format: (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB/s`,
    };
  }
  return {
    unit: "KB/s",
    convert: (bytes: number) => bytes / 1024,
    format: (bytes: number) => `${(bytes / 1024).toFixed(1)} KB/s`,
  };
}
