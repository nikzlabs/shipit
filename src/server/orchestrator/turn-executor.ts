import type { AgentId, AgentProcess, PermissionMode, AgentEvent, WsServerMessage, SessionInfo, SessionMessageOrigin, LastTurnOutcome } from "../shared/types.js";
import { desiredSpawnIdentity } from "./service-routing.js";
import { withCodeMode } from "./code-mode.js";
import { withAutoMemory } from "./claude-memory.js";
import { withAutoCompactWindow } from "./claude-compact-window.js";
import { withSessionInstructions } from "./session-instructions-key.js";
import { requeueUndeliveredSteers, saveAttemptOutput, wireAgentListeners } from "./ws-handlers/agent-listeners.js";
import { createAgentStderrTail } from "./agent-stderr-tail.js";
import {
  detectHardExhaustion,
  detectHardExhaustionInTurnText,
  exhaustionLockoutUntil,
} from "./ws-handlers/agent-rate-limits.js";
import { credentialFailurePolicyForRoute, quotaRefusalCanFailOver } from "./credential-failure-policy.js";
import type { CredentialFailurePolicy } from "./credential-failure-policy.js";
import { ProviderRouteUnavailableError } from "./provider-route-preflight.js";
import {
  buildAccountFailoverNote,
  buildParkedFailoverNotice,
  FAILED_SUB_AGENTS_NOTICE,
  withAccountFailoverNote,
} from "./account-failover-note.js";

export interface RefusedAttempt {
  routeId: string;
  label: string;
  providerMessage: string;
  resetAt: string | null;
  failureKind: "quota" | "auth";
}

// An automatic turn has no message of the user's to send again (docs/306-quota-continuation req 3).
export function allRefusedMessage(ledger: readonly RefusedAttempt[], opts: { automatic?: boolean } = {}): string {
  const quotaAttempts = ledger.filter((entry) => entry.failureKind === "quota");
  const authAttempts = ledger.filter((entry) => entry.failureKind === "auth");
  const lines = quotaAttempts.map((entry) => {
    const reset = entry.resetAt ? ` (resets at ${entry.resetAt})` : "";
    return `- ${entry.label}${reset}: ${entry.providerMessage}`;
  });
  if (authAttempts.length === 0) {
    const next = opts.automatic
      ? "Connect another account in Settings."
      : "Send this message again to re-try every account, or connect another account in Settings.";
    return `Every connected account refused this turn for quota:\n${lines.join("\n")}\n${next}`;
  }
  const quotaSection = lines.length > 0
    ? `Quota refusals:\n${lines.join("\n")}\n`
    : "";
  const authSection = authAttempts.length > 0
    ? `Authentication failed for: ${authAttempts.map((entry) => entry.label).join(", ")}.\n`
    : "";
  const next = opts.automatic
    ? "Sign in again or connect another account in Settings."
    : "Sign in again or connect another account in Settings, then resend your message.";
  return `${quotaSection}${authSection}No eligible subscription account could continue this turn. ${next}`;
}
import { resetRunnerTurnState } from "./session-runner.js";
import {
  consumeSetupStop,
  currentTurnAttempt,
  currentTurnPhase,
  noteCompactionTurn,
  noteSubmissionRejected,
  noteTurnReady,
  noteTurnSubmitted,
  reopenTurnSetup,
  stoppedByUser,
  turnInSetup,
  turnTakesMessages,
} from "./turn-stop-request.js";
import { deliverWaitingMessages, syncPermissionMode } from "./dispatch-steering.js";
import {
  dropStatusContextFromPrompt,
  refreshStatusContextInPrompt,
  settleSessionStatusCard,
  shouldCarryStatusNudge,
  type InsertedStatusContext,
  type SessionStatusDeps,
  type TurnStatusFacts,
} from "./services/session-status.js";
import { releaseQueuedTurn } from "./queue-drain.js";
import { endsOnReleaseProposal } from "./release-markers.js";
import { POST_TURN_HOLD_MAX_MS } from "./post-turn-hold.js";
import { publishAnswerHold, sentBeforeReleaseCard } from "./turn-admission.js";
import { retireRewindUndo } from "./chat-history.js";
import type { PersistedMessage } from "./chat-history.js";
import { forgetHeldTurn, requeueHeldTurns } from "./held-turns.js";
import type { SessionRunnerInterface, SystemTurnDeps } from "./session-runner.js";
import { formatUnresolvedConflictNotice } from "./services/conflict-marker-notice.js";
import { formatSecretScanNotice } from "./services/secret-scan-notice.js";
import { formatUnreadableWorkspaceNotice } from "./services/unreadable-workspace-notice.js";
import { formatCommitHookNotice } from "./services/commit-hook-notice.js";
import { sessionAutoCommitAllowed } from "./services/auto-commit-gate.js";
import { buildErrorRow, emitChatCard, emitNoticeInTurn, emitNoticePostTurn, finalizeTurnRows, recordedCardsFromRows, steersFromRows } from "./chat-card-persistence.js";
import { denyAbandonedPermissionCards } from "./permission-cards.js";
import { TURN_COMPLETED, resultIsTheAgentsOwn, turnDropped, turnErrored, turnInterrupted, turnNoResult, turnQuotaRefused, type EmptyTurnReason, type NoticeDelivery, type PromptRepark, type TurnOutcome } from "./turn-settlement.js";
import type { AgentInterfaceProvenance } from "../shared/agent-interface-sdk/protocol.js";
import { getAgentCapabilities } from "../shared/agent-registry.js";
import { transientProviderErrorKind } from "../shared/provider-errors.js";
import type { AgentCardMode } from "./agent-card-mode.js";
import { statusCardSpawnValue } from "./session-status-spawn-record.js";

export interface TurnInput {
  agentId: AgentId;
  sessionId: string;
  prompt: string;
  /**
   * docs/303 req 35 — the `<session_status_card>` block as the composition site put it
   * into `prompt`, and where. Every attempt of this turn swaps its own rendering in for
   * it, so a retry reads the card as it stands rather than as it stood before the attempt
   * that failed. Absent on a prompt composed without a block, which stays without one.
   */
  statusContext?: InsertedStatusContext;
  /** planning#712 — a retry on another account: its prompt carries a note naming these tasks. */
  accountFailover?: { stoppedTasks: readonly string[] };
  /** docs/297 — the prompt is a goal command the CLI reads only as the whole message. */
  verbatimCommand?: boolean;
  userText: string;
  agentInterface?: AgentInterfaceProvenance;
  messageOrigin?: SessionMessageOrigin;
  activity?: string;
  permissionMode?: PermissionMode;
  emitUserEcho: boolean;
  userEcho?: {
    clientRequestId?: string;
    images?: { data?: string; mediaType: string; src?: string }[];
    files?: { path: string; contentPreview: string }[];
    uploadPaths?: string[];
    userReview?: { filePaths: string[]; commentCount: number };
    whileAnswerWaits?: boolean;
  };
  /** A number returned is the row it wrote, which the CLI's echo of the prompt stamps (docs/007 req 5). */
  persistUserMessage: (sessionId: string) => unknown;
  afterUserMessagePersisted?: (sessionId: string) => void;
  isNewSession: boolean;
  isAuthRetry?: boolean;
  recoveryRetryUsed?: boolean;
  // A retry or adoption of a turn that already started: it does not count as
  // new use of a merged session (docs/316-done-sessions-return-memory req 5).
  continuesTurn?: boolean;
  /** docs/322 req 9 — a retry whose first attempt can have raised a release card the user has not answered. */
  keepsAnswerHold?: boolean;
  // Retries exclude every recorded route; use only actual provider refusals.
  attemptLedger?: readonly RefusedAttempt[];
  /** Shared by a turn's attempts; `rowId` is the user row the first one wrote (docs/007 req 5). */
  persistGuard?: { done: boolean; rowId?: number };
  // Initial turn only. Adopted turns resample into the executor's mutable value.
  turnStartHeadHash: string | null;
  readTurnStartHeadHash?: () => Promise<string | null>;
  drainNext: () => Promise<void>;
  emit: (msg: WsServerMessage) => void;
  useStreaming?: boolean;
  reuseExistingAgent?: boolean;
  emitErrorOnNoResult?: boolean;
  onInterruptedTurn?: () => void;
  // true transfers terminal work to the hook/retry; false keeps normal teardown.
  onNoResultExit?: (code: number | null, stderrDetail?: string) => Promise<boolean>;
  // "none" leaves commit, push, PR and queue drain to the multi-turn driver.
  postTurn?: "commit-push" | "none";
  /** docs/322 — a turn the user did not start leaves the answer hold in place. */
  automatic?: boolean;
  /**
   * docs/322-question-holds-automatic-turns req 8 — the saved row of the held turn this is;
   * deleted now that it runs.
   */
  heldId?: number;
  onTurnComplete?: (outcome: TurnOutcome) => void;
  /**
   * Receipts for notices already built into `prompt`, acknowledged only once the
   * agent has produced a real result for it (docs/299-agent-settings-access
   * req 8). A retry carries them onto its successor, so only the attempt that
   * actually ran acknowledges.
   */
  noticeDeliveries?: readonly NoticeDelivery[];
  /**
   * The mirror of `noticeDeliveries` (planning#609): one-shot state this prompt took at
   * composition, restored when this attempt ends without a confirmed submission. A retry also
   * carries them onto its successor (`reparkUnsubmittedPrompt`).
   */
  promptReparks?: readonly PromptRepark[];
  deliveryId?: string;
  adopt?: boolean;
  compact?: boolean;
  /** ShipIt's own turn, with no user row of its own: today, compaction. */
  silent?: boolean;
  /** docs/303 req 36 — the harness answers this turn by compacting the conversation. */
  harnessCommand?: boolean;
}

// A hand-made test fake may lack the method, and a failed read must not stop the turn.
function adoptSavedRows(
  runner: SessionRunnerInterface,
  chatHistoryManager: { loadInProgress?(sessionId: string): PersistedMessage[] },
  sessionId: string,
): void {
  try {
    const rows = chatHistoryManager.loadInProgress?.(sessionId) ?? [];
    runner.recordedCards = recordedCardsFromRows(rows);
    runner.steeredMessages = steersFromRows(rows);
  } catch (err) {
    console.error(`[turn] reading the saved rows of the adopted turn in ${sessionId} failed:`, err);
  }
}

// A failed read keeps the prompt's first rendering: shutdown can close SQLite under a turn.
function readStatusContext(deps: SystemTurnDeps, sessionId: string): string {
  try {
    return deps.sessionStatusContext?.(sessionId) ?? "";
  } catch (err) {
    console.error(`[turn] re-reading the status card for ${sessionId} failed:`, err);
    return "";
  }
}

/** Never throws: `settleTurnFacts` runs before the commit, and this reads SQLite. */
function readCardMode(deps: SystemTurnDeps, sessionId: string): AgentCardMode | undefined {
  try {
    return deps.agentCardMode?.(sessionId);
  } catch (err) {
    console.error(`[turn] reading the agent card mode for ${sessionId} failed:`, err);
    return undefined;
  }
}

/** The worker can put a Node runtime notice before the prompt, or after a slash command (`prefixPromptWithNotice`). */
function wrapsPrompt(echoed: string, sent: string): boolean {
  return echoed.endsWith(`\n\n${sent}`) || echoed.startsWith(`${sent}\n\n`);
}

// A stopped turn and a compaction end empty as asked, so they get no notice.
const EMPTY_TURN_NOTICES: Readonly<Partial<Record<EmptyTurnReason, string>>> = {
  "prompt-not-echoed":
    "The agent CLI ended this turn before it read the message, so there is no reply. Send the message again to retry.",
  "no-model-call":
    "The agent CLI ended this turn without a call to the model, so there is no reply. Send the message again to retry.",
  "model-returned-nothing":
    "The model ended this turn with no reply and no tool call. Send the message again, or say it in different words.",
};
/**
 * A CLI that ends a turn before it reads the prompt usually reads it at once afterwards, and then
 * works on it as a turn of its own, so the notice waits this long for the echo.
 */
export const UNREAD_PROMPT_NOTICE_DELAY_MS = 5_000;

// A timer can fire a little early, which would read the hold as still open.
const COMMIT_HOLD_EXPIRY_MARGIN_MS = 1_000;

// A turn parked on its PR flow can reach the release flow after a successor already
// has; its older markers must not overwrite the successor's newer card.
const releaseFlowEpochs = new WeakMap<object, number>();
function claimReleaseFlow(runner: object, epoch: number | undefined): boolean {
  if (epoch === undefined) return true;
  const latest = releaseFlowEpochs.get(runner);
  if (latest !== undefined && latest > epoch) return false;
  releaseFlowEpochs.set(runner, epoch);
  return true;
}

