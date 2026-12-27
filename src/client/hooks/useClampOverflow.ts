import { useLayoutEffect, useRef, useState, type RefObject } from "react";

/**
 * Whether a line clamp hides a part of `text`, for text the user approves. Measured, because
 * short lines or a narrow column clip a text that is well under any character limit.
 */
export function useClampOverflow(
  text: string,
  expanded: boolean,
): { ref: RefObject<HTMLDivElement | null>; clipped: boolean } {
  const ref = useRef<HTMLDivElement | null>(null);
  const [clipped, setClipped] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    const measure = () => setClipped(el.scrollHeight > el.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, expanded]);

  return { ref, clipped };
}
