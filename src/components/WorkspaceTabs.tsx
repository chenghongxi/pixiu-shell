import {
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import { X } from "lucide-react";
import { Button } from "./ui/button";
import { cn } from "@/lib/utils";
import { tabScroller } from "@/lib/terminal-layout";

// Database and terminal tabs are portals. Navigate them in visible toolbar order.
export type TabNavigation = (
  action: "nextTab" | "previousTab" | "closeTab",
) => void;

function navigateTabs(
  bar: HTMLElement,
  action: "nextTab" | "previousTab" | "closeTab" | "Home" | "End",
) {
  const scope = bar.closest(".app-shell") ?? bar;
  const tabs = Array.from(
    scope.querySelectorAll<HTMLButtonElement>('.session-bar [role="tab"]'),
  );
  if (!tabs.length) return;
  const index = tabs.findIndex(
    (tab) => tab.getAttribute("aria-selected") === "true",
  );
  if (action === "closeTab") {
    tabs[index]?.parentElement
      ?.querySelector<HTMLButtonElement>("[data-tab-close]")
      ?.click();
    return;
  }
  const next =
    action === "Home"
      ? 0
      : action === "End"
        ? tabs.length - 1
        : action === "previousTab"
          ? index <= 0
            ? tabs.length - 1
            : index - 1
          : (index + 1) % tabs.length;
  tabs[next].focus();
  tabs[next].click();
}

export function WorkspaceTabBar({
  ref,
  children,
  local = false,
}: {
  ref?: Ref<TabNavigation>;
  children: ReactNode;
  local?: boolean;
}) {
  const barRef = useRef<HTMLDivElement>(null);
  useImperativeHandle(
    ref,
    () => (action) => {
      if (barRef.current) navigateTabs(barRef.current, action);
    },
    [],
  );
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    function wheel(event: WheelEvent) {
      if (event.ctrlKey || event.deltaX || !event.deltaY || !bar) return;
      const scroller = tabScroller(bar, event.target);
      if (scroller.scrollWidth <= scroller.clientWidth) return;
      event.preventDefault();
      scroller.scrollLeft += event.deltaY;
    }
    bar.addEventListener("wheel", wheel, { passive: false });
    return () => bar.removeEventListener("wheel", wheel);
  }, []);

  return (
    <div className={cn("session-tabrow", !local && "toolbar-tabs")}>
      <div
        ref={barRef}
        className={cn("session-bar", local && "flex-1")}
        role="tablist"
        aria-label={local ? "分屏标签" : "工作区标签"}
      >
        {children}
      </div>
      {!local && (
        <div className="session-tabrow-space" data-tauri-drag-region />
      )}
    </div>
  );
}

export function WorkspaceTab({
  icon,
  title,
  tooltip,
  active,
  onActivate,
  onClose,
  closeLabel,
  closeDisabled,
  sessionId,
  dragging,
  onPointerDown,
}: {
  icon: ReactNode;
  title: string;
  tooltip?: string;
  active: boolean;
  onActivate: () => void;
  onClose: () => void;
  closeLabel?: string;
  closeDisabled?: boolean;
  sessionId?: string;
  dragging?: boolean;
  onPointerDown?: (event: PointerEvent) => void;
}) {
  const tab = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = tab.current;
    if (!active || !node) return;
    const reveal = () =>
      node.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const resize = new ResizeObserver(reveal);
    const bar = node.closest('[role="tablist"]');
    const column = node.closest(".terminal-tab-column");
    if (bar) resize.observe(bar);
    if (column) resize.observe(column);
    return () => resize.disconnect();
  }, [active, title]);
  return (
    <div
      ref={tab}
      className={cn("session-tab", active && "active")}
      data-session-tab-id={sessionId}
      data-dragging={dragging || undefined}
      data-tauri-drag-region="false"
      onAuxClick={(event) => {
        if (event.button === 1 && !closeDisabled) onClose();
      }}
    >
      <button
        className="session-tab-label"
        type="button"
        role="tab"
        aria-selected={active}
        tabIndex={active ? 0 : -1}
        title={tooltip ?? title}
        onPointerDown={onPointerDown}
        onClick={onActivate}
        onKeyDown={(event) => {
          const bar =
            event.currentTarget.closest<HTMLElement>('[role="tablist"]');
          if (!bar) return;
          const key = event.key;
          if (
            key !== "ArrowLeft" &&
            key !== "ArrowRight" &&
            key !== "Home" &&
            key !== "End"
          )
            return;
          event.preventDefault();
          navigateTabs(
            bar,
            key === "ArrowLeft"
              ? "previousTab"
              : key === "ArrowRight"
                ? "nextTab"
                : key,
          );
        }}
      >
        {icon}
        <span>{title}</span>
      </button>
      <Button
        variant="ghost"
        size="icon-xs"
        data-tab-close=""
        title={closeLabel ?? `关闭 ${title}`}
        aria-label={closeLabel ?? `关闭 ${title}`}
        disabled={closeDisabled}
        onClick={onClose}
      >
        <X />
      </Button>
    </div>
  );
}
