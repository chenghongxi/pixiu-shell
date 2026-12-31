import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { TerminalSquare } from "lucide-react";
import {
  layoutTerminals,
  moveTerminal,
  resizeTerminalSplit,
  tabScroller,
  TERMINAL_MIN_HEIGHT,
  TERMINAL_MIN_WIDTH,
  TERMINAL_SPLIT_GAP,
  TERMINAL_TAB_HEIGHT,
  type TerminalGroup,
  type TerminalDropSide,
  type TerminalLayout,
  type TerminalRect,
} from "@/lib/terminal-layout";
import { WorkspaceTab, WorkspaceTabBar } from "./WorkspaceTabs";
import { ResizeHandle } from "./ResizeHandle";

interface DropTarget {
  group: string;
  side: TerminalDropSide;
  rect: TerminalRect;
  before?: string | null;
}

export function TerminalWorkspace<T extends { id: string }>({
  sessions,
  layout,
  active,
  visible,
  onLayoutChange,
  onActivate,
  onOpen,
  onClose,
  title,
  tooltip,
  renderSession,
  tabSlot,
  children,
}: {
  sessions: T[];
  layout: TerminalLayout | null;
  active: string;
  visible: boolean;
  onLayoutChange: (layout: TerminalLayout | null) => void;
  onActivate: (session: T) => void;
  onOpen: (session: T) => void;
  onClose: (id: string) => void;
  title: (session: T) => string;
  tooltip: (session: T) => string;
  renderSession: (session: T, visible: boolean) => ReactNode;
  tabSlot: HTMLDivElement | null;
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
  const showPanes = visible && !home;
  const columns = new Map<number, typeof groups>();
  for (const pane of groups) {
    if (showPanes && pane.tabRect) continue;
    const left = showPanes ? pane.rect.left : 0;
    const column = columns.get(left);
    if (column) column.push(pane);
    else columns.set(left, [pane]);
  }
  const tabColumns = [...columns].sort(([a], [b]) => a - b);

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

  function dropTarget(
    x: number,
    y: number,
    session: string,
  ): DropTarget | null {
    const node = root.current;
    const hit = document.elementFromPoint(x, y);
    const bar = hit?.closest<HTMLElement>('.session-bar[role="tablist"]');
    if (bar && hit && (tabSlot?.contains(hit) || node?.contains(hit))) {
      const strip =
        hit.closest<HTMLElement>("[data-terminal-tabs]") ??
        (node?.contains(bar)
          ? bar.querySelector<HTMLElement>("[data-terminal-tabs]")
          : null);
      const group = strip?.dataset.terminalTabs;
      if (!strip || !group) return null;
      const scroller = tabScroller(bar, strip);
      const viewport = scroller.getBoundingClientRect();
      if (x < viewport.left + 24) scroller.scrollLeft -= 16;
      else if (x > viewport.right - 24) scroller.scrollLeft += 16;
      const tabs = Array.from(
        strip.querySelectorAll<HTMLElement>("[data-session-tab-id]"),
      );
      const before = tabs.find((tab) => {
        const box = tab.getBoundingClientRect();
        return x < box.left + box.width / 2;
      });
      const box = strip.getBoundingClientRect();
      const marker = before?.getBoundingClientRect().left ?? box.right;
      return {
        group,
        side: "center",
        before: before?.dataset.sessionTabId ?? null,
        rect: {
          left: Math.max(viewport.left, Math.min(viewport.right - 2, marker)),
          top: box.top,
          width: 2,
          height: box.height,
        },
      };
    }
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
    const edges: [TerminalDropSide, number][] = [
      ["left", (left - rect.left) / rect.width],
      ["right", (rect.left + rect.width - left) / rect.width],
      ["top", (top - rect.top) / rect.height],
      ["bottom", (rect.top + rect.height - top) / rect.height],
    ];
    edges.sort((a, b) => a[1] - b[1]);
    const side = edges[0][1] < 0.25 ? edges[0][0] : "center";
    if (side !== "center") {
      if (group.tabs.length === 1 && group.tabs[0] === session) return null;
      const horizontal = side === "left" || side === "right";
      if (
        horizontal
          ? rect.width < TERMINAL_MIN_WIDTH * 2 + TERMINAL_SPLIT_GAP
          : rect.height <
            TERMINAL_MIN_HEIGHT * 2 + TERMINAL_SPLIT_GAP + TERMINAL_TAB_HEIGHT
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

  function renderTabs(group: TerminalGroup) {
    return (
      <div
        key={group.id}
        className="session-tab-group terminal-group-tabs"
        data-terminal-tabs={group.id}
      >
        {group.tabs.map((id) => {
          const session = sessionById.get(id);
          if (!session) return null;
          return (
            <WorkspaceTab
              key={id}
              icon={<TerminalSquare />}
              sessionId={id}
              title={title(session)}
              tooltip={tooltip(session)}
              active={visible && active === id}
              dragging={drag?.session === id}
              onPointerDown={(event) => beginDrag(event, id)}
              onActivate={() => {
                if (!suppressClick.current) onOpen(session);
              }}
              onClose={() => onClose(id)}
            />
          );
        })}
      </div>
    );
  }
  const dragged = drag ? sessionById.get(drag.session) : undefined;
  return (
    <div
      ref={root}
      className="session-content terminal-workspace-layout"
      hidden={!visible}
      data-terminal-dragging={!!drag}
    >
      <div className="terminal-workspace-home" hidden={!home}>
        {children}
      </div>
      {tabSlot &&
        createPortal(
          tabColumns.map(([left, panes], index) => {
            const next = tabColumns[index + 1];
            return (
              <div
                key={panes[0].group.id}
                className="terminal-tab-column"
                style={{
                  width: next ? next[0] - left - TERMINAL_SPLIT_GAP : undefined,
                }}
                data-tauri-drag-region
              >
                {panes.map(({ group }) => renderTabs(group))}
              </div>
            );
          }),
          tabSlot,
        )}
      {showPanes &&
        groups.map(
          ({ group, tabRect }) =>
            tabRect && (
              <div
                key={group.id}
                className="absolute overflow-hidden"
                style={tabRect}
              >
                <WorkspaceTabBar local>{renderTabs(group)}</WorkspaceTabBar>
              </div>
            ),
        )}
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
            hidden={!shown}
            style={group?.rect}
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
          <TerminalSquare className="size-3.5 shrink-0" />
          <span>{title(dragged)}</span>
        </div>
      ) : null}
    </div>
  );
}
