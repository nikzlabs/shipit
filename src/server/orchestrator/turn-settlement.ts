import type { QueuedMessage, SessionRunnerInterface } from "./session-runner.js";
import { isCompactCommand } from "../shared/compact-command.js";
import type { LastTurnOutcome } from "../shared/types.js";
import { forgetHeldTurn } from "./held-turns.js";

/** How a turn ended, as `sessions.last_turn_outcome` keeps it (docs/324-scheduled-sessions req 31). */
export interface TurnEnd {
  sessionId: string;
  outcome: LastTurnOutcome;
  /** False when the prompt never reached an agent: the turn failed while it was being set up. */
  submitted: boolean;
  /** No earlier turn of the session ended: for a scheduled run, this is its own prompt's turn. */
  first: boolean;
  detail?: string;
}

/**
 * planning#222 — why a successful turn ended with no reply and no tool call, as
 * `sessions.last_turn_empty_reason` keeps it.
 */
export type EmptyTurnReason =
  | "stopped"
  | "compaction"
  | "no-model-call"
  | "prompt-not-echoed"
  | "model-returned-nothing";

export type TurnOutcomeStatus =
  | "completed"
  | "errored"
  | "no-result"
  | "steered"
  | "dropped"
  | "interrupted"
  | "refused";

export interface TurnOutcome {
  readonly status: TurnOutcomeStatus;
  /** Legacy flag; new consumers should use status. Interrupted turns keep this false. */
  readonly errored: boolean;
  readonly detail?: string;
  /**
   * docs/306-quota-continuation — no credential was left to run the turn, and at least one
   * refused it for quota. One reset per quota refusal, as the provider stated it; `null`
   * where it stated none.
   */
  readonly quotaRefused?: { readonly resetsAt: readonly (string | null)[] };
  /**
   * A `completed` turn whose own result came after the user's Stop, or was an error. Read at
   * that result: a turn the CLI starts on the same process resets the runner's flags first.
   */
  readonly stoppedByUser?: boolean;
  readonly resultErrored?: boolean;
}

/**
 * How the dispatch entered the runner, decided synchronously. `"queued"` is the one a
 * caller cannot otherwise see: the turn has NOT started, and it settles only once
 * whatever holds the session releases it.
 */
export type TurnAdmission = "started" | "queued" | "steered" | "refused";

export interface TurnHandle {
  readonly settled: Promise<TurnOutcome>;
  /** Admission only: pre-turn compaction can still re-queue a dispatch reported "started". */
  readonly admitted: TurnAdmission;
}

export interface TurnSettlement extends TurnHandle {
  /** Only the first call resolves the handle. */
  settle(outcome: TurnOutcome): void;
  noteAdmission(admitted: TurnAdmission): void;
}

export const TURN_COMPLETED: TurnOutcome = { status: "completed", errored: false };
export const TURN_STEERED: TurnOutcome = { status: "steered", errored: false };

export function turnErrored(detail?: string): TurnOutcome {
  return { status: "errored", errored: true, ...(detail ? { detail } : {}) };
}

/**
 * Prefix of the only `errored` outcome that means the prompt never reached the agent. Every
 * other `errored` can describe a turn the agent ran and then failed, so a consumer deciding
 * whether to re-deliver must tell the two apart rather than reading the status alone.
 */
export const DISPATCH_SETUP_FAILURE = "dispatched turn failed to start";

/** A failed pre-turn compaction, or a turn of the CLI's own, had put this turn back in the queue. */
export function wentBackInQueue(
  runner: Pick<SessionRunnerInterface, "messageQueue">,
  { onTurnComplete, heldId, sendOrder }: Pick<QueuedMessage, "heldId" | "onTurnComplete" | "sendOrder">,
): boolean {
  // A held turn restored after a restart can have no callback; its saved row names it.
  return runner.messageQueue.some((m) =>
    (onTurnComplete !== undefined && m.onTurnComplete === onTurnComplete)
    || (heldId !== undefined && m.heldId === heldId)
    || (sendOrder !== undefined && m.sendOrder === sendOrder));
}

/**
 * Setup can fail before the executor owns settlement or cleanup, so its sender is told here.
 * Not when a failed pre-turn compaction had put the dispatch back in the queue: that one has
 * not failed, and settles when it runs. `chained` is `settleWhenRunnerLetsGo`'s, so a turn
 * that is already settled is not settled again.
 */
