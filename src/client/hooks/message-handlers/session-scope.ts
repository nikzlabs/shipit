import { useSessionStore } from "../../stores/session-store.js";

/**
 * True when a message does not describe the session on screen (#2325): a closing socket can
 * still deliver, and its ports are routing keys here. True also for a named message while no
 * session is active, because a claim resets the stores before it sets the new id. Dropping is
 * safe: attach re-sends the list.
 */
export function isForeignSession(sessionId: string | undefined): boolean {
  return sessionId !== useSessionStore.getState().sessionId;
}
