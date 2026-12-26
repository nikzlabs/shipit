import type { SessionManager } from "./sessions.js";

/** An archived session gets no runner: nothing would stop it again. */
export function isArchived(
  sessionManager: Pick<SessionManager, "get" | "isArchiving">,
  sessionId: string,
): boolean {
  const session = sessionManager.get(sessionId);
  return session?.archived === true || session?.userArchived === true || sessionManager.isArchiving(sessionId);
}
