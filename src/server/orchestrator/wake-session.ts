import type { SessionManager } from "./sessions.js";
import type { SessionRunnerInterface, SessionRunnerRegistry } from "./session-runner.js";
import { prepareDispatch, withSettlement, type PreparedDispatch } from "./prepared-dispatch.js";
import {
  createTurnSettlement,
  turnRefused,
  type TurnHandle,
  type TurnOutcome,
  type TurnSettlement,
} from "./turn-settlement.js";
import { toQueuedMessage } from "./session-runner.js";
import { readAnswerHold } from "./turn-admission.js";
import { holdTurn } from "./held-turns.js";
import { releaseQueuedTurn } from "./queue-drain.js";
import type { CredentialStore } from "./credential-store.js";
import type { ProviderAccountManager } from "./provider-account-manager.js";
import type { SessionContainerManager } from "./session-container.js";
import type { AgentId, PermissionMode, SessionInfo, SessionMessageOrigin } from "../shared/types.js";
import { ContainerSessionRunner } from "./container-session-runner.js";
import { prepareSessionAgentEnvironment } from "./session-agent-env.js";
import { reconcileRunnerAgent } from "./reconcile-runner-agent.js";
import type { QueueHold } from "./services/recovery.js";
import { isArchived } from "./archived-session.js";

export interface WakeSessionDeps {
  sessionManager: SessionManager;
  runnerRegistry: SessionRunnerRegistry;
  defaultAgentId: AgentId;
  credentialsDir?: string | undefined;
  credentialStore?: CredentialStore | undefined;
  providerAccountManager?: ProviderAccountManager | undefined;
  containerManager?: SessionContainerManager | null | undefined;
  restoreWorkspace?: ((sessionId: string) => Promise<boolean>) | undefined;
}

export interface WakeTurnOptions {
  /** Include all context; the wake may run much later. */
  text: string;
  activity?: string;
  messageOrigin?: SessionMessageOrigin;
  onSettled?: (outcome: TurnOutcome) => void;
  /** Worker-persisted identity lets adoption restore settlement after restart. */
  deliveryId?: string;
  /**
   * The caller's hold on this runner (docs/321-agent-requested-restart). The wake goes to
   * the head of what the hold kept queued, then the hold comes off: a message of the
   * user's runs before it, and anything else after it (docs/329-user-steers-every-turn).
   */
  releaseHold?: QueueHold;
  /**
   * docs/328-session-message-inbox — a turn that starts now or is refused, never a queued
   * one. Its caller does not wait for its settlement.
   */
  startOrRefuse?: { automatic: boolean; passesQuestionHold?: boolean };
  /** For a wake that resumes a stopped turn: the mode that turn ran in. */
  permissionMode?: PermissionMode | undefined;
  /** An earlier attempt of this wake put `text` in the transcript already. */
  promptShown?: boolean;
  /** Read again just before dispatch, after a preparation that can take tens of seconds. */
  stillWanted?: () => boolean;
}

// Dispatch also waits for readiness; this wait exposes early boot failures.
const WAKE_WORKER_READY_TIMEOUT_MS = 30_000;

/**
 * Resolves once the turn is dispatched, NOT once it runs. Read `admitted` on the handle:
 * a wake queued behind a running turn or a session hold has started nothing (docs/304).
 */
export async function wakeSessionWithTurn(
  deps: WakeSessionDeps,
  session: SessionInfo,
  opts: WakeTurnOptions,
): Promise<TurnHandle> {
  if (!session.workspaceDir) {
    throw new Error(`session ${session.id} has no workspace`);
  }
  const { sessionManager } = deps;

  // docs/322 — nothing may run before the user replies, so nothing is booted to wait.
  // docs/322 req 2 — such a turn passes a waiting question, but not a stopped run (docs/324 req 33).
  const passesHold = opts.startOrRefuse?.passesQuestionHold === true;
  const answerHeld = readAnswerHold({ answerHold: sessionManager }, session.id, { exceptQuestion: passesHold });
  if (answerHeld && opts.startOrRefuse?.automatic) {
    const settlement = createTurnSettlement();
    settlement.noteAdmission("refused");
    settlement.settle(turnRefused("the agent waits for the user's answer"));
    return settlement;
  }
  if (answerHeld && !opts.startOrRefuse) {
    const settlement = createTurnSettlement();
    const entry = toQueuedMessage(withSettlement(wakeDispatch(session.id, opts), settlement));
    if (holdTurn(sessionManager, session.id, entry)) {
      settlement.noteAdmission("queued");
      console.log(`[wake-session] held a wake for ${session.id} until the user answers`);
      // No wake runs ahead of what the caller's hold kept queued, so that can go now.
      if (opts.releaseHold) {
        opts.releaseHold.release();
        releaseQueuedTurn(opts.releaseHold.runner);
      }
      return settlement;
    }
  }

  // Asked before the boot too: a session that was archived meanwhile must get no container.
  refuseArchived(sessionManager, session.id);
  if (deps.restoreWorkspace) await deps.restoreWorkspace(session.id);
  if (opts.stillWanted && !opts.stillWanted()) return unwantedWake();
  const runner = await bootSessionRunner({ ...deps, restoreWorkspace: undefined }, session);
  if (opts.stillWanted && !opts.stillWanted()) return unwantedWake();

  const prepared = wakeDispatch(session.id, opts);
  if (opts.releaseHold && !opts.startOrRefuse) return queueAheadAndRelease(runner, opts.releaseHold, prepared);
  opts.releaseHold?.release();
  // A wake is work of its own: it waits for a running turn and is never steered into it.
  return runner.dispatch(prepared, {
    whenBusy: opts.startOrRefuse ? "refuse" : "queue",
    ...(passesHold ? { passesQuestionHold: true } : {}),
  });
}

