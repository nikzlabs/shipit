import type {
  AnswerHoldStore,
  QueuedMessage,
  SessionRunnerInterface,
} from "./session-runner.js";
import { queuedMessageToDispatchOptions } from "./prepared-dispatch.js";
import { automaticTurnHeldForAnswer, turnBlockedByPendingCommit } from "./turn-admission.js";
import { forgetHeldEntries, holdTurn } from "./held-turns.js";
import { settleDispatchSetupFailure, settleDroppedQueueEntries, settleWhenRunnerLetsGo } from "./turn-settlement.js";
import { isUsersOwnEntry, returnQueueSentBeforeStop } from "./queue-return.js";

export { queuedMessageToDispatchOptions };

/**
 * Take the queue's next entry — a message of the user's before the head — or leave it in
 * place when a gate `dispatchOnRunner` would have enqueued for still holds (planning#562).
 * Every drain that runs its entry WITHOUT going back through `runner.dispatch` must take it
 * here: gating and taking are one act because a site that has already claimed the runner
 * has no cheap way to put the entry back.
 *
 * A deferred entry stays where it is, and `releaseQueuedTurn` is how it gets going again:
 * every site that releases one of these gates calls it.
 */
export function takeRunnableQueuedTurn(
  runner: SessionRunnerInterface,
): QueuedMessage | undefined {
  returnQueueSentBeforeStop(runner);
  const queue = runner.messageQueue;
  if (queue.length === 0) return undefined;
  const held = queue.some((m) => m.automatic === true)
    ? automaticTurnHeldForAnswer(runner, true)
    : null;
  if (held) {
    holdQueuedAutomaticTurns(runner, held);
    // docs/322-question-holds-automatic-turns req 6 — the user's own entries do not wait behind
    // held automatic work, including one the store could not take.
    const index = nextUserIndex(queue);
    return index === -1 ? undefined : takeIfUnblocked(runner, index);
  }
  // docs/329-user-steers-every-turn req 2 — a message of the user's does not wait behind
  // an entry from another source.
  return takeIfUnblocked(runner, Math.max(nextUserIndex(queue), 0));
}

/** What the user wrote, else what they or a page started, such as Fix CI; -1 when all is automatic. */
function nextUserIndex(queue: readonly QueuedMessage[]): number {
  const own = queue.findIndex(isUsersOwnEntry);
  return own === -1 ? queue.findIndex((m) => m.automatic !== true) : own;
}

/**
 * docs/322-question-holds-automatic-turns req 8 — automatic entries behind a question move out
 * of memory into the saved hold.
 */
function holdQueuedAutomaticTurns(runner: SessionRunnerInterface, reason: string): void {
  const queue = runner.messageQueue;
  const saved = queue.filter(
    (m) => m.automatic === true && holdTurn(runner.answerHoldStore, runner.sessionId, m),
  );
  if (saved.length === 0) return;
  queue.splice(0, queue.length, ...queue.filter((m) => !saved.includes(m)));
  console.log(`[queue] holding ${saved.length} automatic turn(s) for ${runner.sessionId} — ${reason}`);
  runner.emitMessage({ type: "queue_updated", sessionId: runner.sessionId, queue: runner.getQueueSnapshot() });
}

function takeIfUnblocked(runner: SessionRunnerInterface, index: number): QueuedMessage | undefined {
  if (!runner.messageQueue[index]) return undefined;
  const blocked = turnBlockedByPendingCommit(runner);
  if (blocked) {
    console.warn(`[queue] holding the queued turn for ${runner.sessionId} — ${blocked}`);
    return undefined;
  }
  return index === 0 ? runner.dequeue() : runner.messageQueue.splice(index, 1)[0];
}

// The tagged executor preserves callbacks and dispatch options across queue drains.
export async function startQueuedMessage(
  runner: SessionRunnerInterface,
  next: QueuedMessage,
  runInteractive: (next: QueuedMessage) => Promise<void>,
): Promise<void> {
  if (next.execution !== "dispatched") return runInteractive(next);
  if (!runner.canRunDispatchedTurn) {
    console.warn(
      `[queue] runner=${runner.sessionId} has no system-turn deps; running a dispatched queue entry ` +
        `on the interactive path (onTurnComplete will not apply)`,
    );
    return runInteractive(next);
  }
  const chained = settleWhenRunnerLetsGo(runner, queuedMessageToDispatchOptions(next));
  try {
    await runner.runDispatchedTurn(chained);
  } catch (err) {
    settleDispatchSetupFailure(runner, chained, err);
    throw err;
  }
}

/**
 * Remove the turns that match and have not started — queued on the session's current runner,
 * or saved behind a question, which outlives runners and restarts — and settle each as
 * dropped. A turn that already started is in neither place, so it is not touched.
 */
export function withdrawWaitingTurns(
  sessionId: string,
  runner: Pick<SessionRunnerInterface, "messageQueue" | "emitMessage" | "getQueueSnapshot"> | undefined,
  holdStore: AnswerHoldStore | undefined,
  matches: (entry: QueuedMessage) => boolean,
  reason: string,
): number {
  const queued = runner?.messageQueue.filter(matches) ?? [];
  if (runner && queued.length > 0) {
    const queue = runner.messageQueue;
    queue.splice(0, queue.length, ...queue.filter((m) => !queued.includes(m)));
    runner.emitMessage({ type: "queue_updated", sessionId, queue: runner.getQueueSnapshot() });
  }
  let held: QueuedMessage[] = [];
  try {
    const inQueue = new Set(queued.map((m) => m.heldId));
    held = (holdStore?.heldTurns(sessionId) ?? []).filter((m) => matches(m) && !inQueue.has(m.heldId));
  } catch (err) {
    console.error(`[queue] reading the held turns of ${sessionId} failed:`, err);
  }
  const withdrawn = [...queued, ...held];
  forgetHeldEntries(holdStore, withdrawn);
  settleDroppedQueueEntries(withdrawn, reason);
  return withdrawn.length;
}

/**
 * Start the head of the queue if every gate now allows it. Call this from wherever a gate
 * is released — nothing else revisits an entry that a drain already passed over.
 */
export function releaseQueuedTurn(runner: SessionRunnerInterface): boolean {
  // A flow can hold the workspace between turns; merge holds also prevent queue flicker.
  if (runner.running || runner.sessionHold || runner.mergeHold || runner.queueLength === 0) return false;
  // Without dispatch dependencies, this would only move the entry to the queue's tail.
  if (!runner.canRunDispatchedTurn) return false;
  // Same take as a drain: a gate that still holds must leave the entry where it is, since
  // dispatch would otherwise re-queue it behind everything else.
  const next = takeRunnableQueuedTurn(runner);
  if (!next) return false;
  runner.emitMessage({ type: "queue_updated", sessionId: runner.sessionId, queue: runner.getQueueSnapshot() });
  // dispatch re-queues safely if another turn has claimed the runner.
  runner.dispatch(queuedMessageToDispatchOptions(next));
  return true;
}
