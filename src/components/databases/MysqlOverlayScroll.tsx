import {
  useEffect,
  useEffectEvent,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

const OVERLAY_SCROLL_HIT = 14;
const OVERLAY_SCROLL_MIN = 24;

export function MysqlOverlayScroll({ children }: { children: ReactNode }) {
  const shellRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const yTrackRef = useRef<HTMLDivElement>(null);
  const xTrackRef = useRef<HTMLDivElement>(null);
  const yThumbRef = useRef<HTMLDivElement>(null);
  const xThumbRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<"x" | "y" | null>(null);

  const sync = useEffectEvent(() => {
    const node = scrollRef.current;
    const shell = shellRef.current;
    const yTrack = yTrackRef.current;
    const xTrack = xTrackRef.current;
    const yThumb = yThumbRef.current;
    const xThumb = xThumbRef.current;
    if (!node || !shell || !yTrack || !xTrack || !yThumb || !xThumb) return;
    const overflowY = node.scrollHeight - node.clientHeight > 1;
    const overflowX = node.scrollWidth - node.clientWidth > 1;
    shell.toggleAttribute("data-overflow-y", overflowY);
    shell.toggleAttribute("data-overflow-x", overflowX);

    const ySize = overflowY
      ? Math.max(
          OVERLAY_SCROLL_MIN,
          (node.clientHeight / node.scrollHeight) * yTrack.clientHeight,
        )
      : 0;
    const yMax = Math.max(0, yTrack.clientHeight - ySize);
    const yOffset =
      overflowY && yMax
        ? (node.scrollTop / (node.scrollHeight - node.clientHeight)) * yMax
        : 0;
    yThumb.style.height = `${ySize}px`;
    yThumb.style.transform = `translateY(${yOffset}px)`;

    const xSize = overflowX
      ? Math.max(
          OVERLAY_SCROLL_MIN,
          (node.clientWidth / node.scrollWidth) * xTrack.clientWidth,
        )
      : 0;
    const xMax = Math.max(0, xTrack.clientWidth - xSize);
    const xOffset =
      overflowX && xMax
        ? (node.scrollLeft / (node.scrollWidth - node.clientWidth)) * xMax
        : 0;
    xThumb.style.width = `${xSize}px`;
    xThumb.style.transform = `translateX(${xOffset}px)`;
  });

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const observer = new ResizeObserver(() => sync());
    observer.observe(node);
    const table = node.querySelector("table");
    if (table) observer.observe(table);
    node.addEventListener("scroll", sync, { passive: true });
    sync();
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", sync);
    };
  }, []);

  function updateHover(clientX: number, clientY: number) {
    const node = scrollRef.current;
    const shell = shellRef.current;
    if (!node || !shell || dragRef.current) return;
    const rect = shell.getBoundingClientRect();
    const inside =
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom;
    const overflowY = node.scrollHeight - node.clientHeight > 1;
    const overflowX = node.scrollWidth - node.clientWidth > 1;
    shell.toggleAttribute(
      "data-show-y",
      inside && overflowY && clientX >= rect.right - OVERLAY_SCROLL_HIT,
    );
    shell.toggleAttribute(
      "data-show-x",
      inside && overflowX && clientY >= rect.bottom - OVERLAY_SCROLL_HIT,
    );
  }

  function startDrag(
    axis: "x" | "y",
    event: ReactPointerEvent<HTMLDivElement>,
  ) {
    const node = scrollRef.current;
    const shell = shellRef.current;
    const thumb = axis === "y" ? yThumbRef.current : xThumbRef.current;
    if (!node || !shell || !thumb || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const bar = event.currentTarget;
    bar.setPointerCapture(event.pointerId);
    dragRef.current = axis;
    if (axis === "y") shell.setAttribute("data-show-y", "");
    else shell.setAttribute("data-show-x", "");

    const rect = bar.getBoundingClientRect();
    const track = axis === "y" ? rect.height : rect.width;
    const thumbSize = axis === "y" ? thumb.offsetHeight : thumb.offsetWidth;
    const click =
      axis === "y" ? event.clientY - rect.top : event.clientX - rect.left;
    const maxScroll =
      axis === "y"
        ? node.scrollHeight - node.clientHeight
        : node.scrollWidth - node.clientWidth;
    const maxOffset = Math.max(0, track - thumbSize);
    const currentOffset = maxScroll
      ? ((axis === "y" ? node.scrollTop : node.scrollLeft) / maxScroll) *
        maxOffset
      : 0;
    let grab = click - currentOffset;
    if (click < currentOffset || click > currentOffset + thumbSize) {
      grab = thumbSize / 2;
      const offset = Math.min(Math.max(0, click - grab), maxOffset);
      const ratio = maxOffset ? offset / maxOffset : 0;
      if (axis === "y") node.scrollTop = ratio * maxScroll;
      else node.scrollLeft = ratio * maxScroll;
    }

    const move = (next: PointerEvent) => {
      const pos =
        axis === "y" ? next.clientY - rect.top : next.clientX - rect.left;
      const offset = Math.min(Math.max(0, pos - grab), maxOffset);
      const ratio = maxOffset ? offset / maxOffset : 0;
      if (axis === "y") node.scrollTop = ratio * maxScroll;
      else node.scrollLeft = ratio * maxScroll;
    };
    const stop = (next: PointerEvent) => {
      dragRef.current = null;
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", stop);
      bar.removeEventListener("pointercancel", stop);
      updateHover(next.clientX, next.clientY);
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", stop);
    bar.addEventListener("pointercancel", stop);
  }

  return (
    <div
      ref={shellRef}
      className="mysql-data-scroll-shell"
      onMouseMove={(event) => updateHover(event.clientX, event.clientY)}
      onMouseLeave={() => {
        if (dragRef.current) return;
        shellRef.current?.removeAttribute("data-show-y");
        shellRef.current?.removeAttribute("data-show-x");
      }}
    >
      <div
        ref={scrollRef}
        className="mysql-data-scroll"
      >
        {children}
      </div>
      <div
        ref={yTrackRef}
        className="mysql-overlay-scrollbar mysql-overlay-scrollbar--y"
        onPointerDown={(event) => startDrag("y", event)}
        onWheel={(event) => {
          const node = scrollRef.current;
          if (!node) return;
          node.scrollTop += event.deltaY;
        }}
      >
        <div ref={yThumbRef} className="mysql-overlay-scrollbar__thumb" />
      </div>
      <div
        ref={xTrackRef}
        className="mysql-overlay-scrollbar mysql-overlay-scrollbar--x"
        onPointerDown={(event) => startDrag("x", event)}
        onWheel={(event) => {
          const node = scrollRef.current;
          if (!node) return;
          node.scrollLeft += event.deltaX || event.deltaY;
        }}
      >
        <div ref={xThumbRef} className="mysql-overlay-scrollbar__thumb" />
      </div>
    </div>
  );
}
