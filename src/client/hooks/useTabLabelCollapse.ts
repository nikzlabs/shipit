import { useCallback, useLayoutEffect, useRef, type RefCallback } from "react";

/**
 * Sets `data-collapsed` on the tab bar when the labels do not fit. The labels are laid out
 * before measuring, so the result does not depend on the current state.
 * A callback ref, because on mobile the bar mounts later than this hook. Change `signature`
 * with the visible tabs: a ResizeObserver does not fire when only the content changes.
 */
export function useTabLabelCollapse(signature: string): RefCallback<HTMLElement> {
  const elRef = useRef<HTMLElement | null>(null);

  const measure = useCallback(() => {
    const el = elRef.current;
    if (!el) return;
    el.dataset.collapsed = "false";
    el.dataset.collapsed = el.scrollWidth > el.clientWidth + 1 ? "true" : "false";
  }, []);

  const setRef = useCallback<RefCallback<HTMLElement>>(
    (node) => {
      elRef.current = node;
      if (!node) return;
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      measure();
      return () => observer.disconnect();
    },
    [measure],
  );

  useLayoutEffect(measure, [signature, measure]);

  return setRef;
}
