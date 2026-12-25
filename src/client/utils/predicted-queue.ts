/**
 * The queue row for a message that ShipIt will probably compact ahead of, shown from the moment
 * of the send (docs/295-compact-context-on-merge).
 * The server decides how it ends: it becomes a server row (`adopt`), or it goes back to the
 * transcript (`restore`). `drop` is for a send that never happened. The row carries its
 * composed bubble, so that both ends keep the attachments.
 */

import type { WsQueueRow } from "../../server/shared/types.js";
import type { ChatMessage } from "../components/MessageList.js";
import { useSessionStore, type QueuedMessageEntry } from "../stores/session-store.js";

const isPredicted = (entry: QueuedMessageEntry) => entry.requestId !== undefined;

/** The server names the queue entry by this `requestId` too, so the row is found by it. */
export function addPredictedQueueEntry(
  requestId: string,
  text: string,
  bubble: ChatMessage,
): void {
  useSessionStore.getState().setQueuedMessages((prev) => [
    ...prev,
    { text, position: prev.length + 1, requestId, bubble },
  ]);
}

/** The send never reached the server, so neither presentation is owed. */
export function dropPredictedQueueEntry(requestId: string): void {
  const session = useSessionStore.getState();
  if (!session.queuedMessages.some((q) => q.requestId === requestId)) return;
  session.setQueuedMessages((prev) => prev.filter((q) => q.requestId !== requestId));
}

/**
 * The server has queued the message a prediction already put on screen. Hands
 * back the bubble the row was holding so the caller can stash it for the
 * dequeue, and returns `null` when nothing predicted this message — which is
 * the signal to queue it the ordinary way.
 */
export function adoptPredictedQueueEntry(row: WsQueueRow): ChatMessage | null {
  const session = useSessionStore.getState();
  const predicted = session.queuedMessages.find((q) => isPredicted(q) && q.requestId === row.id);
  if (!predicted) return null;
  session.setQueuedMessages((prev) => placeQueueRow(prev.filter((q) => q.requestId !== row.id), row));
  return predicted.bubble ?? null;
}

/**
 * Puts a server row at its one-based position among the server rows, before the predicted
 * ones. A message the agent did not take goes back to its place in send order, which need
 * not be the end (planning#691).
 */
export function placeQueueRow(rows: QueuedMessageEntry[], row: WsQueueRow): QueuedMessageEntry[] {
  const server = rows.filter((q) => !isPredicted(q) && q.id !== row.id);
  const index = Math.min(Math.max(row.position - 1, 0), server.length);
  server.splice(index, 0, { id: row.id, text: row.text, position: row.position });
  return [...server, ...rows.filter(isPredicted)].map((q, i) => ({ ...q, position: i + 1 }));
}

/**
 * Puts the message back in the transcript, after a steer or a refused send. Without an id every
 * predicted row is restored, because a plain server error names no message. A wrong restore
 * heals itself: a later `message_queued` takes the bubble out again.
 */
export function restorePredictedQueueEntries(id?: string): void {
  const session = useSessionStore.getState();
  const restored = session.queuedMessages.filter(
    (q) => isPredicted(q) && (id === undefined || q.requestId === id),
  );
  if (restored.length === 0) return;
  const ids = new Set(restored.map((q) => q.requestId));
  session.setQueuedMessages((prev) => prev.filter((q) => !ids.has(q.requestId)));
  session.setMessages((prev) => [
    ...prev,
    ...restored.map((q) => q.bubble ?? { role: "user" as const, text: q.text }),
  ]);
}

/**
 * A predicted row that the snapshot names is confirmed, and its bubble goes to the stash. A row
 * it does not name stays, because the snapshot can predate the send.
 */
export function applyQueueSnapshot(
  snapshot: WsQueueRow[],
  stash: (id: string, bubble: ChatMessage) => void,
): QueuedMessageEntry[] {
  const named = new Set(snapshot.map((q) => q.id));
  const predicted = useSessionStore.getState().queuedMessages.filter(isPredicted);
  for (const row of predicted) {
    if (row.requestId !== undefined && named.has(row.requestId) && row.bubble) stash(row.requestId, row.bubble);
  }
  const survivors = predicted.filter((row) => row.requestId === undefined || !named.has(row.requestId));
  return [
    ...snapshot,
    ...survivors.map((row, i) => ({ ...row, position: snapshot.length + i + 1 })),
  ];
}
