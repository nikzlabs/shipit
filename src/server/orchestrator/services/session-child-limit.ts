import type { ChildSessionLimit } from "../../shared/types.js";
import type { SessionManager } from "../sessions.js";
import { DEFAULT_MAX_ACTIVE_SPAWNED_SESSIONS } from "./child-sessions.js";
import { ServiceError } from "./types.js";

/** docs/363-child-session-limit — `limit` null removes the session's own value. */
export function setSessionChildLimit(
  { sessionManager }: { sessionManager: SessionManager },
  sessionId: string,
  limit: unknown,
): { limit: ChildSessionLimit | null; inEffect: ChildSessionLimit } {
  if (limit !== null && limit !== "unlimited" && !(Number.isSafeInteger(limit) && (limit as number) > 0)) {
    throw new ServiceError(400, 'limit must be a whole number from 1, "unlimited" or null');
  }
  const session = sessionManager.get(sessionId);
  // A pool session would carry the value into the session that someone opens next.
  if (!session || session.warm) throw new ServiceError(404, "Session not found");
  const value = limit as ChildSessionLimit | null;
  sessionManager.setChildLimit(sessionId, value);
  return { limit: value, inEffect: value ?? DEFAULT_MAX_ACTIVE_SPAWNED_SESSIONS };
}
