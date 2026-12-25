// eslint-disable-next-line no-restricted-imports -- useEffect: document-level pointer listeners + body style pinning during drag (DOM sync)
import { useEffect, useRef, useState } from "react";
import { usePreviewStore } from "../../stores/preview-store.js";
import { useSessionStore } from "../../stores/session-store.js";
import { CUSTOM_SIZE_MIN, CUSTOM_SIZE_MAX } from "../device-presets.js";

export type ViewportDragAxis = "x" | "y" | "xy";

/**
 * One axis of a drag (docs/278-preview-viewport-freeform-memory req 2). The surface is
 * centre-anchored, so an edge delta counts twice, divided by the start scale. A drag cannot grow
 * the surface past the panel; `CUSTOM_SIZE_MAX` also keeps the size valid for persistence.
 */
export function computeViewportResize(
  start: number,
  totalDelta: number,
  scale: number,
  available: number,
): number {
  const next = Math.round(start + (2 * totalDelta) / scale);
  const upper = Math.min(CUSTOM_SIZE_MAX, Math.max(available, start, CUSTOM_SIZE_MIN));
  return Math.min(Math.max(next, CUSTOM_SIZE_MIN), upper);
}

export const KEYBOARD_RESIZE_STEP = 10;

/**
 * The size after an arrow key, or `null` for a key the slider ignores, so that it still
 * scrolls the panel. A fixed step: no centre doubling and no panel clamp.
 */
export function computeKeyboardResize(
  axis: Exclude<ViewportDragAxis, "xy">,
  current: { width: number; height: number },
  key: string,
): { width: number; height: number } | null {
  const clamp = (v: number) => Math.min(Math.max(v, CUSTOM_SIZE_MIN), CUSTOM_SIZE_MAX);
  if (axis === "x" && (key === "ArrowRight" || key === "ArrowLeft")) {
    const delta = key === "ArrowRight" ? KEYBOARD_RESIZE_STEP : -KEYBOARD_RESIZE_STEP;
    return { width: clamp(current.width + delta), height: current.height };
  }
  if (axis === "y" && (key === "ArrowDown" || key === "ArrowUp")) {
    const delta = key === "ArrowDown" ? KEYBOARD_RESIZE_STEP : -KEYBOARD_RESIZE_STEP;
    return { width: current.width, height: clamp(current.height + delta) };
  }
  return null;
}

const AXIS_CURSOR: Record<ViewportDragAxis, string> = {
  x: "ew-resize",
  y: "ns-resize",
  xy: "nwse-resize",
};

interface DragGesture {
  axis: ViewportDragAxis;
  startX: number;
  startY: number;
  startWidth: number;
  startHeight: number;
  scale: number;
  availableWidth: number;
  availableHeight: number;

  sessionId: string | undefined;
}

export interface ViewportResizeHandlesProps {

  deviceWidth: number;
  deviceHeight: number;

  deviceScale: number;

  availableWidth: number;
  availableHeight: number;
}

/**
 * Resize handles on the preview surface (docs/278-preview-viewport-freeform-memory). The edges are
 * sliders (req 9), and `aria-orientation` is the arrow-key axis, not the drawn bar. The corner is
 * pointer-only, because both axes are keyboard-reachable through the sliders.
 */
