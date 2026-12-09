import type { ITheme } from "@xterm/xterm";

export type AppTheme = "light" | "dark";

export function resolveAppTheme(
  mode: AppTheme | "system",
  systemDark: boolean,
): AppTheme {
  return mode === "light" || (mode === "system" && !systemDark)
    ? "light"
    : "dark";
}

export interface ThemeTransitionOrigin {
  x: number;
  y: number;
}

let activeThemeTransition: ViewTransition | undefined;

export async function animateAppTheme(
  update: () => void,
  origin: ThemeTransitionOrigin,
): Promise<void> {
  activeThemeTransition?.skipTransition();
  activeThemeTransition = undefined;
  if (
    !document.startViewTransition ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    update();
    return;
  }

  const { x, y } = origin;
  const radius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );
  const root = document.documentElement;
  root.style.setProperty("--theme-transition-x", `${x}px`);
  root.style.setProperty("--theme-transition-y", `${y}px`);
  root.style.setProperty("--theme-transition-radius", `${radius}px`);
  const transition = document.startViewTransition(update);
  activeThemeTransition = transition;
  const cleanup = () => {
    if (activeThemeTransition === transition) activeThemeTransition = undefined;
  };
  // A hidden WebView can skip snapshots while still committing the new theme.
  void transition.ready.catch(() => {});
  void transition.finished.then(cleanup, cleanup);
  await transition.updateCallbackDone;
}

// 弹层不透明度始终高于页面表面（页面 60% 时弹层约 86%），
// 避免亮色壁纸透过弹窗，同时跟随透明度设置自适应。
export function applyWindowOpacity(root: HTMLElement, value: number): void {
  root.style.setProperty("--window-opacity", `${value}%`);
  root.style.setProperty(
    "--popup-opacity",
    `${Math.round(100 - (100 - value) * 0.15)}%`,
  );
}

interface Palette {
  name: string;
  description: string;
  theme: ITheme;
}
function palette(
  background: string,
  foreground: string,
  cursor: string,
  colors: string[],
): ITheme {
  const [
    black,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    white,
    brightBlack,
    brightRed,
    brightGreen,
    brightYellow,
    brightBlue,
    brightMagenta,
    brightCyan,
    brightWhite,
  ] = colors;
  return {
    background,
    foreground,
    cursor,
    cursorAccent: background,
    overviewRulerBorder: background,
    scrollbarSliderBackground: `${foreground}33`,
    scrollbarSliderHoverBackground: `${foreground}55`,
    scrollbarSliderActiveBackground: `${foreground}77`,
    selectionBackground: `${cursor}35`,
    black,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    white,
    brightBlack,
    brightRed,
    brightGreen,
    brightYellow,
    brightBlue,
    brightMagenta,
    brightCyan,
    brightWhite,
  };
}
export const terminalThemes: Record<string, Palette> = {
  "pixiu-shell": {
    name: "Pixiu Shell",
    description: "跟随界面 · 深浅自适应",
    theme: palette("#1b1b1b", "#d4d8e0", "#83b4ff", [
      "#20242d",
      "#ed7a83",
      "#91c69b",
      "#dabc80",
      "#8cafff",
      "#bf9bed",
      "#82c5cc",
      "#c6cbd5",
      "#626d80",
      "#ff929b",
      "#a4ddad",
      "#ebd098",
      "#a6c1ff",
      "#d3b3ff",
      "#a0dce3",
      "#f0f3f8",
    ]),
  },
  windterm: {
    name: "WindTerm Contrast",
    description: "炭黑底色 · 青色、琥珀与紫色高亮",
    theme: palette("#1e1e1e", "#eeeeec", "#32b5d2", [
      "#262626",
      "#ef5350",
      "#a8cc00",
      "#ffb400",
      "#4d9de0",
      "#ae81ff",
      "#27a7c5",
      "#dededb",
      "#777777",
      "#ff6b6b",
      "#c4e538",
      "#ffd166",
      "#75baff",
      "#c4a2ff",
      "#66d9ef",
      "#ffffff",
    ]),
  },
  catppuccin: {
    name: "Catppuccin Mocha",
    description: "柔和深色 · 低对比",
    theme: palette("#1e1e2e", "#cdd6f4", "#f5e0dc", [
      "#45475a",
      "#f38ba8",
      "#a6e3a1",
      "#f9e2af",
      "#89b4fa",
      "#f5c2e7",
      "#94e2d5",
      "#bac2de",
      "#585b70",
      "#f38ba8",
      "#a6e3a1",
      "#f9e2af",
      "#89b4fa",
      "#f5c2e7",
      "#94e2d5",
      "#a6adc8",
    ]),
  },
  dracula: {
    name: "Dracula",
    description: "经典深色 · 鲜明高亮",
    theme: palette("#282a36", "#f8f8f2", "#f8f8f2", [
      "#21222c",
      "#ff5555",
      "#50fa7b",
      "#f1fa8c",
      "#bd93f9",
      "#ff79c6",
      "#8be9fd",
      "#f8f8f2",
      "#6272a4",
      "#ff6e6e",
      "#69ff94",
      "#ffffa5",
      "#d6acff",
      "#ff92df",
      "#a4ffff",
      "#ffffff",
    ]),
  },
  nord: {
    name: "Nord",
    description: "北欧灰蓝 · 沉静",
    theme: palette("#2e3440", "#d8dee9", "#88c0d0", [
      "#3b4252",
      "#bf616a",
      "#a3be8c",
      "#ebcb8b",
      "#81a1c1",
      "#b48ead",
      "#88c0d0",
      "#e5e9f0",
      "#4c566a",
      "#bf616a",
      "#a3be8c",
      "#ebcb8b",
      "#81a1c1",
      "#b48ead",
      "#8fbcbb",
      "#eceff4",
    ]),
  },
  solarized: {
    name: "Solarized Dark",
    description: "深青色 · 均衡阅读",
    theme: palette("#002b36", "#93a1a1", "#839496", [
      "#073642",
      "#dc322f",
      "#859900",
      "#b58900",
      "#268bd2",
      "#d33682",
      "#2aa198",
      "#eee8d5",
      "#586e75",
      "#cb4b16",
      "#859900",
      "#b58900",
      "#268bd2",
      "#6c71c4",
      "#2aa198",
      "#fdf6e3",
    ]),
  },
  paper: {
    name: "Paper Light",
    description: "浅色终端 · 日间使用",
    theme: palette("#fafafa", "#303642", "#3868b2", [
      "#303642",
      "#b42336",
      "#287440",
      "#866116",
      "#2859a8",
      "#7c459a",
      "#13777d",
      "#c5c9d0",
      "#727b89",
      "#d33245",
      "#358b50",
      "#9f761c",
      "#386bc4",
      "#9354b5",
      "#208b92",
      "#ffffff",
    ]),
  },
};

export function resolveTerminalThemeId(
  selected: string,
  appTheme: AppTheme,
): string {
  const id = Object.hasOwn(terminalThemes, selected) ? selected : "pixiu-shell";
  return id === "pixiu-shell" && appTheme === "light" ? "paper" : id;
}
