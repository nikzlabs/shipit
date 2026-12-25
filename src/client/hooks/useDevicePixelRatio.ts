import { useSyncExternalStore } from "react";

/**
 * No `devicePixelRatio` change event exists. The only signal is a media query pinned to the
 * current ratio, which stops matching once the ratio moves, so each change must arm a fresh
 * query.
 */
function subscribe(onStoreChange: () => void): () => void {
  let query: MediaQueryList | null = null;
  let disposed = false;

  const handler = (): void => {
    arm();
    onStoreChange();
  };

  function arm(): void {
    if (disposed) return;
    query?.removeEventListener("change", handler);
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    query.addEventListener("change", handler);
  }

  arm();
  return () => {
    disposed = true;
    query?.removeEventListener("change", handler);
  };
}

const FALLBACK_DPR = 1;

export function useDevicePixelRatio(): number {
  return useSyncExternalStore(
    subscribe,
    () => window.devicePixelRatio || FALLBACK_DPR,
    () => FALLBACK_DPR,
  );
}
