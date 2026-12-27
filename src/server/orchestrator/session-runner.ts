import type { ProviderRouteKind } from "../shared/types/domain-types/provider.js";
import type { BillingMode } from "../shared/catalogue/types.js";
import { EventEmitter } from "node:events";
import type { AgentProcess, AgentId, AgentRunParams, SessionInfo, SessionMessageOrigin } from "../shared/types.js";
import type { WsServerMessage, WsQueueRow, ImageAttachment, FileContextRef, UploadRef, PermissionMode, ClaudeContentBlockToolUse, SkillInfo } from "../shared/types.js";
import type { PresentStateEntry } from "../shared/types/ws-server-messages.js";
import type { SessionServiceMcp } from "./service-mcp.js";
import type { ServiceManager } from "./service-manager.js";
import type { DependencyGap } from "./dependency-staleness.js";
import type { AgentListenerDeps } from "./ws-handlers/agent-listeners.js";
import type { PersistedMessage, ResolvedBugReport } from "./chat-history.js";
import type { CardOutcomeNotice } from "./services/card-outcome-notice.js";
import type { RepoSessionOutcomeNotice } from "./services/repo-session-outcome-notice.js";
import type { SessionMessageOutcomeNotice } from "./services/session-message-outcome-notice.js";
import type { InboxNotice } from "./services/session-inbox-notice.js";
import type { DisarmNotice } from "./disarm-notice.js";
import type { RoleStandingInstructions } from "./services/session-role.js";
import type { RequestedRestartTurn } from "./services/agent-restart-request.js";
import type { StandDownCause } from "./services/quota-continuation.js";
import type { TransientProviderErrorKind } from "../shared/provider-errors.js";
import type { SecretFinding } from "../shared/secret-scan.js";
import type { UnreadableWorkspace, CommitHookFailure } from "../shared/git.js";
import type { SubAgentSpawnRequest, SubAgentRunResult, SubAgentRunHandle } from "../shared/sub-agent-run.js";
import { runAgentToCompletion, buildSubAgentRunParams } from "../shared/sub-agent-run.js";
import type { AgentInterfaceProvenance } from "../shared/agent-interface-sdk/protocol.js";
import type { PreTurnResetHookResult, PreTurnResetRunner } from "./pre-turn-reset-hook.js";
import type { SessionManager } from "./sessions.js";

// Dispatch and steering live separately to avoid runtime cycles through agent-listeners.
import { BackgroundTaskTracker, type BackgroundTaskInfo } from "./background-task-tracker.js";
import { getAgentDisplayName } from "../shared/agent-registry.js";
import { runDispatchedTurn } from "./dispatched-turn.js";
export { runDispatchedTurn };

import {
  ANSWER_HOLD_REASON,
  automaticTurnHeldForAnswer,
  isSilentCompaction,
  readAnswerHold,
  turnBlockedByPendingCommit,
} from "./turn-admission.js";
import type { SessionHold } from "./session-hold.js";
import { retireResident } from "./resident-spawn-guard.js";
import { deliverWaitingMessages, trySteerDispatch, userMessageWaits } from "./dispatch-steering.js";
import { resetVoiceNoteTurnState } from "./voice/voice-note-router.js";
import {
  createCommittedBodyIds,
  clearCommittedBodyIds,
  type CommittedBodyIds,
} from "./transcript-projection.js";

import {
  withSettlement,
  queuedMessageToDispatchOptions,
  type PreparedDispatch,
} from "./prepared-dispatch.js";
import { takeRunnableQueuedTurn } from "./queue-drain.js";
import { nextSendOrder, queueEntryId, queueSnapshot } from "./queue-identity.js";
import { returnLateEntry, sentBeforeStop } from "./queue-return.js";
import {
  forgetHeldEntries,
  holdTurn,
  withoutHeldEntries,
} from "./held-turns.js";
import {
  createTurnSettlement,
  settleDispatchSetupFailure,
  settleDroppedQueueEntries,
  settleWhenRunnerLetsGo,
  turnRefused,
  TURN_STEERED,
  type TurnEnd,
  type TurnHandle,
  type TurnOutcome,
} from "./turn-settlement.js";
import { PostTurnHold } from "./post-turn-hold.js";
import { beginTurnSetup, currentTurnPhase, endOwnClaim, setSteerRefused } from "./turn-stop-request.js";
export { DISPATCH_SETUP_FAILURE } from "./turn-settlement.js";

export interface ToolResultEntry {
  toolUseId: string;
  content: string;
  isError?: boolean;
  /** Elapsed time from tool use to result, including any human approval wait. */
  durationMs?: number;
  /** Serve-only head slice; persistence retains the full body for the tool-results endpoint. */
  truncated?: true;
  totalLines?: number;
  totalBytes?: number;
}

export type SubagentEvent =
  | {
      kind: "assistant";
      parentToolUseId: string;
      text: string;
      toolUse: ClaudeContentBlockToolUse[];
    }
  | {
      kind: "tool_result";
      parentToolUseId: string;
      toolResults: ToolResultEntry[];
    };

export interface ChatMessageGroup {
  text: string;
  toolUse: ClaudeContentBlockToolUse[];
  toolResults?: ToolResultEntry[];
  subagentEvents?: SubagentEvent[];
  /** docs/007 req 5 — the CLI's id of the latest message that fed this group. */
  agentMessageId?: string;
}

export interface SteeredMessage {
  /** Number of persistable assistant groups before this steer; preserves order on row replacement. */
  afterGroupIndex: number;
  text: string;
  agentInterface?: AgentInterfaceProvenance;
  messageOrigin?: SessionMessageOrigin;
  images?: { data: string; mediaType: string }[];
  files?: { path: string; contentPreview: string }[];
  uploadPaths?: string[];
  /** A re-queued steer keeps its dispatch's docs/322 class. */
  automatic?: boolean;
  /** In-memory replay-ack key. Without an ack at turn end, this steer is re-queued. */
  assembledPrompt?: string;
  delivered?: boolean;
  /** Without an ack, this steer is removed and NOT re-queued (`bestEffortSteer`). */
  bestEffort?: boolean;
  /** The mode it was sent with, which a re-queued steer keeps. */
  permissionMode?: PermissionMode;
  /** planning#691 — the bubble's id, which a re-queued steer keeps. */
  clientRequestId?: string;
  /** planning#691 — see `requeueInSendOrder`. */
  sendOrder?: number;
  /** docs/330-stop-returns-queued-messages — see `QueuedMessage.steeredDispatch`. */
  steeredDispatch?: boolean;
}

// Add side-channel cards through emitChatCard so they persist at their transcript position.
export interface RecordedChatCard {
  afterGroupIndex: number;
  message: PersistedMessage;
}

export interface QueuedMessage {
  text: string;
  agentInterface?: AgentInterfaceProvenance;
  messageOrigin?: SessionMessageOrigin;
  /** Interactive entries already have a client bubble; dispatched entries need the full executor. */
  execution: "interactive" | "dispatched";
  activity?: string;
  images?: ImageAttachment[];
  files?: FileContextRef[];
  uploads?: UploadRef[];
  permissionMode?: PermissionMode;
  postTurn?: "commit-push" | "none";
  automatic?: boolean;
  ciAutoFix?: boolean;
  heldId?: number;
  onTurnComplete?: (outcome: TurnOutcome) => void;
  deliveryId?: string;
  dictated?: boolean;
  resetMergedBranch?: boolean;
  compactContext?: boolean;
  silent?: boolean;
  bestEffortSteer?: boolean;
  unattended?: boolean;
  promptShown?: boolean;
  /** planning#691 — the bubble's id; see `queueEntryId`. */
  clientRequestId?: string;
  /** planning#691 — see `requeueInSendOrder`. Not saved with a held turn: it is per process. */
  sendOrder?: number;
  /**
   * docs/330-stop-returns-queued-messages — a dispatch that was steered and put back. It is
   * `interactive` because its bubble exists, but it is not a message that the user sent.
   */
  steeredDispatch?: boolean;
  /** The uploads of a steer that was put back; its `images` and `files` hold their content. */
  uploadPaths?: string[];
}

