import { useSessionStore } from "../stores/session-store.js";
import { startsTurn } from "./subagent-runs.js";

export const CREATE_PR_PROMPT = "Please create a pull request for the changes in this session.";

/**
 * Whether a Create PR request is queued or part of the running turn.
 * Read from the messages: the activity label changes at the agent's first tool call.
 */
export function useCreatePrRequested(sessionId: string): boolean {
  return useSessionStore((s) => {
    if (s.queuedMessages.some((q) => q.text === CREATE_PR_PROMPT)) return true;
    // A background task keeps `isLoading` on after the turn ended.
    const turnRunning = s.isLoading && (s.activeRunnerSessions.has(sessionId) || !s.backgroundTaskSessions.has(sessionId));
    if (!turnRunning) return false;
    for (let i = s.messages.length - 1; i >= 0; i--) {
      const m = s.messages[i];
      if (m.role !== "user") continue;
      if (m.text === CREATE_PR_PROMPT) return true;
      if (startsTurn(m)) return false;
    }
    return false;
  });
}
