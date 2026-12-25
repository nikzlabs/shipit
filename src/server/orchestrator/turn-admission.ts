import type { AnswerHoldStore, SessionRunnerInterface, SystemTurnDeps } from "./session-runner.js";
import { isCompactCommand } from "../shared/compact-command.js";
import { nextSendOrder } from "./queue-identity.js";

export const ANSWER_HOLD_REASON = "the agent is waiting for the user's answer";

/**
 * docs/333-idle-compaction req 12 — ShipIt's own silent compaction does no work and asks
 * nothing, so it runs past the answer hold. It is automatic, so it does not release the hold.
 */
export function isSilentCompaction(opts: { silent?: boolean; text: string }): boolean {
  return opts.silent === true && isCompactCommand(opts.text);
}

/**
 * A stopped scheduled run holds automatic turns too (docs/324-scheduled-sessions req 33).
 * A failed read counts as not held: a closed database must not freeze the queue.
 */
export function readAnswerHold(
  deps: Pick<SystemTurnDeps, "answerHold"> | null,
  sessionId: string,
  opts: { exceptQuestion?: boolean } = {},
): boolean {
  if (!deps?.answerHold) return false;
  try {
    return deps.answerHold.automaticTurnsHeld(sessionId, opts);
  } catch (err) {
    console.error(`[admission] reading the answer hold for ${sessionId} failed:`, err);
    return false;
  }
}

/**
 * Writes the question's mark and sends a change to the browser, whose list row carries it.
 * Never throws: its callers sit where a throw would abandon a turn's start or its commit.
 * Returns whether the mark changed.
 */
export function publishAnswerHold(
  store: AnswerHoldStore | undefined,
  lists: Pick<SystemTurnDeps["listenerDeps"], "sessionManager" | "sseBroadcast">,
  sessionId: string,
  awaiting: boolean,
): boolean {
  if (!store) return false;
  let changed = false;
  try {
    changed = store.setAwaitingAnswer(sessionId, awaiting);
    if (changed) lists.sseBroadcast("session_list", { sessions: lists.sessionManager.list() });
  } catch (err) {
    console.error(`[admission] writing the answer hold for ${sessionId} failed:`, err);
  }
  return changed;
}

/** The send order at a runner's last release card. Send orders only grow, so it is never cleared. */
const releaseCardCutoffs = new WeakMap<object, number>();

export function noteReleaseCard(runner: object): void {
  releaseCardCutoffs.set(runner, nextSendOrder());
}

/** docs/322 req 9 — a message sent before the card is no reply to it, whenever the agent reads it. */
export function sentBeforeReleaseCard(runner: object, sendOrder: number | undefined): boolean {
  const cutoff = releaseCardCutoffs.get(runner);
  return cutoff !== undefined && sendOrder !== undefined && sendOrder < cutoff;
}

/** docs/322 — why an automatic turn cannot start now, or null. Read by dispatch and by the drain. */
export function automaticTurnHeldForAnswer(
  runner: Pick<SessionRunnerInterface, "answerHold">,
  automatic: boolean | undefined,
): string | null {
  if (automatic !== true) return null;
  return runner.answerHold ? ANSWER_HOLD_REASON : null;
}

/**
 * Why a turn cannot start while the turn before it is not in git yet, or null — post-turn
 * invariant 1, for a turn that arrives from outside the queue. A flow's own step is exempt
 * at the gate: it runs inside the flow's hold and commits nothing.
 */
export function turnBlockedByPendingCommit(
  runner: Pick<SessionRunnerInterface, "turnCommitPending">,
): string | null {
  return runner.turnCommitPending ? "the previous turn's work is not committed yet" : null;
}

const TURN_COMMIT_POLL_MS = 20;

/**
 * For a caller that starts its turn itself and so cannot be queued: resolves once the
 * runner's finished turn is in git. Bounded, because the hold expires on its own deadline.
 * Returns early when another turn has claimed the runner; the caller's own gates read that.
 */
export async function turnCommitSettled(
  runner: Pick<SessionRunnerInterface, "turnCommitPending" | "running" | "disposed"> | null | undefined,
): Promise<void> {
  if (!runner) return;
  const waiting = (): boolean => runner.turnCommitPending && !runner.running && !runner.disposed;
  while (waiting()) {
    await new Promise((resolve) => setTimeout(resolve, TURN_COMMIT_POLL_MS));
  }
}

/** Background work that replacing the resident process would end. */
export function residentBackgroundWork(
  runner: Pick<SessionRunnerInterface, "getAgent" | "backgroundWorkDescriptions">,
): string[] {
  return runner.getAgent() !== null ? runner.backgroundWorkDescriptions : [];
}