/** Asked again after each wait, which can be long enough for an archive. */
function refuseArchived(sessionManager: SessionManager, sessionId: string): void {
  if (isArchived(sessionManager, sessionId)) throw new Error(`session ${sessionId} is archived`);
}

function unwantedWake(): TurnHandle {
  const settlement = createTurnSettlement();
  settlement.noteAdmission("refused");
  settlement.settle(turnRefused("the wake is no longer wanted"));
  return settlement;
}

/**
 * The session's runner while it can still run something. One can outlive its container; the
 * wake path replaces that one, so its state says nothing.
 */
export function liveRunnerOf(
  deps: Pick<WakeSessionDeps, "runnerRegistry" | "containerManager">,
  sessionId: string,
): SessionRunnerInterface | undefined {
  const runner = deps.runnerRegistry.get(sessionId);
  if (!runner || runner.disposed) return undefined;
  if (!deps.containerManager || runner.awaitingContainer) return runner;
  const container = deps.containerManager.get(sessionId);
  return container?.status === "running" || container?.status === "starting" ? runner : undefined;
}

/**
 * The session's runner, with a container started for it when none runs. Throws when the
 * container could not be resumed.
 */
export async function bootSessionRunner(
  deps: WakeSessionDeps,
  session: SessionInfo,
): Promise<SessionRunnerInterface> {
  const {
    sessionManager,
    runnerRegistry,
    containerManager,
    credentialsDir,
    credentialStore,
    providerAccountManager,
    defaultAgentId,
  } = deps;
  if (!session.workspaceDir) {
    throw new Error(`session ${session.id} has no workspace`);
  }

  // Recreate reclaimed workspaces before booting a container against them.
  if (deps.restoreWorkspace) await deps.restoreWorkspace(session.id);
  refuseArchived(sessionManager, session.id);

  if (containerManager) {
    const stale = runnerRegistry.get(session.id);
    const sc = containerManager.get(session.id);
    const live = !!sc && (sc.status === "running" || sc.status === "starting");
    // A create still in preflight has no container record yet; it is not stale.
    if (stale && !live && !stale.awaitingContainer) runnerRegistry.dispose(session.id, { force: true });
  }

  const runner = runnerRegistry.getOrCreate(
    session.id,
    session.workspaceDir,
    session.agentId ?? defaultAgentId,
  );

  // getOrCreate does not update an existing runner's agent selection.
  const effectiveAgentId = reconcileRunnerAgent(runner, session.agentId);

  // Avoid changing a live turn's credentials; its queued successor prepares its own.
  if (!runner.running && credentialsDir && credentialStore) {
    await prepareSessionAgentEnvironment(runner, {
      sessionId: session.id,
      agentId: effectiveAgentId,
      // The wake reuses a resident process, which can reread what a repair removes.
      ...(runner.isStreamingActive && runner.getAgent() !== null ? { reusingResidentAgent: true } : {}),
      deps: {
        credentialsDir,
        credentialStore,
        sessionManager,
        ...(providerAccountManager ? { providerAccountManager } : {}),
      },
    });
  }

  if (runner instanceof ContainerSessionRunner) {
    await Promise.race([
      runner.whenWorkerReady(),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, WAKE_WORKER_READY_TIMEOUT_MS);
        t.unref?.();
      }),
    ]);
  }
  refuseArchived(sessionManager, session.id);
  if (runner.disposed) {
    throw new Error(`session ${session.id} container could not be resumed; wake-turn not delivered`);
  }
  return runner;
}

function queueAheadAndRelease(
  runner: SessionRunnerInterface,
  hold: QueueHold,
  prepared: PreparedDispatch,
): TurnSettlement {
  const settlement = createTurnSettlement();
  settlement.noteAdmission("queued");
  const entry = toQueuedMessage(withSettlement(prepared, settlement));
  runner.messageQueue.unshift(entry);
  hold.release();
  releaseQueuedTurn(runner);
  // A late answer hold also takes the entry out of the queue, into the saved hold.
  if (!runner.messageQueue.includes(entry) && !runner.answerHold) settlement.noteAdmission("started");
  runner.emitMessage({ type: "queue_updated", sessionId: runner.sessionId, queue: runner.getQueueSnapshot() });
  return settlement;
}

function wakeDispatch(sessionId: string, opts: WakeTurnOptions): PreparedDispatch {
  // The callback preserves synchronous settlement; awaiting the handle adds a microtask.
  const onSettled = opts.onSettled;
  return prepareDispatch({
    text: opts.text,
    agentInterface: undefined,
    messageOrigin: opts.messageOrigin,
    activity: opts.activity,
    automatic: opts.startOrRefuse && !opts.startOrRefuse.automatic ? undefined : true,
    unattended: true,
    ...(opts.promptShown ? { promptShown: true } : {}),
    heldId: undefined,
    ...(onSettled
      ? {
          onTurnComplete: (outcome: TurnOutcome) => {
            try {
              onSettled(outcome);
            } catch (err) {
              console.error(`[wake-session] settlement handler for ${sessionId} threw:`, err);
            }
          },
        }
      : { onTurnComplete: undefined }),
    deliveryId: opts.deliveryId,
    dictated: undefined,
    resetMergedBranch: undefined,
    compactContext: undefined,
    silent: undefined,
    execution: undefined,
    images: undefined,
    files: undefined,
    uploads: undefined,
    permissionMode: opts.permissionMode,
    postTurn: undefined,
  });
}
