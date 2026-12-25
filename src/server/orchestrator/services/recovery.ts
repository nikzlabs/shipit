import type { AgentId, RescuePhase } from "../../shared/types.js";
import type { SessionManager } from "../sessions.js";
import type { SessionContainerManager } from "../session-container.js";
import type { QueuedMessage, SessionRunnerRegistry, SessionRunnerInterface } from "../session-runner.js";
import { egressContainmentDiffers, type ServiceManager } from "../service-manager.js";
import type { SessionOomCircuitBreaker } from "../oom-circuit-breaker.js";
import type { SessionLoopDetector } from "../loop-detector.js";
import { ServiceError } from "./types.js";
import {
  runPostInterruptCommit,
  scheduleInterruptCommit,
  type PostInterruptCommitDeps,
} from "./post-interrupt-commit.js";
import { currentTurnPhase, noteUserStop, requestStopDuringSetup, turnInSetup } from "../turn-stop-request.js";
import { returnQueueOnStop } from "../queue-return.js";
import { stopCompactionContinuation } from "./agent-compaction-stop.js";
import { takeSessionHold } from "../session-hold.js";

/** The worker's 404 answer to `/agent/kill` (agent-controller.ts). */
const NO_AGENT_RUNNING = "No agent running";
const RECOVERY_WORKER_TIMEOUT_MS = 3000;
const RESTART_READY_TIMEOUT_MS = 8000;
const RESTART_FLUSH_TIMEOUT_MS = 10000;
const STOP_STACK_TIMEOUT_MS = 10000;
const DESTROY_CONTAINER_TIMEOUT_MS = 8000;
const REAP_ORPHANS_TIMEOUT_MS = 10000;

interface RecoveryRunner extends SessionRunnerInterface {
  killAgentOnWorker?: (opts?: { timeoutMs?: number }) => Promise<void>;
  serviceManager?: ServiceManager | null;
  preserveComposeOnDispose?: boolean;
}

export interface RecoveryDeps {
  sessionManager: SessionManager;
  containerManager: SessionContainerManager | null;
  runnerRegistry: SessionRunnerRegistry;
  defaultAgentId: AgentId;
  oomBreaker?: SessionOomCircuitBreaker;
  loopDetector?: SessionLoopDetector;
  postInterruptCommitDeps?: PostInterruptCommitDeps;
  sseBroadcast?: (event: string, data: unknown) => void;
}

interface KillAgentResult {
  killed: boolean;
  noop: boolean;
}

export interface RestartContainerResult {
  ok: true;
  noContainer: boolean;
  newContainerState: "running" | "starting" | "missing" | "pending";
  error: string | null;
}

export async function killAgent(
  deps: RecoveryDeps,
  sessionId: string,
  // The user's own Kill empties the queue as their Stop does (docs/330). A restart of the
  // process for another reason, such as a plugin install, leaves it.
  opts: { stoppedByUser?: boolean } = {},
): Promise<KillAgentResult> {
  const session = deps.sessionManager.get(sessionId);
  if (!session) throw new ServiceError(404, "Session not found");

  const runner: RecoveryRunner | undefined = deps.runnerRegistry.get(sessionId);
  if (!runner) {
    return { killed: false, noop: true };
  }

  runner.wasInterrupted = true;
  noteUserStop(runner);
  stopCompactionContinuation(deps.sessionManager, runner);
  if (opts.stoppedByUser) returnQueueOnStop(runner);
  const killedEpoch = runner.turnEpoch;
  const killedPhase = currentTurnPhase(runner);
  const victim = runner.getAgent();
  // As for Stop: a turn that sets up, or whose sign-in is under repair, ends itself. Its claim
  // stays until then, so that no other turn starts beside it. Its epoch can move meanwhile.
  const turnEndsItself = (): boolean =>
    opts.stoppedByUser === true && runner.running && currentTurnPhase(runner) === killedPhase && turnInSetup(runner);

  if (runner.killAgentOnWorker) {
    try {
      await runner.killAgentOnWorker({ timeoutMs: RECOVERY_WORKER_TIMEOUT_MS });
    } catch (err) {
      const nothingToKill = (err as Error).message === NO_AGENT_RUNNING;
      if (!nothingToKill || !turnEndsItself()) {
        throw new ServiceError(
          502,
          `Worker unreachable — try Restart agent container. (${(err as Error).message})`,
        );
      }
      // A resident whose exit was missed: the turn must not wait for it.
      if (runner.getAgent() === victim) runner.setAgent(null);
    }
  } else {
    if (!victim && !turnEndsItself()) return { killed: false, noop: true };
    victim?.kill();
    runner.setAgent(null);
  }

  runner.emitMessage({ type: "agent_interrupted", sessionId: runner.sessionId });

  // Worker acknowledgement does not guarantee a later agent_done event. A turn that started
  // while the kill was awaited — a drained message, a requested compaction, even one still in
  // setup — is not the one killed.
  if (turnEndsItself()) {
    requestStopDuringSetup(runner);
    return { killed: true, noop: false };
  }
  if (runner.turnEpoch === killedEpoch && currentTurnPhase(runner) === killedPhase) runner.running = false;

  if (deps.postInterruptCommitDeps) {
    scheduleInterruptCommit({ deps: deps.postInterruptCommitDeps, runner });
  }

  return { killed: true, noop: false };
}

