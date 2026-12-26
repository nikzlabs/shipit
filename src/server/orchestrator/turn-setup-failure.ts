import { buildErrorRow, emitNoticeInTurn } from "./chat-card-persistence.js";
import type { SystemTurnDeps, QueuedMessage, SessionRunnerInterface } from "./session-runner.js";
import { wentBackInQueue } from "./turn-settlement.js";
import { getErrorMessage } from "./validation.js";

const EXCERPT_LENGTH = 80;

/**
 * Tells the viewers that a turn failed before the executor could, and saves it in the chat.
 * Call it after the failed setup let go of its claim: `running` then means that a turn goes on,
 * unless the caller says that the turn is its own and ends with this.
 */
export function reportTurnSetupFailure(
  runner: SessionRunnerInterface,
  deps: Pick<SystemTurnDeps["listenerDeps"], "chatHistoryManager">,
  turn: Pick<QueuedMessage, "text" | "automatic" | "silent" | "postTurn" | "onTurnComplete" | "heldId" | "sendOrder">,
  err: unknown,
  { endsRunningTurn = false }: { endsRunningTurn?: boolean } = {},
): void {
  // Whoever sends a silent turn, or drives a `none` one, reports its failure itself.
  if (runner.disposed || turn.silent || turn.postTurn === "none" || wentBackInQueue(runner, turn)) return;
  const text = turn.text.replace(/\s+/g, " ").trim();
  const excerpt = text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH)}…` : text;
  // The message has no row of its own: it is saved only when its turn starts.
  const unsent = turn.automatic ? "" : `\n\nThis message did not run: "${excerpt}"`;
  const message = `The turn could not start: ${getErrorMessage(err)}${unsent}`;
  try {
    // A page ends its working state on an `error`, which must not happen while a turn goes on.
    if (runner.running && !endsRunningTurn) {
      emitNoticeInTurn(runner, runner.sessionId, message, deps.chatHistoryManager, "warn");
      return;
    }
    const { ws, persisted } = buildErrorRow(runner.sessionId, message);
    runner.emitMessage(ws);
    // Final at once: the next turn replaces a row that is still in progress.
    deps.chatHistoryManager.append(runner.sessionId, persisted);
  } catch (reportErr) {
    console.error(`[turn] reporting the failed setup for ${runner.sessionId} failed:`, reportErr);
  }
}
