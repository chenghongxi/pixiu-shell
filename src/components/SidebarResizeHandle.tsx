import { useLayoutEffect, useRef, useState } from "react";

const minimum = 188;
const maximum = 520;

export function SidebarResizeHandle({
  width,
  onResize,
}: {
  width: number;
  onResize: (width: number) => Promise<void>;
}) {
  const handle = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const persistedWidth = useRef(width);
  const request = useRef(0);
  const [preview, setPreview] = useState<{
    width: number;
    saving: boolean;
  } | null>(null);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const drag = useRef<{
    shell: HTMLElement;
    width: number;
    offset: number;
  } | null>(null);
  if (preview && !preview.saving && preview.width === width) setPreview(null);
  useLayoutEffect(() => {
    mounted.current = true;
    const shell = handle.current?.closest<HTMLElement>(".app-shell");
    return () => {
      mounted.current = false;
      shell?.style.setProperty(
        "--sidebar-width",
        `${persistedWidth.current}px`,
      );
      shell?.removeAttribute("data-sidebar-resizing");
    };
  }, []);
  useLayoutEffect(() => {
    persistedWidth.current = width;
    // Keep the preview until preference persistence finishes.
    handle.current
      ?.closest<HTMLElement>(".app-shell")
      ?.style.setProperty(
        "--sidebar-width",
        `${drag.current?.width ?? preview?.width ?? width}px`,
      );
  });
  function resize(next: number) {
    const id = ++request.current;
    setPreview({ width: next, saving: true });
    void onResize(next).then(
      () => {
        if (mounted.current && request.current === id)
          setPreview({ width: next, saving: false });
      },
      () => {
        if (mounted.current && request.current === id) setPreview(null);
      },
    );
  }
  function finish(commit: boolean) {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    current.shell.removeAttribute("data-sidebar-resizing");
    setDragWidth(null);
    if (commit) resize(Math.round(current.width));
    else
      current.shell.style.setProperty(
        "--sidebar-width",
        `${preview?.width ?? width}px`,
      );
  }
  const clamp = (value: number) =>
    Math.round(
      Math.max(minimum, Math.min(maximum, window.innerWidth * 0.45, value)),
    );
  return (
    <div
      ref={handle}
      className="sidebar-resizer"
      title="调整主导航宽度"
      role="separator"
      aria-label="主导航宽度"
      aria-orientation="vertical"
      aria-valuemin={minimum}
      aria-valuemax={maximum}
      aria-valuenow={dragWidth ?? preview?.width ?? width}
      tabIndex={0}
      onDoubleClick={() => resize(214)}
      onKeyDown={(event) => {
        const visibleWidth =
          event.currentTarget
            .closest(".app-shell")
            ?.querySelector(".sidebar")
            ?.getBoundingClientRect().width ?? width;
        const value =
          event.key === "ArrowLeft"
            ? visibleWidth - 16
            : event.key === "ArrowRight"
              ? visibleWidth + 16
              : event.key === "Home"
                ? minimum
                : event.key === "End"
                  ? maximum
                  : null;
        if (event.key === "Escape") finish(false);
        if (value === null) return;
        event.preventDefault();
        resize(clamp(value));
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const shell = event.currentTarget.closest<HTMLElement>(".app-shell");
        const sidebar = shell?.querySelector<HTMLElement>(".sidebar");
        if (!shell || !sidebar) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const bounds = sidebar.getBoundingClientRect();
        drag.current = {
          shell,
          width: bounds.width,
          offset: event.clientX - bounds.right,
        };
        shell.setAttribute("data-sidebar-resizing", "true");
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (!current) return;
        current.width = clamp(
          event.clientX -
            current.shell.getBoundingClientRect().left -
            current.offset,
        );
        current.shell.style.setProperty(
          "--sidebar-width",
          `${current.width}px`,
        );
        setDragWidth(current.width);
      }}
      onPointerUp={() => finish(true)}
      onPointerCancel={() => finish(false)}
      onLostPointerCapture={() => finish(false)}
    />
  );
}
