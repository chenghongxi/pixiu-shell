import {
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
  const panels = useRef<HTMLElement[]>([]);
  const [dockWidth, setDockWidth] = useState(0);
  const [splits, setSplits] = useState<number[]>([]);
  const previewFrame = useRef<number | null>(null);
  useLayoutEffect(() => {
    const node = dock.current;
    if (!node) return;
    const visible = Array.from(
      node.querySelectorAll<HTMLElement>(":scope > :not([hidden], .resize-handle)"),
    );
    if (visible.length !== panels.current.length) {
      cancelPreview();
      setSplits(visible.slice(1).map((_, i) => (i + 1) / visible.length));
    }
    panels.current = visible;
    return () => {
      for (const panel of visible) panel.style.width = "";
    };
  }, [children]);
  useLayoutEffect(() => {
    const node = dock.current!;
    const measure = () => setDockWidth(node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
      cancelPreview();
    };
  }, []);
  const count = splits.length + 1;
  const limit = Math.min(1 / count, MIN_PANEL_WIDTH / dockWidth);
  // 窗口缩小时，每条分隔线都要给右侧的面板留出最小宽度。
  const edges = [0];
  for (const split of splits) {
    const max = 1 - (count - edges.length) * limit;
    edges.push(Math.min(max, Math.max(edges[edges.length - 1] + limit, split)));
  }
  edges.push(1);
  useEffect(() => {
    // 同步从原生偏好里恢复的宽度，不重挂载面板内容。
    // oxlint-disable-next-line react/set-state-in-effect
    setCurrent(width);
  }, [width]);
  useLayoutEffect(() => {
    if (panels.current.length !== count || count === 1) return;
    panels.current.forEach((panel, i) => {
      panel.style.width = `${current * count * (edges[i + 1] - edges[i])}px`;
    });
  });
  function cancelPreview() {
    if (previewFrame.current !== null) cancelAnimationFrame(previewFrame.current);
    previewFrame.current = null;
  }
  function moveSplit(index: number, value: number, commit = false) {
    cancelPreview();
    const next = edges.slice(1, -1);
    next[index] = value;
    if (commit) setSplits(next);
    else previewFrame.current = requestAnimationFrame(() => setSplits(next));
  }
  function commit(value: number) {
    const node = dock.current;
    if (!node) return;
    const available = node.parentElement?.clientWidth ?? 1200;
    const max = Math.max(
      MIN_PANEL_WIDTH,
      Math.floor((available - 240) / count),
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
          ((dock.current?.getBoundingClientRect().right ?? x) - x) / count
        }
      />
      {children}
      {limit < 1 / count && splits.map((_, i) => (
        <ResizeHandle
          key={i}
          axis="row"
          label={`调整第 ${i + 1}、${i + 2} 个面板宽度`}
          value={edges[i + 1]}
          min={edges[i] + limit}
          max={edges[i + 2] - limit}
          step={20 / dockWidth}
          style={{ left: `calc(${edges[i + 1] * 100}% - 3px)` }}
          coordinate={(x, _, start) => start.value + (x - start.x) / dockWidth}
          onChange={(value) => moveSplit(i, value)}
          onCommit={(value) => moveSplit(i, value, true)}
        />
      ))}
    </div>
  );
}
