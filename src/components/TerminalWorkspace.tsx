import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { TerminalSquare, X } from "lucide-react";
import {
  layoutTerminals,
  moveTerminal,
  resizeTerminalSplit,
  TERMINAL_MIN_HEIGHT,
  TERMINAL_MIN_WIDTH,
  TERMINAL_SPLIT_GAP,
  TERMINAL_TAB_HEIGHT,
  type TerminalDropSide,
  type TerminalLayout,
  type TerminalRect,
} from "@/lib/terminal-layout";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { ResizeHandle } from "./ResizeHandle";

interface DropTarget {
  group: string;
  side: TerminalDropSide;
  rect: TerminalRect;
  before?: string | null;
}

function navigateWorkspaceTabs(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  // Portal events follow the React tree, so navigate the visible tab list.
  if (!(event.target instanceof HTMLButtonElement)) return;
  const bar = event.target.closest('[role="tablist"]');
  if (!bar) return;
  const tabs = Array.from(
    bar.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  );
  const index = tabs.indexOf(event.target);
  if (index < 0) return;
  event.preventDefault();
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? tabs.length - 1
        : (index + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
  tabs[next].focus();
  tabs[next].click();
}

export function WorkspaceTabBar({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn("session-bar", className)}
      role="tablist"
      aria-label="工作区标签"
      onKeyDown={navigateWorkspaceTabs}
      {...props}
    />
  );
}

export function TerminalTab({
  id,
  title,
  tooltip,
  active = false,
  dragging,
  onActivate,
  onClose,
  onPointerDown,
}: {
  id: string;
  title: string;
  tooltip: string;
  active?: boolean;
  dragging?: boolean;
  onActivate: () => void;
  onClose: () => void;
  onPointerDown?: (event: PointerEvent) => void;
}) {
  return (
    <div
      className={cn("session-tab shrink-0", active && "active")}
      data-session-tab-id={id}
      data-tauri-drag-region="false"
      data-dragging={dragging || undefined}
      onAuxClick={(event) => {
        if (event.button === 1) onClose();
      }}
    >
      <button
        className="session-tab-label"
        type="button"
        role="tab"
        aria-selected={active}
        tabIndex={active ? 0 : -1}
        title={tooltip}
        onPointerDown={onPointerDown}
        onClick={onActivate}
      >
        <TerminalSquare />
        <span>{title}</span>
      </button>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={`关闭 ${title}`}
        onClick={onClose}
      >
        <X />
      </Button>
    </div>
  );
}