export interface AgentDispatchOptions {
  text: string;
  agentInterface?: AgentInterfaceProvenance;
  messageOrigin?: SessionMessageOrigin;
  execution?: "interactive" | "dispatched";
  activity?: string;
  images?: ImageAttachment[];
  files?: FileContextRef[];
  uploads?: UploadRef[];
  permissionMode?: PermissionMode;
  /** None leaves commit, push, PR flow and drain to the owning driver, such as rebase. */
  postTurn?: "commit-push" | "none";
  /**
   * docs/322 — not started by this session's user: ShipIt's automation or another
   * session. Held while the agent waits for the user's answer; any other turn clears that.
   */
  automatic?: boolean;
  /** docs/186 — ShipIt's automatic CI fix, which a pause removes while it still waits. */
  ciAutoFix?: boolean;
  /**
   * docs/322-question-holds-automatic-turns req 8 — the saved row of a held turn; deleted when
   * the turn starts, not before.
   */
  heldId?: number;
  /** Prefer the returned TurnHandle for new completion consumers. */
  onTurnComplete?: (outcome: TurnOutcome) => void;
  /** Persisted to the worker so delivery settlement can be rebound after orchestrator restart. */
  deliveryId?: string;
  dictated?: boolean;
  resetMergedBranch?: boolean;
  compactContext?: boolean;
  /** Suppress the user bubble and row for a ShipIt-initiated compaction turn. */
  silent?: boolean;
  /**
   * docs/328-session-message-inbox — a steer of this dispatch that the CLI does not take is
   * dropped, not put in the queue: its sender tells again by its own rule.
   */
  bestEffortSteer?: boolean;
  /**
   * ShipIt started this turn by itself; the docs/235 one-shot turn note reads it. `automatic`
   * cannot say it: a wake that is not automatic exists (docs/328's turn for a message the user
   * sent).
   */
  unattended?: boolean;
  /**
   * docs/306-quota-continuation — an earlier attempt of the same wake put this prompt in the
   * transcript, so this one adds no row and no echo.
   */
  promptShown?: boolean;
  /**
   * planning#691 — the id of the sender's bubble for this message, so that every viewer
   * matches the queue row, the steer and the echo to that one bubble.
   */
  clientRequestId?: string;
  /**
   * planning#691 — when ShipIt accepted the message. Taken at the dispatch when absent, and
   * kept across a drain, so that a Stop can tell what was sent before it (docs/330).
   */
  sendOrder?: number;
  /** docs/330-stop-returns-queued-messages — see `QueuedMessage.steeredDispatch`. */
  steeredDispatch?: boolean;
  /** See `QueuedMessage.uploadPaths`. */
  uploadPaths?: string[];
}

export const REPOSITORY_UNTRUSTED_CODE = "repository_untrusted" as const;
export const REPOSITORY_UNTRUSTED_MESSAGE =
  "Trust this repository before sending messages to the agent.";

export class AgentTurnAdmissionError extends Error {
  readonly statusCode = 403;
  readonly code = REPOSITORY_UNTRUSTED_CODE;

  constructor(public readonly sessionId: string) {
    super(REPOSITORY_UNTRUSTED_MESSAGE);
    this.name = "AgentTurnAdmissionError";
  }
}

/**
 * What a dispatch that cannot start a turn *now* should do. `"refuse"` is for a driver
 * that holds the session between turns: its own hold is what keeps the queue from
 * draining, so a queued entry of its own would settle only after the thing it is
 * waiting to release, and the session freezes for ever (planning#297).
 *
 * Covers admission only. A refusing caller must also set `postTurn: "none"`, or pre-turn
 * compaction can re-queue it after it was admitted (`dispatched-turn.ts`).
 *
 * `"steer-or-refuse"` is never queued either, but a running turn that can take a steer
 * gets the text (docs/328-session-message-inbox).
 *
 * `"queue"` is for work that needs a turn of its own: it waits behind a running turn and is
 * never steered into it (docs/329-user-steers-every-turn). With no admission, a dispatch is
 * steered when the running turn can take it, and queued otherwise.
 */
export interface DispatchAdmission {
  whenBusy: "queue" | "refuse" | "steer-or-refuse";
  /**
   * The step of the flow that holds the session: admitted only while this is the hold that
   * is set. Such a step must refuse, since nothing drains the queue under its own hold. It
   * starts on a process of its own: the gate retires an idle resident as it admits the step,
   * which could not tell its result from that of a turn the CLI starts by itself.
   */
  underHold?: SessionHold;
  /**
   * docs/322 req 2 — the inbox turn starts while a question waits, but not while a run is
   * stopped. Automatic, so it keeps the hold.
   */
  passesQuestionHold?: boolean;
}


