import { useSessionStore } from "../stores/session-store.js";
import { SessionApiValue } from "./SessionApiValue.js";

/** docs/363-child-session-limit */
export function SessionChildLimit({ sessionId }: { sessionId: string }) {
  const limit = useSessionStore((s) => s.sessionDetails[sessionId]?.childLimit);
  if (limit === undefined) return null;
  return (
    <SessionApiValue
      testId="session-child-limit"
      title={limit === "unlimited"
        ? "No limit on unfinished child sessions"
        : `At most ${limit} unfinished child ${limit === 1 ? "session" : "sessions"}`}
      detail="Counts the sessions directly under this one. Remove brings back ShipIt’s default limit."
      url={`/api/sessions/${encodeURIComponent(sessionId)}/child-limit`}
      removal={{ limit: null }}
      failure="Failed to remove the limit of child sessions"
    />
  );
}
