import type { WsSystemUserMessage } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import { dropPredictedQueueEntry } from "../../utils/predicted-queue.js";
import { fillUserBubble } from "./user-bubble.js";
import type { Handler } from "./types.js";

/**
 * Echo of the user message a starting turn answers, sent to every viewer. A `clientRequestId`
 * match updates the sender's bubble; without an id, a tail bubble with the same text is
 * matched.
 * Prefer the id: repeated one-word messages are distinct, and the id is persisted, so echo and
 * history load can arrive in either order.
 */
export const handleSystemUserMessage: Handler<WsSystemUserMessage> = (_ctx, data) => {
  const session = useSessionStore.getState();
  const echoedRequestId = data.clientRequestId;
  // This echo means the turn is running THIS message, so a prediction that it
  // would queue behind a compaction was wrong. Retire the row before the append
  // below puts the bubble where it belongs (`utils/predicted-queue.ts`).
  if (echoedRequestId !== undefined) dropPredictedQueueEntry(echoedRequestId);
  if (echoedRequestId !== undefined
    && session.messages.some((m) => m.clientRequestId === echoedRequestId)) {
    // A viewer that did not send a queued message has its text alone (planning#691).
    session.setMessages((prev) => prev.map((m) => {
      if (m.clientRequestId !== echoedRequestId) return m;
      const filled = fillUserBubble(m, data);
      delete filled.pendingDispatch;
      // This row starts the turn, whatever the sender predicted or a replay restored (docs/339).
      delete filled.steered;
      delete filled.inProgress;
      return filled;
    }));
    session.setIsLoading(true);
    if (data.activity) session.setActivity({ label: data.activity });
    return;
  }
  const appended = {
    role: "user" as const,
    text: data.text,
    ...(data.agentInterface ? { agentInterface: data.agentInterface } : {}),
    ...(data.messageOrigin ? { messageOrigin: data.messageOrigin } : {}),
    ...(data.images ? { images: data.images } : {}),
    ...(data.files ? { files: data.files } : {}),
    ...(data.uploadPaths ? { uploadPaths: data.uploadPaths } : {}),
    ...(data.userReview ? { userReview: data.userReview } : {}),
    ...(data.whileAnswerWaits ? { whileAnswerWaits: true } : {}),

    ...(echoedRequestId !== undefined ? { clientRequestId: echoedRequestId } : {}),
  };
  session.setMessages((prev) => {
    // An echo whose id matched nothing is new; matching it by text would merge repeats.
    if (echoedRequestId !== undefined) return [...prev, appended];
    const tail = prev[prev.length - 1];
    if (tail?.role === "user" && tail.text === data.text) {
      const next = prev.slice();

      const replaced = { ...tail };
      delete replaced.pendingDispatch;
      delete replaced.steered;
      delete replaced.inProgress;
      if (data.agentInterface) replaced.agentInterface = data.agentInterface;
      if (data.messageOrigin) replaced.messageOrigin = data.messageOrigin;
      if (data.whileAnswerWaits) replaced.whileAnswerWaits = true;
      next[next.length - 1] = replaced;
      return next;
    }
    return [...prev, appended];
  });
  session.setIsLoading(true);
  if (data.activity) {
    session.setActivity({ label: data.activity });
  }
};