export function dispatchOnRunner(
  runner: SessionRunnerInterface,
  deps: SystemTurnDeps | null,
  accepted: PreparedDispatch,
  admission?: DispatchAdmission,
): TurnHandle {
  // Admission must precede all state changes, persistence, preparation and process creation.
  runner.assertCanDispatch();
  const settlement = createTurnSettlement();
  // Before any gate: a Stop tells what was sent before it by this order (docs/330).
  const opts: PreparedDispatch = accepted.sendOrder === undefined
    ? { ...accepted, sendOrder: nextSendOrder() }
    : accepted;
  if (sentBeforeStop(runner, opts.sendOrder)) {
    settlement.noteAdmission("refused");
    returnLateEntry(runner, toQueuedMessage(withSettlement(opts, settlement)));
    return settlement;
  }

  // The single exit for every gate below, so a refusing caller cannot be queued by one
  // of them — including a gate added later.
  const enqueueOrRefuse = (reason: string): TurnHandle => {
    if (admission && admission.whenBusy !== "queue") {
      settlement.noteAdmission("refused");
      console.warn(`[dispatch] refused the dispatch for ${runner.sessionId} — ${reason}`);
      // Settles either way: the throw is the consumer's, not a failure of the dispatch.
      try {
        withSettlement(opts, settlement).onTurnComplete?.(turnRefused(reason));
      } catch (err) {
        console.error(`[dispatch] the refusal callback for ${runner.sessionId} threw:`, err);
      }
      return settlement;
    }
    settlement.noteAdmission("queued");
    const entry = toQueuedMessage(withSettlement(opts, settlement));
    // docs/322-question-holds-automatic-turns req 8 — whichever gate stopped it, held automatic
    // work is saved rather than queued, so a stopped container or a restart cannot lose it.
    const held = automaticTurnHeldForAnswer(runner, opts.automatic);
    if (held && holdTurn(runner.answerHoldStore, runner.sessionId, entry)) {
      console.log(`[dispatch] held the automatic dispatch for ${runner.sessionId} — ${held} (${reason})`);
      return settlement;
    }
    const position = runner.enqueue(entry);
    // A queued dispatch looks delivered to its caller; say that no turn started.
    console.log(
      `[dispatch] queued the dispatch for ${runner.sessionId} at position ${position} — ${reason}`,
    );
    runner.emitMessage({
      type: "message_queued",
      sessionId: runner.sessionId,
      id: queueEntryId(entry),
      text: opts.text,
      position,
    });
    return settlement;
  };

  if (runner.running) {
    // docs/322 — a turn that is ending on a question is not one to steer automatic work into.
    const endingOnQuestion = opts.automatic === true
      && (runner.awaitingUserAnswer || runner.answerHold);
    // A caller that named `refuse` or `queue` wants its own turn; steering delivers into someone else's.
    const maySteer = admission === undefined || admission.whenBusy === "steer-or-refuse";
    // docs/329-user-steers-every-turn — a message of the user's does not pass an earlier one
    // that still waits: it joins the queue, and the delivery gives both in order.
    const behindUserMessage = opts.execution === "interactive" && opts.automatic !== true
      && userMessageWaits(runner);
    if (maySteer && !endingOnQuestion && !behindUserMessage) {
      // Test steering before attaching settlement: a completion callback makes a dispatch unsteerable.
      if (deps && trySteerDispatch(runner, opts, deps)) {
        settlement.noteAdmission("steered");
        settlement.settle(TURN_STEERED);
        return settlement;
      }
    }
    const waiting = enqueueOrRefuse("another turn is already running on this session");
    if (deps && behindUserMessage) {
      // A refusal stopped the delivery for this turn; the user's new message tries one time more.
      setSteerRefused(runner, false);
      void deliverWaitingMessages(runner, deps).catch((err: unknown) => {
        console.error(`[dispatch] delivering the waiting messages of ${runner.sessionId} failed:`, err);
      });
    }
    return waiting;
  }
  if (!deps) return enqueueOrRefuse("this session's runner has no system-turn dependencies wired");

  // A flow can own the tree between turns; only its own step may enter, and only while the
  // flow still holds the session.
  const step = admission?.underHold;
  if (step ? step !== runner.sessionHold : runner.sessionHold !== null) {
    return enqueueOrRefuse(
      step
        ? "the flow that started this step no longer holds the session"
        : "ShipIt is working on this session's branch or container",
    );
  }

  if (runner.mergeHold) return enqueueOrRefuse("a merge is being held for this session");

  // `running` is already false while the finished turn's edits are still outside git.
  const uncommitted = step ? null : turnBlockedByPendingCommit(runner);
  if (uncommitted) return enqueueOrRefuse(uncommitted);

  const answerHeld = isSilentCompaction(opts)
    ? null
    : admission?.passesQuestionHold === true
      // Read again here: the run can have been stopped while the wake booted the container.
      ? opts.automatic === true
        && readAnswerHold({ answerHold: runner.answerHoldStore }, runner.sessionId, { exceptQuestion: true })
        ? ANSWER_HOLD_REASON
        : null
      : automaticTurnHeldForAnswer(runner, opts.automatic);
  if (answerHeld) return enqueueOrRefuse(answerHeld);

  // Only once admitted: a refused step must not end the process of a turn it did not start.
  if (step) retireResident(runner);
  // Claim synchronously so another message or delivery retry cannot enter during async setup.
  runner.running = true;
  const claim = currentTurnPhase(runner);
  if (opts.deliveryId !== undefined) runner.activeDeliveryId = opts.deliveryId;
  const chained = settleWhenRunnerLetsGo(runner, withSettlement(opts, settlement));
  void runner.runDispatchedTurn(chained).catch((err: unknown) => {
    console.error(
      `[dispatch] dispatched turn for ${runner.sessionId} failed during setup:`,
      err,
    );
    const own = endOwnClaim(runner, claim);
    if (opts.deliveryId !== undefined && runner.activeDeliveryId === opts.deliveryId) {
      runner.activeDeliveryId = undefined;
    }
    settleDispatchSetupFailure(runner, chained, err);
    // A turn of the CLI's own that took the claim drains the queue when it ends.
    if (own && runner.queueLength > 0) {
      // The shared take, so a held entry at the head cannot strand the user's behind it.
      const next = takeRunnableQueuedTurn(runner);
      if (next) {
        runner.emitMessage({ type: "queue_updated", sessionId: runner.sessionId, queue: runner.getQueueSnapshot() });
        dispatchOnRunner(runner, deps, queuedMessageToDispatchOptions(next));
      }
    }
    // After the queue, so a turn that started from it is not shown as ended.
    if (own && !runner.running && !runner.disposed) {
      deps.listenerDeps.sseBroadcast("session_agent_finished", { sessionId: runner.sessionId });
    }
  });
  return settlement;
}

export function toQueuedMessage(opts: PreparedDispatch): QueuedMessage {
  // The dispatched executor preserves all options; defaulting to interactive would lose them.
  const queued: QueuedMessage = { text: opts.text, execution: opts.execution ?? "dispatched" };
  if (opts.agentInterface !== undefined) queued.agentInterface = opts.agentInterface;
  if (opts.messageOrigin !== undefined) queued.messageOrigin = opts.messageOrigin;
  if (opts.activity !== undefined) queued.activity = opts.activity;
  if (opts.images !== undefined) queued.images = opts.images;
  if (opts.files !== undefined) queued.files = opts.files;
  if (opts.uploads !== undefined) queued.uploads = opts.uploads;
  if (opts.permissionMode !== undefined) queued.permissionMode = opts.permissionMode;
  if (opts.postTurn !== undefined) queued.postTurn = opts.postTurn;
  if (opts.automatic !== undefined) queued.automatic = opts.automatic;
  if (opts.ciAutoFix !== undefined) queued.ciAutoFix = opts.ciAutoFix;
  if (opts.heldId !== undefined) queued.heldId = opts.heldId;
  if (opts.onTurnComplete !== undefined) queued.onTurnComplete = opts.onTurnComplete;
  if (opts.deliveryId !== undefined) queued.deliveryId = opts.deliveryId;
  if (opts.dictated !== undefined) queued.dictated = opts.dictated;
  if (opts.resetMergedBranch !== undefined) queued.resetMergedBranch = opts.resetMergedBranch;
  if (opts.compactContext !== undefined) queued.compactContext = opts.compactContext;
  if (opts.silent !== undefined) queued.silent = opts.silent;
  if (opts.bestEffortSteer !== undefined) queued.bestEffortSteer = opts.bestEffortSteer;
  if (opts.unattended !== undefined) queued.unattended = opts.unattended;
  if (opts.promptShown !== undefined) queued.promptShown = opts.promptShown;
  if (opts.clientRequestId !== undefined) queued.clientRequestId = opts.clientRequestId;
  if (opts.sendOrder !== undefined) queued.sendOrder = opts.sendOrder;
  if (opts.steeredDispatch !== undefined) queued.steeredDispatch = opts.steeredDispatch;
  if (opts.uploadPaths !== undefined) queued.uploadPaths = opts.uploadPaths;
  return queued;
}

/** docs/322 — the "agent waits for the user's answer" mark, and the turns it holds. */
export type AnswerHoldStore = Pick<
  SessionManager,
  "automaticTurnsHeld" | "setAwaitingAnswer" | "holdTurn" | "heldTurns" | "forgetHeldTurn" | "hasHeldDelivery"
>;

