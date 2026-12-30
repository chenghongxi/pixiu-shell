import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ResizeHandle } from "./ResizeHandle";

const MIN_PANEL_WIDTH = 280;

export function PanelDock({
  width,
  hidden,
  onWidthChange,
  children,
}: {
  width: number;
  hidden: boolean;
  onWidthChange: (width: number) => void;
  children: ReactNode;
}) {
  const [current, setCurrent] = useState(width);
  const dock = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(0.5);
  const [pairWidth, setPairWidth] = useState(0);
  const panelCount = useRef(1);
  const pair = useRef<[HTMLElement, HTMLElement] | null>(null);
  const divider = useRef<HTMLDivElement>(null);
  const previewFrame = useRef<number | null>(null);
  const pendingSplit = useRef<number | null>(null);
  useLayoutEffect(() => {
    const node = dock.current;
    if (!node) return;
    const panels = node.querySelectorAll<HTMLElement>(
      ":scope > :not([hidden], .resize-handle)",
    );
    panelCount.current = panels.length || 1;
    const left = panels[panels.length - 2];
    const right = panels[panels.length - 1];
    if (!left || !right.classList.contains("file-panel")) {
      setPairWidth(0);
      return;
    }
    pair.current = [left, right];
    const measure = () => setPairWidth((node.clientWidth * 2) / panels.length);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
      pair.current = null;
      left.style.width = right.style.width = "";
    };
  }, [children]);
  const limit = pairWidth ? Math.min(0.5, MIN_PANEL_WIDTH / pairWidth) : 0.5;
  const canResize = limit < 0.5;
  const ratio = Math.max(limit, Math.min(1 - limit, split));
  useEffect(() => {
    // 同步从原生偏好里恢复的宽度，不重挂载面板内容。
    // oxlint-disable-next-line react/set-state-in-effect
    setCurrent(width);
  }, [width]);
  // 只改相邻面板的宽度，避免继承的 CSS 变量让整个文件列表重算样式。
  const drawSplit = useCallback(
    (value: number) => {
      if (!pair.current) return;
      const [left, right] = pair.current;
      left.style.width = `${current * 2 * value}px`;
      right.style.width = `${current * 2 * (1 - value)}px`;
      if (divider.current)
        divider.current.style.right = `${pairWidth * (1 - value) - 3}px`;
    },
    [current, pairWidth],
  );
  useLayoutEffect(() => cancelPreview, [canResize]);
  useLayoutEffect(() => {
    drawSplit(pendingSplit.current ?? ratio);
  }, [children, drawSplit, ratio]);
  function cancelPreview() {
    if (previewFrame.current !== null) cancelAnimationFrame(previewFrame.current);
    previewFrame.current = null;
    pendingSplit.current = null;
  }
  function previewSplit(value: number) {
    pendingSplit.current = value;
    if (previewFrame.current !== null) return;
    previewFrame.current = requestAnimationFrame(() => {
      previewFrame.current = null;
      if (pendingSplit.current !== null) drawSplit(pendingSplit.current);
    });
  }
  function commitSplit(value: number) {
    cancelPreview();
    drawSplit(value);
    setSplit(value);
  }
  function commit(value: number) {
    const node = dock.current;
    if (!node) return;
    const available = node.parentElement?.clientWidth ?? 1200;
    const max = Math.max(
      MIN_PANEL_WIDTH,
      Math.floor((available - 240) / panelCount.current),
    );
    onWidthChange(Math.round(Math.min(max, value)));
  }
  return (
    <div
      className="panel-dock"
      hidden={hidden}
      ref={dock}
      style={{ "--dock-panel-w": `${current}px` } as CSSProperties}
    >
      <ResizeHandle
        axis="row"
        label="调整侧边面板宽度"
        value={current}
        min={MIN_PANEL_WIDTH}
        max={1000}
        step={20}
        onChange={setCurrent}
        onCommit={commit}
        coordinate={(x) =>
          ((dock.current?.getBoundingClientRect().right ?? x) - x) / panelCount.current
        }
      />
      {children}
      {canResize && (
        <ResizeHandle
          ref={divider}
          axis="row"
          label="调整文件管理与相邻面板宽度"
          value={ratio}
          min={limit}
          max={1 - limit}
          step={20 / pairWidth}
          style={{ left: "auto" }}
          coordinate={(x, _, start) => start.value + (x - start.x) / pairWidth}
          onChange={previewSplit}
          onCommit={commitSplit}
        />
      )}
    </div>
  );
}
