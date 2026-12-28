// eslint-disable-next-line no-restricted-imports -- useEffect: document.body style manipulation during drag (DOM sync)
import { useState, useCallback, useRef, useEffect } from "react";
import { writeRaw } from "../utils/local-storage.js";

export interface UseResizablePanelOptions {

  initialFraction?: number;

  minFraction?: number;

  storageKey?: string;
}

export interface UseResizablePanelReturn {

  fraction: number;

  isDragging: boolean;

  onMouseDown: (e: React.MouseEvent) => void;

  onTouchStart: (e: React.TouchEvent) => void;

  containerRef: React.RefObject<HTMLDivElement | null>;
}

function loadFraction(key: string, fallback: number): number {
  try {
    const stored = localStorage.getItem(key);
    if (stored !== null) {
      const val = parseFloat(stored);
      if (!Number.isNaN(val) && val >= 0.1 && val <= 0.9) return val;
    }
  } catch {
    // localStorage unavailable — ignore
  }
  return fallback;
}

export function useResizablePanel(
  options: UseResizablePanelOptions = {}
): UseResizablePanelReturn {
  const {
    initialFraction = 0.5,
    minFraction = 0.25,
    storageKey,
  } = options;

  const [fraction, setFraction] = useState(() =>
    storageKey ? loadFraction(storageKey, initialFraction) : initialFraction
  );
  const [isDragging, setIsDragging] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const persistRef = useRef(fraction);
  persistRef.current = fraction;

  const moveTo = useCallback((clientX: number) => {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    setFraction(Math.max(minFraction, Math.min(1 - minFraction, (clientX - rect.left) / rect.width)));
  }, [minFraction]);

  const endDrag = useCallback(() => {
    setIsDragging(false);
    if (storageKey) writeRaw(storageKey, persistRef.current.toString());
  }, [storageKey]);

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsDragging(true);

    const onMouseMove = (moveEvent: MouseEvent) => moveTo(moveEvent.clientX);
    const onMouseUp = () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      endDrag();
    };

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  }, [moveTo, endDrag]);

  const onTouchStart = useCallback((e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    setIsDragging(true);

    const onTouchMove = (moveEvent: TouchEvent) => {
      if (moveEvent.touches.length === 1) moveTo(moveEvent.touches[0].clientX);
    };
    const onTouchEnd = () => {
      document.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("touchend", onTouchEnd);
      document.removeEventListener("touchcancel", onTouchEnd);
      endDrag();
    };

    document.addEventListener("touchmove", onTouchMove, { passive: true });
    document.addEventListener("touchend", onTouchEnd);
    document.addEventListener("touchcancel", onTouchEnd);
  }, [moveTo, endDrag]);

  // Cleanup also runs on a mid-drag unmount, so <body> never keeps `userSelect: none`.
  // eslint-disable-next-line no-restricted-syntax -- DOM sync during drag
  useEffect(() => {
    if (!isDragging) return;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    return () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [isDragging]);

  return { fraction, isDragging, onMouseDown, onTouchStart, containerRef };
}