export function settleDispatchSetupFailure(
  runner: Pick<SessionRunnerInterface, "messageQueue" | "answerHoldStore">,
  chained: Pick<QueuedMessage, "heldId" | "onTurnComplete" | "sendOrder">,
  err: unknown,
): void {
  if (wentBackInQueue(runner, chained)) return;
  // Told it errored, the caller owns any retry; a saved copy would run it a second time.
  forgetHeldTurn(runner.answerHoldStore, chained);
  const detail = err instanceof Error ? err.message : String(err);
  chained.onTurnComplete?.(turnErrored(`${DISPATCH_SETUP_FAILURE}: ${detail}`));
}

export function turnQuotaRefused(resetsAt: readonly (string | null)[]): TurnOutcome {
  return { status: "errored", errored: true, quotaRefused: { resetsAt } };
}

export function turnNoResult(detail?: string): TurnOutcome {
  return { status: "no-result", errored: false, ...(detail ? { detail } : {}) };
}

export function turnDropped(detail?: string): TurnOutcome {
  return { status: "dropped", errored: true, ...(detail ? { detail } : {}) };
}

export function turnInterrupted(detail?: string): TurnOutcome {
  return { status: "interrupted", errored: false, ...(detail ? { detail } : {}) };
}

const INFORMED_STATUSES: ReadonlySet<TurnOutcomeStatus> = new Set(["completed", "steered", "interrupted"]);

/**
 * Whether a wake that only informs the agent is parked for its next turn. Wider than
 * `shouldRepark`: an outcome cannot tell every unread prompt from a read one, a repeat costs
 * little, and a loss leaves the agent waiting. A stopped turn is the user's choice.
 */
export function informingWakeMissed(outcome: TurnOutcome): boolean {
  return !INFORMED_STATUSES.has(outcome.status);
}

/**
 * A notice riding a turn's prompt, written off only once the agent has produced
 * a result for that prompt (docs/299-agent-settings-access req 8, whose
 * `plan.md` carries the argument).
 *
 * A **positive** signal, deliberately, and not a verdict over `TurnOutcome`: a
 * provider refusal on a route that cannot fail over settles the turn `completed`
 * with nothing having run, and a resident streaming turn settles no turn at all.
 */
export interface NoticeDelivery {
  /** Idempotent. */
  delivered(): void;
}

/**
 * Puts back one-shot state that a prompt took at composition, when an attempt settles without a
 * confirmed submission of that prompt: for example, when `prepareAgentEnv` refuses a spent account
 * (planning#609; docs/299-agent-settings-access plan.md → The same lifecycle, read the other way).
 */
export interface PromptRepark {
  /** Idempotent: a turn can reach this point from more than one path. */
  repark(): void;
}

/**
 * A repark that runs once and never throws. It is called from a turn's terminal sequence,
 * where a throw would abandon the steps behind it (CLAUDE.md invariant 3).
 */
export function createPromptRepark(label: string, restore: () => void): PromptRepark {
  let reparked = false;
  return {
    repark(): void {
      if (reparked) return;
      reparked = true;
      try {
        restore();
      } catch (err) {
        console.error(`[turn] re-parking ${label} failed:`, err);
      }
    },
  };
}

/**
 * The takes made while a turn's prompt is composed. Until `handOver()`, a failure in composition must
 * put them all back; after it, the executor decides, because it tracks whether the submission is confirmed
 * (docs/299-agent-settings-access plan.md → The same lifecycle, read the other way).
 */
export interface PromptTakeLedger {
  readonly reparks: readonly PromptRepark[];
  /** `undefined` for a take not performed — a prefix entry this turn carries none of. */
  add(repark: PromptRepark | undefined): void;
  /** The prompt is the executor's from here; it settles the takes by its own reading. */
  handOver(): void;
  reparkIfNotHandedOver(): void;
}

export function createPromptTakeLedger(): PromptTakeLedger {
  const reparks: PromptRepark[] = [];
  let handedOver = false;
  return {
    reparks,
    add(repark): void {
      if (repark) reparks.push(repark);
    },
    handOver(): void {
      handedOver = true;
    },
    reparkIfNotHandedOver(): void {
      if (handedOver) return;
      handedOver = true;
      for (const repark of reparks) repark.repark();
    },
  };
}

/**
 * Whether a turn result is the agent's own work rather than a report that its
 * prompt did not run. No shipped adapter sets `error` on a non-`error` status,
 * so the first clause is a guard against one that does: the cost of being wrong
 * here is a notice consumed by a turn the agent never processed.
 */
export function resultIsTheAgentsOwn(result: { status?: string; error?: string }): boolean {
  return !result.error && result.status !== "error";
}

/** Never admitted: the dispatch asked to fail rather than wait in the queue. */
export function turnRefused(detail: string): TurnOutcome {
  return { status: "refused", errored: true, detail };
}