export interface RestartContainerOpts {
  /** False for settings-driven rebuilds; only Rescue grants another OOM retry. */
  resetBreakers?: boolean;
  /** Quick Capture can resolve an agent before persisting it in the session. */
  agentSeed?: AgentId;
}

// Old viewers remain on disposed runners; only global SSE reaches them all.
function announceRunnerReplaced(
  deps: Pick<RecoveryDeps, "sseBroadcast" | "runnerRegistry">,
  sessionId: string,
): void {
  deps.sseBroadcast?.("runner_replaced", {
    sessionId,
    incarnation: deps.runnerRegistry.incarnation(sessionId),
  });
}

/**
 * Before the dispose: `runPostInterruptCommit` does nothing on a disposed runner. It also runs beside
 * an ordinary post-turn sequence, which can be an earlier turn's, or wait for an exit that this kill
 * hides. Bounded so the restart cannot hang; a late flush re-reads `disposed` inside the workspace
 * lock, and its push is session-keyed.
 */
async function commitBeforeDispose(
  deps: Pick<RecoveryDeps, "postInterruptCommitDeps">,
  runner: RecoveryRunner | undefined,
): Promise<void> {
  if (!runner || !deps.postInterruptCommitDeps) return;
  try {
    await withTimeout(
      runPostInterruptCommit({ deps: deps.postInterruptCommitDeps, runner }),
      RESTART_FLUSH_TIMEOUT_MS,
    );
  } catch (err) {
    console.warn(`[rescue] pre-restart commit did not finish for ${runner.sessionId}:`, err);
  }
}

export function restartContainer(
  ...args: Parameters<typeof replaceContainer>
): ReturnType<typeof replaceContainer> {
  const [deps, sessionId] = args;
  return deps.runnerRegistry.whileReplacing(sessionId, () => replaceContainer(...args));
}

async function replaceContainer(
  deps: RecoveryDeps,
  sessionId: string,
  opts: RestartContainerOpts = {},
): Promise<RestartContainerResult> {
  const session = deps.sessionManager.get(sessionId);
  if (!session) throw new ServiceError(404, "Session not found");

  // The loop detector can trip the breaker again unless its own window is cleared.
  if (opts.resetBreakers !== false) {
    deps.oomBreaker?.reset(sessionId);
    deps.loopDetector?.forget(sessionId);
  }

  if (!deps.containerManager) {
    throw new ServiceError(503, "Container manager not available");
  }
  if (!session.workspaceDir) {
    throw new ServiceError(500, "Session has no workspaceDir — cannot create container");
  }

  const runner: RecoveryRunner | undefined = deps.runnerRegistry.get(sessionId);

  const emit = (phase: RescuePhase, extra: { reason?: string; message?: string } = {}) => {
    runner?.emitMessage({
      type: "container_restarting",
      sessionId,
      phase,
      ...extra,
    });
  };

  emit("stopping_stack");
  if (runner?.serviceManager) {
    try {
      await withTimeout(runner.serviceManager.stop(), STOP_STACK_TIMEOUT_MS);
    } catch (err) {
      console.warn(`[rescue] stop compose stack failed for ${sessionId}:`, err);
    }
  }

  if (runner?.killAgentOnWorker) {
    try {
      await runner.killAgentOnWorker({ timeoutMs: RECOVERY_WORKER_TIMEOUT_MS });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      runner.emitMessage({
        type: "session_status",
        sessionId,
        running: runner.running,
        queueLength: runner.queueLength,
        lastInterruptError: `Could not kill the wedged agent before destroying the container: ${msg}`,
      });
    }
  }

  await commitBeforeDispose(deps, runner);

  deps.runnerRegistry.dispose(sessionId, { force: true });

  emit("destroying_container");
  const existing = deps.containerManager.get(sessionId);
  const noContainer = !existing;
  if (existing) {
    try {
      await withTimeout(
        // Preview origins remain valid across the immediate replacement.
        deps.containerManager.destroy(sessionId, { replacementFollows: true }),
        DESTROY_CONTAINER_TIMEOUT_MS,
      );
    } catch (err) {
      console.warn(`[rescue] destroy container failed for ${sessionId}:`, err);
    }
  } else {
    // A create still in preflight has no record; destroy must cancel it too.
    try {
      await withTimeout(
        deps.containerManager.destroy(sessionId, { replacementFollows: true }),
        DESTROY_CONTAINER_TIMEOUT_MS,
      );
    } catch (err) {
      console.warn(`[rescue] cancelling an in-flight create failed for ${sessionId}:`, err);
    }
    deps.containerManager.clearCreateError(sessionId);
  }

  // Remove untracked Compose children before the replacement starts its stack.
  try {
    await withTimeout(deps.containerManager.reapOrphans(sessionId), REAP_ORPHANS_TIMEOUT_MS);
  } catch (err) {
    console.warn(`[rescue] reap orphans failed/timed out for ${sessionId}:`, err);
  }

  emit("creating_container");
  deps.runnerRegistry.getOrCreate(
    sessionId,
    session.workspaceDir,
    opts.agentSeed ?? session.agentId ?? deps.defaultAgentId,
  );

  announceRunnerReplaced(deps, sessionId);

  const { newContainerState, error } = await waitForContainerReady(
    deps.containerManager,
    sessionId,
    Date.now() + RESTART_READY_TIMEOUT_MS,
  );

  const newRunner: RecoveryRunner | undefined = deps.runnerRegistry.get(sessionId);
  const finalEmit = (phase: RescuePhase, extra: { reason?: string; message?: string } = {}) => {
    newRunner?.emitMessage({
      type: "container_restarting",
      sessionId,
      phase,
      ...extra,
    });
  };
  if (newContainerState === "running") {
    finalEmit("starting_stack");
    finalEmit("ready");
  } else if (newContainerState === "starting" || newContainerState === "pending") {
    finalEmit("starting_stack");
  } else {
    finalEmit("failed", {
      reason: "create_failed",
      ...(error !== null ? { message: error } : {}),
    });
  }

  return { ok: true, noContainer, newContainerState, error };
}