export interface SystemTurnDeps {
  authorizeDispatch?: (sessionId: string) => void;
  answerHold?: AnswerHoldStore;
  agentFactory: (agentId: AgentId) => AgentProcess;
  autoCommit: (
    sessionDir: string,
    summary: string,
  ) => Promise<{
    commitHash: string | null;
    parentHash: string | null;
    conflictedFiles: string[];
    rebaseInProgress: boolean;
    secretFindings: SecretFinding[];
    unreadable: UnreadableWorkspace | null;
    hookFailure: CommitHookFailure | null;
  }>;
  /** Pass sessionId so a push can be scheduled after the viewer disconnects. */
  scheduleAutoPush: (sessionDir: string, sessionId?: string) => void;
  listenerDeps: AgentListenerDeps;
  buildRunParams: (
    sessionId: string,
    agentId: AgentId,
    prompt: string,
    turnRoute?: { kind: ProviderRouteKind; id: string },
    opts?: { compact?: boolean; permissionMode?: PermissionMode },
  ) => Promise<AgentRunParams>;
  /** Restore a delivery's completion callback when adopting a turn after restart. */
  rebindDelivery?: (deliveryId: string) => ((outcome: TurnOutcome) => void) | undefined;
  postTurnPrFlow?: (
    sessionId: string,
    sessionDir: string,
    commitHash: string,
    emit: (msg: WsServerMessage) => void,
  ) => Promise<void>;
  /** Runs even without a commit: release proposals do not change files. */
  postTurnReleaseFlow?: (
    sessionId: string,
    sessionDir: string,
    turnText: string,
    emit: (msg: WsServerMessage) => void,
  ) => Promise<void>;
  /** docs/321 — a restart the agent asked for, run after the push is armed and before idle. */
  runRequestedRestart?: (turn: RequestedRestartTurn) => Promise<void>;
  /** docs/324-agent-requested-compaction — a compaction the agent asked for, run right after the restart step. */
  runRequestedCompaction?: (turn: RequestedRestartTurn) => Promise<void>;
  /** Runs even without a commit: resetting the branch can leave a clean tree. */
  postTurnReArmReset?: (
    sessionId: string,
    sessionDir: string,
    emit: (msg: WsServerMessage) => void,
  ) => Promise<void>;
  preTurnReset?: (
    runner: PreTurnResetRunner,
    sessionId: string,
    sessionDir: string,
    intent?: boolean,
  ) => Promise<PreTurnResetHookResult>;
  shouldCompactBeforeTurn?: (
    runner: SessionRunnerInterface,
    agentId: AgentId,
    sessionId: string,
    sessionDir: string,
    intent?: boolean,
  ) => Promise<boolean>;
  consumePendingAgentNotice?: (sessionId: string) => string | undefined;
  /** Restore a consumed notice if setup fails before the agent receives it. */
  restorePendingAgentNotice?: (sessionId: string, notice: string) => void;
  /** At-most-once; unlike workspace notices, bug outcomes are not restored after setup failure. */
  consumeBugOutcomes?: (sessionId: string) => ResolvedBugReport[];
  /**
   * At-LEAST-once, and the difference from the line above is the point
   * (docs/299-agent-settings-access req 8): this reads the outcomes of every
   * decision card kind without marking them (`services/card-kinds.ts`), and each
   * receipt is settled by the turn rather than by prompt assembly. Empty when
   * nothing is owed.
   */
  cardOutcomeNotices?: (sessionId: string) => readonly CardOutcomeNotice[];
  /** At-least-once, like `cardOutcomeNotices` (docs/303-cross-repo-session-proposal req 11). */
  repoSessionOutcomeNotice?: (sessionId: string) => RepoSessionOutcomeNotice | null;
  /** At-least-once, like `cardOutcomeNotices` (docs/314-session-message-proposal req 14). */
  sessionMessageOutcomeNotice?: (sessionId: string) => SessionMessageOutcomeNotice | null;
  /** At-least-once, like `cardOutcomeNotices` (docs/328-session-message-inbox). */
  inboxNotice?: (sessionId: string) => InboxNotice | null;
  /** At-least-once, like `cardOutcomeNotices` (docs/354-session-timers req 20). */
  disarmNotice?: (sessionId: string) => DisarmNotice | null;
  /**
   * Consumes the role's first-turn instructions; subsequent calls return an empty string.
   * The returned `repark` hands the take back when the turn never reaches an agent.
   */
  takeRoleInstructions?: (sessionId: string) => RoleStandingInstructions;
  /** docs/324-scheduled-sessions — the `<scheduled_run>` block, for a run's first dispatch only. */
  scheduledRunContext?: (sessionId: string, deliveryId: string | undefined) => string;
  finalizeAgentEnv?: (
    sessionId: string,
    agentId: AgentId,
    route?: Pick<SessionInfo, "providerRouteKind" | "providerRouteId">,
  ) => void;
  /** Sync immediately before run params: a sibling can rotate tokens during earlier preparation. */
  prepareAgentEnv?: (
    sessionId: string,
    agentId: AgentId,
    opts?: {
      /** Suppress credential topology repair under a live CLI. */
      reusingResidentAgent?: boolean;
      excludeRouteIds?: readonly string[];
      residentRoute?: { kind: ProviderRouteKind; id: string };
      /** The route of the session's previous own turn, kept when no resident process remains. */
      previousRouteId?: string;
      requireResidentRoute?: boolean;
    },
  ) => Promise<{ turnRoute?: { kind: ProviderRouteKind; id: string } } | undefined>;
  needsAccountFailover?: (sessionId: string, agentId: AgentId) => boolean;
  /**
   * A quota refusal, or a sign-in ShipIt had to renew, stopped a turn the CLI started on
   * its own. Reports whether a credential can continue the work now; when none can, the
   * session is recorded so it is resumed once one is free (docs/306-quota-continuation).
   */
  recordStandDown?: (args: {
    sessionId: string;
    agentId: AgentId;
    benchedRouteId?: string;
    cause?: StandDownCause;
    permissionMode?: PermissionMode;
  }) => { continues: boolean };
  /** Start the continuation turn. Runs after the stood-down turn's terminal sequence. */
  continueAfterStandDown?: (sessionId: string) => Promise<void>;
  /**
   * docs/342-transient-provider-retry — a temporary provider error ended this turn. With the
   * setting on, a continuation turn follows after a wait; it never touches a credential.
   */
  recordTransientProviderError?: (args: {
    sessionId: string;
    agentId: AgentId;
    kind: TransientProviderErrorKind;
    deliveryId?: string | undefined;
    permissionMode?: PermissionMode;
    /** True when a continuation follows. */
  }) => boolean;
  /**
   * docs/235-agent-self-wake-liveness §9 — these jobs still ran when a one-shot turn's
   * process ended. Runs last in that turn's terminal sequence, because it can start a turn.
   */
  reportStoppedBackgroundJobs?: (report: {
    sessionId: string;
    jobs: readonly string[];
    deliveryId?: string | undefined;
    /** False when the process was displaced: its work can be uncommitted, so start no turn. */
    mayWake: boolean;
  }) => Promise<unknown>;
  /** Told after `last_turn_outcome` is written; a scheduled run's first turn is watched here. */
  onTurnEnd?: (end: TurnEnd) => void;
  recoverResidentRoute?: (sessionId: string, agentId: AgentId) => { kind: ProviderRouteKind; id: string } | undefined;
  routeLabel?: (routeId: string) => string | undefined;
  routeProfile?: (
    kind: ProviderRouteKind,
    routeId: string,
  ) => { billingMode: BillingMode; serviceId?: string } | undefined;
  ensureAgentTokenFresh?: (
    agentId: AgentId,
    accountId?: string,
    /** Runtime 401 recovery must force refresh even when expiry claims the token is valid. */
    opts?: { force?: boolean },
  ) => Promise<boolean>;
  /** Bypass expiry ordering after healing a token rejected by the CLI. */
  repushSessionAgentToken?: (sessionId: string, agentId: AgentId) => void;
  commitTurn?: (args: {
    sessionDir: string;
    sessionId: string;
    summary: string;
    turnStartHeadHash: string | null;
    runner: SessionRunnerInterface | null;
    emit: (msg: WsServerMessage) => void;
    /** Defer arming the push until the caller's synchronous PR-flow push has finished. */
    deferPushArm?: (arm: () => void) => void;
  }) => Promise<string | null>;
  steerInputs?: () => { liveSteering: boolean; steeringCapable: boolean };
  /** docs/303 req 21 — with the setting off, the freshness mark and the nudge do not run. */
  statusCardEnabled?: () => boolean;
  /** docs/344 — the MCP sign-ins a process must have to be reused for this turn. */
  mcpSignInKey?: () => string;
  /** docs/341-code-mode-setting reqs 6, 7 — the value a resident must have been spawned with. */
  codeModeFor?: (agentId: AgentId) => boolean | undefined;
  /** The Claude Code memory value a resident must have been spawned with. */
  autoMemoryFor?: (agentId: AgentId) => boolean | undefined;
  /** docs/345-compaction-settings req 2 — the Claude Code window a resident must have been spawned with. */
  autoCompactWindowFor?: (agentId: AgentId) => number | undefined;
  /**
   * docs/303 req 35 — the stored card, rendered for the turn's prompt, or "" when the
   * setting is off or no card is stored. The gate and the read live in the wiring, so a
   * dispatched turn needs neither the session manager nor the credential store.
   */
  sessionStatusContext?: (sessionId: string) => string;
}

export function resetRunnerTurnState(runner: SessionRunnerInterface): void {
  // Stale teardown must not change the successor's accumulators or in-progress rows.
  runner.turnEpoch = (runner.turnEpoch ?? 0) + 1;
  runner.clearTurnEventBuffer();
  runner.turnSummary = "";
  runner.accumulatedText = "";
  runner.accumulatedToolUse = [];
  runner.chatMessageGroups = [];
  runner.needsNewMessageGroup = true;
  runner.steeredMessages = [];
  runner.recordedCards = [];
  runner.unreplayedRows = undefined;
  runner.statusUpdated = false;
  runner.awaitingUserAnswer = false;
  runner.wasInterrupted = false;
  runner.pendingCommitLink = null;
  clearCommittedBodyIds(runner.committedBodyIds);
  resetVoiceNoteTurnState(runner);
}

