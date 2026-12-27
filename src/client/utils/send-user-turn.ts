/**
 * The only place a `send_message` frame is built: it reads and spends the post-merge intent in
 * one act, so that no producer can forget either half (docs/218, docs/295). Guard:
 * merge-continue-intent.test.ts.
 */

import { sendUserMessage } from "./send-user-message.js";
import {
  compactRunsBeforeTurn,
  consumeMergeContinueIntent,
  mergeContinueFrameFields,
} from "./merge-continue-intent.js";
import type { ChatMessage } from "../components/MessageList.js";

/** Everything a producer supplies; `type`, `requestId` and the intent are ours. */
export interface UserTurnFrame {
  text: string;
  sessionId?: string | undefined;
  [field: string]: unknown;
}

export interface SendUserTurnOptions {
  /** The session the turn belongs to, and whose opt-out this send spends. */
  sessionId: string | undefined;
  frame: UserTurnFrame;
  bubble: ChatMessage;
  activity: string;
  /** The message's id, when it says more than that the message is unique. */
  requestId?: string;
  /** Sends the finished frame, or holds it for a reconnect, and reports whether it was accepted. */
  dispatch: (frame: Record<string, unknown>) => boolean;
}

export function sendUserTurn(opts: SendUserTurnOptions): boolean {
  const { sessionId, frame, bubble, activity, requestId: ownId, dispatch } = opts;
  const carried = mergeContinueFrameFields(sessionId);
  // Read before the intent is spent below: after that, the untick this send
  // carried is gone and the prediction would read the wrong tick state.
  const queuedByCompaction = compactRunsBeforeTurn(sessionId, frame.text);
  const sent = sendUserMessage({
    bubble,
    activity,
    ...(ownId ? { requestId: ownId } : {}),
    ...(queuedByCompaction ? { queuedAs: frame.text } : {}),
    dispatch: (requestId) => dispatch({ type: "send_message", requestId, ...frame, ...carried }),
  });
  // The boundary is the FRAME LEAVING THE BROWSER, and only what this frame
  // carried is spent. A dispatch that reports failure changes nothing, so the
  // user's choice is still on screen for the retry.
  //
  // Two edges the boundary does not cover, stated rather than papered over. A
  // frame stashed for reconnect counts as gone, because it carries the flags
  // with it — but a session switch discards the stash (`session-actions.ts`),
  // and then the untick is spent for a message that never ran. And a server
  // that accepts the frame and then refuses the turn has already spent it. Both
  // lose the user's whole message too, which is the larger bug in each.
  if (sent) consumeMergeContinueIntent(sessionId, carried);
  return sent;
}

/**
 * The one frame that starts no turn: a control-mode `/goal`, which `handleSendMessage` answers
 * before the queue, the branch reset and the compaction. Call it only for such a goal command,
 * because it carries no post-merge intent.
 */
export function sendGoalControlFrame(
  goalText: string,
  sessionId: string,
  dispatch: (frame: Record<string, unknown>) => boolean,
): boolean {
  return dispatch({ type: "send_message", text: goalText, sessionId });
}