/** A hold that keeps new messages queued on a runner. Release is idempotent. */
export interface QueueHold {
  runner: SessionRunnerInterface;
  release(): void;
}

/**
 * Takes the session hold on the runner, and with `lease` a post-turn lease too, so the idle
 * enforcer cannot reclaim the runner and drop its queue (invariant 5).
 */
export function takeQueueHold(
  runner: SessionRunnerInterface,
  opts: { lease: boolean },
): QueueHold {
  const hold = takeSessionHold(runner);
  const lease = opts.lease ? runner.beginPostTurnWork() : undefined;
  let released = false;
  return {
    runner,
    release: () => {
      if (released) return;
      released = true;
      if (lease !== undefined) runner.endPostTurnWork(lease);
      hold.release();
    },
  };
}

/**
 * Whether an agent-only restart would stop the compose stack and reset its network, because the
 * replacement container starts under a different egress containment than the services did.
 */
export function agentRestartRebuildsServices(
  mgr: Pick<ServiceManager, "egressContainment"> | undefined,
  containerManager: Pick<SessionContainerManager, "replacementEgressContainment"> | null | undefined,
  sessionId: string,
): boolean {
  if (!mgr || !containerManager) return false;
  return egressContainmentDiffers(mgr.egressContainment(), containerManager.replacementEgressContainment(sessionId));
}

export interface RestartAgentOpts {
  /**
   * Move queued messages to the replacement runner instead of dropping them, and hold it
   * so a message sent while the container starts queues behind them. The caller must
   * release `held` (docs/321-agent-requested-restart).
   */
  carryQueue?: boolean;
}

export function restartAgent(
  ...args: Parameters<typeof replaceAgent>
): ReturnType<typeof replaceAgent> {
  const [deps, sessionId] = args;
  return deps.runnerRegistry.whileReplacing(sessionId, () => replaceAgent(...args));
}