export async function executeAgentTurn(
  runner: SessionRunnerInterface | null,
  deps: SystemTurnDeps,
  agent: AgentProcess,
  input: TurnInput,
): Promise<void> {
  const { agentId, activity, sessionId, emit } = input;
  // Per ATTEMPT, not per turn: this function is re-entered by every retry with the prompt
  // the first attempt was given, and the card has moved since (docs/303 req 35). Read
  // before the closures below capture it, so the echo check compares what was submitted.
  const composePrompt = (): string => {
    const refreshed = readCardMode(deps, sessionId) === "none"
      ? dropStatusContextFromPrompt(input.prompt, input.statusContext)
      : refreshStatusContextInPrompt(input.prompt, input.statusContext, readStatusContext(deps, sessionId));
    // Added after the swap, whose offset is into `input.prompt`.
    return input.accountFailover
      ? withAccountFailoverNote(refreshed, buildAccountFailoverNote(input.accountFailover.stoppedTasks))
      : refreshed;
  };
  let prompt = composePrompt();
  // The prompt as spawned: a fork's replay leads its first one (docs/007 req 8).
  let submittedPrompt = prompt;
  // docs/333-idle-compaction piece 4 — a silent compaction is maintenance: it does not move the
  // session in the list, resolve-clear it, unmute it, or replace the last real turn's outcome.
  let maintenanceTurn = input.compact === true && input.silent === true;
  if (!maintenanceTurn) {
    if (input.continuesTurn) deps.listenerDeps.sessionManager.touchUnlessResolved(sessionId);
    else deps.listenerDeps.sessionManager.track(sessionId);
    if (deps.listenerDeps.sessionManager.setMuted(sessionId, null)) {
      deps.listenerDeps.sseBroadcast("session_list", {
        sessions: deps.listenerDeps.sessionManager.list(),
      });
    }
  }
  // docs/324-scheduled-sessions req 33 — a user turn makes a stopped or finished run active
  // again, and its end decides again. Before the restore below, since the drain reads the hold.
  const reopenStoppedOrFinishedRun = (): void => {
    try {
      const sessions = deps.listenerDeps.sessionManager;
      const run = sessions.get(sessionId);
      if (!run?.runFinishedAt && !run?.runStoppedAt) return;
      if (sessions.reopenRun(sessionId)) deps.listenerDeps.sseBroadcast("session_list", { sessions: sessions.list() });
    } catch (err) {
      console.error(`[turn] reopening the run ${sessionId} failed:`, err);
    }
  };
  const useStreaming = input.useStreaming ?? false;
  // Streaming alone is insufficient: some adapters emit final text after ending their process.
  const adoptsCliStartedTurns = useStreaming && (getAgentCapabilities(agentId)?.startsOwnTurns ?? false);
  const postTurn = input.postTurn ?? "commit-push";

  let agentErrored = false;
  let errorPathRuns = 0;
  let turnCompleteFired = false;
  let wasSuperseded = false;
  let takenByNextTurn = false;

  // Arm after PR/release pushes, preventing a plain push racing their force-push.
  let pendingPushArm: (() => void) | null = null;
  const armPendingPush = (): void => {
    const arm = pendingPushArm;
    pendingPushArm = null;
    if (!arm) return;
    try {
      arm();
    } catch (err) {
      console.error("[turn] arming the post-turn auto-push failed:", err);
    }
  };

  /*
    `agent_result` carries no identity, and a resident CLI starts turns of its own
    (docs/299-agent-settings-access req 8). So only "running" (the CLI works on this prompt)
    answers a result. A "queued" prompt may be behind a turn of the CLI's own, and
    from there no result can be told from another: it never acknowledges unless the CLI
    replays the prompt, and otherwise its notice rides the next turn.
  */
  // An adopted turn composed no prompt: the turn in flight is the one the next result ends.
  let ownTurn: "unsubmitted" | "queued" | "running" | "ended" = input.adopt ? "running" : "unsubmitted";
  let cliTurnPending = false;
  let resultsObserved = 0;

  /**
   * A pending turn of the CLI's own, or a result that passed while the submission was in
   * flight, may have taken this prompt's place.
   */
  const noteSubmissionAccepted = (resultsIntervened: boolean): void => {
    noteAgentHasPrompt();
    if (ownTurn !== "unsubmitted") return;
    ownTurn = cliTurnPending || resultsIntervened ? "queued" : "running";
  };

  // docs/329-user-steers-every-turn — what the user sent while no agent could read it goes
  // into the turn as soon as the turn takes messages.
  let turnAttempt: object | undefined;
  const offerWaitingMessages = (): void => {
    if (!runner || runner.queueLength === 0 || !turnTakesMessages(runner)) return;
    void deliverWaitingMessages(runner, deps).catch((err: unknown) => {
      console.error(`[turn] delivering the waiting messages of ${sessionId} failed:`, err);
    });
  };
  const noteAgentHasPrompt = (): void => {
    if (!runner || !noteTurnReady(runner, turnAttempt)) return;
    offerWaitingMessages();
  };

  const noteSubmitted = (): void => {
    if (runner) noteTurnSubmitted(runner);
    const settled = agent.submissionSettled?.();
    // A synchronous submission has landed when the call returns; a proxied one
    // has not, and a resident CLI can finish a turn of its own in that window.
    if (!settled) {
      noteSubmissionAccepted(false);
      return;
    }
    const resultsAtSubmission = resultsObserved;
    void (async () => {
      try {
        await settled;
        noteSubmissionAccepted(resultsObserved !== resultsAtSubmission);
      } catch {
        // A fresh spawn reports this as an agent error, which ends the turn. A prompt for a
        // resident process only logs it, so the claim would stay in setup with no agent
        // coming: say so, and let the runner find out whether a process is left.
        if (!runner) return;
        noteSubmissionRejected(runner, turnAttempt);
        void runner.verifyRunningState();
      }
    })();
  };

  /**
   * A turn the CLI began for itself makes a prompt that goes in behind it "queued". That is
   * decided when the submission is accepted; afterwards these events look the same as the
   * prompt's own turn. Not recorded on a process this prompt spawned, whose first output can
   * race the proxied submission.
   */
  const noteCliStartedTurn = (): void => {
    if (input.reuseExistingAgent !== true) return;
    cliTurnPending = true;
  };

  let promptEchoed = false;
  /**
   * The CLI echoing this prompt back is the one positive proof it has read it —
   * stronger than the worker's own answer to the submission, and it can arrive
   * first, so it does not wait for one. Only a turn already ended stays ended.
   */
  const notePromptReadBack = (text: string, messageId: string | undefined): void => {
    const echoed = text.trim();
    const exact = echoed === prompt.trim() || echoed === submittedPrompt.trim();
    if (!exact && !wrapsPrompt(echoed, submittedPrompt.trim())) return;
    promptEchoed = true;
    // docs/007 req 5 — the prompt's own echo comes first. Read behind a turn of the CLI's own,
    // the prompt is stored as a queued command under another id (measured on 2.1.300).
    if (messageId && !cliTurnPending && promptMessageId === undefined) {
      promptMessageId = messageId;
      stampPromptRow();
    }
    if (!exact) return;
    if (ownTurn === "ended") return;
    ownTurn = "running";
    noteAgentHasPrompt();
  };

  // Written once the listener keeps this attempt's conversation (`onConversationKept`); a
  // retry's stamp replaces it.
  let promptMessageId: string | undefined;
  let promptAnswered = false;
  const stampPromptRow = (): void => {
    const rowId = persistGuard.rowId;
    if (rowId === undefined || promptMessageId === undefined || !promptAnswered) return;
    try {
      deps.listenerDeps.chatHistoryManager.recordUserMessageAgentId(sessionId, rowId, promptMessageId);
    } catch (err) {
      console.error(`[turn] recording the prompt's message id for ${sessionId} failed:`, err);
    }
  };

  // Only the running turn is this prompt's. A queued one stays queued: the
  // result may have ended the turn the prompt went in behind, or a turn the CLI
  // started after it, or the prompt's own, and nothing here can tell them apart.
  const takeResultAttribution = (): boolean => {
    if (ownTurn !== "running") return false;
    ownTurn = "ended";
    return true;
  };

  const notePromptDelivered = (): void => {
    for (const delivery of input.noticeDeliveries ?? []) {
      try {
        delivery.delivered();
      } catch (err) {
        console.error(`[turn] a prompt-notice receipt for ${sessionId} threw:`, err);
      }
    }
  };

  /**
   * The mirror of `notePromptDelivered` (planning#609): puts back the takes of a prompt whose
   * submission was not confirmed. Idempotent, because the `done` handler also calls it before
   * the drain.
   *
   * At-least-once: a proxied submission can land after settlement, and the no-result retry
   * settles this attempt after its successor started with the same prompt. Both repeat a
   * notice rather than lose one. A retry that gave up returns the same `true` as one that
   * started a successor, and it must still repark.
   */
  const reparkUnsubmittedPrompt = (): void => {
    if (ownTurn !== "unsubmitted") return;
    for (const repark of input.promptReparks ?? []) repark.repark();
  };

  const settleTurn = (outcome: TurnOutcome): void => {
    if (turnCompleteFired) return;
    turnCompleteFired = true;
    reparkUnsubmittedPrompt();
    // Clear before notifying the supervisor, but never clear a successor or live retry.
    if (
      runner &&
      input.deliveryId !== undefined &&
      runner.activeDeliveryId === input.deliveryId &&
      !runner.running
    ) {
      runner.activeDeliveryId = undefined;
    }
    input.onTurnComplete?.(outcome);
  };

  // docs/324-scheduled-sessions req 31 — how this turn ended, persisted. The first terminal
  // reading wins; a retry that takes the turn over is a new executor and records its own.
  // Unlike the settlement, this also runs for a result that does not answer this turn's prompt.
  let turnEndRecorded = false;
  const recordTurnEnd = (outcome: LastTurnOutcome, detail?: string, emptyReason?: EmptyTurnReason): void => {
    if (turnEndRecorded || maintenanceTurn) return;
    turnEndRecorded = true;
    try {
      const { sessionManager, sseBroadcast } = deps.listenerDeps;
      const before = sessionManager.get(sessionId);
      const first = before?.lastTurnOutcome === undefined;
      sessionManager.setLastTurnOutcome(sessionId, outcome, emptyReason ?? null);
      // "Needs you" reads a run's outcome from its list row (req 31), and the run's finish,
      // which lists it too, need not change: an open PR already kept it unfinished.
      if (before?.scheduleId && before.lastTurnOutcome !== outcome) {
        sseBroadcast("session_list", { sessions: sessionManager.list() });
      }
      deps.onTurnEnd?.({
        sessionId,
        outcome,
        // An adopted turn was running before the restart; it records no submission of its own.
        submitted: input.adopt === true || ownTurn !== "unsubmitted",
        first,
        ...(detail ? { detail } : {}),
      });
    } catch (err) {
      console.error(`[turn] recording how the turn for ${sessionId} ended failed:`, err);
    }
  };
  let lastAgentError: Error | undefined;
  const isQuotaRefusal = (err: Error | undefined): boolean =>
    err !== undefined && (
      detectHardExhaustion(err.message) !== null
      || (err instanceof ProviderRouteUnavailableError
        && (input.attemptLedger ?? []).some((entry) => entry.failureKind === "quota"))
    );
  // The owner of an automatic turn can then wait for a stated reset (docs/306-quota-continuation).
  const erroredOutcome = (): TurnOutcome => {
    const refusals = lastAgentError instanceof ProviderRouteUnavailableError
      ? (input.attemptLedger ?? []).filter((entry) => entry.failureKind === "quota")
      : [];
    return refusals.length > 0 ? turnQuotaRefused(refusals.map((entry) => entry.resetAt)) : turnErrored();
  };

  // Any result on a reused process sets `receivedResult`, also one that ended a turn the CLI
  // started; only the result of this prompt completes this turn (docs/329-user-steers-every-turn).
  const ownResultSeen = (): boolean =>
    receivedResult && (input.reuseExistingAgent !== true || ownTurn === "ended");

  const promptUnread = (): boolean => ownTurn === "unsubmitted" || ownTurn === "queued";

  // `interrupted` tells a sender that the agent had the prompt; an unread one is delivered again.
  const endedWithoutOwnResult = (): TurnOutcome =>
    promptUnread()
      ? turnDropped("the agent process did not start on this prompt")
      : turnInterrupted("the agent process ended another turn before this prompt's result");

  // The drain can start the next turn before this one settles, and that turn clears the flag.
  let interruptedAtExit = false;
  const endedWithoutResult = (): TurnOutcome =>
    interruptedAtExit || (runner?.wasInterrupted ?? false)
      ? turnInterrupted("the turn was interrupted before it produced a result")
      : receivedResult
        ? endedWithoutOwnResult()
        : turnNoResult("agent process exited without producing a turn result");

  let ownResultStopped = false;
  let ownResultErrored = false;
  const completedOutcome = (): TurnOutcome =>
    ownResultStopped || ownResultErrored
      ? {
          ...TURN_COMPLETED,
          ...(ownResultStopped ? { stoppedByUser: true } : {}),
          ...(ownResultErrored ? { resultErrored: true } : {}),
        }
      : TURN_COMPLETED;

  const finishTurn = (): void => {
    if (turnCompleteFired) return;
    // Superseding resets wasInterrupted; the latched superseded flag must take precedence.
    settleTurn(
      // The watch that sent an adopted delivery would send it again beside the continuation.
      input.adopt === true && continuationRecorded
        ? turnInterrupted("ShipIt continues this work with a turn of its own")
        : agentErrored
        ? erroredOutcome()
        : ownResultSeen()
          ? completedOutcome()
          : wasSuperseded || takenByNextTurn
            ? ownTurn === "unsubmitted" || (input.reuseExistingAgent === true && promptUnread())
              ? turnDropped("a newer turn took the agent process before it read this prompt")
              : wasSuperseded
                ? turnInterrupted("a newer turn took the agent slot before this one finished")
                : endedWithoutResult()
            : endedWithoutResult(),
    );
  };

  // docs/322-question-holds-automatic-turns req 3 — a turn the user started is their response.
  // A turn adopted after a restart is not a new start, and an automatic one must not release
  // what holds it.
  forgetHeldTurn(deps.answerHold, input);
  if (input.automatic !== true && !input.adopt) {
    if (!input.keepsAnswerHold) publishAnswerHold(deps.answerHold, deps.listenerDeps, sessionId, false);
    // A Stop pressed while this turn set up is the user's last word; a retry of it counts too.
    if (!(runner && stoppedByUser(runner))) reopenStoppedOrFinishedRun();
    // req 4 — what the hold kept runs after this turn, from the queue it waits in now.
    if (runner && !input.keepsAnswerHold) requeueHeldTurns(runner);
  }
  retireRewindUndo(deps.listenerDeps.chatHistoryManager, sessionId);
  if (runner) {
    runner.running = true;
    runner.activeDeliveryId = input.deliveryId;
    // A new process holds none of the tasks an earlier, killed one reported; the
    // streaming flag below would show them again (planning#710).
    if (useStreaming && input.reuseExistingAgent !== true && input.adopt !== true) runner.clearBackgroundTasks();
    runner.isStreamingActive = useStreaming;
    resetRunnerTurnState(runner);
    if (input.adopt) adoptSavedRows(runner, deps.listenerDeps.chatHistoryManager, sessionId);
    noteCompactionTurn(runner, input.compact === true);
  }
  let turnPhase = runner ? currentTurnPhase(runner) : undefined;
  /** The next turn claimed the runner, but its executor has not started, so the epoch has not moved. */
  const newerTurnPrepares = (): boolean =>
    runner !== null && runner.running && turnInSetup(runner) && currentTurnPhase(runner) !== turnPhase;
  // Late predecessor exits must not finalize a successor's accumulator or history rows.
  let thisTurnEpoch = runner?.turnEpoch;
  const turnIsCurrent = (): boolean =>
    !runner || thisTurnEpoch === undefined || runner.turnEpoch === thisTurnEpoch;

  const userRepliedInTurn = (): boolean =>
    runner?.steeredMessages.some((s) =>
      s.delivered && s.automatic !== true && !sentBeforeReleaseCard(runner, s.sendOrder)) ?? false;

  const persistGuard: { done: boolean; rowId?: number } = input.persistGuard ?? { done: false };
  const persistUserMessageOnce = (sid: string): boolean => {
    if (persistGuard.done) return false;
    persistGuard.done = true;
    const rowId = input.persistUserMessage(sid);
    if (typeof rowId === "number") {
      persistGuard.rowId = rowId;
      stampPromptRow();
    }
    // Echo image URLs need the persisted row; the shared retry latch also prevents duplicate echoes.
    if (input.emitUserEcho) {
      emit({
        type: "system_user_message",
        sessionId: sid,
        text: input.userText,
        activity,
        ...(input.agentInterface ? { agentInterface: input.agentInterface } : {}),
        ...(input.messageOrigin ? { messageOrigin: input.messageOrigin } : {}),
        ...(input.userEcho?.clientRequestId ? { clientRequestId: input.userEcho.clientRequestId } : {}),
        ...(input.userEcho?.images ? { images: input.userEcho.images } : {}),
        ...(input.userEcho?.files ? { files: input.userEcho.files } : {}),
        ...(input.userEcho?.uploadPaths ? { uploadPaths: input.userEcho.uploadPaths } : {}),
        ...(input.userEcho?.userReview ? { userReview: input.userEcho.userReview } : {}),
        ...(input.userEcho?.whileAnswerWaits ? { whileAnswerWaits: true } : {}),
      });
    }
    return true;
  };

  let automaticRecoveryInProgress = false;
  /** Settles when the turn that a sign-in failure without recovery ended has run its terminal sequence. */
  let endedByAuthFailure: Promise<void> | null = null;
  // The listener already posted the card; a retry would fail the same way.
  let conversationNotFound = false;
  const recoveryRetryUsed = input.recoveryRetryUsed ?? input.isAuthRetry ?? false;
  const canRecoverAuth = !recoveryRetryUsed && !!deps.ensureAgentTokenFresh;
  // false surfaces sign-in. Do not return false merely because recovery has already started.
  let newerTurnHadClaim = false;
  const willRecoverAuth = (): boolean => {
    if (!canRecoverAuth) return false;
    automaticRecoveryInProgress = true;
    newerTurnHadClaim = newerTurnPrepares();
    if (newerTurnHadClaim) return true;
    // No process holds the slot until recovery ends, so a Stop is recorded as one during setup.
    if (runner) {
      reopenTurnSetup(runner);
      turnPhase = currentTurnPhase(runner);
    }
    return true;
  };
  // Through postTurnStep: a throw here would reject recoverAuth, whose caller neither
  // commits, nor retries, nor clears `running` (post-turn invariant 3).
  const finalizeAttemptOutput = (): Promise<void> =>
    postTurnStep("finalize-attempt-output", () => {
      if (runner) saveAttemptOutput(runner, deps.listenerDeps.chatHistoryManager, sessionId);
    });
  // No listener records it: `error` and `agent_result` stand down, and often neither comes.
  const markSessionErrored = (inHandover = false): Promise<void> =>
    postTurnStep("auth-error-flag", () => {
      // During a handover `maintenanceTurn` still describes the turn before.
      if (!runner || (maintenanceTurn && !inHandover)) return;
      runner.lastTurnErrored = true;
      deps.listenerDeps.sessionManager.setLastTurnErrored(sessionId, true);
    });
  const noteFailedSignIn = (): Promise<void> => {
    // The failed turn can be one that a background job started after this prompt's own result.
    if (!ownResultSeen()) agentErrored = true;
    return markSessionErrored(ownTurnIsOver);
  };
  // Recovery owns teardown after done stands down. Adoption must finish handing over its guards.
  const settleTurnWithoutRedispatch = async (surfaceFailure?: () => void): Promise<void> => {
    await settleHandovers();
    // Not for a turn the user stopped, which ended as they asked.
    if (surfaceFailure && !(runner?.wasInterrupted ?? false)) await noteFailedSignIn();
    settleTurnFacts();
    holdPostTurn();
    // Before the drain: the queued turn takes the notices of a prompt that never went in.
    reparkUnsubmittedPrompt();
    try {
      if (runner) runner.running = false;
      // Before the drain: the queued turn it starts must follow this turn's error.
      if (surfaceFailure) await postTurnStep("auth-error", surfaceFailure);
      await postTurnStep("drain", tryDrain);
      await postTurnStep("commit", runCommitAndPr);
      await postTurnStep("finished", emitFinishedIfIdle);
      await postTurnStep("continuation", runContinuation);
      finishTurn();
    } finally {
      releasePostTurn();
    }
  };
  /**
   * As above, when the turn before still hangs after its hold expired. That turn owns the memoized
   * drain and commit, so this one commits by itself and starts the queue without them.
   */
  const settleTurnBesideHungOne = async (surfaceFailure?: () => void): Promise<void> => {
    // Holds and a push of its own: the hung turn still ends the shared ones when it returns.
    const commitHold = runner?.beginTurnCommit();
    const lease = runner?.beginPostTurnWork();
    const cancelExpiry = whenCommitHoldExpires(() => { releaseQueueBehindCommit(); });
    let armPush: (() => void) | undefined;
    try {
      if (surfaceFailure && !(runner?.wasInterrupted ?? false)) await noteFailedSignIn();
      reparkUnsubmittedPrompt();
      if (runner) runner.running = false;
      if (surfaceFailure) await postTurnStep("auth-error", surfaceFailure);
      await postTurnStep("commit", async () => { await runCommit((arm) => { armPush = arm; }); });
      await postTurnStep("push", () => armPush?.());
      if (commitHold !== undefined) runner?.endTurnCommit(commitHold);
      releaseQueueBehindCommit();
      await postTurnStep("finished", emitFinishedIfIdle);
      finishTurn();
      await postTurnStep("continuation", runContinuation);
    } finally {
      cancelExpiry();
      if (lease !== undefined) runner?.endPostTurnWork(lease);
    }
  };
  /** Gives the prompt's own turn a terminal sequence, where one of the CLI's own used it up. */
  const rearmForOwnPrompt = async (): Promise<boolean> => {
    // The re-arm is for a turn the CLI started; here the prompt's own turn is the one that ends.
    const ownMaintenanceTurn = maintenanceTurn;
    void beginRearm("the prompt behind a cli-started turn failed sign-in");
    const handedOver = await handoversSettledInTime();
    maintenanceTurn = ownMaintenanceTurn;
    return handedOver;
  };
  /** Another turn has the session, or claims it: it is not this turn's to end or to retry in. */
  const newerTurnRuns = (failedEpoch: number | undefined): boolean =>
    newerTurnHadClaim
    || (runner !== null
      && (runner.turnEpoch !== failedEpoch || (runner.running && currentTurnPhase(runner) !== turnPhase)));
  /** The end of a turn whose sign-in was not repaired. Its output is final already. */
  const endAfterFailedRepair = async (surfaceFailure: () => void, failedEpoch: number | undefined): Promise<void> => {
    const handedOver = streamingPostTurnFired && !handoverPending() && !ownResultSeen() && !turnCompleteFired
      ? await rearmForOwnPrompt()
      : await handoversSettledInTime();
    if (newerTurnRuns(failedEpoch)) {
      settleFailedPrompt();
      return;
    }
    await (handedOver ? settleTurnWithoutRedispatch : settleTurnBesideHungOne)(surfaceFailure);
  };
  /** The session is a newer turn's, so only the prompt is settled. */
  const settleFailedPrompt = (): void => {
    if (!ownResultSeen()) agentErrored = true;
    finishTurn();
    // The newer turn can have ended while this turn's holds kept the queue closed.
    releaseQueueBehindCommit();
  };
  const recoverAuth = async (surfaceFailure: () => void): Promise<boolean> => {
    // Not `turnIsCurrent`: during a handover the executor still has the epoch of the turn before.
    const failedEpoch = runner?.turnEpoch;
    try {
      return await attemptAuthRecovery(surfaceFailure);
    } catch (err) {
      if (runner && runner.turnEpoch !== failedEpoch) {
        settleFailedPrompt();
        throw err;
      }
      // `done` and `error` stood down for recovery, so nothing else ends this turn.
      console.error(`[turn] auth recovery failed for ${sessionId}:`, err);
      recordTurnEnd("errored", "The agent's account could not authenticate.");
      await finalizeAttemptOutput();
      await endAfterFailedRepair(surfaceFailure, failedEpoch);
      return false;
    }
  };
  // The listener let go of the process, and a container runner then drops its `done`, so the turn
  // ends here. Whatever the killed process still sends no longer touches the turn or the runner.
  const endAfterAuthFailure = (surfaceFailure: () => void): void => {
    const inHandover = handoverPending();
    const resultEndedTurn = streamingPostTurnFired && !inHandover;
    // On a reused process that result can be of a turn before this prompt's own.
    if (resultEndedTurn && (ownResultSeen() || turnCompleteFired)) return;
    const failedEpoch = runner?.turnEpoch;
    if (runner && !newerTurnPrepares()) turnPhase = currentTurnPhase(runner);
    // `running` is false now, and a parent session that waits for this one reads the flag.
    const stopped = runner?.wasInterrupted ?? false;
    if (!stopped) {
      void markSessionErrored(inHandover);
      // Now, because the turn before can settle this prompt when it ends in a restart.
      if (ownTurn !== "ended" && !ownResultSeen()) agentErrored = true;
    }
    // Now, because the hold can expire during the handover and start the queued turn.
    reparkUnsubmittedPrompt();
    endedByAuthFailure = (async () => {
      // Before any wait: `running` is false, and the next turn must not start before the commit.
      // The turn before can still have the post-turn hold with its commit done, or hang past
      // its lease, so a second one of each.
      holdPostTurn();
      const handover = runner?.beginTurnCommit();
      const lease = runner?.beginPostTurnWork();
      const handedOver = await (resultEndedTurn ? rearmForOwnPrompt() : handoversSettledInTime());
      // A rebase step passes the hold, and the hold expires: a newer turn can run by now.
      if (runner && (runner.running || runner.turnEpoch !== failedEpoch)) {
        if (handover !== undefined) runner.endTurnCommit(handover);
        if (lease !== undefined) runner.endPostTurnWork(lease);
        releasePostTurn();
        releaseQueueBehindCommit();
        // Nothing else settles the prompt; the session's own state is the newer turn's.
        finishTurn();
        return;
      }
      if (handedOver) holdPostTurn();
      if (handover !== undefined) runner?.endTurnCommit(handover);
      if (lease !== undefined) runner?.endPostTurnWork(lease);
      recordTurnEnd((runner?.wasInterrupted ?? false) ? "ok" : "errored", "The agent could not authenticate.");
      await (handedOver ? settleTurnWithoutRedispatch : settleTurnBesideHungOne)(surfaceFailure);
      // A result during the handover drained while the second hold kept the queue closed.
      releaseQueueBehindCommit();
    })();
  };
  // Neither a turn the CLI started nor one adopted after a restart has its prompt here.
  const promptUnknown = (): boolean => servingAdoptedTurn || input.adopt === true;
  /**
   * The CLI started a turn after this prompt's result, so the prompt is not sent again. A result
   * alone does not say it: a prompt that fails sign-in can have an error result first.
   */
  let ownTurnIsOver = false;
  const attemptAuthRecovery = async (surfaceFailure: () => void): Promise<boolean> => {
    const failedEpoch = runner?.turnEpoch;
    let healed: boolean;
    try {
      // Heal this process's account. Force refresh: a revoked token can still have future expiry.
      if (capturedCredentialRoute?.providerRouteKind === "account") {
        healed = deps.ensureAgentTokenFresh
          ? await deps.ensureAgentTokenFresh(
              agentId, capturedCredentialRoute.providerRouteId, { force: true },
            )
          : false;
      } else if (capturedCredentialRoute) {
        healed = false;
        // Reserved secrets are not refresher-managed; the attempted heal is terminal here.
        if (capturedCredentialRoute.providerRouteId) {
          deps.listenerDeps.markCredentialRouteAuthFailed?.(capturedCredentialRoute.providerRouteId);
        }
      } else {
        healed = deps.ensureAgentTokenFresh
          ? await deps.ensureAgentTokenFresh(agentId, undefined, { force: true })
          : false;
      }
    } catch (err) {
      console.error("[turn] auth heal failed:", err);
      healed = false;
    }
    // Its rows are still this turn's until the executor of a newer turn starts.
    const epochMoved = (): boolean => runner !== null && runner.turnEpoch !== failedEpoch;
    if (healed && runner?.disposed) {
      console.log(`[turn] auth healed for ${sessionId}, but its runner is gone; not re-dispatching`);
      recordTurnEnd("errored", "The session was stopped before the turn could be tried again.");
      await finalizeAttemptOutput();
      await settleTurnWithoutRedispatch();
      return true;
    }
    if (!healed) {
      const policy = capturedRoutePolicy();
      if (
        !recoveryRetryUsed
        && !runner?.disposed
        && !promptUnknown()
        && !ownTurnIsOver
        && !newerTurnRuns(failedEpoch)
        && capturedCredentialRoute?.providerRouteKind === "account"
        && !!capturedCredentialRoute.providerRouteId
        && policy
        && !policy.stopsOnFailure
        && policy.vendorOwnedRecovery
      ) {
        const routeId = capturedCredentialRoute.providerRouteId;
        automaticRecoveryInProgress = true;
        // A missing credential can make ensureFresh return before it records auth_failed.
        deps.listenerDeps.onAgentAuthRequired?.(agentId, routeId);
        await finalizeAttemptOutput();
        // The retry does not wait for the turn before, whose late result would commit the retry's work.
        abandonHandover();
        await retryOnNextAccount(
          {
            routeId,
            label: deps.routeLabel?.(routeId) ?? routeId,
            providerMessage: "Authentication failed; this account must sign in again.",
            resetAt: null,
            failureKind: "auth",
          },
          true,
        );
        return true;
      }
      if (!epochMoved()) {
        recordTurnEnd("errored", "The agent's account could not authenticate.");
        // The settle can start a queued turn, which would take over these rows (planning#645).
        await finalizeAttemptOutput();
      }
      await endAfterFailedRepair(surfaceFailure, failedEpoch);
      return false;
    }
    // An adopted turn does not own input.prompt. Heal it, but never rerun its predecessor.
    const handedOver = await handoversSettledInTime();
    if (newerTurnRuns(failedEpoch)) {
      if (!epochMoved()) await finalizeAttemptOutput();
      // The prompt is not in the queue, and nothing else says that it did not finish.
      if (!turnCompleteFired && !maintenanceTurn && !ownResultSeen()) {
        await postTurnStep("overtaken-prompt-notice", () => {
          emitNoticePostTurn(
            emit,
            deps.listenerDeps.chatHistoryManager,
            sessionId,
            `ShipIt renewed the sign-in, but another turn started first, so this message was not finished: "${input.userText.slice(0, 80)}". Send it again if you still need it.`,
            "warn",
          );
        });
      }
      // Not `wasInterrupted`, here or in the notice: a Stop is the newer turn's by now.
      takenByNextTurn = true;
      finishTurn();
      releaseQueueBehindCommit();
      return true;
    }
    if (promptUnknown() || ownTurnIsOver) {
      console.log(
        `[turn] auth healed for ${sessionId}; adopted turn ends without re-dispatch (docs/140)`,
      );
      // Force the repaired token into the session; ordinary sync can retain a later-expiry dead copy.
      try {
        deps.repushSessionAgentToken?.(sessionId, agentId);
      } catch (err) {
        console.warn("[turn] adopted-turn 401-recovery token repush failed:", err);
      }
      // Before the notice, so its row lands after the output the kill cut short.
      await finalizeAttemptOutput();
      // An idle compaction has no work to continue.
      if (!maintenanceTurn || !handedOver) await postTurnStep("auth-stand-down", standDownAfterAuthHeal);
      await (handedOver ? settleTurnWithoutRedispatch : settleTurnBesideHungOne)();
      return true;
    }
    console.log(`[turn] auth healed for ${sessionId}; re-dispatching turn (quiet auth retry)`);
    try {
      deps.repushSessionAgentToken?.(sessionId, agentId);
    } catch (err) {
      console.warn("[turn] 401-recovery token repush failed:", err);
    }
    await finalizeAttemptOutput();
    const freshAgent = deps.agentFactory(agentId);
    if (runner) runner.setAgent(freshAgent);
    await executeAgentTurn(runner, deps, freshAgent, {
      ...input,
      isAuthRetry: true,
      recoveryRetryUsed: true,
      reuseExistingAgent: false,
      emitUserEcho: false,
      continuesTurn: true,
      keepsAnswerHold: !userRepliedInTurn(),
      persistGuard,
    });
    return true;
  };

  // Env preparation chooses the route; capture after it and before spawning.
  let capturedCredentialRoute:
    | Pick<SessionInfo, "providerRouteKind" | "providerRouteId">
    | undefined;

  let quotaRetryInProgress = false;
  let quotaRetryAgent: AgentProcess | undefined;
  const capturedRoutePolicy = (): CredentialFailurePolicy | undefined => {
    const captured = capturedCredentialRoute;
    if (!captured?.providerRouteKind || !captured.providerRouteId) return undefined;
    const profile = deps.routeProfile?.(captured.providerRouteKind, captured.providerRouteId);
    if (!profile) return undefined;
    return credentialFailurePolicyForRoute(agentId, profile.billingMode, profile.serviceId);
  };
  const quotaRetryAllowed = (): boolean =>
    !runner?.disposed
    && quotaRefusalCanFailOver(
      capturedRoutePolicy(),
      deps.listenerDeps.sessionManager.get(sessionId),
      servingCliStartedTurn(),
    );

  // planning#712 — where no replayed prompt can carry the failover note, the next turn does.
  const parkFailoverNotice = (notice: string): void => {
    try {
      deps.listenerDeps.sessionManager.appendPendingAgentNotice(sessionId, notice);
    } catch (err) {
      console.error(`[turn] parking the account failover notice for ${sessionId} failed:`, err);
    }
  };

  const retryOnNextAccount = async (
    entry: RefusedAttempt,
    consumeRecoveryBudget = false,
  ): Promise<void> => {
    console.log(
      `[turn] ${agentId} reported a quota refusal for ${sessionId} on ${entry.routeId}; `
      + "retrying on the next eligible credential",
    );
    // planning#712 — before the kill, and before the retry's turn start clears the list.
    const stoppedNow = useStreaming
      ? (runner?.backgroundTaskDescriptions ?? [])
      : [...trackedJobs.values()];
    // A note this CLI never echoed may be missing from the conversation the next one resumes.
    const carried = promptEchoed ? [] : (input.accountFailover?.stoppedTasks ?? []);
    const stoppedTasks = [...new Set([...carried, ...stoppedNow])];
    // The harness reads a compaction or a verbatim command only as the whole prompt.
    const promptIsCommand = input.compact === true || input.verbatimCommand === true;
    if (promptIsCommand) parkFailoverNotice(buildParkedFailoverNotice(stoppedTasks));
    // Stop the old process before reprovisioning its credential subtree.
    try {
      agent.kill();
    } catch {
      // Already gone.
    }
    const freshAgent = deps.agentFactory(agentId);
    quotaRetryAgent = freshAgent;
    if (runner) {
      runner.setAgent(freshAgent);
      runner.isStreamingActive = false;
      runner.residentRoute = undefined;
    }
    await executeAgentTurn(runner, deps, freshAgent, {
      ...input,
      ...(promptIsCommand ? {} : { accountFailover: { stoppedTasks } }),
      attemptLedger: [...(input.attemptLedger ?? []), entry],
      ...(consumeRecoveryBudget ? { recoveryRetryUsed: true } : {}),
      reuseExistingAgent: false,
      emitUserEcho: false,
      continuesTurn: true,
      keepsAnswerHold: !userRepliedInTurn(),
      persistGuard,
    });
  };

  const ledgerEntryFor = (
    providerMessage: string,
    detected: Parameters<typeof exhaustionLockoutUntil>[0],
  ): RefusedAttempt => {
    const routeId = capturedCredentialRoute?.providerRouteId ?? "unknown";
    // Internal fallback lockouts are not provider-reported reset times.
    const statedReset =
      detected.resetAt !== null && !Number.isNaN(Date.parse(detected.resetAt))
        ? new Date(Date.parse(detected.resetAt)).toISOString()
        : null;
    return {
      routeId,
      label: (routeId !== "unknown" ? deps.routeLabel?.(routeId) : undefined) ?? routeId,
      providerMessage: providerMessage.replace(/\s+/g, " ").trim().slice(0, 400),
      resetAt: statedReset,
      failureKind: "quota",
    };
  };

  // For the continuation. It can differ from `input`: a steer and the agent itself can change it.
  const modeNow = (): PermissionMode | undefined =>
    runner?.getAgent() === agent ? runner.appliedPermissionMode : input.permissionMode;
  // The runner forgets the mode when the process leaves its slot, so these run before the
  // listeners that empty the slot.
  let modeAtFailure = input.permissionMode;
  const noteModeAtFailure = (): void => {
    if (runner?.getAgent() === agent) modeAtFailure = runner.appliedPermissionMode;
  };
  agent.on("error", noteModeAtFailure);
  agent.on("auth_required", noteModeAtFailure);
  agent.on("done", noteModeAtFailure);
  const withMode = (mode: PermissionMode | undefined): { permissionMode?: PermissionMode } =>
    (mode ? { permissionMode: mode } : {});

  // At most one automatic continuation per stand-down; the wake runs after this turn's teardown.
  let continuationPending = false;
  let continuationRecorded = false;
  // A schedule and an issue rule read a refused first turn as a failed start, and an issue rule then
  // sends its prompt again. An error after the prompt went in is no failed start.
  const refusedOutcome = (): LastTurnOutcome =>
    input.adopt === true && continuationRecorded ? "errored" : "quota-refused";

  // A declined retry still needs an explanation, and quota text must not become a commit subject.
  const retireOnSpentAccount = (opts: {
    summaryIsTheNotice: boolean;
    permissionMode: PermissionMode | undefined;
    /** Error path only: the result path's bench is stamped by the listener. */
    benchUntil?: number;
  }): void => {
    if (opts.summaryIsTheNotice) {
      if (runner) runner.turnSummary = "";
      resultTurnSummary = "";
    }
    if (!servingCliStartedTurn()) return;
    if (!quotaRefusalCanFailOver(
      capturedRoutePolicy(),
      deps.listenerDeps.sessionManager.get(sessionId),
    )) return;
    const routeId = capturedCredentialRoute?.providerRouteId;
    // Behind both gates: a metered key is never benched, so the stamp cannot precede them.
    if (opts.benchUntil !== undefined) {
      deps.listenerDeps.markSessionAccountExhausted?.(sessionId, opts.benchUntil, routeId);
    }
    if (runner && (runner.disposed || runner.wasInterrupted || stoppedByUser(runner))) return;
    // A new conversation that never got its prompt: a continuation would not know its work.
    if (
      input.adopt === true && !agentAnswered
      && deps.listenerDeps.sessionManager.get(sessionId)?.agentSessionId === undefined
    ) return;
    // An idle compaction has no work to continue. During a handover the flag is still the turn before's.
    if (maintenanceTurn && rearmInFlight === null && gatedResults === 0) return;
    const label = routeId ? (deps.routeLabel?.(routeId) ?? routeId) : "This account";
    // The stand-down kills no process, so no background task stopped.
    parkFailoverNotice(FAILED_SUB_AGENTS_NOTICE);
    // The turn's prompt cannot be replayed, but ShipIt can start a turn of its own, so ask
    // the router before deciding what to tell the user (docs/306-quota-continuation, superseding docs/140).
    continuationRecorded = deps.recordStandDown !== undefined;
    continuationPending = deps.recordStandDown?.({
      sessionId,
      agentId,
      ...(routeId ? { benchedRouteId: routeId } : {}),
      ...withMode(opts.permissionMode),
    }).continues === true;
    const outcomeLog = continuationPending
      ? "the account is benched and ShipIt is continuing the work on another credential"
      : "the account is benched and no credential is free; ShipIt will resume when one is";
    // Req 2: the notice describes the credential, never which kind of turn was interrupted.
    const outcomeNotice = continuationPending
      ? "is continuing this work on another credential."
      : "will continue this work as soon as one of your credentials is free.";
    console.log(
      `[turn] ${agentId} reported a quota refusal for ${sessionId}`
      + `${routeId ? ` on ${routeId}` : ""} during a CLI-started turn; ${outcomeLog}`,
    );
    emitNoticePostTurn(
      (m) => { if (runner) runner.emitMessage(m); else emit(m); },
      deps.listenerDeps.chatHistoryManager,
      sessionId,
      `${label} is out of quota, so the agent stopped partway through this work. `
      + `ShipIt has set that account aside and ${outcomeNotice}`,
      "warn",
    );
  };

  // docs/140 Phase 6.13 — the 401 killed a turn whose prompt is not this executor's to re-run.
  // ShipIt continues the work with a turn of its own, and the transcript says why the
  // agent's output stops where it does.
  const standDownAfterAuthHeal = (): void => {
    // A Stop is the user's last word, so the turn ended as they asked.
    if (runner?.wasInterrupted) {
      recordTurnEnd("ok");
      return;
    }
    continuationPending =
      deps.recordStandDown?.({ sessionId, agentId, cause: "auth", ...withMode(modeAtFailure) }).continues === true;
    // A continuation is a new turn, which records how it ends.
    if (!continuationPending) {
      recordTurnEnd("errored", "A sign-in renewal stopped the agent partway through its work.");
    }
    const routeId = capturedCredentialRoute?.providerRouteId;
    const label = routeId ? (deps.routeLabel?.(routeId) ?? routeId) : "this account";
    // Not now means the manager resumes the session itself, so neither wording asks for a message.
    const outcomeLog = continuationPending
      ? "ShipIt is continuing the work"
      : "no credential is free; ShipIt will resume when one is";
    const outcomeNotice = continuationPending
      ? "The sign-in works again, and ShipIt is continuing the work."
      : "ShipIt will continue the work as soon as one of your credentials is free.";
    console.log(
      `[turn] the sign-in renewal for ${sessionId} stopped a CLI-started turn; ${outcomeLog}`,
    );
    emitNoticePostTurn(
      (m) => { if (runner) runner.emitMessage(m); else emit(m); },
      deps.listenerDeps.chatHistoryManager,
      sessionId,
      `ShipIt renewed the sign-in for ${label} while the agent was working, `
      + `which stopped it partway through this work. ${outcomeNotice}`,
      continuationPending ? "info" : "warn",
    );
  };

  // docs/342-transient-provider-retry — never the auth path: this only records a later continuation.
  let transientErrorNoted = false;
  const noteTransientProviderError = (errorText: string | undefined, permissionMode: PermissionMode | undefined): void => {
    if (transientErrorNoted || maintenanceTurn || input.compact === true || sawAuthRequired) return;
    if (runner?.disposed) return;
    if (!turnIsCurrent() || (runner && (runner.wasInterrupted || stoppedByUser(runner)))) return;
    // A queued message continues the session anyway, and would cancel the continuation.
    if ((runner?.queueLength ?? 0) > 0) return;
    const kind = transientProviderErrorKind(errorText);
    if (!kind || !deps.recordTransientProviderError) return;
    transientErrorNoted = true;
    try {
      const recorded = deps.recordTransientProviderError({
        sessionId, agentId, kind, deliveryId: input.deliveryId, ...withMode(permissionMode),
      });
      if (recorded) continuationRecorded = true;
    } catch (err) {
      console.error(`[turn] recording the temporary provider error of ${sessionId} failed:`, err);
    }
  };

  const runContinuation = async (): Promise<void> => {
    if (!continuationPending) return;
    continuationPending = false;
    // The runner's replacement is not ready for it; the sweep continues the session.
    if (runner?.disposed) return;
    // A turn that drained during teardown supersedes this one; the manager holds that rule.
    await deps.continueAfterStandDown?.(sessionId);
  };

  // While a quota retry is in progress, `done` stands down, so nothing else ends this turn.
  const endAfterFailedQuotaRetry = async (retryErr: unknown): Promise<void> => {
    // The refusal can be the text of a successful result, which must not settle as completed.
    agentErrored = true;
    recordTurnEnd("errored", retryErr instanceof Error ? retryErr.message : String(retryErr));
    settleTurnFacts();
    holdPostTurn();
    // Before the drain: the queued turn takes the notices of a prompt that never went in.
    reparkUnsubmittedPrompt();
    try {
      await postTurnStep("release-refused-process", () => {
        // The queued turn would go into a killed or never started process as into a resident one.
        const held = runner?.getAgent();
        if (!runner || !held || (held !== agent && held !== quotaRetryAgent)) return;
        // A retry that failed in its setup had taken the runner over from this turn.
        if (held === quotaRetryAgent) {
          thisTurnEpoch = runner.turnEpoch;
          turnPhase = currentTurnPhase(runner);
        }
        runner.isStreamingActive = false;
        runner.setAgent(null);
        runner.clearBackgroundTasks();
      });
      // Not left to the drain, which an earlier result of this process can have spent.
      if (runner && turnIsCurrent() && !newerTurnPrepares()) runner.running = false;
      await postTurnStep("drain", tryDrain);
      await postTurnStep("finished-sse", broadcastFinishedIfIdle);
      await postTurnStep("commit", runCommitAndPr);
      await postTurnStep("idle", signalIdleIfIdle);
      finishTurn();
    } finally {
      releasePostTurn();
    }
  };

  // A true return takes ownership of teardown; rejected retries must finish it themselves.
  const willRetryOnQuotaError = (err: Error): boolean => {
    // A late error of the refused process: the retry, or its failure, ends the turn.
    if (quotaRetryInProgress) return true;
    if (!turnIsCurrent()) return false;
    if (err instanceof ProviderRouteUnavailableError) return false;
    const exhausted = detectHardExhaustion(err.message);
    if (!exhausted) return false;
    if (!quotaRetryAllowed()) {
      // The same refusal, reported as an adapter error rather than a result. The stand-down
      // self-gates on adoption and on a metered key, and carries the bench because no
      // listener stamps one here. Synchronous by contract: a throw would take the
      // listener's error handling with it.
      try {
        retireOnSpentAccount({
          summaryIsTheNotice: false,
          permissionMode: modeAtFailure,
          benchUntil: exhaustionLockoutUntil(exhausted),
        });
      } catch (standDownErr) {
        console.error("[turn] quota stand-down on the error path failed:", standDownErr);
      }
      return false;
    }
    const refusedEntry = ledgerEntryFor(err.message, exhausted);
    try {
      deps.listenerDeps.markSessionAccountExhausted?.(
        sessionId,
        exhaustionLockoutUntil(exhausted),
        capturedCredentialRoute?.providerRouteId,
      );
      // The error listener has not persisted this output yet; save it before retry resets it.
      if (runner) saveAttemptOutput(runner, deps.listenerDeps.chatHistoryManager, sessionId);
    } catch (prepErr) {
      console.error("[turn] quota-retry preparation failed; leaving the turn to the error path:", prepErr);
      return false;
    }
    quotaRetryInProgress = true;
    void retryOnNextAccount(refusedEntry).catch(async (retryErr: unknown) => {
      console.error("[turn] quota retry from the error path failed:", retryErr);
      await endAfterFailedQuotaRetry(retryErr);
    });
    return true;
  };

  // Held rather than read from `input` at settlement: a CLI-started turn adopted here is
  // the agent's own work, and `servingAdoptedTurn` is false again by the time it settles.
  let harnessCommandTurn = input.harnessCommand === true;

  let receivedResult = false;
  // Distinct from `receivedResult`, which adoption retains from the predecessor so its
  // recovery semantics hold: this says THIS turn produced a result of its own.
  let sawOwnResult = false;

  // ---- docs/303 — status-card settlement (req 11–15, 38) ----
  // Read at the settlement rather than captured at turn start: the user can turn the
  // setting off mid-turn, and with it off the card is not ShipIt's to touch (req 21).
  // A process started with the cards off had no tool to write the card with
  // (docs/359-agent-cards-per-session req 7).
  const statusCardOn = (): boolean =>
    readCardMode(deps, sessionId) === "status" && statusCardSpawnValue(sessionId) !== "none";
  const statusDeps: SessionStatusDeps = { sessionManager: deps.listenerDeps.sessionManager };
  const storedStatus = () => deps.listenerDeps.sessionManager.get(sessionId)?.sessionStatus;

  let turnFacts: TurnStatusFacts | null = null;
  /**
   * The settlement's card write, so the drain can wait for it. Never rejects — the write
   * catches its own errors — so awaiting it cannot abandon the commit behind it
   * (invariant 3). Without the wait a queued successor's prompt could be composed before
   * the ask lands, and req 38's "the next turn's prompt" would be a turn later.
   */
  let statusCardSettled: Promise<void> = Promise.resolve();
  /**
   * Taken before the drain, because the drained successor resets the runner state these
   * read (docs/303 plan.md → Turn settlement). It CANNOT throw: its call sites are the
   * head of the terminal sequence, before the hold and outside `postTurnStep`, so a throw
   * would abandon the commit behind it (invariant 3), and the status read touches SQLite.
   */
  const settleTurnFacts = (): TurnStatusFacts => {
    if (turnFacts) return turnFacts;
    const cardOn = statusCardOn();
    const facts: TurnStatusFacts = {
      statusUpdated: runner?.statusUpdated ?? false,
      // Not `wasInterrupted`: that also latches on a user stop, and a stopped turn did the
      // session's work, so req 38 asks it for the card like any other (docs/303 plan.md).
      // docs/322 req 9 — read from the text: the card is posted after the drain.
      awaitingAnswer: (runner?.awaitingUserAnswer ?? false) || endsOnReleaseProposal(turnText()),
      // Not `receivedResult`: adoption keeps that from the predecessor on purpose, and a
      // crashed adopted turn produced no result of its own to judge.
      receivedResult: sawOwnResult,
      // Only when the result is this prompt's: a resident CLI can start a turn of its
      // own before the command is submitted, and that turn is work the card must report.
      harnessCommand: harnessCommandTurn && ownTurn !== "queued",
      // The Stop button and `killAgent` both latch this, and a crash does not: it is what
      // separates a turn the user ended from one that fell over (req 38).
      userStopped: runner?.wasInterrupted ?? false,
      writeSeq: 0,
    };
    // docs/322 — before the drain reads it. A turn that did not ask, and that the user did not
    // write into, leaves the hold to whatever the user does next.
    if (facts.awaitingAnswer) {
      publishAnswerHold(deps.answerHold, deps.listenerDeps, sessionId, true);
    } else if (runner && userRepliedInTurn()) {
      // req 3 — the agent read a reply of the user's inside an automatic turn. After a Stop the
      // held turns wait for the user's next turn.
      const released = publishAnswerHold(deps.answerHold, deps.listenerDeps, sessionId, false);
      if (released && !facts.userStopped) requeueHeldTurns(runner);
    }
    try {
      // Nothing to read while the feature is off, and nothing will be decided from it.
      if (cardOn) facts.writeSeq = storedStatus()?.writeSeq ?? 0;
    } catch (err) {
      console.error(`[turn] reading the status card for ${sessionId} failed:`, err);
    }
    turnFacts = facts;
    // req 36 — a harness command produced no work of the agent's own, so it neither marks
    // the card nor counts as a turn the card could have fallen behind.
    if (cardOn && !facts.harnessCommand) {
      statusCardSettled = settleSessionStatusCard(statusDeps, sessionId, {
        ifWriteSeq: facts.writeSeq,
        statusUpdated: facts.statusUpdated,
        // req 38 — the ask rides the next turn's prompt, so it is decided here and
        // dispatched nowhere: the card carries it until a call answers it.
        nudgePending: shouldCarryStatusNudge(facts),
      }).catch((err: unknown) => {
        console.error(`[turn] settling the status card for ${sessionId} failed:`, err);
      });
    }
    return facts;
  };

  deps.listenerDeps.sseBroadcast("session_agent_started", { sessionId, activity });
  // docs/316-done-sessions-return-memory req 11 — a row the sidebar cap left out returns while its agent works.
  deps.listenerDeps.sseBroadcast("session_list", { sessions: deps.listenerDeps.sessionManager.list() });

  // Before the listeners below, so `onError` can read the error that ended the turn.
  agent.on("error", (err: Error) => { lastAgentError = err; });
  // Also before them (docs/235 §9): a stopped process still sends a task notification, and
  // the listeners below adopt that as a new turn, which starts a new Stop record.
  let userStopSeen = false;
  agent.on("event", () => {
    if (!useStreaming && runner && stoppedByUser(runner)) userStopSeen = true;
  });

  wireAgentListeners(agent, runner, deps.listenerDeps, {
    isNewSession: input.isNewSession,
    persistUserMessage: persistUserMessageOnce,
    capturedSessionId: sessionId,
    getCapturedRouteId: () => capturedCredentialRoute?.providerRouteId,
    getCapturedRouteKind: () => capturedCredentialRoute?.providerRouteKind,
    getCapturedRoutePolicy: capturedRoutePolicy,
    isServingAdoptedTurn: () => servingCliStartedTurn(),
    ...(canRecoverAuth ? { willRecoverAuth, recoverAuth } : {}),
    isRecoveringAuth: () => automaticRecoveryInProgress || endedByAuthFailure !== null,
    endAfterAuthFailure,
    newerTurnPrepares,
    willRetryOnQuotaError,
    // No kill: the CLI exits by itself, and a kill can drop the `done` that ends the turn.
    onConversationNotFound: () => { conversationNotFound = true; },
    onConversationKept: () => {
      promptAnswered = true;
      stampPromptRow();
    },
    ...(input.permissionMode !== undefined ? { requestedPermissionMode: input.permissionMode } : {}),
    // An adapter error can be terminal without a later done event, even with an empty queue.
    onError: async () => {
      agentErrored = true;
      errorPathRuns += 1;
      const erroredEpoch = runner?.turnEpoch;
      const endHandoverHold = handoverPending() ? holdForHandover() : undefined;
      await settleHandovers();
      // The handover ends at whatever turn is current then, which can be a newer one.
      if (endHandoverHold) thisTurnEpoch = erroredEpoch;
      // After the handover, so the record belongs to the turn the error ended. A pending
      // docs/306 continuation is a new turn, which records how it ends.
      const quota = isQuotaRefusal(lastAgentError);
      if (!(quota && continuationPending)) {
        recordTurnEnd(quota ? refusedOutcome() : "errored", lastAgentError?.message);
      }
      if (!quota) {
        const message = lastAgentError?.message;
        noteTransientProviderError(transientProviderErrorKind(message) ? message : stderrProviderError, modeAtFailure);
      }
      settleTurnFacts();
      holdPostTurn();
      endHandoverHold?.();
      try {
        finishTurn();
        await postTurnStep("drain", tryDrain);
        await postTurnStep("commit", runCommitAndPr);
        // A quota refusal can reach the executor as an adapter error; continue from here too.
        await postTurnStep("continuation", runContinuation);
        } finally {
        releasePostTurn();      }
    },
    ...(input.useStreaming !== undefined ? { useStreaming: input.useStreaming } : {}),
    ...(adoptsCliStartedTurns ? { adoptsCliStartedTurns: true } : {}),
    ...(input.compact === true ? { compactionTurn: true } : {}),
    ...(maintenanceTurn ? { maintenanceTurn: true } : {}),
    ...(input.adopt === true ? { anchorUnknown: true } : {}),
  });

  if (!input.isNewSession) {
    if (persistUserMessageOnce(sessionId)) {
      input.afterUserMessagePersisted?.(sessionId);
    }
  }

  // Every terminal step must continue after failure, particularly the steps before commit.
  const postTurnStep = async (label: string, run: () => void | Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      console.error(`[turn] post-turn step "${label}" failed for ${sessionId} (continuing):`, err);
    }
  };

  // running becomes false before teardown ends; hold the runner against idle reclamation.
  let postTurnLease: number | undefined;
  // Released as soon as the local commit settles: a rewind waits on this, not on the push.
  let turnCommitHeld = false;
  let turnCommitHold = 0;
  let localCommitSettled = false;
  let commitHoldExpiry: ReturnType<typeof setTimeout> | null = null;
  const holdPostTurn = (): void => {
    if (!runner) return;
    postTurnLease ??= runner.beginPostTurnWork();
    // A late `done` re-enters after the commit, with only network work left. An adopted turn has
    // a commit of its own to hold, also under a lease taken before its handover.
    if (localCommitSettled || turnCommitHeld) return;
    turnCommitHeld = true;
    turnCommitHold = runner.beginTurnCommit();
    armCommitHoldExpiry();
  };
  // A one-shot process can run a turn of its own after its result, and outlast the holds from it.
  const holdPostTurnAfresh = (): void => {
    if (runner && postTurnLease !== undefined) {
      const lease = postTurnLease;
      postTurnLease = runner.beginPostTurnWork();
      runner.endPostTurnWork(lease);
    }
    if (runner && turnCommitHeld) {
      const hold = turnCommitHold;
      turnCommitHold = runner.beginTurnCommit();
      runner.endTurnCommit(hold);
      if (commitHoldExpiry) clearTimeout(commitHoldExpiry);
      armCommitHoldExpiry();
    }
    holdPostTurn();
  };
  const armCommitHoldExpiry = (): void => {
    commitHoldExpiry = setTimeout(onCommitHoldExpired, POST_TURN_HOLD_MAX_MS + COMMIT_HOLD_EXPIRY_MARGIN_MS);
    commitHoldExpiry.unref?.();
  };
  // Synchronous, like the release in `finishTurn`. A `none` turn's queue belongs to its driver.
  const releaseQueueBehindCommit = (): boolean => {
    if (!runner || postTurn === "none") return false;
    try {
      return releaseQueuedTurn(runner);
    } catch (err) {
      console.error(`[turn] releasing ${sessionId}'s queue behind the commit failed:`, err);
      return false;
    }
  };
  const releaseTurnCommit = (): void => {
    if (!turnCommitHeld || !runner) return;
    turnCommitHeld = false;
    if (commitHoldExpiry) clearTimeout(commitHoldExpiry);
    commitHoldExpiry = null;
    runner.endTurnCommit(turnCommitHold);
    // A dispatch that arrived while the hold was open queued behind it, after the drain passed.
    // Not while a drain of this turn's is in flight: it starts the successor itself, and a
    // second start would run two turns at once.
    if (drainSettled) releaseQueueBehindCommit();
  };
  // The hold expires without an event, so a commit that never settles — or a one-shot exit
  // that never arrives — would leave what queued behind it with no trigger.
  const onCommitHoldExpired = (): void => {
    commitHoldExpiry = null;
    if (!turnCommitHeld || !runner) return;
    // Another executor's hold moved the shared deadline, and its own timer is gone with it.
    if (runner.turnCommitPending) {
      armCommitHoldExpiry();
      return;
    }
    releaseQueueBehindCommit();
  };
  const releasePostTurn = (): void => {
    releaseTurnCommit();
    if (postTurnLease === undefined || !runner) return;
    const lease = postTurnLease;
    postTurnLease = undefined;
    runner.endPostTurnWork(lease);
  };

  let agentAnswered = false;
  agent.on("event", (event: AgentEvent) => {
    if (event.type === "agent_assistant" && !event.synthetic) agentAnswered = true;
  });

  let sawAuthRequired = false;
  agent.on("auth_required", () => { sawAuthRequired = true; });

  const stderrTail = createAgentStderrTail();
  // docs/342-transient-provider-retry — a process that dies without a result wraps this line in a
  // summary. Only the last stderr line counts, and only with no progress after it.
  let stderrProviderError: string | undefined;
  agent.on("log", (source: string, text: string) => {
    stderrTail.record(source, text);
    if (!source.endsWith("stderr")) return;
    // A streaming CLI's chunk can hold several lines.
    const last = text.split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
    if (last !== undefined) stderrProviderError = transientProviderErrorKind(last) ? last : undefined;
  });
  agent.on("event", () => { stderrProviderError = undefined; });

  // docs/235-agent-self-wake-liveness §9 — a one-shot CLI stops the jobs that still run about
  // 5 s after its result, then exits. A job that ends in that window gets a turn of the CLI's
  // own, and that turn's result takes the reading again.
  let trackedJobs = new Map<string, string>();
  let jobsRunningAtResult = new Map<string, string>();
  // Work that the user's Stop or force-kill ended is not reported.
  const forgetJobsIfStopped = (): void => {
    if (userStopSeen || (runner !== null && stoppedByUser(runner))) jobsRunningAtResult = new Map();
  };
  const reportStoppedJobs = async (mayWake: boolean): Promise<void> => {
    const jobs = [...jobsRunningAtResult.values()];
    jobsRunningAtResult = new Map();
    if (jobs.length === 0) return;
    console.log(
      `[turn] the one-shot agent process for ${sessionId} ended with ${jobs.length} background `
      + "job(s) still running",
    );
    await deps.reportStoppedBackgroundJobs?.({
      sessionId, jobs, deliveryId: input.deliveryId, mayWake,
    });
  };

  // The successor owns teardown. Release this turn's hold and arm any already-made commit, unless
  // `handleResult` still runs the rest of the turn: it does both itself, after its pull request and
  // release steps.
  agent.on("superseded", () => {
    if (automaticRecoveryInProgress || endedByAuthFailure || quotaRetryInProgress) return;
    wasSuperseded = true;
    finishTurn();
    if (useStreaming ? !streamingSequenceRuns : commitPromise === null) {
      releasePostTurn();
      armPendingPush();
    }
    // The runner drops a displaced process's `done`, so the report cannot wait for it. This
    // turn's work can be uncommitted here, so the report must not start a turn.
    forgetJobsIfStopped();
    void postTurnStep("stopped-background-jobs", () => reportStoppedJobs(false));
  });

  // The next turn removes these listeners, so a turn that has not settled can only settle
  // here. Its post-turn work goes on.
  agent.on("reused", () => {
    takenByNextTurn = true;
    finishTurn();
  });

  let turnStartHeadHash: string | null = input.turnStartHeadHash;

  let tokenSyncFired = false;
  const trySyncToken = (): void => {
    if (tokenSyncFired) return;
    tokenSyncFired = true;
    deps.finalizeAgentEnv?.(sessionId, agentId, capturedCredentialRoute);
  };

  let resultTurnSummary: string | null = null;
  // The release flow runs after the drain, and a drained or adopted successor resets
  // `accumulatedText`; without this snapshot the finished turn's markers are lost.
  let resultTurnText: string | null = null;
  const snapshotTurnText = (): void => {
    if (runner && resultTurnText === null && turnIsCurrent()) resultTurnText = runner.accumulatedText;
  };
  const turnText = (): string => {
    if (!runner) return "";
    return turnIsCurrent() ? runner.accumulatedText : (resultTurnText ?? "");
  };
  let servingAdoptedTurn = false;
  // Adoption already counts while its async handover still awaits the predecessor's teardown. So does
  // a turn adopted after a restart: here, too, no prompt is held that could be sent again.
  const servingCliStartedTurn = (): boolean =>
    promptUnknown() || rearmInFlight !== null || gatedResults > 0;

  let drainFired = false;
  // Fired vs. settled: the flag is set before the commit this awaits, so only `drainSettled`
  // says the local commit has happened and no drain of this turn's is still to come.
  let drainSettled = false;
  const tryDrain = async (): Promise<void> => {
    if (drainFired) return;
    drainFired = true;
    // An adopted CLI turn re-arms the drain, and the previous turn's settled flag is not its own.
    drainSettled = false;
    snapshotTurnText();
    try {
      // Before the successor's prompt is composed, so it carries what this turn settled.
      await statusCardSettled;
      if (!turnIsCurrent() || newerTurnPrepares()) return;
      if (runner) runner.running = false;
      if (postTurn === "none") return;
      // Commit locally before a queued turn can reset the tree. Network flows stay after drain.
      if ((runner?.queueLength ?? 0) > 0) await commitOnce();
      // A CLI-started turn can take ownership during the commit await. So can a turn that a
      // release started — the hold's expiry, or an earlier turn's late commit — and that one
      // is still in setup, so only its claim on `running`, cleared just above, shows it.
      if (!turnIsCurrent() || runner?.running) return;
      // A queued turn can fail in setup, and nothing else starts what waits behind it.
      let failed = false;
      for (;;) {
        const waiting = [...(runner?.messageQueue ?? [])];
        try {
          await input.drainNext();
          break;
        } catch (err) {
          console.error(`[turn] a queued turn of ${sessionId} failed to start:`, err);
          if (!turnIsCurrent() || runner?.running) return;
          failed = true;
          // With nothing taken from the queue, the next try would fail the same way.
          if (waiting.every((entry) => runner?.messageQueue.includes(entry))) break;
        }
      }
      // The failed turn can have held `running` past this turn's own finished step.
      if (failed) broadcastFinishedIfIdle();
    } finally {
      drainSettled = true;
    }
  };

  const runCommit = async (
    deferPushArm = (arm: () => void): void => { pendingPushArm = arm; },
  ): Promise<string | null> => {
    if (postTurn === "none") return null;
    if (!runner?.sessionDir) return null;
    // Live text includes late Codex completion; after adoption, use this turn's saved summary.
    const summarySource = turnIsCurrent() ? runner.turnSummary : (resultTurnSummary ?? runner.turnSummary);
    const summary = summarySource.split("\n")[0]?.slice(0, 120) || activity || "Agent turn";
    try {
      if (deps.commitTurn) {
        return await deps.commitTurn({
          sessionDir: runner.sessionDir,
          sessionId,
          summary,
          turnStartHeadHash,
          runner,
          emit,
          deferPushArm,
        });
      }
      // Minimal setups bypass postTurnCommit, so they need the same auto-commit gate here.
      if (!sessionAutoCommitAllowed(deps.listenerDeps.sessionManager, sessionId)) return null;
      const result = await deps.autoCommit(runner.sessionDir, summary);
      if (result.hookFailure) {
        emitNoticePostTurn(
          emit,
          deps.listenerDeps.chatHistoryManager,
          sessionId,
          formatCommitHookNotice(result.hookFailure),
          "warn",
        );
      }
      if (result.unreadable) {
        emitNoticePostTurn(
          emit,
          deps.listenerDeps.chatHistoryManager,
          sessionId,
          formatUnreadableWorkspaceNotice(result.unreadable, { committed: result.commitHash !== null }),
          "warn",
        );
      }
      if (result.secretFindings.length > 0) {
        emitNoticePostTurn(
          emit,
          deps.listenerDeps.chatHistoryManager,
          sessionId,
          formatSecretScanNotice(result.secretFindings),
          "warn",
        );
      }
      if (result.conflictedFiles.length > 0 || result.rebaseInProgress) {
        emitNoticePostTurn(
          emit,
          deps.listenerDeps.chatHistoryManager,
          sessionId,
          formatUnresolvedConflictNotice({
            conflictedFiles: result.conflictedFiles,
            rebaseInProgress: result.rebaseInProgress,
          }),
          "warn",
        );
      }
      if (!result.commitHash) return null;
      emit({ type: "git_committed", hash: result.commitHash, message: summary });
      deps.scheduleAutoPush(runner.sessionDir, sessionId);
      if (result.parentHash) {
        runner.pendingCommitLink = { commitHash: result.commitHash, parentCommitHash: result.parentHash };
        const updatedId = deps.listenerDeps.chatHistoryManager.updateLastMessage(sessionId, {
          commitHash: result.commitHash,
          parentCommitHash: result.parentHash,
        });
        if (updatedId !== null) {
          runner.pendingCommitLink = null;
          const messageIndex = deps.listenerDeps.chatHistoryManager.indexOfMessageId(sessionId, updatedId);
          if (messageIndex >= 0) {
            emit({
              type: "commit_linked",
              messageIndex,
              commitHash: result.commitHash,
              parentCommitHash: result.parentHash,
            });
          }
        }
      }
      return result.commitHash;
    } catch (err) {
      console.error("[turn] auto-commit failed:", err);
      return null;
    }
  };

  // Memoize promises, not results, so concurrent terminal paths join the same work.
  let commitPromise: Promise<string | null> | null = null;
  const commitOnce = (): Promise<string | null> =>
    (commitPromise ??= runCommit().finally(() => {
      localCommitSettled = true;
      releaseTurnCommit();
    }));

  const runCommitAndPrInner = async (): Promise<void> => {
    if (postTurn === "none") return;
    try {
      await runPostTurnFlows();
    } finally {
      armPendingPush();
    }
    // Before idle, whose listeners use the container the restart replaces (docs/321).
    const runRequestedRestart = deps.runRequestedRestart;
    if (runner && runRequestedRestart) {
      await postTurnStep("requested-restart", () =>
        runRequestedRestart({ sessionId, runner, turnIsCurrent, settle: finishTurn }));
    }
    // docs/324-agent-requested-compaction — before idle too: the compaction turn it starts
    // keeps idle's remediation behind it.
    const runRequestedCompaction = deps.runRequestedCompaction;
    if (runner && runRequestedCompaction) {
      await postTurnStep("requested-compaction", () =>
        runRequestedCompaction({ sessionId, runner, turnIsCurrent, settle: finishTurn }));
    }
  };

  const runPostTurnFlows = async (): Promise<void> => {
    const commitHash = await commitOnce();
    if (commitHash && runner) {
      try {
        await deps.postTurnPrFlow?.(sessionId, runner.sessionDir, commitHash, emit);
      } catch (err) {
        console.error("[turn] pr-lifecycle flow failed:", err);
      }
    }
    // A reset to base can clear a merged card without creating a commit.
    if (runner && deps.postTurnReArmReset) {
      try {
        await deps.postTurnReArmReset(sessionId, runner.sessionDir, emit);
      } catch (err) {
        console.error("[turn] pr re-arm (reset) flow failed:", err);
      }
    }
    if (runner && deps.postTurnReleaseFlow) {
      if (!claimReleaseFlow(runner, thisTurnEpoch)) {
        console.log(`[turn] release flow skipped for ${sessionId}: a newer turn already ran it`);
        return;
      }
      try {
        // Codex can send its last text after the result, so settlement did not see the proposal.
        if (turnIsCurrent() && !turnFacts?.awaitingAnswer && endsOnReleaseProposal(turnText())) {
          publishAnswerHold(deps.answerHold, deps.listenerDeps, sessionId, true);
        }
        await deps.postTurnReleaseFlow(sessionId, runner.sessionDir, turnText(), emit);
      } catch (err) {
        console.error("[turn] release flow failed:", err);
      }
    }
  };

  let commitAndPrPromise: Promise<void> | null = null;
  const runCommitAndPr = (): Promise<void> => (commitAndPrPromise ??= runCommitAndPrInner());

  // Update viewers before slow PR work; a drained successor suppresses finished/started flicker.
  const broadcastFinishedIfIdle = (): void => {
    if (runner?.running) return;
    deps.listenerDeps.sseBroadcast("session_agent_finished", { sessionId });
  };

  // Idle triggers remediation, so it must follow commit/PR work.
  const signalIdleIfIdle = (): void => {
    if (runner?.running) return;
    // A turn that ended meanwhile is not committed yet; idle comes after it.
    if (handoverHolds.size > 0) return;
    runner?.onAgentFinished();
  };

  const emitFinishedIfIdle = (): void => {
    broadcastFinishedIfIdle();
    signalIdleIfIdle();
  };

  let streamingPostTurnFired = false;
  let streamingPostTurn: Promise<void> | null = null;
  let streamingSequenceRuns = false;

  // Keep receivedResult/turnCompleteFired: adoption must not retry or settle the original prompt.
  const rearmForCliStartedTurn = async (reason: string): Promise<void> => {
    // Sample before awaiting teardown; the adopted CLI can move HEAD while the PR flow runs.
    const headAtAdoption: { value: string | null } = { value: null };
    await postTurnStep("read-head-at-adoption", async () => {
      headAtAdoption.value = (await input.readTurnStartHeadHash?.()) ?? null;
    });
    await postTurnStep("await-post-turn", () => streamingPostTurn ?? Promise.resolve());
    if (!streamingPostTurnFired) return;
    console.log(`[turn] ${reason} for ${sessionId}; re-arming the post-turn flow`);
    servingAdoptedTurn = true;
    tokenSyncFired = false;
    drainFired = false;
    streamingPostTurnFired = false;
    streamingPostTurn = null;
    turnStartHeadHash = headAtAdoption.value;
    commitPromise = null;
    localCommitSettled = false;
    commitAndPrPromise = null;
    resultTurnSummary = null;
    resultTurnText = null;
    // The adopted turn is a turn of its own: it settles its own facts and is decided afresh.
    turnFacts = null;
    turnEndRecorded = false;
    sawOwnResult = false;
    harnessCommandTurn = false;
    maintenanceTurn = false;
    transientErrorNoted = false;
    continuationRecorded = false;
    thisTurnEpoch = runner?.turnEpoch;
  };

  // An adopted turn can finish before handover; every terminal path must wait for this promise.
  let rearmInFlight: Promise<void> | null = null;
  // Results that arrive during a handover settle one at a time, in arrival order.
  let resultGate: Promise<void> = Promise.resolve();
  let gatedResults = 0;
  // Newest CLI turn that began while a result was gated. A gated result's handover can end
  // at a later turn and then step back to its own epoch, so this is owed until reached.
  let owedEpoch: number | undefined;
  const adoptionOwed = (): boolean =>
    owedEpoch !== undefined && thisTurnEpoch !== undefined && owedEpoch > thisTurnEpoch;
  const beginRearm = (reason: string): Promise<void> => {
    if (!useStreaming) return Promise.resolve();
    if (gatedResults > 0 && runner) owedEpoch = runner.turnEpoch;
    if (rearmInFlight) return rearmInFlight;
    if (!streamingPostTurnFired) return Promise.resolve();
    const pending = rearmForCliStartedTurn(reason).finally(() => {
      if (rearmInFlight === pending) rearmInFlight = null;
    });
    rearmInFlight = pending;
    return pending;
  };

  // Terminal paths run as the newest turn, so every earlier handover and result must settle first.
  const settleHandovers = async (): Promise<void> => {
    for (;;) {
      if (rearmInFlight) await rearmInFlight;
      else if (gatedResults > 0) await resultGate;
      else if (adoptionOwed() && streamingPostTurnFired) await beginRearm("cli-started turn ended without a result");
      else return;
    }
  };

  const handoverPending = (): boolean => rearmInFlight !== null || gatedResults > 0 || adoptionOwed();
  const newerTurnClaimedAfterAuthFailure = (): boolean =>
    (automaticRecoveryInProgress || endedByAuthFailure !== null)
    && runner !== null && currentTurnPhase(runner) !== turnPhase;
  /** Another executor's hold can move the shared deadline, as in `onCommitHoldExpired`. */
  const whenCommitHoldExpires = (run: () => void): (() => void) => {
    let timer: ReturnType<typeof setTimeout>;
    const arm = (): void => {
      timer = setTimeout(() => {
        if (runner?.turnCommitPending) arm();
        else run();
      }, POST_TURN_HOLD_MAX_MS + COMMIT_HOLD_EXPIRY_MARGIN_MS);
      timer.unref?.();
    };
    arm();
    return () => { clearTimeout(timer); };
  };
  /**
   * For a turn that ended while the one before it still runs its sequence: `running` is false, and
   * nothing else says that the work is not committed. A sequence that hangs does not hold the queue
   * past the hold's deadline. A result and an error of one turn share one hold. Returns the release,
   * which only the first call does, and which starts the queue unless a commit is pending.
   */
  const handoverHolds = new Set<(startQueue?: boolean) => boolean>();
  let lastHandoverHold: { epoch: number; end: (startQueue?: boolean) => boolean } | undefined;
  const holdForHandover = (): ((startQueue?: boolean) => boolean) => {
    if (!runner) return () => false;
    if (lastHandoverHold?.epoch === runner.turnEpoch) return lastHandoverHold.end;
    const commitHold = runner.beginTurnCommit();
    const lease = runner.beginPostTurnWork();
    const cancelExpiry = whenCommitHoldExpires(() => {
      // After a failed sign-in, that path commits first and starts the queue itself.
      if (!automaticRecoveryInProgress && endedByAuthFailure === null) releaseQueueBehindCommit();
    });
    const end = (startQueue = true): boolean => {
      if (!handoverHolds.delete(end)) return false;
      cancelExpiry();
      runner.endTurnCommit(commitHold);
      runner.endPostTurnWork(lease);
      if (startQueue && !runner.turnCommitPending) releaseQueueBehindCommit();
      return true;
    };
    handoverHolds.add(end);
    lastHandoverHold = { epoch: runner.turnEpoch, end };
    return end;
  };
  let handoverAbandoned = false;
  /** The gated results do nothing more: whoever abandons the handover commits their work. */
  const abandonHandover = (): void => {
    handoverAbandoned = true;
    for (const end of handoverHolds) end(false);
  };
  /** False when the turn before still hangs at the moment its post-turn hold expires. */
  const handoversSettledInTime = async (): Promise<boolean> => {
    if (!handoverPending()) return true;
    let cancel = (): void => {};
    const expired = new Promise<void>((resolve) => {
      cancel = whenCommitHoldExpires(() => {
        abandonHandover();
        resolve();
      });
    });
    try {
      await Promise.race([settleHandovers(), expired]);
    } finally {
      cancel();
    }
    return !handoverAbandoned;
  };

  agent.on("event", async (event: AgentEvent) => {
    if (event.type === "agent_background_tasks") {
      if (!useStreaming) trackedJobs = new Map(event.tasks.map((t) => [t.id, t.description ?? t.id]));
      return;
    }
    if (event.type === "agent_self_wake") {
      if (event.taskId && event.status === "completed") jobsRunningAtResult.delete(event.taskId);
      if (endedByAuthFailure) return;
      if (ownResultSeen()) ownTurnIsOver = true;
      noteCliStartedTurn();
      offerWaitingMessages();
      await beginRearm("self-wake");
      return;
    }
    if (event.type === "agent_user_replay") {
      notePromptReadBack(event.text, event.messageId);
      return;
    }
    if (event.type === "agent_assistant") {
      if (!adoptsCliStartedTurns) return;
      if (!event.parentToolUseId) {
        if (ownResultSeen()) ownTurnIsOver = true;
        noteCliStartedTurn();
        offerWaitingMessages();
        await beginRearm("cli-started turn");
      }
      return;
    }
    if (event.type !== "agent_result") return;
    // As for `done`: recovery decides how this turn ends.
    if (automaticRecoveryInProgress || endedByAuthFailure) return;
    // Which turn this result ends is decided by the order events arrived in, so
    // it is taken BEFORE yielding: the await below can span a replay or a wake,
    // and a result must not answer a turn that began while it was waiting.
    resultsObserved += 1;
    // A displaced process made its report; a local runner still delivers its later results.
    if (!useStreaming && !wasSuperseded) jobsRunningAtResult = new Map(trackedJobs);
    const answersThisPrompt = takeResultAttribution();
    // A process spawned for this prompt ends the prompt's turn with its first result, also
    // when that result comes before the worker's answer to the submission. Settling is all
    // it may do then: the notices of the prompt are acknowledged only by `answersThisPrompt`.
    const settlesThisTurn = answersThisPrompt
      || (input.reuseExistingAgent !== true && input.adopt !== true && resultsObserved === 1);
    const endedMode = modeNow();
    // An owed adoption: the turn began while an earlier result waited, and has had no handover yet.
    if (rearmInFlight === null && gatedResults === 0 && !adoptionOwed()) {
      // Capture before an await lets adoption reset the live summary.
      if (runner && resultTurnSummary === null) resultTurnSummary = runner.turnSummary;
      snapshotTurnText();
      await handleResult(event, answersThisPrompt, settlesThisTurn, endedMode);
      return;
    }
    // A handover ends at whatever turn is current then, which may already be a later one.
    const endedEpoch = runner?.turnEpoch;
    const endedSummary = runner?.turnSummary ?? "";
    const endedText = runner?.accumulatedText ?? "";
    const previous = resultGate;
    let openGate = (): void => {};
    resultGate = new Promise<void>((resolve) => { openGate = resolve; });
    gatedResults += 1;
    const endHandoverHold = holdForHandover();
    try {
      await previous;
      for (let pending = rearmInFlight; pending !== null; pending = rearmInFlight) await pending;
      // The previous result's flow already fired, so this turn needs a handover of its own.
      if (streamingPostTurnFired) await beginRearm("cli-started turn ended during a handover");
      // After a failed sign-in, the turn that has the workspace by now commits these edits too.
      if (handoverAbandoned || newerTurnClaimedAfterAuthFailure()) return;
      thisTurnEpoch = endedEpoch;
      resultTurnSummary ??= endedSummary;
      resultTurnText ??= endedText;
      await handleResult(event, answersThisPrompt, settlesThisTurn, endedMode, endHandoverHold);
    } finally {
      gatedResults -= 1;
      openGate();
      // Only where the result was not handled, so nothing else signals idle.
      if (endHandoverHold()) signalIdleIfIdle();
    }
  });

  /**
   * planning#222 — a successful turn of this prompt that left no reply and no tool call. Judged
   * only where the harness reports the turn's model calls: without the count, a CLI that never
   * asked the model cannot be told from a model that returned nothing.
   */
  const emptyTurnReason = (
    event: Extract<AgentEvent, { type: "agent_result" }>,
  ): EmptyTurnReason | null => {
    if (event.numTurns === undefined) return null;
    if (!runner || !turnIsCurrent() || servingCliStartedTurn()) return null;
    if (!resultIsTheAgentsOwn(event)) return null;
    if (runner.accumulatedText.trim() || runner.turnSummary.trim() || runner.accumulatedToolUse.length > 0) return null;
    if (runner.wasInterrupted || stoppedByUser(runner)) return "stopped";
    if (input.compact === true || harnessCommandTurn) return "compaction";
    // The CLI answers a slash command itself and need not echo it.
    if (!promptEchoed && !slashCommandTurn() && getAgentCapabilities(agentId)?.echoesPrompt) return "prompt-not-echoed";
    if (event.numTurns === 0) return "no-model-call";
    return "model-returned-nothing";
  };
  const slashCommandTurn = (): boolean => submittedPrompt.trimStart().startsWith("/");

  // Synchronous, so the result keeps its place before `done`; it never throws (post-turn invariant 3).
  const noticeEmptyTurn = (reason: EmptyTurnReason): void => {
    const notice = EMPTY_TURN_NOTICES[reason];
    if (!notice || !runner || slashCommandTurn()) return;
    try {
      emitNoticeInTurn(runner, sessionId, notice, deps.listenerDeps.chatHistoryManager, "warn");
    } catch (err) {
      console.error(`[turn] ${sessionId}: the notice about the empty turn failed:`, err);
    }
  };

  const tellEmptyTurn = (reason: EmptyTurnReason, event: Extract<AgentEvent, { type: "agent_result" }>): void => {
    console.log(
      `[turn] ${sessionId}: the turn ended with no reply and no tool call (${reason}; `
      + `numTurns=${event.numTurns ?? "unknown"}, origin=${event.origin ?? "none"})`,
    );
    if (reason !== "prompt-not-echoed") {
      noticeEmptyTurn(reason);
      return;
    }
    const timer = setTimeout(() => {
      if (promptEchoed) {
        console.log(`[turn] ${sessionId}: the agent CLI read the prompt after it ended the turn`);
        return;
      }
      // The notice must not land in the place of a later turn. A disposed runner cannot tell
      // whether its replacement started one, so it gives the notice up; the reason is stored.
      if (!runner || runner.disposed || !turnIsCurrent() || runner.running) {
        console.log(`[turn] ${sessionId}: no notice for the unread prompt, as the session has moved on`);
        return;
      }
      noticeEmptyTurn(reason);
    }, UNREAD_PROMPT_NOTICE_DELAY_MS);
    timer.unref?.();
  };

  const handleResult = async (
    event: Extract<AgentEvent, { type: "agent_result" }>,
    answersThisPrompt: boolean,
    settlesThisTurn: boolean,
    endedMode: PermissionMode | undefined,
    onHeld?: () => void,
  ): Promise<void> => {
    receivedResult = true;
    sawOwnResult = true;
    if (settlesThisTurn) {
      ownResultStopped = runner?.wasInterrupted ?? false;
      ownResultErrored = !resultIsTheAgentsOwn(event);
    }
    // On a reused process a result can end a turn the CLI started; that is no proof this prompt ran.
    if (answersThisPrompt || input.reuseExistingAgent !== true) {
      runner?.emit("turn_result", { compact: input.compact === true });
    }
    // Claude can report quota exhaustion as successful final text, without event.error.
    const exhausted = event.error
      ? detectHardExhaustion(event.error)
      : detectHardExhaustionInTurnText(runner?.turnSummary);
    let empty: EmptyTurnReason | null = null;
    if (exhausted) {
      if (quotaRetryAllowed()) {
        quotaRetryInProgress = true;
        // The result cleared `running`. Until the retry claims it, or its failure takes a hold of
        // its own, no other turn may start: this turn's work is not committed.
        let retryHold = runner?.beginTurnCommit();
        // Counted, so a second end would take another holder's.
        const endRetryHold = (): void => {
          if (retryHold !== undefined) runner?.endTurnCommit(retryHold);
          retryHold = undefined;
        };
        try {
          const retry = retryOnNextAccount(
            ledgerEntryFor(event.error ?? runner?.turnSummary ?? "quota exhausted", exhausted),
          );
          if (runner?.running) endRetryHold();
          await retry;
          endRetryHold();
        } catch (retryErr) {
          console.error("[turn] quota retry after a refused result failed:", retryErr);
          const ending = endAfterFailedQuotaRetry(retryErr);
          endRetryHold();
          await ending;
        }
        return;
      }
      // Read before the stand-down, which clears a summary that is only the refusal.
      const refusal = (event.error ?? runner?.turnSummary ?? "").slice(0, 400);
      await postTurnStep("quota-stand-down", () => {
        retireOnSpentAccount({ summaryIsTheNotice: !event.error, permissionMode: endedMode });
      });
      if (!continuationPending) recordTurnEnd(refusedOutcome(), refusal);
    } else {
      empty = settlesThisTurn ? emptyTurnReason(event) : null;
      recordTurnEnd(resultIsTheAgentsOwn(event) ? "ok" : "errored", event.error, empty ?? undefined);
      if (empty) tellEmptyTurn(empty, event);
      else if (!resultIsTheAgentsOwn(event)) noteTransientProviderError(event.error, endedMode);
    }
    // Acknowledge here and not in `settleTurn`: a turn can settle without its prompt having
    // been read, and the next reuse discards a resident's listeners. Each condition holds the
    // notice back when in doubt (docs/299-agent-settings-access, plan.md, "And a notice on the
    // next turn").
    //
    // `wasSuperseded` is a condition of its own: a displaced process can still emit this
    // prompt's result. Its notice then stays unacknowledged for the next turn that can carry one.
    // Failover and the quota retry do not set it; their new executor acknowledges its own
    // submission.
    //
    // A prompt the CLI never read delivered nothing that rode it (planning#222), and neither
    // did a turn with no model call (docs/354-session-timers req 20).
    if (
      answersThisPrompt && !exhausted && !wasSuperseded
      && resultIsTheAgentsOwn(event) && empty !== "prompt-not-echoed"
      && event.numTurns !== 0
    ) {
      notePromptDelivered();
    }
    // Retry decisions still need adoption state; finalization after a result does not.
    servingAdoptedTurn = false;
    settleTurnFacts();
    if (useStreaming) {
      if (streamingPostTurnFired) return;
      streamingPostTurnFired = true;
      streamingSequenceRuns = true;
      holdPostTurn();
      onHeld?.();
      streamingPostTurn = (async () => {
        try {
          await postTurnStep("token-sync", trySyncToken);
          await postTurnStep("drain", tryDrain);
          await postTurnStep("finished-sse", broadcastFinishedIfIdle);
          await postTurnStep("commit", runCommitAndPr);
          await postTurnStep("idle", signalIdleIfIdle);
          // A streaming process need not exit when its turn ends, so the turn settles at
          // the result of its own prompt (docs/329-user-steers-every-turn).
          if (settlesThisTurn) await postTurnStep("settle", finishTurn);
          // Last of all: the continuation is a new turn, so this one must be fully settled.
          await postTurnStep("continuation", runContinuation);
            } finally {
          streamingSequenceRuns = false;
          releasePostTurn();
        }
      })();
      await streamingPostTurn;
    } else {
      // One-shot teardown spans result and done; done releases this hold, unless the drain commits.
      holdPostTurnAfresh();
      await postTurnStep("token-sync", trySyncToken);
      await postTurnStep("drain", tryDrain);
      // A drain that found a queue has committed. The rest cannot wait for the exit: the runner
      // drops it once the process leaves its slot, to the queued turn or to a kill.
      if (commitPromise === null) return;
      try {
        await postTurnStep("commit", runCommitAndPr);
        // A failed sign-in decides itself how the turn ends.
        if (!automaticRecoveryInProgress && !endedByAuthFailure) finishTurn();
      } finally {
        releasePostTurn();
      }
    }
  };

  agent.on("done", async (code: number | null) => {
    console.log("[turn] agent exited with code", code);
    deps.listenerDeps.broadcastLog("server", `Agent process exited with code ${code}`);
    // Recovery owns teardown and any hold it opened; do not release it here.
    if (automaticRecoveryInProgress) return;
    if (quotaRetryInProgress) return;
    if (endedByAuthFailure) {
      forgetJobsIfStopped();
      await endedByAuthFailure;
      await postTurnStep("stopped-background-jobs", () => reportStoppedJobs(true));
      return;
    }
    forgetJobsIfStopped();
    // After the handover, never before it: a turn adopted here owns this terminal path,
    // and the predecessor's snapshot would be discarded by the re-arm anyway.
    await settleHandovers();
    if (automaticRecoveryInProgress || quotaRetryInProgress) return;
    if (turnIsCurrent() && runner?.wasInterrupted) interruptedAtExit = true;
    settleTurnFacts();
    holdPostTurn();
    let errorPathOwnsHold = false;
    try {
      if (runner) {
        if (runner.getAgent() === agent) {
          runner.setAgent(null);
          if (useStreaming) runner.isStreamingActive = false;
          runner.clearBackgroundTasks();
          await postTurnStep("deny-abandoned-permissions", () =>
            denyAbandonedPermissionCards(runner, sessionId, deps.listenerDeps));
        }
      }

      // A completed predecessor still owes its memoized flow; an unfinished stale turn stands down.
      if (!receivedResult && !turnIsCurrent()) {
        console.warn(
          `[turn] stale exit (code ${code}) for ${sessionId} ignored — a newer turn owns the session`,
        );
        return;
      }

      if (!useStreaming) await postTurnStep("token-sync", trySyncToken);

      if (
        input.emitErrorOnNoResult
        && !receivedResult
        && !sawAuthRequired
        && !conversationNotFound
        && !(runner?.wasInterrupted ?? false)
      ) {
        const base = code !== 0
          ? `Agent process exited with code ${code}`
          : "Agent process ended without a response";
        const detail = stderrTail.describe();
        const message = detail ? `${base}: ${detail}` : base;
        await postTurnStep("no-result-row", () => {
          if (runner) {
            const { ws, persisted } = buildErrorRow(sessionId, message);
            emitChatCard(runner, ws, persisted, { chatHistoryManager: deps.listenerDeps.chatHistoryManager, sessionId });
          } else {
            emit({ type: "error", message });
          }
        });
      }
      // Finalize partial rows before the next turn's replaceInProgress can delete them.
      if (!receivedResult && !sawAuthRequired) {
        // As at a result: a steer the agent never read is not kept as a row of this turn.
        if (runner) {
          await postTurnStep("requeue-unread-steers", () => {
            requeueUndeliveredSteers(runner, (m) => runner.emitMessage(m));
          });
        }
        await postTurnStep("finalize-partial-turn", () => input.onInterruptedTurn?.());
      }

      if (
        input.onNoResultExit &&
        !receivedResult &&
        !sawAuthRequired &&
        !conversationNotFound &&
        !(runner?.wasInterrupted ?? false)
      ) {
        let handled = false;
        const errorPathRunsBefore = errorPathRuns;
        await postTurnStep("no-result-exit-hook", async () => {
          handled = await input.onNoResultExit!(code, stderrTail.describe());
        });
        if (handled) {
          // The hook can end the turn through `onError`, which found this hold taken and
          // commits under it; releasing here leaves that commit with no hold and no lease.
          errorPathOwnsHold = errorPathRuns !== errorPathRunsBefore;
          return;
        }
      }

      // `sawOwnResult`, not `receivedResult`: an adopted CLI turn keeps its predecessor's result.
      if (!sawOwnResult && !agentErrored && !wasSuperseded) {
        // A dispatched turn's exit hook raised an adapter error, which `onError` classified. Without an
        // answer the stored conversation may not hold the prompt, so a continuation would not know its work.
        if (!conversationNotFound && agentAnswered) noteTransientProviderError(stderrProviderError, modeAtFailure);
        // A stopped turn ended as the user asked; any other exit without a result is an error.
        recordTurnEnd(
          (runner?.wasInterrupted ?? false) ? "ok" : "errored",
          code !== 0 ? `The agent process exited with code ${code}.` : "The agent process ended without a response.",
        );
      }

      // Before the drain below, not at settlement with it (planning#609): a drained
      // successor is a DIFFERENT turn and composes its own prompt, so a take still spent
      // here is one that turn does not get — and the queued message is exactly the one
      // that needs to be told its branch moved. Past the no-result hook above, which
      // hands this prompt to a successor of its own.
      reparkUnsubmittedPrompt();

      // Adoption retains receivedResult from its predecessor, but its partial rows still need saving.
      if (
        (!receivedResult || servingAdoptedTurn)
        && !sawAuthRequired
        && !agentErrored
        && !input.onInterruptedTurn
        && !wasSuperseded
        && runner?.getAgent() === null
      ) {
        await postTurnStep("finalize-partial-turn-fallback", () => {
          finalizeTurnRows(deps.listenerDeps.chatHistoryManager, runner, sessionId);
          runner.clearTurnEventBuffer();
        });
      }

      if (useStreaming) {
        // A crash needs a commit even with nothing queued. Clear `running` only while this turn
        // owns the runner: a successor started during the post-turn sequence may hold it, and
        // clearing it lets the enforcer reclaim a live turn's runner (invariant 5). A successor
        // still in setup has not moved the epoch, hence `turnInSetup`.
        if (runner && turnIsCurrent() && !turnInSetup(runner)) runner.running = false;
        await postTurnStep("drain", tryDrain);
        await postTurnStep("finished-sse", broadcastFinishedIfIdle);
        await postTurnStep("commit", runCommitAndPr);
        await postTurnStep("idle", signalIdleIfIdle);
        // Only fires when the result's own sequence did not reach it (a second result).
        await postTurnStep("continuation", runContinuation);
          finishTurn();
        return;
      }

      // A late task notification can leave a one-shot process marked running after exit. A
      // successor this turn's drain started holds `running` too while in setup (planning#644).
      const unlatched = runner?.getAgent() === null && runner.running && !turnInSetup(runner);
      if (unlatched) runner.running = false;

      await postTurnStep("drain", tryDrain);
      await postTurnStep("finished-sse", broadcastFinishedIfIdle);
      await postTurnStep("commit", runCommitAndPr);
      await postTurnStep("idle", signalIdleIfIdle);
      // The result event may have spent tryDrain before the phantom turn accumulated a queue.
      if (unlatched && !runner.running && runner.queueLength > 0) {
        await postTurnStep("drain-after-unlatch", () => input.drainNext());
      }
      finishTurn();
      // A message that queued after the result has no other trigger: tryDrain was spent and
      // idle declines on a non-empty queue (docs/304). The drain belongs to the owning driver
      // under postTurn "none", exactly as in tryDrain.
      if (runner && postTurn !== "none" && runner.queueLength > 0) {
        await postTurnStep("release-queued", () => { releaseQueuedTurn(runner); });
      }
      // Stopped background jobs sent a notification, which supersedes this; their report wakes the agent.
      // No await without one: who waits for this turn to settle expects its hold to be gone.
      if (continuationPending) await postTurnStep("continuation", runContinuation);
    } finally {
      settleTurn(turnNoResult(`agent process exited (code ${code}) without settling the turn`));
      if (!errorPathOwnsHold) releasePostTurn();
      // Last of all, because the report can start a turn, and after the release: a step
      // before it would end this lease later (planning#556). Empty unless a one-shot turn
      // had a result.
      await postTurnStep("stopped-background-jobs", () => reportStoppedJobs(true));
    }
  });

  // Until a preparation ends, a failed sign-in is of the account the running process has.
  const resident = runner?.residentRoute;
  if (resident && (input.adopt || input.reuseExistingAgent)) {
    capturedCredentialRoute = { providerRouteKind: resident.kind, providerRouteId: resident.id };
  }

  // Restart adoption attaches listeners to a surviving process; do not send another prompt.
  if (input.adopt) {
    if (runner) {
      noteTurnSubmitted(runner);
      noteTurnReady(runner);
      offerWaitingMessages();
    }
    return;
  }

  if (runner) {
    reopenTurnSetup(runner);
    turnAttempt = currentTurnAttempt(runner);
  }
  try {
    // Prepare before reading run parameters: credential repair can change the resume ID.
    const envBegan = Date.now();
    const previousRouteId = deps.listenerDeps.usageManager?.lastTurnCredentialRouteId?.(sessionId);
    const prep = await deps.prepareAgentEnv?.(sessionId, agentId, {
      reusingResidentAgent: input.reuseExistingAgent === true,
      ...(input.attemptLedger?.length
        ? { excludeRouteIds: input.attemptLedger.map((entry) => entry.routeId) }
        : {}),
      ...(runner?.residentRoute ? { residentRoute: runner.residentRoute } : {}),
      ...(previousRouteId ? { previousRouteId } : {}),
      requireResidentRoute:
        runner?.residentRoute !== undefined
        && (input.reuseExistingAgent === true
          || (runner?.backgroundWorkDescriptions.length ?? 0) > 0),
    });
    console.log(`[turn] env-prep for ${sessionId} took ${Date.now() - envBegan}ms`);
    const turnRoute = prep?.turnRoute;
    capturedCredentialRoute = turnRoute
      ? { providerRouteKind: turnRoute.kind, providerRouteId: turnRoute.id }
      : undefined;
    const lastRefusal = input.attemptLedger?.at(-1);
    if (runner && turnRoute) {
      const routeLabel = deps.routeLabel?.(turnRoute.id) ?? turnRoute.id;
      if (lastRefusal) {
        const reason = lastRefusal.failureKind === "auth"
          ? "could not authenticate"
          : "is out of quota";
        emitNoticeInTurn(
          runner,
          sessionId,
          `${lastRefusal.label} ${reason} — continuing this turn on ${routeLabel}.`,
          deps.listenerDeps.chatHistoryManager,
        );
      } else if (previousRouteId !== undefined && previousRouteId !== turnRoute.id) {
        emitNoticeInTurn(
          runner,
          sessionId,
          `Continuing on ${routeLabel}.`,
          deps.listenerDeps.chatHistoryManager,
        );
      }
    }

    // A Stop during setup was only recorded (turn-stop-request.ts); end the turn through the
    // listeners wired above instead of submitting. A killed resident sends its own done.
    // A disposal ends it the same way: the agent would run for a session that let go of it.
    const stoppedDuringSetup = (): boolean => {
      if (!runner || !(consumeSetupStop(runner) || runner.disposed)) return false;
      runner.wasInterrupted = true;
      // A disposed runner no longer hears its process, which a shutdown may have left alive on purpose.
      // A force-kill can have ended the resident already, and its exit is not heard again.
      if (input.reuseExistingAgent && !runner.disposed && runner.getAgent() === agent) agent.kill();
      else agent.emit("done", 0);
      return true;
    };

    // The setup awaits, and the turn can be settled when it resumes: a newer turn took the
    // process or its slot (`reused`, `superseded`), or the agent ended. Its prompt would then
    // run beside that turn, or on a process nobody follows. Neither `running` nor the phase
    // says it: the CLI's own turn clears the one and starts the other during a setup, and the
    // prompt still goes in.
    const settledDuringSetup = (): boolean => {
      // A failed sign-in detached the process, and what is sent now reaches the next turn's.
      if (!turnCompleteFired && !sawAuthRequired) return false;
      console.warn(`[turn] the turn for ${sessionId} was settled during its setup; the prompt is not submitted`);
      return true;
    };

    // The setup can take as long as a container start, and the user can turn the agent cards off
    // meanwhile (docs/359-agent-cards-per-session req 4); the run parameters read the mode next.
    if (readCardMode(deps, sessionId) === "none") {
      prompt = composePrompt();
      submittedPrompt = prompt;
    }

    if (input.reuseExistingAgent) {
      if (settledDuringSetup() || stoppedDuringSetup()) return;
      if (runner) syncPermissionMode(runner, agent, input.permissionMode);
      // A turn that enters a resident process has no spawn to name its delivery, so the
      // prompt carries the id: an orchestrator restart can then still bind its settlement.
      const turnIdentity = {
        ...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
        ...(maintenanceTurn ? { silentCompaction: true } : {}),
      };
      if (Object.keys(turnIdentity).length > 0) agent.sendUserMessage(prompt, turnIdentity);
      else agent.sendUserMessage(prompt);
      noteSubmitted();
    } else {
      if (input.deliveryId !== undefined) agent.setDeliveryId?.(input.deliveryId);
      if (maintenanceTurn) agent.markSilentCompaction?.();
      const paramsBegan = Date.now();
      const runParams = await deps.buildRunParams(
        sessionId,
        agentId,
        prompt,
        turnRoute,
        {
          ...(input.compact ? { compact: true } : {}),
          ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
        },
      );
      console.log(`[turn] build-run-params for ${sessionId} took ${Date.now() - paramsBegan}ms; spawning agent`);
      submittedPrompt = runParams.prompt;
      if (settledDuringSetup() || stoppedDuringSetup()) return;
      const spawnIdentity = withSessionInstructions(
        withAutoCompactWindow(
          withAutoMemory(
            withCodeMode(
              desiredSpawnIdentity(deps.listenerDeps.sessionManager, sessionId, agentId),
              runParams.codeMode,
            ),
            runParams.autoMemory,
          ),
          runParams.autoCompactWindow,
        ),
        runParams.sessionInstructionsKey,
      );
      // planning#700 — the worker keeps it with the process, for an orchestrator that restarts.
      if (spawnIdentity !== undefined) agent.setSpawnIdentity?.(spawnIdentity);
      agent.run(input.useStreaming !== undefined ? { ...runParams, useStreaming: input.useStreaming } : runParams);
      noteSubmitted();
      if (runner) runner.appliedPermissionMode = input.permissionMode;
      if (runner) {
        runner.appliedSpawnIdentity = spawnIdentity;
        runner.residentRoute = turnRoute ? { kind: turnRoute.kind, id: turnRoute.id } : undefined;
      }
    }
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (error instanceof ProviderRouteUnavailableError && input.attemptLedger?.length) {
      error.message = allRefusedMessage(input.attemptLedger, { automatic: input.automatic === true });
    }
    agent.emit("error", error);
  }
}
