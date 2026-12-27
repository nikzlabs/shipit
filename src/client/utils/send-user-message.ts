/**
 * The one entry point for optimistic state on a WebSocket send (bubble, spinner, running mark).
 * Rolls it back when `dispatch` returns false.
 */

import type { ChatMessage } from "../components/MessageList.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { addPredictedQueueEntry, dropPredictedQueueEntry } from "./predicted-queue.js";
import { randomId } from "./random-id.js";

export interface SendUserMessageOptions {

  bubble: ChatMessage;

  activity: string;
  /**
   * True when the frame was written or stashed for a reconnect; false when it was dropped.
   */
  dispatch: (requestId: string) => boolean;
  /**
   * The frame's text, set only when this send is expected to be QUEUED rather
   * than run — a compaction is about to take the turn ahead of it (docs/295).
   * The optimistic state then opens in the queue strip instead of the
   * transcript, so the message does not appear as a bubble and collapse into
   * the strip a fraction of a second later. See `predicted-queue.ts`, which
   * owns the entry and every way it is retired.
   */
  queuedAs?: string;
  /** The message's id, when it says more than that the message is unique. */
  requestId?: string;
}

export function sendUserMessage(
  { bubble, activity, dispatch, queuedAs, requestId = randomId() }: SendUserMessageOptions,
): boolean {
  const session = useSessionStore.getState();

  const priorIsLoading = session.isLoading;
  const priorActivity = session.activity;
  // docs/339 — sent into a turn in flight, it is steered or queued, and starts no turn until dequeued.
  const intoRunningTurn = !!session.sessionId && session.activeRunnerSessions.has(session.sessionId);
  const pending = { ...bubble, clientRequestId: requestId, ...(intoRunningTurn ? { steered: true as const } : {}) };
  if (queuedAs !== undefined) {
    addPredictedQueueEntry(requestId, queuedAs, pending);
  } else {
    session.setMessages((prev) => [...prev, pending]);
  }
  session.setIsLoading(true);
  session.setActivity({ label: activity });

  const activeSessionId = session.sessionId;

  // Roll back only a mark this send added.
  const markedActiveRunner = !!activeSessionId && !session.activeRunnerSessions.has(activeSessionId);
  if (activeSessionId) {
    session.setActiveRunnerSessions((prev) => {
      if (prev.has(activeSessionId)) return prev;
      const next = new Set(prev);
      next.add(activeSessionId);
      return next;
    });
  }
  if (dispatch(requestId)) return true;

  if (queuedAs !== undefined) {
    dropPredictedQueueEntry(requestId);
  } else {
    session.setMessages((prev) => prev.filter((m) => m.clientRequestId !== requestId));
  }
  session.setIsLoading(priorIsLoading);
  session.setActivity(priorActivity);
  if (activeSessionId && markedActiveRunner) {
    session.setActiveRunnerSessions((prev) => {
      if (!prev.has(activeSessionId)) return prev;
      const next = new Set(prev);
      next.delete(activeSessionId);
      return next;
    });
  }
  useUiStore.getState().setToast({
    message: "Not connected — your message wasn't sent. Reconnecting; try again in a moment.",
  });
  return false;
}