export function TerminalWorkspace<T extends { id: string }>({
  sessions,
  layout,
  active,
  visible,
  onLayoutChange,
  onActivate,
  onClose,
  title,
  tooltip,
  renderSession,
  databaseTabSlot,
  homeTab,
  children,
}: {
  sessions: T[];
  layout: TerminalLayout | null;
  active: string;
  visible: boolean;
  onLayoutChange: (layout: TerminalLayout | null) => void;
  onActivate: (session: T) => void;
  onClose: (id: string) => void;
  title: (session: T) => string;
  tooltip: (session: T) => string;
  renderSession: (session: T, visible: boolean) => ReactNode;
  databaseTabSlot?: (node: HTMLDivElement | null) => void;
  homeTab: ReactNode;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const pointer = useRef<{
    session: string;
    pointerId: number;
    x: number;
    y: number;
    dragging: boolean;
  } | null>(null);
  const suppressClick = useRef(false);
  const clickTimer = useRef(0);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [drag, setDrag] = useState<{
    session: string;
    x: number;
    y: number;
    target: DropTarget | null;
  } | null>(null);
  const { groups, splits } = layoutTerminals(layout, size.width, size.height);
  const sessionById = new Map(sessions.map((session) => [session.id, session]));
  const home = active === "home";
  const headerHeight =
    sessions.length || homeTab || databaseTabSlot ? TERMINAL_TAB_HEIGHT : 0;

  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      const width = node.clientWidth;
      const height = node.clientHeight;
      // Keep the last visible size so restoring a hidden workspace never
      // briefly reflows the terminal buffer into a zero-width pane.
      if (!width || !height) return;
      setSize((current) =>
        current.width === width && current.height === height
          ? current
          : { width, height },
      );
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!visible) return;
    for (const bar of root.current?.querySelectorAll<HTMLElement>(
      ".session-bar",
    ) ?? []) {
      const tab = bar.querySelector<HTMLElement>(".session-tab.active");
      if (!tab) continue;
      const bounds = bar.getBoundingClientRect();
      const tabBounds = tab.getBoundingClientRect();
      if (tabBounds.left < bounds.left)
        bar.scrollLeft += tabBounds.left - bounds.left;
      else if (tabBounds.right > bounds.right)
        bar.scrollLeft += tabBounds.right - bounds.right;
    }
  }, [layout, active, visible, sessions.length, size.width]);

  function dropTarget(
    x: number,
    y: number,
    session: string,
  ): DropTarget | null {
    const node = root.current;
    const hit = document.elementFromPoint(x, y);
    if (!node || !hit || !node.contains(hit) || !layout) return null;
    const bounds = node.getBoundingClientRect();
    const left = x - bounds.left;
    const top = y - bounds.top;
    const target = groups.find(
      ({ rect }) =>
        left >= rect.left &&
        left < rect.left + rect.width &&
        top >= rect.top &&
        top < rect.top + rect.height,
    );
    if (!target) return null;
    const { group, rect } = target;
    if (top < rect.top + TERMINAL_TAB_HEIGHT) {
      const bar = [
        ...(root.current?.querySelectorAll<HTMLElement>(
          "[data-terminal-tabs]",
        ) ?? []),
      ].find((bar) => bar.dataset.terminalTabs === group.id);
      if (!bar) return null;
      const barBounds = bar.getBoundingClientRect();
      if (x < barBounds.left + 24) bar.scrollLeft -= 16;
      else if (x > barBounds.right - 24) bar.scrollLeft += 16;
      const tabs = [
        ...bar.querySelectorAll<HTMLElement>("[data-session-tab-id]"),
      ];
      const before = tabs.find((tab) => {
        const box = tab.getBoundingClientRect();
        return x < box.left + box.width / 2;
      });
      const last = tabs.at(-1)?.getBoundingClientRect();
      const marker =
        before?.getBoundingClientRect().left ?? last?.right ?? barBounds.left;
      return {
        group: group.id,
        side: "center",
        before: before?.dataset.sessionTabId ?? null,
        rect: {
          left: Math.max(
            rect.left + 2,
            Math.min(rect.left + rect.width - 4, marker - bounds.left),
          ),
          top: rect.top + 5,
          width: 2,
          height: TERMINAL_TAB_HEIGHT - 10,
        },
      };
    }
    const edges: [TerminalDropSide, number][] = [
      ["left", (left - rect.left) / rect.width],
      ["right", (rect.left + rect.width - left) / rect.width],
      [
        "top",
        (top - rect.top - TERMINAL_TAB_HEIGHT) /
          (rect.height - TERMINAL_TAB_HEIGHT),
      ],
      [
        "bottom",
        (rect.top + rect.height - top) / (rect.height - TERMINAL_TAB_HEIGHT),
      ],
    ];
    edges.sort((a, b) => a[1] - b[1]);
    const side = edges[0][1] < 0.25 ? edges[0][0] : "center";
    if (side !== "center") {
      if (group.tabs.length === 1 && group.tabs[0] === session) return null;
      const horizontal = side === "left" || side === "right";
      if (
        horizontal
          ? rect.width < TERMINAL_MIN_WIDTH * 2 + TERMINAL_SPLIT_GAP
          : rect.height < TERMINAL_MIN_HEIGHT * 2 + TERMINAL_SPLIT_GAP
      )
        return null;
    }
    const preview = { ...rect };
    if (side === "left" || side === "right") {
      preview.width /= 2;
      if (side === "right") preview.left += preview.width;
    } else if (side === "top" || side === "bottom") {
      preview.height /= 2;
      if (side === "bottom") preview.top += preview.height;
    }
    return { group: group.id, side, rect: preview };
  }

  function cancelDrag() {
    const current = pointer.current;
    if (!current) return;
    pointer.current = null;
    if (root.current?.hasPointerCapture(current.pointerId))
      root.current.releasePointerCapture(current.pointerId);
    if (!current.dragging) return;
    setDrag(null);
    window.clearTimeout(clickTimer.current);
    clickTimer.current = window.setTimeout(() => {
      suppressClick.current = false;
    }, 0);
  }

  const move = useEffectEvent((event: globalThis.PointerEvent) => {
    const current = pointer.current;
    if (!current || event.pointerId !== current.pointerId || !visible) return;
    if (
      !current.dragging &&
      Math.hypot(event.clientX - current.x, event.clientY - current.y) < 6
    )
      return;
    if (!current.dragging) {
      current.dragging = true;
      suppressClick.current = true;
      root.current?.setPointerCapture(event.pointerId);
      const session = sessionById.get(current.session);
      if (session) onActivate(session);
    }
    event.preventDefault();
    setDrag({
      session: current.session,
      x: event.clientX,
      y: event.clientY,
      target: dropTarget(event.clientX, event.clientY, current.session),
    });
  });
  const finish = useEffectEvent((event: globalThis.PointerEvent) => {
    const current = pointer.current;
    if (!current || event.pointerId !== current.pointerId) return;
    if (current.dragging && layout && visible) {
      const target = dropTarget(event.clientX, event.clientY, current.session);
      if (target) {
        onLayoutChange(
          moveTerminal(
            layout,
            current.session,
            target.group,
            target.side,
            `group-${crypto.randomUUID()}`,
            target.before,
          ),
        );
      }
    }
    cancelDrag();
  });
  const cancel = useEffectEvent((event?: globalThis.PointerEvent) => {
    if (event && event.pointerId !== pointer.current?.pointerId) return;
    cancelDrag();
  });
  useEffect(() => {
    const blur = () => cancel();
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !pointer.current) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", blur);
    window.addEventListener("keydown", keydown, true);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", blur);
      window.removeEventListener("keydown", keydown, true);
      window.clearTimeout(clickTimer.current);
    };
  }, []);
  useEffect(() => {
    // Hiding the workspace must release captured pointers and clear the preview.
    // oxlint-disable-next-line react/set-state-in-effect
    if (!visible) cancel();
  }, [visible]);

  function beginDrag(event: PointerEvent, session: string) {
    if (event.button !== 0 || !event.isPrimary) return;
    pointer.current = {
      session,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      dragging: false,
    };
  }

  function renderTabs(ids: string[], selected: string) {
    return ids.map((id) => {
      const session = sessionById.get(id);
      if (!session) return null;
      return (
        <TerminalTab
          key={id}
          id={id}
          title={title(session)}
          tooltip={tooltip(session)}
          active={selected === id}
          dragging={drag?.session === id}
          onPointerDown={(event) => beginDrag(event, id)}
          onActivate={() => {
            if (!suppressClick.current) onActivate(session);
          }}
          onClose={() => onClose(id)}
        />
      );
    });
  }
  const dragged = drag ? sessionById.get(drag.session) : undefined;
  const databaseTabs = databaseTabSlot && (
    <div className="contents" ref={databaseTabSlot} />
  );
  return (
    <div
      ref={root}
      className="session-content terminal-workspace-layout"
      hidden={!visible}
      data-terminal-dragging={!!drag}
    >
      <div
        className="terminal-workspace-home"
        hidden={!home}
        style={{ top: headerHeight }}
      >
        {children}
      </div>
      {home && headerHeight ? (
        <div
          className="session-tabrow terminal-group-tabs"
          style={{ left: 0, top: 0, width: "100%" }}
        >
          <WorkspaceTabBar>
            {databaseTabs}
            {homeTab}
            {renderTabs(
              sessions.map((session) => session.id),
              "",
            )}
          </WorkspaceTabBar>
          <div className="session-tabrow-space" data-tauri-drag-region />
        </div>
      ) : null}
      {!home
        ? groups.map(({ group, rect }, index) => (
            <div
              key={group.id}
              className="terminal-group"
              style={rect}
              data-terminal-group={group.id}
              data-focused={group.tabs.includes(active)}
            >
              <div className="session-tabrow terminal-group-tabs">
                <WorkspaceTabBar data-terminal-tabs={group.id}>
                  {index === 0 && databaseTabs}
                  {index === 0 ? homeTab : null}
                  {renderTabs(group.tabs, group.active)}
                </WorkspaceTabBar>
                <div className="session-tabrow-space" data-tauri-drag-region />
              </div>
            </div>
          ))
        : null}
      {/* Keep terminals mounted when moving tabs between groups. */}
      {sessions.map((session) => {
        const group = groups.find(({ group }) =>
          group.tabs.includes(session.id),
        );
        const shown = !home && group?.group.active === session.id;
        return (
          <section
            key={session.id}
            className="session-view terminal-workspace-session"
            data-terminal-session={session.id}
            hidden={!shown}
            style={
              group
                ? {
                    left: group.rect.left,
                    top: group.rect.top + TERMINAL_TAB_HEIGHT,
                    width: group.rect.width,
                    height: Math.max(
                      0,
                      group.rect.height - TERMINAL_TAB_HEIGHT,
                    ),
                  }
                : undefined
            }
            onPointerDownCapture={() => {
              if (active !== session.id) onActivate(session);
            }}
            onFocusCapture={() => {
              if (active !== session.id) onActivate(session);
            }}
          >
            {renderSession(session, !!shown && visible)}
          </section>
        );
      })}
      {!home
        ? splits.map((split) => (
            <ResizeHandle
              key={split.id}
              axis={split.axis}
              label={
                split.axis === "row" ? "调整左右分屏比例" : "调整上下分屏比例"
              }
              value={split.value}
              min={split.min}
              max={split.max}
              style={split.rect}
              coordinate={(x, y) => {
                const bounds = root.current?.getBoundingClientRect();
                if (!bounds) return split.value;
                return split.axis === "row"
                  ? (x - bounds.left - split.bounds.left) /
                      Math.max(1, split.bounds.width - split.rect.width)
                  : (y - bounds.top - split.bounds.top) /
                      Math.max(1, split.bounds.height - split.rect.height);
              }}
              onChange={(ratio) => {
                if (layout)
                  onLayoutChange(resizeTerminalSplit(layout, split.id, ratio));
              }}
            />
          ))
        : null}
      {drag?.target ? (
        <div
          className="terminal-drop-preview"
          data-insertion={drag.target.before !== undefined}
          style={drag.target.rect}
        />
      ) : null}
      {drag && dragged ? (
        <div
          className="terminal-tab-drag"
          style={{
            left: Math.min(drag.x + 12, window.innerWidth - 200),
            top: Math.min(drag.y + 12, window.innerHeight - 36),
          }}
        >
          <TerminalSquare />
          <span>{title(dragged)}</span>
        </div>
      ) : null}
    </div>
  );
}