// An idle turn can still have a resident CLI reading or rotating credentials.
export function sessionHasLiveAgent(
  registry: SessionRunnerRegistry | null | undefined,
  sessionId: string,
): boolean {
  return (registry?.get(sessionId)?.getAgent() ?? null) !== null;
}

// The browser's "Agent running": `active_runners` and the background work of `session_attention`.
export function isAgentWorking(
  runner: Pick<SessionRunnerInterface, "running" | "backgroundWorkDescriptions"> | undefined,
): boolean {
  return !!runner && (runner.running || runner.backgroundWorkDescriptions.length > 0);
}

export interface SessionRunnerEvents {
  message: [WsServerMessage];
  idle: [];
  /**
   * A container runner's forced disposal is about to stop listening to its agent, so no exit
   * will end the turn. Not sent with `preserveAgent`; a local agent's exit still arrives.
   */
  disposing: [];
  disposed: [];
  /** As `turn_abandoned`, while the runner still holds the turn: a queued one can start before that. */
  turn_abandoning: [];
  /** Worker reconciliation found the turn gone without a terminal agent event. */
  turn_abandoned: [];
  /** Per-turn signal: each dispatch latches it before queue drain can replace runner state. */
  turn_result: [{ compact: boolean }];
  background_work: [];
  /**
   * A hold that keeps `agentBusy` true came off: the post-turn hold, the last thing a turn
   * does (after its commit, PR flows and push), or an install.
   */
  work_released: [];
}

export interface SessionRunnerInterface extends EventEmitter<SessionRunnerEvents> {
  readonly sessionId: string;
  readonly sessionDir: string;

  running: boolean;
  /** Written only by `takeSessionHold` and the hold's own `release` (session-hold.ts). */
  sessionHold: SessionHold | null;
  /** Separate from the session hold, which a rebase or a restart owns. */
  mergeHold: boolean;
  /** The lease of a runner created while the merge was in flight; the merge ends it. */
  mergeLease?: number | undefined;
  /** docs/322 — the agent waits for the user's answer, so automatic turns are held. */
  readonly answerHold: boolean;
  readonly answerHoldStore?: AnswerHoldStore;
  /** Restores a saved delivery's settlement after a restart lost its callback. */
  readonly rebindDelivery?: SystemTurnDeps["rebindDelivery"];
  wasInterrupted: boolean;
  turnEpoch: number;
  /** The turnEpoch whose rows `finalizeTurnRows` has made final (planning#645). */
  finalizedTurnEpoch?: number;
  /** An adopted turn's rows as an earlier process saved them, until the replay has caught up. */
  unreplayedRows?: PersistedMessage[] | undefined;
  /** The replay is being handled; the turn is saved once, at its end. */
  replaying?: boolean;
  guardedUnavailable: boolean;
  readonly awaitingPermissionIds: Set<string>;
  /** Decaying CLI hints, gated on resident process liveness. */
  readonly backgroundTaskCount: number;
  readonly backgroundTaskDescriptions: string[];
  /** Actual brokered requests; these can outlive the main agent process. */
  readonly subAgentSpawnsInFlight: number;
  readonly subAgentSpawnLabels: string[];
  readonly backgroundWorkDescriptions: string[];
  /** Reclaim checks this union; running alone misses background and post-turn work. */
  readonly agentBusy: boolean;
  readonly postTurnWorkInFlight: boolean;
  /**
   * Also held for an armed auto-push. Returns the lease to pass to `endPostTurnWork` in a
   * `finally`, so an expired holder ends nothing.
   */
  beginPostTurnWork(): number;
  endPostTurnWork(lease: number): void;
  /** False once the lease expired, also when another holder keeps `postTurnWorkInFlight` true. */
  holdsPostTurnWork(lease: number): boolean;
  /** From a turn's end until its local commit settles. Narrower than the lease, which a push can hold for minutes. */
  readonly turnCommitPending: boolean;
  /** Returns the hold to pass back to `endTurnCommit`, so an expired holder ends nothing. */
  beginTurnCommit(): number;
  endTurnCommit(hold: number): void;
  setBackgroundTasks(tasks: BackgroundTaskInfo[]): void;
  clearBackgroundTasks(): void;
  /** Actual resident process mode, distinct from the adapter's static steering capability. */
  isStreamingActive: boolean;
  appliedPermissionMode: PermissionMode | undefined;
  /** Full spawn tuple; comparing the model alone misses service and credential changes. */
  appliedSpawnIdentity: string | undefined;
  residentRoute: { kind: ProviderRouteKind; id: string } | undefined;
  lastTurnErrored: boolean;
  accumulatedText: string;
  accumulatedToolUse: ClaudeContentBlockToolUse[];
  turnSummary: string;
  chatMessageGroups: ChatMessageGroup[];
  needsNewMessageGroup: boolean;
  steeredMessages: SteeredMessage[];
  recordedCards: RecordedChatCard[];
  /** docs/303 — the agent wrote or confirmed the status card during this turn. */
  statusUpdated: boolean;
  /** docs/303 req 13 — the turn ended with a question card or a plan to approve. */
  awaitingUserAnswer: boolean;
  agentId: AgentId;
  /** Defer linking until final chat rows exist; an early agent_result can precede final text. */
  pendingCommitLink: { commitHash: string; parentCommitHash: string } | null;

  /** Caller enforces authorization, credentials and budget; this leaves the main agent slot intact. */
  spawnSubAgent(req: SubAgentSpawnRequest): Promise<SubAgentRunResult>;

  getAgent(): AgentProcess | null;
  setAgent(a: AgentProcess | null): void;

  readonly messageQueue: QueuedMessage[];
  readonly queueLength: number;
  enqueue(msg: QueuedMessage): number;
  dequeue(): QueuedMessage | undefined;
  clearQueue(): void;
  getQueueSnapshot(): WsQueueRow[];

  activeDeliveryId: string | undefined;
  hasDelivery(deliveryId: string): boolean;
  /** Ask the process owner before destructive actions; the local running mirror can be stale. */
  hasTurnInFlight?(): Promise<boolean>;

  appendTerminalOutput(data: string): void;
  getTerminalOutputBuffer(): string;
  clearTerminalOutputBuffer(): void;

  getTurnEventBuffer(): WsServerMessage[];
  clearTurnEventBuffer(): void;
  emitMessage(msg: WsServerMessage): void;
  lastPersistedBufferIndex: number;
  /** Stable set of persisted bodies that reconnect snapshots may omit; cleared each turn. */
  readonly committedBodyIds: CommittedBodyIds;

  detectedPorts: number[];

  readonly presentations?: PresentStateEntry[];
  readonly supportsRemoteTerminal?: boolean;
  /** Registration precedes container creation; missing-container scans must skip this window. */
  readonly awaitingContainer?: boolean;
  readonly lastSseEventAt?: number;
  readonly workerStreamDownSince?: number;
  /** The first connect could not read the worker's status, so the stream is not open (planning#665). */
  readonly waitingForWorkerStatus?: boolean;
  createAgent?(agentId: AgentId): AgentProcess;
  getCodexBuiltinSkills?(): Promise<SkillInfo[]>;

  readonly viewerCount: number;
  attachViewer(): void;
  detachViewer(): void;
  readonly lastViewerDetachAt: number;
  buildPreviewStatus(): WsServerMessage;