/** Failures resolve with an outcome; the promise never rejects. */
export function createTurnSettlement(): TurnSettlement {
  let resolve!: (outcome: TurnOutcome) => void;
  const promise = new Promise<TurnOutcome>((res) => { resolve = res; });
  let settled = false;
  let admitted: TurnAdmission = "started";
  return {
    settled: promise,
    get admitted() { return admitted; },
    noteAdmission(next: TurnAdmission): void {
      admitted = next;
    },
    settle(outcome: TurnOutcome): void {
      if (settled) return;
      settled = true;
      resolve(outcome);
    },
  };
}

/** Settle discarded entries before the caller clears the queue. */
export function settleDroppedQueueEntries(queue: QueuedMessage[], reason: string): void {
  for (const entry of queue) {
    if (!entry.onTurnComplete) continue;
    try {
      entry.onTurnComplete(turnDropped(reason));
    } catch (err) {
      console.error("[turn-settlement] dropped-entry callback threw:", err);
    }
  }
}

/** How to stop each live `settleWhenRunnerLetsGo` watch, keyed by its callback. */
const letGoWatches = new WeakMap<(outcome: TurnOutcome) => void, () => boolean>();

/**
 * planning#703 — a started turn goes back to the queue. A disposed runner or an abandoned turn
 * no longer settles it: the queue does, and the turn that ends meanwhile is another one. The
 * callback stays the same, so the queue still knows it (`settleDispatchSetupFailure`). False
 * when the runner already settled it: its sender was told, and may deliver it again.
 */
export function stopLetGoWatch(callback: ((outcome: TurnOutcome) => void) | undefined): boolean {
  const stop = callback ? letGoWatches.get(callback) : undefined;
  return stop ? stop() : true;
}

/**
 * A runner can let go of a started turn with no terminal agent event: it is disposed, or
 * the worker reports no agent. The turn's sender is told here, for a turn that `dispatch`
 * started and for one that a drain started. A turn that produced its result is
 * interrupted, never dropped as if it had not run.
 */
export function settleWhenRunnerLetsGo<
  T extends { text: string; deliveryId?: string; onTurnComplete?: (outcome: TurnOutcome) => void },
>(
  runner: Pick<SessionRunnerInterface, "sessionId" | "activeDeliveryId" | "on" | "off">,
  opts: T,
): T {
  const onTurnComplete = opts.onTurnComplete;
  if (!onTurnComplete) return opts;
  let settled = false;
  // Latched: a queue drain can replace the runner's state before the settlement.
  let sawTurnResult = false;
  const ownIsCompact = isCompactCommand(opts.text);
  const onTurnResult = ({ compact }: { compact: boolean }): void => {
    if (compact && !ownIsCompact) return;
    if (runner.activeDeliveryId === opts.deliveryId) sawTurnResult = true;
  };
  const settle = (outcome: TurnOutcome): void => {
    if (settled) return;
    settled = true;
    runner.off("turn_result", onTurnResult);
    runner.off("disposed", onRunnerDisposed);
    runner.off("turn_abandoned", onTurnAbandoned);
    onTurnComplete(outcome);
  };
  const letGo = (reason: string): void => {
    if (settled) return;
    console.warn(
      `[dispatch] settling the dispatched turn for ${runner.sessionId} as `
      + `${sawTurnResult ? "interrupted" : "dropped"} — ${reason}`,
    );
    settle(sawTurnResult ? turnInterrupted(`${reason} — after the turn produced its result`) : turnDropped(reason));
  };
  const onRunnerDisposed = (): void => letGo("runner disposed mid-turn");
  const onTurnAbandoned = (): void => letGo("turn abandoned — worker reported no agent running");
  runner.on("turn_result", onTurnResult);
  runner.on("disposed", onRunnerDisposed);
  runner.on("turn_abandoned", onTurnAbandoned);
  letGoWatches.set(settle, () => {
    letGoWatches.delete(settle);
    if (settled) return false;
    runner.off("turn_result", onTurnResult);
    runner.off("disposed", onRunnerDisposed);
    runner.off("turn_abandoned", onTurnAbandoned);
    return true;
  });
  return { ...opts, onTurnComplete: settle };
}

const lastTurnEnds = new WeakMap<object, { turnEpoch: number; outcome: LastTurnOutcome }>();

/** Kept per runner, because typed and dispatched turns have separate callbacks. */
export function noteRunnerTurnEnd(runner: object, turnEpoch: number, outcome: LastTurnOutcome): void {
  lastTurnEnds.set(runner, { turnEpoch, outcome });
}

/** How the runner's turn of this epoch ended, once it did. */
export function runnerTurnOutcome(runner: object, turnEpoch: number): LastTurnOutcome | undefined {
  const end = lastTurnEnds.get(runner);
  return end?.turnEpoch === turnEpoch ? end.outcome : undefined;
}
