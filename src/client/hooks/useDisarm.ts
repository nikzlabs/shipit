import { useCallback } from "react";
import type { ArmedItemKind } from "../../server/shared/types.js";
import { useSessionStore } from "../stores/session-store.js";
import { useApi } from "./useApi.js";

/**
 * docs/354-session-timers req 7 — the one call that disarms anything the agent armed. Resolves
 * to false when that item was not armed any more.
 */
export function useDisarm(): (sessionId: string, kind: ArmedItemKind, id: string) => Promise<boolean> {
  const { post } = useApi();
  return useCallback(async (sessionId, kind, id) => {
    const { disarmed } = await post<{ disarmed: boolean }>(
      `/api/sessions/${sessionId}/armed/${kind}/${encodeURIComponent(id)}/disarm`,
    );
    // Otherwise the list on the socket decides: a merge that had started can wait again by now.
    if (disarmed && useSessionStore.getState().sessionId === sessionId) noteDisarmed(kind, id);
    return disarmed;
  }, [post]);
}

/** The socket says the same, but not while the session is restored: it is not attached yet. */
function noteDisarmed(kind: ArmedItemKind, id: string): void {
  useSessionStore.setState((s) => ({
    armedItems: s.armedItems.filter((item) => item.kind !== kind || item.id !== id),
    armedItemsRevision: s.armedItemsRevision + 1,
  }));
  useSessionStore.getState().setMessages((prev) => prev.map((m) => {
    if (kind === "timer" && m.timerCard?.timerId === id && !m.timerCard.ended) {
      return { ...m, timerCard: { ...m.timerCard, ended: "disarmed" as const, endedAt: new Date().toISOString() } };
    }
    if (kind === "self-merge" && m.selfMergeWatch?.watchId === id && !m.selfMergeWatch.ended) {
      return { ...m, selfMergeWatch: { ...m.selfMergeWatch, ended: "cancelled" as const } };
    }
    return m;
  }));
}