  setServiceManager?(mgr: ServiceManager | null): void;
  /** Also call after orchestrator-side rewrites: in-container inotify may miss them. */
  reevaluateWorkspaceConfig?(): void;
  notifyWorkspaceRewritten?(rewrite?: string): void;
  /** Re-materialize plugin skills in the workspace (docs/262-plugins). */
  preparePlugins?(): Promise<void>;
  /** docs/327 — the session's declared MCP servers; null when shipit.yaml cannot be read. */
  serviceMcp?(): SessionServiceMcp | null;
  /** docs/327 — gives a resident agent the servers that were declared after it started. */
  syncServiceMcp?(): Promise<void>;
  readonly dependencyGap?: DependencyGap | null;
  resumeInFlightTurn?(): Promise<boolean>;
  /** planning#700 — take over the worker's idle resident process; call before the spawn guards. */
  attachIdleResident?(): Promise<boolean>;
  /** planning#700 — no agent here, and the worker holds a process the next turn can take over, or is not read yet. */
  readonly residentToAttach?: boolean;
  /** The worker and the install, which a fresh agent process waits for before it starts. */
  whenReadyForAgent?(): Promise<void>;

  setSystemTurnDeps(deps: SystemTurnDeps): void;
  assertCanDispatch(): void;
  /** Pass `{ whenBusy: "refuse" }` when a queued entry could never settle for this caller. */
  dispatch(opts: PreparedDispatch, admission?: DispatchAdmission): TurnHandle;
  /** Bypasses queue admission; requires canRunDispatchedTurn. */
  runDispatchedTurn(opts: PreparedDispatch): Promise<void>;
  readonly canRunDispatchedTurn: boolean;
  /** Schedule pushes for commits made outside a turn, including late sub-agent work. */
  schedulePostTurnPush(): void;

  onAgentFinished(): void;
  readonly disposed: boolean;
  /** preserveAgent leaves container-side work alive for restart adoption; local runners cannot preserve it. */
  dispose(opts?: { force?: boolean; preserveAgent?: boolean }): void;
  verifyRunningState(): Promise<boolean>;
}

export class SessionRunner extends EventEmitter<SessionRunnerEvents> implements SessionRunnerInterface {
  readonly sessionId: string;
  readonly sessionDir: string;

  private agent: AgentProcess | null = null;
  private _agentId: AgentId;
  private _isRunning = false;
  sessionHold: SessionHold | null = null;
  private _mergeHold = false;
  private _wasInterrupted = false;
  turnEpoch = 0;
  private _lastTurnErrored = false;
  private _guardedUnavailable = false;
  readonly awaitingPermissionIds = new Set<string>();
  private _backgroundTasks = new BackgroundTaskTracker(() => this.clearBackgroundTasks());
  private _isStreamingActive = false;
  private _appliedPermissionMode: PermissionMode | undefined = undefined;
  private _appliedSpawnIdentity: string | undefined = undefined;
  private _residentRoute: { kind: ProviderRouteKind; id: string } | undefined = undefined;
  private _accumulatedText = "";
  private _accumulatedToolUse: ClaudeContentBlockToolUse[] = [];
  private _turnSummary = "";
  private _chatMessageGroups: ChatMessageGroup[] = [];
  private _needsNewMessageGroup = true;
  private _steeredMessages: SteeredMessage[] = [];
  private _recordedCards: RecordedChatCard[] = [];
  private _statusUpdated = false;
  private _awaitingUserAnswer = false;
  private _messageQueue: QueuedMessage[] = [];
  activeDeliveryId: string | undefined;
  private _terminalOutputBuffer = "";
  private static readonly MAX_TERMINAL_BUFFER = 10_000;
  private _turnEventBuffer: WsServerMessage[] = [];
  private static readonly MAX_TURN_BUFFER = 1000;
  private static readonly MAX_QUEUE_SIZE = 50;
  lastPersistedBufferIndex = 0;
  readonly committedBodyIds = createCommittedBodyIds();
  private _viewerCount = 0;
  private _detectedPorts: number[] = [];
  private _disposed = false;
  pendingCommitLink: { commitHash: string; parentCommitHash: string } | null = null;
  private _subAgentHandles = new Map<Pick<SubAgentRunHandle, "cancel">, AgentId>();
  private _lastAnnouncedWork = "[]";
  private _postTurnHold = new PostTurnHold();
  private _turnCommitHold = new PostTurnHold();

  createAgent?: (agentId: AgentId) => AgentProcess;

  constructor(opts: {
    sessionId: string;
    sessionDir: string;
    defaultAgentId: AgentId;
  }) {
    super();
    this.sessionId = opts.sessionId;
    this.sessionDir = opts.sessionDir;
    this._agentId = opts.defaultAgentId;
  }

  get running(): boolean { return this._isRunning; }
  set running(v: boolean) {
    if (v && !this._isRunning) beginTurnSetup(this);
    this._isRunning = v;
  }
  get mergeHold(): boolean { return this._mergeHold; }
  set mergeHold(v: boolean) { this._mergeHold = v; }
  get answerHold(): boolean { return readAnswerHold(this._systemTurnDeps, this.sessionId); }
  get answerHoldStore(): AnswerHoldStore | undefined { return this._systemTurnDeps?.answerHold; }
  get rebindDelivery(): SystemTurnDeps["rebindDelivery"] { return this._systemTurnDeps?.rebindDelivery; }
  get wasInterrupted(): boolean { return this._wasInterrupted; }
  set wasInterrupted(v: boolean) { this._wasInterrupted = v; }
  get lastTurnErrored(): boolean { return this._lastTurnErrored; }
  set lastTurnErrored(v: boolean) { this._lastTurnErrored = v; }
  get guardedUnavailable(): boolean { return this._guardedUnavailable; }
  set guardedUnavailable(v: boolean) { this._guardedUnavailable = v; }
  get isStreamingActive(): boolean { return this._isStreamingActive; }
  set isStreamingActive(v: boolean) {
    this._isStreamingActive = v;
    // Liveness changes the reported task list even when its stored entries did not change.
    this.announceBackgroundWork();
  }
  get backgroundTaskCount(): number { return this._backgroundTasks.count(this._isStreamingActive); }
  get backgroundTaskDescriptions(): string[] { return this._backgroundTasks.descriptions(this._isStreamingActive); }
  get subAgentSpawnsInFlight(): number { return this._subAgentHandles.size; }
  get subAgentSpawnLabels(): string[] {
    return [...this._subAgentHandles.values()].map((id) => `${getAgentDisplayName(id)} consult`);
  }
  get backgroundWorkDescriptions(): string[] {
    return [...this.backgroundTaskDescriptions, ...this.subAgentSpawnLabels];
  }
  get agentBusy(): boolean {
    return this._isRunning
      || this.backgroundTaskCount > 0
      || this.subAgentSpawnsInFlight > 0
      || this._postTurnHold.active;
  }
  get postTurnWorkInFlight(): boolean { return this._postTurnHold.active; }
  beginPostTurnWork(): number { return this._postTurnHold.begin(); }
  holdsPostTurnWork(lease: number): boolean { return this._postTurnHold.isHeldBy(lease); }
  endPostTurnWork(lease: number): void {
    this._postTurnHold.end(lease);
    if (!this._postTurnHold.active) this.emit("work_released");
  }
  get turnCommitPending(): boolean { return this._turnCommitHold.active; }
  beginTurnCommit(): number { return this._turnCommitHold.begin(); }
  endTurnCommit(hold: number): void { this._turnCommitHold.end(hold); }
  setBackgroundTasks(tasks: BackgroundTaskInfo[]): void {
    this._backgroundTasks.set(tasks);
    this.announceBackgroundWork();
  }
  clearBackgroundTasks(): void {
    // The SSE announcement updates the sidebar only; the open chat's row needs this message.
    if (this._backgroundTasks.clear()) {
      const descriptions = this.backgroundWorkDescriptions;
      this.emitMessage({ type: "background_tasks", sessionId: this.sessionId, count: descriptions.length, descriptions });
    }
    this.announceBackgroundWork();
  }
  private announceBackgroundWork(): void {
    const next = JSON.stringify(this.backgroundWorkDescriptions);
    if (next === this._lastAnnouncedWork) return;
    this._lastAnnouncedWork = next;
    this.emit("background_work");
  }
  get appliedPermissionMode(): PermissionMode | undefined { return this._appliedPermissionMode; }
  set appliedPermissionMode(v: PermissionMode | undefined) { this._appliedPermissionMode = v; }
  get appliedSpawnIdentity(): string | undefined { return this._appliedSpawnIdentity; }
  set appliedSpawnIdentity(v: string | undefined) { this._appliedSpawnIdentity = v; }
  get residentRoute(): { kind: ProviderRouteKind; id: string } | undefined { return this._residentRoute; }
  set residentRoute(v: { kind: ProviderRouteKind; id: string } | undefined) { this._residentRoute = v; }
  get accumulatedText(): string { return this._accumulatedText; }
  set accumulatedText(s: string) { this._accumulatedText = s; }
  get accumulatedToolUse(): ClaudeContentBlockToolUse[] { return this._accumulatedToolUse; }
  set accumulatedToolUse(blocks: ClaudeContentBlockToolUse[]) { this._accumulatedToolUse = blocks; }
  get turnSummary(): string { return this._turnSummary; }
  set turnSummary(s: string) { this._turnSummary = s; }
  get chatMessageGroups(): ChatMessageGroup[] { return this._chatMessageGroups; }
  set chatMessageGroups(groups: ChatMessageGroup[]) { this._chatMessageGroups = groups; }
  get needsNewMessageGroup(): boolean { return this._needsNewMessageGroup; }
  set needsNewMessageGroup(v: boolean) { this._needsNewMessageGroup = v; }
  get steeredMessages(): SteeredMessage[] { return this._steeredMessages; }
  set steeredMessages(m: SteeredMessage[]) { this._steeredMessages = m; }
  get recordedCards(): RecordedChatCard[] { return this._recordedCards; }
  set recordedCards(m: RecordedChatCard[]) { this._recordedCards = m; }
  get statusUpdated(): boolean { return this._statusUpdated; }
  set statusUpdated(v: boolean) { this._statusUpdated = v; }
  get awaitingUserAnswer(): boolean { return this._awaitingUserAnswer; }
  set awaitingUserAnswer(v: boolean) { this._awaitingUserAnswer = v; }
  get agentId(): AgentId { return this._agentId; }
  set agentId(id: AgentId) { this._agentId = id; }

