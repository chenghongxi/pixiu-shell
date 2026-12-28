import { emitTo } from "@tauri-apps/api/event";
import { command, desktop, errorMessage, type Preferences } from "./api";
import { cachePreferences, cachedPreferences } from "./preferences";
import { applyWindowOpacity, resolveAppTheme } from "./themes";

function showStartupStage(text: string): void {
  if (document.documentElement.dataset.startup !== "pending") return;
  const label = document.createElement("span");
  label.textContent = text;
  document.getElementById("startup-message")?.replaceChildren(label);
}

function revealWindow(): void {
  // Hidden WebViews may suspend animation frames until shown.
  const timer = window.setTimeout(show, 150);
  const frame = requestAnimationFrame(() => {
    nextFrame = requestAnimationFrame(show);
  });
  let nextFrame = 0;
  function show() {
    window.clearTimeout(timer);
    cancelAnimationFrame(frame);
    cancelAnimationFrame(nextFrame);
    void emitTo("main", "pixiu:startup-ready").catch((error) => {
      console.error("通知主窗口显示失败", error);
    });
  }
}

export async function beginStartup(): Promise<Preferences> {
  showStartupStage("正在读取偏好设置…");
  const preferences = await (desktop
    ? command<Preferences>("preferences_load").finally(revealWindow)
    : cachedPreferences());
  if (desktop) cachePreferences(preferences);
  const root = document.documentElement;
  const theme = resolveAppTheme(
    preferences.theme,
    window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  root.classList.toggle("dark", theme === "dark");
  root.dataset.theme = theme;
  applyWindowOpacity(root, preferences.windowOpacity ?? 100);
  showStartupStage("正在加载界面…");
  return preferences;
}

export function trackStartupTasks() {
  const pending = new Set<string>();
  showStartupStage("正在准备工作区…");
  return function track<T>(stage: string, task: Promise<T>): Promise<T> {
    pending.add(stage);
    return task.then((result) => {
      pending.delete(stage);
      if (pending.size === 1) {
        // Only name a remaining task if it is slow enough to notice.
        window.setTimeout(() => {
          for (const last of pending) showStartupStage(last);
        }, 250);
      }
      return result;
    });
  };
}

export function failStartup(error: unknown): void {
  console.error("应用启动失败", error);
  document.documentElement.dataset.startup = "failed";
  const message = document.getElementById("startup-message");
  if (message) message.textContent = `启动失败：${errorMessage(error)}`;
}

export function finishStartup(): void {
  const root = document.documentElement;
  if (root.dataset.startup === "pending") root.dataset.startup = "ready";
}
