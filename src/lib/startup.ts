import { emitTo } from "@tauri-apps/api/event";
import { desktop, errorMessage } from "./api";
import { cachedPreferences } from "./preferences";
import { applyWindowOpacity, resolveAppTheme } from "./themes";

function showWindow(): void {
  if (desktop) {
    void emitTo("main", "pixiu:startup-ready").catch((error) => {
      console.error("通知主窗口显示失败", error);
    });
  }
}

export function applyStartupTheme(): void {
  const preferences = cachedPreferences();
  const root = document.documentElement;
  const theme = resolveAppTheme(
    preferences.theme,
    window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  root.classList.toggle("dark", theme === "dark");
  root.dataset.theme = theme;
  applyWindowOpacity(root, preferences.windowOpacity ?? 100);
}

export function failStartup(error: unknown): void {
  console.error("应用启动失败", error);
  document.documentElement.dataset.startup = "failed";
  const startup = document.getElementById("startup");
  const message = document.getElementById("startup-message");
  if (startup) startup.hidden = false;
  if (message) message.textContent = `启动失败：${errorMessage(error)}`;
  showWindow();
}

export function finishStartup(): () => void {
  let frame = 0;
  function show() {
    window.clearTimeout(timer);
    window.cancelAnimationFrame(frame);
    if (document.documentElement.dataset.startup === "failed") return;
    document.documentElement.dataset.startup = "ready";
    const startup = document.getElementById("startup");
    if (startup) startup.hidden = true;
    showWindow();
  }
  // Hidden webviews may pause animation frames; do not wait on them indefinitely.
  const timer = window.setTimeout(show, 100);
  frame = window.requestAnimationFrame(() => {
    frame = window.requestAnimationFrame(show);
  });
  return () => {
    window.clearTimeout(timer);
    window.cancelAnimationFrame(frame);
  };
}