  async spawnSubAgent(req: SubAgentSpawnRequest): Promise<SubAgentRunResult> {
    const factory = this._systemTurnDeps?.agentFactory;
    if (!factory) {
      return { status: "error", text: "", truncated: false, durationMs: 0, costUsd: 0, error: "Sub-agent factory unavailable" };
    }
    if (!req.prepareHome) return this.runLocalSubAgent(req, factory);
    // In flight from here until the CLI's own handle takes over: a dispose waits for it or cancels it.
    const controller = new AbortController();
    const preparing = { cancel: () => { controller.abort(new Error("The session's runner was disposed.")); } };
    this._subAgentHandles.set(preparing, req.agentId);
    this.announceBackgroundWork();
    try {
      await req.prepareHome(controller.signal);
      controller.signal.throwIfAborted();
      return await this.runLocalSubAgent(req, factory, preparing);
    } finally {
      this._subAgentHandles.delete(preparing);
      this.announceBackgroundWork();
    }
  }

  private async runLocalSubAgent(
    req: SubAgentSpawnRequest,
    factory: (agentId: AgentId) => AgentProcess,
    /** The handle that this run's own one replaces. */
    preparing?: Pick<SubAgentRunHandle, "cancel">,
  ): Promise<SubAgentRunResult> {
    const agent = factory(req.agentId);
    const runOpts = {
      prompt: req.prompt,
      cwd: this.sessionDir,
      model: req.model,
      ...(req.serviceRouting !== undefined ? { serviceRouting: req.serviceRouting } : {}),
      ...(req.homeDir !== undefined ? { homeDir: req.homeDir } : {}),
      ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}),
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      ...(req.maxOutputChars !== undefined ? { maxOutputChars: req.maxOutputChars } : {}),
      ...(req.sandbox ? { sandbox: true } : {}),
      ...(req.autoMemory === false ? { autoMemory: false } : {}),
    };
    const handle = runAgentToCompletion(agent, runOpts, Date.now());
    this._subAgentHandles.set(handle, req.agentId);
    if (preparing) this._subAgentHandles.delete(preparing);
    this.announceBackgroundWork();
    const prev = process.env.SHIPIT_AGENT_DEPTH;
    try {
      process.env.SHIPIT_AGENT_DEPTH = String(req.depth + 1);
      handle.start(() => { agent.run(buildSubAgentRunParams(runOpts)); });
      if (prev === undefined) Reflect.deleteProperty(process.env, "SHIPIT_AGENT_DEPTH");
      else process.env.SHIPIT_AGENT_DEPTH = prev;
      return await handle.promise;
    } finally {
      this._subAgentHandles.delete(handle);
      this.announceBackgroundWork();
      try { agent.kill(); } catch { /* already exited */ }
    }
  }

  getAgent(): AgentProcess | null { return this.agent; }
  setAgent(a: AgentProcess | null): void {
    // A displaced process cannot settle through its now-stale terminal events.
    if (a && this.agent && this.agent !== a) this.agent.emit("superseded");
    this.agent = a;
    // Preserve applied settings across proxy churn while the streaming CLI remains alive.
    if (a === null && !this._isStreamingActive) {
      this._appliedPermissionMode = undefined;
      this._appliedSpawnIdentity = undefined;
      this._residentRoute = undefined;
    }
  }

  get messageQueue(): QueuedMessage[] { return this._messageQueue; }
  get queueLength(): number { return this._messageQueue.length; }
  enqueue(msg: QueuedMessage): number {
    if (this._messageQueue.length >= SessionRunner.MAX_QUEUE_SIZE) {
      throw new Error(`Message queue is full (max ${SessionRunner.MAX_QUEUE_SIZE})`);
    }
    msg.sendOrder ??= nextSendOrder();
    this._messageQueue.push(msg);
    return this._messageQueue.length;
  }
  dequeue(): QueuedMessage | undefined { return this._messageQueue.shift(); }
  hasDelivery(deliveryId: string): boolean {
    if (this.activeDeliveryId === deliveryId) return true;
    return this._messageQueue.some((m) => m.deliveryId === deliveryId);
  }
  clearQueue(): void {
    forgetHeldEntries(this.answerHoldStore, this._messageQueue);
    settleDroppedQueueEntries(this._messageQueue, "queue cleared");
    this._messageQueue.length = 0;
  }
  getQueueSnapshot(): WsQueueRow[] {
    return queueSnapshot(this._messageQueue);
  }

  appendTerminalOutput(data: string): void {
    this._terminalOutputBuffer += data;
    if (this._terminalOutputBuffer.length > SessionRunner.MAX_TERMINAL_BUFFER) {
      this._terminalOutputBuffer = this._terminalOutputBuffer.slice(-SessionRunner.MAX_TERMINAL_BUFFER);
    }
  }
  getTerminalOutputBuffer(): string { return this._terminalOutputBuffer; }
  clearTerminalOutputBuffer(): void { this._terminalOutputBuffer = ""; }

  getTurnEventBuffer(): WsServerMessage[] { return [...this._turnEventBuffer]; }
  clearTurnEventBuffer(): void { this._turnEventBuffer = []; this.lastPersistedBufferIndex = 0; }
  emitMessage(msg: WsServerMessage): void {
    if (this._turnEventBuffer.length < SessionRunner.MAX_TURN_BUFFER) {
      this._turnEventBuffer.push(msg);
    } else if (this._turnEventBuffer.length === SessionRunner.MAX_TURN_BUFFER) {
      const keep = 10;
      const recent = this._turnEventBuffer.length - keep;
      this._turnEventBuffer = [
        ...this._turnEventBuffer.slice(0, keep),
        ...this._turnEventBuffer.slice(recent),
        msg,
      ];
      const saved = this.lastPersistedBufferIndex;
      this.lastPersistedBufferIndex = Math.min(saved, keep) + Math.max(0, saved - recent);
    }
    this.emit("message", msg);
  }

  get detectedPorts(): number[] { return this._detectedPorts; }
  set detectedPorts(ports: number[]) { this._detectedPorts = ports; }
  get viewerCount(): number { return this._viewerCount; }
  private _lastViewerDetachAt = 0;
  get lastViewerDetachAt(): number { return this._lastViewerDetachAt; }
  attachViewer(): void {
    this._viewerCount++;
    this._lastViewerDetachAt = 0;
  }
  detachViewer(): void {
    this._viewerCount = Math.max(0, this._viewerCount - 1);
    // Preserve the first final-detach timestamp across duplicate detach calls.
    if (this._viewerCount === 0 && this._lastViewerDetachAt === 0) {
      this._lastViewerDetachAt = Date.now();
    }
  }
  buildPreviewStatus(): WsServerMessage {
    return { type: "preview_status", running: false, port: 5173, url: "http://localhost:5173", sessionId: this.sessionId };
  }

  private _systemTurnDeps: SystemTurnDeps | null = null;

  setSystemTurnDeps(deps: SystemTurnDeps): void {
    this._systemTurnDeps = deps;
  }

  assertCanDispatch(): void {
    const authorize = this._systemTurnDeps?.authorizeDispatch;
    if (!authorize) {
      if (process.env.NODE_ENV === "test") return;
      throw new AgentTurnAdmissionError(this.sessionId);
    }
    authorize(this.sessionId);
  }

  dispatch(opts: PreparedDispatch, admission?: DispatchAdmission): TurnHandle {
    return dispatchOnRunner(this, this._systemTurnDeps, opts, admission);
  }

  get canRunDispatchedTurn(): boolean { return this._systemTurnDeps !== null; }

  schedulePostTurnPush(): void {
    this._systemTurnDeps?.scheduleAutoPush(this.sessionDir, this.sessionId);
  }

  async runDispatchedTurn(opts: PreparedDispatch): Promise<void> {
    const deps = this._systemTurnDeps!;
    await runDispatchedTurn(this, deps, this._agentId, opts, (agentId) => {
      const agent = deps.agentFactory(agentId);
      this.setAgent(agent);
      return agent;
    });
  }

  onAgentFinished(): void {
    if (!this._isRunning && this._messageQueue.length === 0) {
      this.emit("idle");
    }
  }

  async verifyRunningState(): Promise<boolean> {
    return this._isRunning;
  }

  get disposed(): boolean { return this._disposed; }
  dispose(opts?: { force?: boolean }): void {
    if (this._disposed) return;
    if (this._isRunning && !opts?.force) {
      console.log(`[session-runner:${this.sessionId}] dispose() skipped — agent is running`);
      return;
    }
    if (this._subAgentHandles.size > 0 && !opts?.force) {
      console.log(
        `[session-runner:${this.sessionId}] dispose() skipped — ${this._subAgentHandles.size} sub-agent spawn(s) in flight`,
      );
      return;
    }
    // Includes armed auto-push work after running becomes false.
    if (this._postTurnHold.active && !opts?.force) {
      console.log(
        `[session-runner:${this.sessionId}] dispose() skipped — a turn's post-turn sequence is still running`,
      );
      return;
    }
    this._disposed = true;
    this._postTurnHold.reset();
    this._turnCommitHold.reset();
    for (const handle of this._subAgentHandles.keys()) {
      try { handle.cancel(); } catch { /* best-effort */ }
    }
    this._subAgentHandles.clear();
    if (this.agent) { this.agent.kill(); this.agent = null; }
    settleDroppedQueueEntries(withoutHeldEntries(this._messageQueue), "runner disposed");
    this._messageQueue.length = 0;
    this._turnEventBuffer = [];
    this._isRunning = false;
    this._isStreamingActive = false;
    this._backgroundTasks.clear();
    this._appliedPermissionMode = undefined;
    this._appliedSpawnIdentity = undefined;
      this._residentRoute = undefined;
    // Direct field clears bypass setters; report the change before removing listeners.
    this.announceBackgroundWork();
    this.emit("disposed");
    this.removeAllListeners();
  }
}

