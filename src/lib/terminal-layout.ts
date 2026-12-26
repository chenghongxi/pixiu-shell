export const TERMINAL_MIN_WIDTH = 220;
export const TERMINAL_MIN_HEIGHT = 160;
export const TERMINAL_TAB_HEIGHT = 34;
export const TERMINAL_SPLIT_GAP = 4;

export function tabScroller(bar: HTMLElement, target: EventTarget | null) {
  const column =
    target instanceof Element
      ? target.closest<HTMLElement>(".terminal-tab-column")
      : null;
  return column && column.scrollWidth > column.clientWidth ? column : bar;
}

export interface TerminalGroup {
  kind: "group";
  id: string;
  tabs: string[];
  active: string;
}

interface TerminalSplit {
  kind: "split";
  id: string;
  axis: "row" | "column";
  ratio: number;
  first: TerminalLayout;
  second: TerminalLayout;
}

export type TerminalLayout = TerminalGroup | TerminalSplit;
export type TerminalDropSide = "left" | "right" | "top" | "bottom" | "center";
export interface TerminalRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function terminalGroups(layout: TerminalLayout | null): TerminalGroup[] {
  if (!layout) return [];
  return layout.kind === "group"
    ? [layout]
    : [...terminalGroups(layout.first), ...terminalGroups(layout.second)];
}

export function terminalGroup(layout: TerminalLayout | null, session: string) {
  return terminalGroups(layout).find((group) => group.tabs.includes(session));
}

function updateGroup(
  layout: TerminalLayout,
  id: string,
  update: (group: TerminalGroup) => TerminalLayout,
): TerminalLayout {
  if (layout.kind === "group")
    return layout.id === id ? update(layout) : layout;
  const first = updateGroup(layout.first, id, update);
  const second = updateGroup(layout.second, id, update);
  return first === layout.first && second === layout.second
    ? layout
    : { ...layout, first, second };
}

export function activateTerminal(
  layout: TerminalLayout | null,
  session: string,
): TerminalLayout | null {
  const group = terminalGroup(layout, session);
  if (!layout || !group || group.active === session) return layout;
  return updateGroup(layout, group.id, (group) => ({
    ...group,
    active: session,
  }));
}

export function addTerminal(
  layout: TerminalLayout | null,
  session: string,
  near: string,
): TerminalLayout {
  if (!layout)
    return {
      kind: "group",
      id: `group-${session}`,
      tabs: [session],
      active: session,
    };
  if (terminalGroup(layout, session)) return activateTerminal(layout, session)!;
  const group = terminalGroup(layout, near) ?? terminalGroups(layout)[0];
  return updateGroup(layout, group.id, (group) => ({
    ...group,
    tabs: [...group.tabs, session],
    active: session,
  }));
}

export function removeTerminal(
  layout: TerminalLayout | null,
  session: string,
): TerminalLayout | null {
  if (!layout) return null;
  if (layout.kind === "group") {
    const index = layout.tabs.indexOf(session);
    if (index < 0) return layout;
    const tabs = layout.tabs.filter((id) => id !== session);
    if (!tabs.length) return null;
    return {
      ...layout,
      tabs,
      active:
        layout.active === session
          ? (tabs[index] ?? tabs[index - 1])
          : layout.active,
    };
  }
  const first = removeTerminal(layout.first, session);
  const second = removeTerminal(layout.second, session);
  if (!first) return second;
  if (!second) return first;
  return first === layout.first && second === layout.second
    ? layout
    : { ...layout, first, second };
}

export function moveTerminal(
  layout: TerminalLayout,
  session: string,
  targetId: string,
  side: TerminalDropSide,
  groupId: string,
  before?: string | null,
): TerminalLayout {
  const source = terminalGroup(layout, session);
  const target = terminalGroups(layout).find((group) => group.id === targetId);
  if (!source || !target) return layout;
  if (source.id === target.id) {
    if (source.tabs.length === 1) return layout;
    if (side === "center" && (before === undefined || before === session))
      return layout;
  }
  const remaining = removeTerminal(layout, session);
  if (!remaining) return layout;
  return updateGroup(remaining, targetId, (group) => {
    if (side === "center") {
      const tabs = [...group.tabs];
      const index = before ? tabs.indexOf(before) : -1;
      tabs.splice(index < 0 ? tabs.length : index, 0, session);
      return { ...group, tabs, active: session };
    }
    const moved: TerminalGroup = {
      kind: "group",
      id: groupId,
      tabs: [session],
      active: session,
    };
    const beforeTarget = side === "left" || side === "top";
    return {
      kind: "split",
      id: `split-${groupId}`,
      axis: side === "left" || side === "right" ? "row" : "column",
      ratio: 0.5,
      first: beforeTarget ? moved : group,
      second: beforeTarget ? group : moved,
    };
  });
}

