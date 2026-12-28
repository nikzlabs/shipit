import { useMemo } from "react";
import { useAttentionReasonOf } from "./useAttentionInfo.js";
import type { SessionInfo } from "../../server/shared/types.js";

/**
 * docs/260 — every session that needs the user's attention right now, as a set
 * of ids.
 *
 * `useAttentionInfo` answers the same question for ONE session and is what each
 * row calls; this is the whole-list pass the sidebar's "Needs you" view and its
 * count need. Both funnel through the same `computeAttentionReason`, so the
 * view, the row marker, the tooltip and notifications can never disagree
 * (req 9) — there is deliberately no second predicate here.
 *
 * Archived sessions are excluded, matching `SessionItem`, which suppresses the
 * marker on an archived row: a row with no marker must never be in a view whose
 * membership IS the marker.
 */
export function useAttentionSessions(sessions: SessionInfo[]): Set<string> {
  const attentionReasonOf = useAttentionReasonOf();

  return useMemo(() => {
    const ids = new Set<string>();
    for (const session of sessions) {
      if (session.archived || session.userArchived || session.warm) continue;
      const reason = attentionReasonOf(session);
      if (reason !== null) ids.add(session.id);
    }
    return ids;
  }, [sessions, attentionReasonOf]);
}