export type SessionRunnerFactory = (opts: {
  sessionId: string;
  sessionDir: string;
  defaultAgentId: AgentId;
  depCacheDir?: string;
}) => SessionRunnerInterface;

export class SessionRunnerRegistry {
  private runners = new Map<string, SessionRunnerInterface>();
  // Survives disposal so a stale viewer can detect replacement from the next snapshot.
  private incarnations = new Map<string, number>();
  private _runnerFactory: SessionRunnerFactory;
  private _depCacheDirResolver?: (sessionId: string) => string | undefined;
  private _onRunnerIdle?: (sessionId: string) => void;
  private _onRunnerCreated?: (runner: SessionRunnerInterface) => void;
  private _onViewersOrphaned?: (sessionId: string, incarnation: number) => void;
  private replacing = new Set<string>();
  // Sessions whose runner was disposed while viewers were still attached to it.
  private orphanedViewers = new Set<string>();

  constructor(opts?: {
    runnerFactory?: SessionRunnerFactory;
    depCacheDirResolver?: (sessionId: string) => string | undefined;
    onRunnerIdle?: (sessionId: string) => void;
    onRunnerCreated?: (runner: SessionRunnerInterface) => void;
    // Viewers left on a disposed runner get no events from its replacement.
    onViewersOrphaned?: (sessionId: string, incarnation: number) => void;
  }) {
    this._runnerFactory = opts?.runnerFactory ?? ((o) => new SessionRunner(o));
    this._depCacheDirResolver = opts?.depCacheDirResolver;
    this._onRunnerIdle = opts?.onRunnerIdle;
    this._onRunnerCreated = opts?.onRunnerCreated;
    this._onViewersOrphaned = opts?.onViewersOrphaned;
  }

  getOrCreate(sessionId: string, sessionDir: string, defaultAgentId: AgentId): SessionRunnerInterface {
    let runner = this.runners.get(sessionId);
    if (runner && !runner.disposed) {
      return runner;
    }

    runner = this._runnerFactory({
      sessionId,
      sessionDir,
      defaultAgentId,
      depCacheDir: this._depCacheDirResolver?.(sessionId),
    });
    this.incarnations.set(sessionId, (this.incarnations.get(sessionId) ?? 0) + 1);
    const created = runner;
    created.on("disposed", () => {
      if (created.viewerCount > 0) this.orphanedViewers.add(sessionId);
      this.runners.delete(sessionId);
    });
    if (this._onRunnerIdle) {
      const cb = this._onRunnerIdle;
      runner.on("idle", () => cb(sessionId));
    }
    this._onRunnerCreated?.(runner);
    this.runners.set(sessionId, runner);
    if (this.orphanedViewers.delete(sessionId)) {
      this._onViewersOrphaned?.(sessionId, this.incarnation(sessionId));
    }
    return runner;
  }

  incarnation(sessionId: string): number {
    return this.incarnations.get(sessionId) ?? 0;
  }

  get(sessionId: string): SessionRunnerInterface | undefined {
    const runner = this.runners.get(sessionId);
    if (runner?.disposed) {
      this.runners.delete(sessionId);
      return undefined;
    }
    return runner;
  }

  listActive(): string[] {
    return [...this.runners.entries()]
      .filter(([, r]) => r.running && !r.disposed)
      .map(([id]) => id);
  }

  dispose(sessionId: string, opts?: { force?: boolean; preserveAgent?: boolean }): void {
    this.runners.get(sessionId)?.dispose(opts);
  }

  /** While a restart runs, the next runner can still take over the queue of the one it stopped. */
  isBeingReplaced(sessionId: string): boolean {
    return this.replacing.has(sessionId);
  }

  async whileReplacing<T>(sessionId: string, restart: () => Promise<T>): Promise<T> {
    this.replacing.add(sessionId);
    try {
      return await restart();
    } finally {
      this.replacing.delete(sessionId);
    }
  }

  disposeAll(opts?: { preserveAgent?: boolean }): void {
    for (const runner of this.runners.values()) {
      runner.dispose({ force: true, ...(opts?.preserveAgent ? { preserveAgent: true } : {}) });
    }
    this.runners.clear();
  }

  get size(): number { return this.runners.size; }

  ids(): string[] { return [...this.runners.keys()]; }
}