async function replaceAgent(
  deps: RecoveryDeps,
  sessionId: string,
  opts: RestartAgentOpts = {},
): Promise<RestartContainerResult & { held?: QueueHold }> {
  const session = deps.sessionManager.get(sessionId);
  if (!session) throw new ServiceError(404, "Session not found");

  deps.oomBreaker?.reset(sessionId);
  deps.loopDetector?.forget(sessionId);

  if (!deps.containerManager) {
    throw new ServiceError(503, "Container manager not available");
  }
  if (!session.workspaceDir) {
    throw new ServiceError(500, "Session has no workspaceDir — cannot create container");
  }

  const runner: RecoveryRunner | undefined = deps.runnerRegistry.get(sessionId);

  const emit = (phase: RescuePhase, extra: { reason?: string; message?: string } = {}) => {
    runner?.emitMessage({
      type: "container_restarting",
      sessionId,
      phase,
      ...extra,
    });
  };

  emit("restarting_agent");

  if (runner?.killAgentOnWorker) {
    try {
      await runner.killAgentOnWorker({ timeoutMs: RECOVERY_WORKER_TIMEOUT_MS });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      runner.emitMessage({
        type: "session_status",
        sessionId,
        running: runner.running,
        queueLength: runner.queueLength,
        lastInterruptError: `Could not kill the wedged agent before restarting: ${msg}`,
      });
    }
  }

  await commitBeforeDispose(deps, runner);

  // Dispose settles every queued entry as dropped, so take them first.
  const carried: QueuedMessage[] = [];
  if (opts.carryQueue && runner) {
    for (let next = runner.dequeue(); next; next = runner.dequeue()) carried.push(next);
  }

  // The disposed handler leaves the ServiceManager alive for the replacement to adopt.
  if (runner) runner.preserveComposeOnDispose = true;
  deps.runnerRegistry.dispose(sessionId, { force: true });

  emit("destroying_container");
  const existing = deps.containerManager.get(sessionId);
  const noContainer = !existing;
  if (existing) {
    try {
      await withTimeout(
        deps.containerManager.destroyAgentContainer(sessionId),
        DESTROY_CONTAINER_TIMEOUT_MS,
      );
    } catch (err) {
      console.warn(`[restart-agent] destroy container failed for ${sessionId}:`, err);
    }
  } else {
    // Cancel an unpublished create while preserving Compose containers.
    try {
      await withTimeout(
        deps.containerManager.destroyAgentContainer(sessionId),
        DESTROY_CONTAINER_TIMEOUT_MS,
      );
    } catch (err) {
      console.warn(`[restart-agent] cancelling an in-flight create failed for ${sessionId}:`, err);
    }
    deps.containerManager.clearCreateError(sessionId);
  }

  // reapOrphans would remove the Compose containers this restart preserves.
  emit("creating_container");
  const replacement = deps.runnerRegistry.getOrCreate(
    sessionId,
    session.workspaceDir,
    session.agentId ?? deps.defaultAgentId,
  );
  let held: QueueHold | undefined;
  if (opts.carryQueue) {
    // Synchronous with the creation, so no message can start a turn ahead of the carried ones.
    held = takeQueueHold(replacement, { lease: true });
    // Dispose keeps the caller's hold on the old runner, so a message sent while no runner
    // was registered queued there; nothing else would ever run it.
    if (runner && runner !== replacement) {
      for (let next = runner.dequeue(); next; next = runner.dequeue()) carried.push(next);
    }
    // Past the queue's cap if need be: these were accepted already, and a throw here would
    // leave the hold set with no caller to release it.
    replacement.messageQueue.push(...carried);
    if (carried.length > 0) {
      replacement.emitMessage({ type: "queue_updated", sessionId: replacement.sessionId, queue: replacement.getQueueSnapshot() });
    }
  }

  const { newContainerState, error } = await waitForContainerReady(
    deps.containerManager,
    sessionId,
    Date.now() + RESTART_READY_TIMEOUT_MS,
  );

  const newRunner: RecoveryRunner | undefined = deps.runnerRegistry.get(sessionId);
  const finalEmit = (phase: RescuePhase, extra: { reason?: string; message?: string } = {}) => {
    newRunner?.emitMessage({
      type: "container_restarting",
      sessionId,
      phase,
      ...extra,
    });
  };
  if (newContainerState === "running") {
    finalEmit("ready");
  } else if (newContainerState === "starting" || newContainerState === "pending") {
    // The client keeps polling until the replacement is ready.
  } else {
    finalEmit("failed", {
      reason: "create_failed",
      ...(error !== null ? { message: error } : {}),
    });
  }

  return { ok: true, noContainer, newContainerState, error, ...(held ? { held } : {}) };
}

async function waitForContainerReady(
  containerManager: SessionContainerManager,
  sessionId: string,
  deadlineMs: number,
): Promise<{ newContainerState: RestartContainerResult["newContainerState"]; error: string | null }> {
  let newContainerState: RestartContainerResult["newContainerState"] = "pending";
  while (Date.now() < deadlineMs) {
    const sc = containerManager.get(sessionId);
    if (sc?.status === "running") {
      return { newContainerState: "running", error: null };
    }
    const errRecord = containerManager.getLastCreateError(sessionId);
    if (errRecord) {
      return { newContainerState: "missing", error: errRecord.error };
    }
    if (sc?.status === "starting") {
      newContainerState = "starting";
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  // Include transitions during the final sleep.
  const sc = containerManager.get(sessionId);
  if (sc?.status === "running") {
    return { newContainerState: "running", error: null };
  }
  if (sc?.status === "starting") {
    newContainerState = "starting";
  }
  const errRecord = containerManager.getLastCreateError(sessionId);
  if (errRecord) {
    return { newContainerState: "missing", error: errRecord.error };
  }
  return { newContainerState, error: null };
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race<T | undefined>([
      p,
      new Promise<undefined>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