export function resizeTerminalSplit(
  layout: TerminalLayout,
  id: string,
  ratio: number,
): TerminalLayout {
  if (layout.kind === "group" || !Number.isFinite(ratio)) return layout;
  if (layout.id === id)
    return { ...layout, ratio: Math.min(1, Math.max(0, ratio)) };
  const first = resizeTerminalSplit(layout.first, id, ratio);
  const second = resizeTerminalSplit(layout.second, id, ratio);
  return first === layout.first && second === layout.second
    ? layout
    : { ...layout, first, second };
}

function minimumSize(
  layout: TerminalLayout,
  below: boolean,
): {
  width: number;
  height: number;
} {
  if (layout.kind === "group")
    return {
      width: TERMINAL_MIN_WIDTH,
      height: TERMINAL_MIN_HEIGHT + (below ? TERMINAL_TAB_HEIGHT : 0),
    };
  const first = minimumSize(layout.first, below);
  const second = minimumSize(layout.second, below || layout.axis === "column");
  return layout.axis === "row"
    ? {
        width: first.width + second.width + TERMINAL_SPLIT_GAP,
        height: Math.max(first.height, second.height),
      }
    : {
        width: Math.max(first.width, second.width),
        height: first.height + second.height + TERMINAL_SPLIT_GAP,
      };
}

export function layoutTerminals(
  layout: TerminalLayout | null,
  width: number,
  height: number,
) {
  const groups: {
    group: TerminalGroup;
    rect: TerminalRect;
    tabRect: TerminalRect | null;
  }[] = [];
  const splits: {
    id: string;
    axis: "row" | "column";
    rect: TerminalRect;
    bounds: TerminalRect;
    value: number;
    min: number;
    max: number;
  }[] = [];
  function visit(node: TerminalLayout, rect: TerminalRect) {
    if (node.kind === "group") {
      // Only the top row shares the window toolbar.
      const header =
        rect.top > 0 ? Math.min(TERMINAL_TAB_HEIGHT, rect.height) : 0;
      groups.push({
        group: node,
        rect: { ...rect, top: rect.top + header, height: rect.height - header },
        tabRect: header ? { ...rect, height: header } : null,
      });
      return;
    }
    const horizontal = node.axis === "row";
    const gap = Math.min(
      TERMINAL_SPLIT_GAP,
      horizontal ? rect.width : rect.height,
    );
    const size = Math.max(0, (horizontal ? rect.width : rect.height) - gap);
    const dimension = horizontal ? "width" : "height";
    const firstMin = minimumSize(node.first, rect.top > 0)[dimension];
    const secondMin = minimumSize(node.second, rect.top > 0 || !horizontal)[
      dimension
    ];
    const scale = Math.min(1, size / (firstMin + secondMin));
    const min = size ? (firstMin * scale) / size : 0;
    const max = size ? 1 - (secondMin * scale) / size : 1;
    const value = Math.max(min, Math.min(max, node.ratio));
    const first = Math.round(size * value);
    const second = size - first;
    const split = horizontal
      ? { ...rect, left: rect.left + first, width: gap }
      : { ...rect, top: rect.top + first, height: gap };
    splits.push({
      id: node.id,
      axis: node.axis,
      rect: split,
      bounds: rect,
      value,
      min,
      max,
    });
    visit(
      node.first,
      horizontal ? { ...rect, width: first } : { ...rect, height: first },
    );
    visit(
      node.second,
      horizontal
        ? { ...rect, left: split.left + gap, width: second }
        : { ...rect, top: split.top + gap, height: second },
    );
  }
  if (layout) visit(layout, { left: 0, top: 0, width, height });
  return { groups, splits };
}
