import type { WsBackgroundTasks } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { Handler } from "./types.js";

export function backgroundTaskLabel(descriptions: string[]): string {
  const only = descriptions.length === 1 ? descriptions[0]?.trim() : undefined;
  if (only) {
    const short = only.length > 60 ? `${only.slice(0, 57)}…` : only;
    return `Waiting for: ${short}`;
  }
  if (descriptions.length > 1) {
    return `Waiting for ${descriptions.length} background tasks to finish`;
  }
  return "Waiting for a background task to finish";
}

/**
 * docs/235. Must never touch `activeRunnerSessions`: the CLI drains the list just before it
 * wakes itself for a new turn, so a drain does not mean idle. While a turn runs, the turn owns
 * the spinner and the status line.
 */
export const handleBackgroundTasks: Handler<WsBackgroundTasks> = (_ctx, data) => {
  const session = useSessionStore.getState();
  const pending = data.count > 0;
  session.setBackgroundTaskSessions((prev) => {
    const next = new Map(prev);
    if (pending) { next.set(data.sessionId, data.descriptions); } else { next.delete(data.sessionId); }
    return next;
  });

  const store = useSessionStore.getState();
  if (data.sessionId !== store.sessionId) return;
  if (store.activeRunnerSessions.has(data.sessionId)) return;

  session.setIsLoading(pending);
  session.setActivity(pending ? { label: backgroundTaskLabel(data.descriptions) } : undefined);
};
