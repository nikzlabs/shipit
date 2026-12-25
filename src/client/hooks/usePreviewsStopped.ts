/**
 * Carries "session X's previews stopped" from the global SSE stream to the component that owns
 * the iframe pool (planning#496). A listener set, not the store: it is an event acted on once,
 * not state anyone renders.
 */

// eslint-disable-next-line no-restricted-imports -- useEffect: subscribing to a module-level listener set fed by the global SSE stream, an external system outside React's tree
import { useEffect, useRef } from "react";

type Listener = (sessionId: string) => void;

const listeners = new Set<Listener>();

export function notifyPreviewsStopped(sessionId: string): void {
  for (const listener of listeners) listener(sessionId);
}

/** Not `useEventListener`: the source is a module set, not an `EventTarget`. */
export function usePreviewsStopped(handler: Listener): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  // eslint-disable-next-line no-restricted-syntax -- external system sync: subscribing to a module-level listener set, which is not React state
  useEffect(() => {
    const listener: Listener = (sessionId) => handlerRef.current(sessionId);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
}

/**
 * Release the iframe-pool slots of any session whose previews have stopped.
 *
 * Never drops the active session's slots; `PreviewFrame` handles those while it waits for the
 * service (planning#478).
 */
export function useReleaseStoppedPreviews(
  activeSessionId: string | undefined,
  dropSessionSlots: (sessionId: string) => string[],
): void {
  usePreviewsStopped((stoppedSessionId) => {
    if (stoppedSessionId === activeSessionId) return;
    dropSessionSlots(stoppedSessionId);
  });
}

/** Test-only: drop every subscriber so one case cannot leak into the next. */
export function _resetPreviewsStoppedListeners(): void {
  listeners.clear();
}
