// What the rest of the orchestrator tells the preview relay (docs/352-preview-webrtc). It joins
// networks that other code removes: that code holds the network, and the relay stays off it.

const HOLD_TIMEOUT_MS = 20_000;

type LeaveNetwork = (sessionId: string) => Promise<void>;

const holds = new Map<string, number>();
let leaveNetwork: LeaveNetwork | undefined;
let changed: (() => void) | undefined;

export function registerPreviewRelay(leave: LeaveNetwork, onChange: () => void): () => void {
  leaveNetwork = leave;
  changed = onChange;
  return () => {
    if (leaveNetwork !== leave) return;
    leaveNetwork = undefined;
    changed = undefined;
  };
}

/** For a change that no Docker event shows: a mark that came or went on a service that keeps running. */
export function notePreviewRelayChange(): void {
  changed?.();
}

export function isRelayNetworkHeld(sessionId: string): boolean {
  return holds.has(sessionId);
}

/** Runs `work` while the relay is off the session's network. A relay that does not leave in time does not stop it. */
export async function withoutPreviewRelay<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
  if (!leaveNetwork) return work();
  holds.set(sessionId, (holds.get(sessionId) ?? 0) + 1);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      leaveNetwork(sessionId).catch((err: unknown) => {
        console.warn(`[preview-relay] could not leave the network of ${sessionId}:`, err instanceof Error ? err.message : String(err));
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, HOLD_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    return await work();
  } finally {
    if (timer) clearTimeout(timer);
    const left = (holds.get(sessionId) ?? 1) - 1;
    if (left > 0) holds.set(sessionId, left);
    else holds.delete(sessionId);
    changed?.();
  }
}
