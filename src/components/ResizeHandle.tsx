import { useEffect, useEffectEvent, useRef, type CSSProperties } from "react";
export function ResizeHandle({
  axis,
  label,
  value,
  min,
  max,
  step = 0.025,
  onChange,
  onCommit,
  coordinate,
  style,
}: {
  axis: "row" | "column";
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  onCommit?: (value: number) => void;
  coordinate: (clientX: number, clientY: number) => number;
  style?: CSSProperties;
}) {
  const handle = useRef<HTMLDivElement>(null);
  const latest = useRef(value);
  const pointer = useRef<number | null>(null);
  function apply(next: number) {
    if (!Number.isFinite(next)) return;
    latest.current = Math.min(max, Math.max(min, next));
    onChange(latest.current);
  }
  const move = useEffectEvent((event: PointerEvent) => {
    if (pointer.current !== event.pointerId) return;
    event.preventDefault();
    apply(coordinate(event.clientX, event.clientY));
  });
  const finish = useEffectEvent((event?: PointerEvent) => {
    const id = pointer.current;
    if (id === null || (event && event.pointerId !== id)) return;
    pointer.current = null;
    const node = handle.current;
    if (node) {
      node.dataset.dragging = "false";
      if (node.hasPointerCapture(id)) node.releasePointerCapture(id);
    }
    onCommit?.(latest.current);
  });
  useEffect(() => {
    const blur = () => finish();
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", blur);
    };
  }, []);
  return (
    <div
      ref={handle}
      className={`resize-handle resize-${axis}`}
      style={style}
      role="separator"
      aria-label={label}
      aria-orientation={axis === "row" ? "vertical" : "horizontal"}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary || pointer.current !== null)
          return;
        event.preventDefault();
        latest.current = value;
        pointer.current = event.pointerId;
        event.currentTarget.dataset.dragging = "true";
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onKeyDown={(event) => {
        const decrease = axis === "row" ? "ArrowLeft" : "ArrowUp";
        const increase = axis === "row" ? "ArrowRight" : "ArrowDown";
        if (
          event.key === decrease ||
          event.key === increase ||
          event.key === "Home" ||
          event.key === "End"
        ) {
          event.preventDefault();
          apply(
            event.key === "Home"
              ? min
              : event.key === "End"
                ? max
                : value + (event.key === decrease ? -step : step),
          );
          onCommit?.(latest.current);
        }
      }}
    >
      <span />
    </div>
  );
}
