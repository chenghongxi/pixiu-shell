import { useRef, useState, type ComponentProps, type PointerEvent } from "react";
import { Check, Download, Minus, Pencil, Plus, Undo2, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { imageType } from "@/lib/ai-attachments";
import { downloadBlob } from "@/lib/utils";
import "./AiImagePreview.css";

const center = { x: 0, y: 0 };

function PreviewButton({ title, ...props }: ComponentProps<"button"> & { title: string }) {
  return <button type="button" title={title} aria-label={title} {...props} />;
}

export function AiImagePreview({
  file,
  src,
  onApply,
  onClose,
}: {
  file: File;
  src: string;
  onApply: (file: File) => Promise<void>;
  onClose: () => void;
}) {
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef(center);
  const pointer = useRef<number | null>(null);
  const [offset, setOffset] = useState(center);
  const [zoom, setZoom] = useState(100);
  const [editing, setEditing] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const canvas = useRef<HTMLCanvasElement>(null);
  const strokes = useRef<Path2D[]>([]);
  const [hasMarks, setHasMarks] = useState(false);

  function resize(percent: number) {
    pointer.current = null;
    setZoom(Math.min(500, Math.max(25, percent)));
    setOffset(center);
  }

  function finishEditing() {
    pointer.current = null;
    setEditing(null);
    strokes.current = [];
    setHasMarks(false);
    setError("");
  }

  function endGesture(event: PointerEvent) {
    if (pointer.current === event.pointerId) pointer.current = null;
  }

  function draw(event: PointerEvent<HTMLCanvasElement>, start: boolean) {
    const layer = event.currentTarget;
    if (!event.isPrimary || saving) return;
    if (start) {
      if (event.button !== 0) return;
      pointer.current = event.pointerId;
      layer.setPointerCapture(event.pointerId);
    } else if (pointer.current !== event.pointerId) return;
    const ctx = layer.getContext("2d");
    if (!ctx) return;
    const bounds = layer.getBoundingClientRect();
    const ratio = layer.width / bounds.width;
    const x = (event.clientX - bounds.left) * ratio;
    const y = (event.clientY - bounds.top) * (layer.height / bounds.height);
    if (start) {
      const path = new Path2D();
      path.moveTo(x, y);
      strokes.current.push(path);
      ctx.lineCap = ctx.lineJoin = "round";
      ctx.strokeStyle = "#ff3838";
      ctx.lineWidth = Math.max(1, 3 * ratio);
      setHasMarks(true);
    }
    const path = strokes.current.at(-1);
    if (!path) return;
    path.lineTo(x, y);
    ctx.stroke(path);
  }

  function undo() {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    strokes.current.pop();
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    for (const path of strokes.current) ctx.stroke(path);
    setHasMarks(strokes.current.length > 0);
    setError("");
  }

  async function apply() {
    const original = image.current;
    const layer = canvas.current;
    if (!original || !layer || saving) return;
    setSaving(true);
    try {
      // Composite only on confirmation, keeping the original attachment intact on failure.
      const output = document.createElement("canvas");
      output.width = layer.width;
      output.height = layer.height;
      const ctx = output.getContext("2d");
      if (!ctx) throw new Error("无法编辑此图片");
      ctx.drawImage(original, 0, 0);
      ctx.drawImage(layer, 0, 0);
      const type = imageType(file);
      const blob = await new Promise<Blob | null>((resolve) =>
        output.toBlob(resolve, type, 0.95),
      );
      if (!blob || blob.type !== type) throw new Error("无法保存此格式的图片");
      await onApply(new File([blob], file.name, { type }));
      finishEditing();
    } catch (e) {
      setError(e instanceof Error ? e.message : "图片编辑失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="ai-image-backdrop" />
        <Dialog.Content
          aria-describedby={undefined}
          className="ai-image-viewer"
          onPointerUp={endGesture}
          onPointerCancel={endGesture}
          onLostPointerCapture={endGesture}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.target as HTMLElement).focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (editing) {
              event.preventDefault();
              if (!saving) finishEditing();
            }
          }}
          onClick={(event) => {
            if (!editing && event.target === event.currentTarget) onClose();
          }}
          onWheel={(event) => {
            if (!editing && event.deltaY)
              resize(zoom - Math.sign(event.deltaY) * 25);
          }}
        >
          <Dialog.Title className="sr-only">图片预览：{file.name}</Dialog.Title>
          <div
            className="relative shrink-0 overflow-hidden rounded-lg"
            style={{
              transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom / 100})`,
            }}
          >
            <img
              ref={image}
              src={src}
              alt={file.name}
              draggable={false}
              style={{ cursor: zoom > 100 ? "grab" : "zoom-in" }}
              onDoubleClick={() => resize(zoom > 100 ? 100 : 200)}
              onPointerDown={(event) => {
                if (zoom <= 100 || event.button !== 0 || !event.isPrimary)
                  return;
                pointer.current = event.pointerId;
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = {
                  x: event.clientX - offset.x,
                  y: event.clientY - offset.y,
                };
              }}
              onPointerMove={(event) => {
                if (pointer.current !== event.pointerId) return;
                const { width, height } =
                  event.currentTarget.getBoundingClientRect();
                const clamp = (n: number, size: number) =>
                  Math.max(-size / 2, Math.min(size / 2, n));
                setOffset({
                  x: clamp(event.clientX - drag.current.x, width),
                  y: clamp(event.clientY - drag.current.y, height),
                });
              }}
            />
            {editing && (
              <canvas
                ref={canvas}
                width={editing.width}
                height={editing.height}
                onPointerDown={(event) => draw(event, true)}
                onPointerMove={(event) => draw(event, false)}
              />
            )}
          </div>
          <div className="ai-image-actions">
            {editing ? (
              <>
                <PreviewButton
                  title="撤销标注"
                  disabled={!hasMarks || saving}
                  onClick={undo}
                >
                  <Undo2 />
                </PreviewButton>
                <PreviewButton
                  title="应用标注"
                  disabled={!hasMarks || saving}
                  onClick={apply}
                >
                  <Check />
                </PreviewButton>
                <PreviewButton title="取消编辑" disabled={saving} onClick={finishEditing}>
                  <X />
                </PreviewButton>
              </>
            ) : (
              <>
                <PreviewButton
                  title="编辑图片"
                  onClick={() => {
                    const img = image.current;
                    if (!img?.naturalWidth) return;
                    resize(100);
                    setEditing({
                      width: img.naturalWidth,
                      height: img.naturalHeight,
                    });
                  }}
                >
                  <Pencil />
                </PreviewButton>
                <PreviewButton title="下载图片" onClick={() => downloadBlob(file.name, file)}>
                  <Download />
                </PreviewButton>
                <PreviewButton title="关闭预览" onClick={onClose}>
                  <X />
                </PreviewButton>
              </>
            )}
          </div>
          {error && (
            <div role="alert" className="absolute bottom-8 text-sm text-white">
              {error}
            </div>
          )}
          {!editing && (
            <div className="ai-image-zoom">
              <PreviewButton
                title="缩小"
                disabled={zoom <= 25}
                onClick={() => resize(zoom - 25)}
              >
                <Minus />
              </PreviewButton>
              <PreviewButton
                className="ai-image-reset"
                title="重置缩放"
                onClick={() => resize(100)}
              >
                {zoom}%
              </PreviewButton>
              <PreviewButton
                title="放大"
                disabled={zoom >= 500}
                onClick={() => resize(zoom + 25)}
              >
                <Plus />
              </PreviewButton>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