export function ViewportResizeHandles({
  deviceWidth,
  deviceHeight,
  deviceScale,
  availableWidth,
  availableHeight,
}: ViewportResizeHandlesProps) {
  const dragRef = useRef<DragGesture | null>(null);
  const [dragAxis, setDragAxis] = useState<ViewportDragAxis | null>(null);

  const beginDrag = (axis: ViewportDragAxis) => (e: React.PointerEvent) => {

    if (e.button !== 0) return;
    if (deviceScale <= 0) return;
    e.preventDefault();
    dragRef.current = {
      axis,
      startX: e.clientX,
      startY: e.clientY,
      startWidth: deviceWidth,
      startHeight: deviceHeight,
      scale: deviceScale,
      availableWidth,
      availableHeight,
      sessionId: useSessionStore.getState().sessionId,
    };
    setDragAxis(axis);
  };

  // eslint-disable-next-line no-restricted-syntax -- document listeners + body style for the live drag gesture (DOM sync)
  useEffect(() => {
    if (!dragAxis) return;
    const onUp = () => {
      dragRef.current = null;
      setDragAxis(null);
    };
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;

      if (drag.sessionId !== useSessionStore.getState().sessionId) {
        onUp();
        return;
      }
      const width =
        drag.axis === "y"
          ? drag.startWidth
          : computeViewportResize(drag.startWidth, e.clientX - drag.startX, drag.scale, drag.availableWidth);
      const height =
        drag.axis === "x"
          ? drag.startHeight
          : computeViewportResize(drag.startHeight, e.clientY - drag.startY, drag.scale, drag.availableHeight);
      usePreviewStore.getState().setFreeformSize(width, height);
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onUp);
    document.body.style.userSelect = "none";
    document.body.style.cursor = AXIS_CURSOR[dragAxis];
    return () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [dragAxis]);

  const onArrowKey = (axis: Exclude<ViewportDragAxis, "xy">) => (e: React.KeyboardEvent) => {
    const next = computeKeyboardResize(axis, { width: deviceWidth, height: deviceHeight }, e.key);
    if (!next) return;

    e.preventDefault();
    usePreviewStore.getState().setFreeformSize(next.width, next.height);
  };

  const renderedWidth = deviceWidth * deviceScale;
  const renderedHeight = deviceHeight * deviceScale;
  // Full literal class strings (Tailwind's scanner cannot see interpolations).

  const grip = (active: boolean) =>
    `rounded-full transition-[background-color] duration-(--duration-fast) ${
      active
        ? "bg-(--color-accent)"
        : "bg-(--color-border-secondary) group-hover:bg-(--color-accent) group-focus-visible:bg-(--color-accent)"
    }`;

  return (
    <>
      {/* Positioned identically to the device-framed iframe so the handles sit
          on the rendered edges at any scale. pointer-events pass through the
          wrapper; only the handles themselves are interactive. */}
      <div
        data-testid="viewport-resize-handles"
        className="absolute pointer-events-none"
        style={{
          width: `${renderedWidth}px`,
          height: `${renderedHeight}px`,
          left: "50%",
          top: "50%",
          transform: "translate(-50%, -50%)",
        }}
      >
        <div
          data-testid="viewport-handle-x"
          role="slider"
          aria-label="Resize the preview width"
          aria-orientation="horizontal"
          aria-valuemin={CUSTOM_SIZE_MIN}
          aria-valuemax={CUSTOM_SIZE_MAX}
          aria-valuenow={deviceWidth}
          aria-valuetext={`${deviceWidth} pixels wide`}
          tabIndex={0}
          onPointerDown={beginDrag("x")}
          onKeyDown={onArrowKey("x")}
          className="group pointer-events-auto touch-none absolute top-1/2 -right-3.5 flex h-16 w-3.5 -translate-y-1/2 cursor-ew-resize items-center justify-center focus:outline-none"
        >
          <div className={`h-10 w-1 ${grip(dragAxis === "x")}`} />
        </div>
        <div
          data-testid="viewport-handle-y"
          role="slider"
          aria-label="Resize the preview height"
          aria-orientation="vertical"
          aria-valuemin={CUSTOM_SIZE_MIN}
          aria-valuemax={CUSTOM_SIZE_MAX}
          aria-valuenow={deviceHeight}
          aria-valuetext={`${deviceHeight} pixels tall`}
          tabIndex={0}
          onPointerDown={beginDrag("y")}
          onKeyDown={onArrowKey("y")}
          className="group pointer-events-auto touch-none absolute left-1/2 -bottom-3.5 flex h-3.5 w-16 -translate-x-1/2 cursor-ns-resize items-center justify-center focus:outline-none"
        >
          <div className={`h-1 w-10 ${grip(dragAxis === "y")}`} />
        </div>
        <div
          aria-hidden="true"
          data-testid="viewport-handle-xy"
          onPointerDown={beginDrag("xy")}
          className="group pointer-events-auto touch-none absolute -right-3.5 -bottom-3.5 flex h-5 w-5 cursor-nwse-resize items-center justify-center"
        >
          <div className={`h-2 w-2 ${grip(dragAxis === "xy")}`} />
        </div>
      </div>
      {dragAxis && (
        <>
          {/* Shield: keeps the gesture's pointer events in this document — an
              iframe under the pointer would swallow them and freeze the drag. */}
          <div
            aria-hidden="true"
            data-testid="viewport-drag-shield"
            className="absolute inset-0"
            style={{ cursor: AXIS_CURSOR[dragAxis] }}
          />
          <div
            aria-hidden="true"
            data-testid="viewport-drag-badge"
            className="absolute top-2 left-1/2 -translate-x-1/2 rounded-md border border-(--color-border-primary) bg-(--color-bg-elevated) px-2 py-0.5 text-xs tabular-nums text-(--color-text-primary) shadow-sm pointer-events-none"
          >
            {deviceWidth} × {deviceHeight}
          </div>
        </>
      )}
    </>
  );
}
