import { useCallback } from "react";
import type { ArmedItemKind } from "../../server/shared/types.js";
import { useSessionStore } from "../stores/session-store.js";
import { useApi } from "./useApi.js";

/**
 * docs/354-session-timers req 7 — the one call that disarms anything the agent armed. Resolves
 * to false when that item was not armed any more; either way it leaves the list at once.
 */
export function useDisarm(): (sessionId: string, kind: ArmedItemKind, id: string) => Promise<boolean> {
  const { post } = useApi();
  return useCallback(async (sessionId, kind, id) => {
    const { disarmed } = await post<{ disarmed: boolean }>(
      `/api/sessions/${sessionId}/armed/${kind}/${encodeURIComponent(id)}/disarm`,
    );
    useSessionStore.setState((s) => (s.sessionId === sessionId
      ? { armedItems: s.armedItems.filter((item) => item.kind !== kind || item.id !== id) }
      : s));
    return disarmed;
  }, [post]);
}
