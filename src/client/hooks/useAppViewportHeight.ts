// eslint-disable-next-line no-restricted-imports -- useEffect: one-shot measurement of a browser API on mount + timer teardown (external system sync)
import { useEffect, useRef } from "react";
import { useEventListeners } from "./useEventListener.js";

const SETTLE_MS = 300;

/**
 * Keeps `--app-height` (the app shell's height, see index.css) pinned to the
 * *measured* viewport instead of trusting the CSS `dvh` unit alone.
 *
 * The shell is this tall with `overflow: hidden` on the document, so a height that over-reports
 * leaves the mobile tab bar unreachable, with no scroll to recover it. An installed PWA can
 * resume with a stale `dvh`.
 *
 * A pixel snapshot, unlike `dvh`, never corrects itself, and `innerHeight` can be stale at the
 * event too (webkit.org/b/281063), so it is taken again after `SETTLE_MS`.
 *
 * Measure `window.innerHeight`, not `visualViewport.height`: the latter would collapse the
 * shell around the iOS keyboard.
 *
 * The scroll reset covers a viewport parked below the top. WebKit does that by scrolling the
 * root and by panning the visual viewport while `scrollY` stays 0 (webkit.org/b/311821), so
 * both are checked. It is skipped while the page is pinch-zoomed or an editable has focus,
 * because then the offset is wanted.
 */
export function useAppViewportHeight(): void {

  const frameRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resync = () => {
    syncAppViewportHeight();
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    frameRef.current = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => {
        frameRef.current = null;
        syncAppViewportHeight();
      })
      : null;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      syncAppViewportHeight();
    }, SETTLE_MS);
  };

  // eslint-disable-next-line no-restricted-syntax -- measure on mount (the listeners below only cover *changes*) + cancel pending settle-checks on unmount
  useEffect(() => {
    syncAppViewportHeight();
    return () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  useEventListeners([
    { target: window, type: "resize", handler: resync },
    { target: window, type: "orientationchange", handler: resync },

    { target: window, type: "pageshow", handler: resync },
    { target: window, type: "focus", handler: resync },
    { target: document, type: "visibilitychange", handler: resync },

    { target: typeof window === "undefined" ? null : window.visualViewport, type: "resize", handler: resync },
  ]);
}

function syncAppViewportHeight(): void {
  if (typeof window === "undefined") return;
  const height = window.innerHeight;

  if (Number.isFinite(height) && height > 0) {
    document.documentElement.style.setProperty("--app-height", `${height}px`);
  }
  if (isViewportParked() && !isFocusHoldingScroll()) window.scrollTo(0, 0);
}

function isViewportParked(): boolean {
  const vv = window.visualViewport;

  if (vv && vv.scale > 1) return false;
  if (window.scrollY !== 0) return true;
  return !!vv && vv.offsetTop > 0;
}

/**
 * Is something on screen entitled to hold the viewport off the top? An editable
 * element in this document, or — because a cross-origin preview's own focused
 * input surfaces here only as the iframe element — a focused iframe.
 */
function isFocusHoldingScroll(): boolean {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLIFrameElement) return true;
  return el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA";
}
