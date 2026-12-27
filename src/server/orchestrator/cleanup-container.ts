import fs from "node:fs";
import path from "node:path";
import type { SessionContainer, SessionContainerManager } from "./session-container.js";
import { SESSION_WORKSPACE_SUBDIR, sessionStateDir } from "./session-state-dir.js";
import { allocateAndSealSessionDir } from "./session-uid-allocator.js";
import { chownTreeToSessionWorker } from "./session-worker-uid.js";
import { subAgentSpawnHomeContainerDir } from "./session-credentials.js";
import { workerPost } from "./worker-http.js";
import { getContainerFreshness } from "./container-freshness.js";
import { getErrorMessage } from "./validation.js";
import { CLEANUP_CONTAINER_SESSION_ID } from "./shipit-own-sessions.js";
import { modelListField } from "../shared/catalogue/model-list.js";
import type { SubAgentRunResult } from "../shared/sub-agent-run.js";
import {
  BACKGROUND_HARNESS_MAX_OUTPUT_CHARS,
  BACKGROUND_HARNESS_TIMEOUT_MS,
  failedRun,
  refuseIfToolsStayOn,
  withSpawnHome,
  type BackgroundHarnessRun,
  type BackgroundHarnessRunner,
} from "./background-harness-run.js";

export { CLEANUP_CONTAINER_SESSION_ID };

/**
 * Caps create attempts. A container that dies immediately would otherwise be
 * recreated immediately, and the loop detector deliberately ignores this
 * container, so nothing else would notice.
 */
export const CREATE_INTERVAL_MS = 15_000;

export const MAX_REVIVE_ATTEMPTS = 5;

/** Lets the worker's own timer settle a slow run before the socket gives up. */
const SPAWN_TRANSPORT_HEADROOM_MS = 10_000;

export interface CleanupContainerDeps {
  containerManager: SessionContainerManager;
  /** Parent of the per-session directories; the reserved id gets one of its own. */
  sessionsRoot: string;
  credentialsDir: string;
  now?: () => number;
  /** Overrides the wait before a retry; tests pace it without a real interval. */
  retryDelayMs?: number;
}

/**
 * One container per install, holding no repository and no resident harness
 * process. Idle reclaim does not take it (docs/299-direct-provider-calls req 8). The session store
 * has no row for it, so a sweep that reads a missing row as abandonment must also ask
 * `isShipItOwnSession` (`shipit-own-sessions.ts`).
 *
 * It talks to the worker directly rather than through `spawnSubAgent`, which
 * lives on a session runner this container does not have.
 */
export class CleanupContainerManager implements BackgroundHarnessRunner {
  private ensuring: Promise<SessionContainer | null> | null = null;
  private nextAttemptAt = 0;
  private consecutiveFailures = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private lastFailure: string | null = null;
  /**
   * The adopted container's id, until a run inside it succeeds. An id and not a
   * flag: a flag would outlive the adopted container and condemn a replacement that
   * this process created on its first failed run.
   */
  private adoptedUnverifiedId: string | null = null;
  /** Spawns awaiting the worker right now; a replacement waits for zero. */
  private inFlightSpawns = 0;
  /** Runs whose credentials are still being copied; a replacement waits for these too. */
  private preparingRuns = 0;
  private stopped = false;
  private readonly onContainerExited: (sessionId: string) => void;
  private readonly onHealthMonitorResumed: () => void;

  constructor(private readonly deps: CleanupContainerDeps) {
    this.onContainerExited = (sessionId: string): void => {
      if (sessionId !== CLEANUP_CONTAINER_SESSION_ID || this.stopped) return;
      console.warn("[cleanup-container] container exited — recreating");
      this.noteContainerGone();
    };
    // A `die` lost to an event-stream gap is otherwise noticed only by a
    // dictation failing, so the first user back after the gap gets no cleanup.
    this.onHealthMonitorResumed = (): void => {
      if (this.stopped) return;
      const sc = this.deps.containerManager.get(CLEANUP_CONTAINER_SESSION_ID);
      if (sc) void this.forgetIfGone(sc);
    };
  }

  /** Create the container now and keep recreating it when its container dies. */
  async start(): Promise<void> {
    this.deps.containerManager.on("container_exited", this.onContainerExited);
    this.deps.containerManager.on("health_monitor_resumed", this.onHealthMonitorResumed);
    await this.ensure().catch(() => { /* ensure() records its own failure */ });
    if (!this.deps.containerManager.get(CLEANUP_CONTAINER_SESSION_ID)) this.reviveSoon();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.deps.containerManager.off("container_exited", this.onContainerExited);
    this.deps.containerManager.off("health_monitor_resumed", this.onHealthMonitorResumed);
  }

  /**
   * The `die` event and the liveness checks both come here to recreate a gone
   * container. The create deadline stays as it is: the last create time is known even
   * when the death time is not, and `reviveSoon` paces against it.
   */
  private noteContainerGone(): void {
    if (this.stopped) return;
    // Dying inside the create interval counts against the cap in reviveSoon;
    // without that a crash loop recreates for ever, since nothing else watches
    // this id.
    if ((this.deps.now?.() ?? Date.now()) < this.nextAttemptAt) this.consecutiveFailures += 1;
    this.reviveSoon();
  }

  /**
   * Retries without waiting for a request, because the next dictation must not pay
   * for a container start (req 8). Capped, so that a host that cannot start
   * containers stops retrying and the next request reports the reason.
   */
  private reviveSoon(): void {
    if (this.stopped || this.retryTimer) return;
    if (this.consecutiveFailures >= MAX_REVIVE_ATTEMPTS) {
      console.error(
        `[cleanup-container] giving up after ${this.consecutiveFailures} failed starts; `
        + "the next cleanup request will try again and report why",
      );
      return;
    }
    const delay = this.deps.retryDelayMs
      ?? Math.max(0, this.nextAttemptAt - (this.deps.now?.() ?? Date.now()));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void (async () => {
        try {
          if (!await this.ensure()) this.reviveSoon();
        } catch {
          this.reviveSoon();
        }
      })();
    }, delay);
    this.retryTimer.unref?.();
  }

  /** Null means the container is unavailable right now, with the reason logged. */
  async ensure(): Promise<SessionContainer | null> {
    // Join an acquisition already under way rather than reading the tracked
    // entry: adoption publishes a container before its build is checked, so a
    // caller reading that entry can be handed one this manager is replacing.
    if (this.ensuring) return this.ensuring;
    const existing = this.deps.containerManager.get(CLEANUP_CONTAINER_SESSION_ID);
    if (existing?.status === "running") {
      // Surviving to be found running is what clears the cap. Clearing it on a
      // successful create instead would reset on every turn of a crash loop.
      this.consecutiveFailures = 0;
      return existing;
    }
    this.ensuring = this.acquire().finally(() => { this.ensuring = null; });
    return this.ensuring;
  }

  private async acquire(): Promise<SessionContainer | null> {
    const adopted = await this.adoptSurvivor();
    // Adoption awaits Docker, so shutdown can land inside it; creating then
    // would leave a container behind with nothing left to manage it.
    if (this.stopped) return adopted;
    return adopted ?? this.create();
  }

  /**
   * Nothing else adopts this container: `rediscoverContainers` takes only ids from
   * the session store. `create()` would force-remove a survivor, and the first
   * dictation after a restart would pay for a container start (req 8).
   *
   * Only an exact build match: idle reclaim does not take this container, so another
   * build's worker and configuration could stay in use for as long as it runs.
   */
  private async adoptSurvivor(): Promise<SessionContainer | null> {
    try {
      const workspaceDir = path.join(
        this.deps.sessionsRoot, CLEANUP_CONTAINER_SESSION_ID, SESSION_WORKSPACE_SUBDIR,
      );
      const adopted = await this.deps.containerManager.adoptRunningContainer(
        CLEANUP_CONTAINER_SESSION_ID,
        () => ({ workspaceDir, dockerAccess: false }),
      );
      if (!adopted) return null;
      const sc = this.deps.containerManager.get(CLEANUP_CONTAINER_SESSION_ID);
      if (!sc) return null;
      if (getContainerFreshness(sc.workerBuildId, process.env.SHIPIT_BUILD_ID).state !== "current") {
        if (this.stopped) return null;
        console.log("[cleanup-container] replacing a container this orchestrator did not build");
        await this.deps.containerManager.destroy(
          CLEANUP_CONTAINER_SESSION_ID, { replacementFollows: true },
        );
        return null;
      }
      console.log(`[cleanup-container] adopted the running container at ${sc.workerUrl}`);
      this.lastFailure = null;
      this.adoptedUnverifiedId = sc.id;
      return sc;
    } catch (err) {
      console.warn("[cleanup-container] could not adopt a running container:", getErrorMessage(err));
      return null;
    }
  }

  private async create(): Promise<SessionContainer | null> {
    const now = this.deps.now?.() ?? Date.now();
    if (now < this.nextAttemptAt) return null;
    this.nextAttemptAt = now + CREATE_INTERVAL_MS;
    try {
      const sessionDir = path.join(this.deps.sessionsRoot, CLEANUP_CONTAINER_SESSION_ID);
      const workspaceDir = path.join(sessionDir, SESSION_WORKSPACE_SUBDIR);
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(sessionStateDir(sessionDir), { recursive: true });
      // Ownership before content, exactly as a session directory is built.
      if (allocateAndSealSessionDir(sessionDir) !== null) chownTreeToSessionWorker(sessionDir);

      // A stale entry from a previous container blocks create(); clear it first.
      if (this.deps.containerManager.get(CLEANUP_CONTAINER_SESSION_ID)) {
        await this.deps.containerManager.destroy(CLEANUP_CONTAINER_SESSION_ID, { replacementFollows: true });
      }
      const config = this.deps.containerManager.buildConfig({
        sessionId: CLEANUP_CONTAINER_SESSION_ID,
        sessionDir,
        workspaceDir,
        credentialsDir: this.deps.credentialsDir,
      });
      const sc = await this.deps.containerManager.create(config);
      this.lastFailure = null;
      console.log(`[cleanup-container] ready at ${sc.workerUrl}`);
      return sc;
    } catch (err) {
      this.lastFailure = getErrorMessage(err);
      this.consecutiveFailures += 1;
      console.error("[cleanup-container] could not start:", this.lastFailure);
      return null;
    }
  }

  async run(req: BackgroundHarnessRun): Promise<SubAgentRunResult> {
    const startedAt = Date.now();
    if (req.signal?.aborted) {
      return failedRun("The cleanup run was abandoned before it started.", startedAt);
    }
    // Before ensure(), so an unusable harness never starts a container for a run
    // that cannot happen.
    const refusal = refuseIfToolsStayOn(req.harnessId, startedAt);
    if (refusal) return refusal;
    const sc = await this.ensure();
    if (!sc) {
      return failedRun(
        this.lastFailure
          ? `The cleanup container is not running: ${this.lastFailure}`
          : "The cleanup container is not running.",
        startedAt,
      );
    }
    // An abort event is not replayed, so a signal that fired while ensure() was
    // awaited would otherwise reach the listener below already spent.
    if (req.signal?.aborted) {
      return failedRun("The cleanup run was abandoned before it started.", startedAt);
    }
    this.preparingRuns += 1;
    let preparing = true;
    const prepared = (): void => {
      if (preparing) this.preparingRuns -= 1;
      preparing = false;
    };
    try {
      return await withSpawnHome(
        this.deps.credentialsDir,
        CLEANUP_CONTAINER_SESSION_ID,
        req.harnessId,
        req.accountId,
        req.signal,
        async (spawnId) => {
          prepared();
          return this.spawn(sc, spawnId, req, startedAt);
        },
      );
    } catch (err) {
      return failedRun(getErrorMessage(err), startedAt);
    } finally {
      prepared();
    }
  }

  private async spawn(
    sc: SessionContainer,
    spawnId: string,
    req: BackgroundHarnessRun,
    startedAt: number,
  ): Promise<SubAgentRunResult> {
    const timeoutMs = req.timeoutMs ?? BACKGROUND_HARNESS_TIMEOUT_MS;
    // Abandoning the run cancels it by spawn id, disturbing no other request in
    // this shared container. The transport is deliberately NOT aborted: the
    // caller's own deadline is what returns early, and this request must keep
    // waiting so the spawn home is released only once the CLI has actually gone.
    const onAbort = (): void => { void this.cancelSpawn(sc, spawnId); };
    req.signal?.addEventListener("abort", onAbort, { once: true });
    this.inFlightSpawns += 1;
    let outcome: SubAgentRunResult;
    try {
      outcome = await workerPost(
        sc.workerUrl,
        "/agent/spawn",
        {
          agentId: req.harnessId,
          prompt: req.prompt,
          spawnId,
          depth: 0,
          model: req.model,
          homeDir: subAgentSpawnHomeContainerDir(spawnId),
          toolsOff: true,
          maxOutputChars: req.maxOutputChars ?? BACKGROUND_HARNESS_MAX_OUTPUT_CHARS,
          timeoutMs,
          ...(req.serviceRouting !== undefined ? { serviceRouting: req.serviceRouting } : {}),
          ...(req.credentialSecret !== undefined ? { credentialSecret: req.credentialSecret } : {}),
          ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}),
          ...modelListField(),
        },
        // The worker's own timer settles the run; the transport outlives it so a
        // timed-out run still returns its partial text rather than a socket error.
        { timeoutMs: timeoutMs + SPAWN_TRANSPORT_HEADROOM_MS },
      ) as SubAgentRunResult;
    } catch (err) {
      await this.forgetIfGone(sc);
      outcome = failedRun(getErrorMessage(err), startedAt);
    } finally {
      req.signal?.removeEventListener("abort", onAbort);
      this.inFlightSpawns -= 1;
    }
    this.noteRunOutcome(sc, outcome);
    return outcome;
  }

  /**
   * Only a successful run settles adoption. A worker whose harness cannot reach the
   * provider still answers HTTP 200 with a failed run, and `cancelled` can mean that
   * blackholed egress answered nothing until the caller's deadline (req 9).
   *
   * Synchronous, so that a concurrent failure cannot overtake a success, and so that
   * a failing dictation does not wait for a container teardown.
   */
  private noteRunOutcome(sc: SessionContainer, outcome: SubAgentRunResult): void {
    if (this.adoptedUnverifiedId !== sc.id || this.stopped) return;
    if (outcome.status === "success") {
      this.adoptedUnverifiedId = null;
      return;
    }
    // Replace only once no other spawn is awaiting this worker: destroying the
    // container takes any dictation still running in it, and one request's
    // failure must disturb no other work (req 9). Waiting loses nothing — the
    // id stays provisional until a run succeeds, so the next failure acts.
    if (this.inFlightSpawns > 0 || this.preparingRuns > 0) return;
    void this.replaceUnverifiedAdoption(sc);
  }

  /**
   * For a `die` event missed in a Docker event-stream gap: the missing-container
   * reconciler walks runners, and this container has none.
   */
  private async forgetIfGone(sc: SessionContainer): Promise<void> {
    try {
      // Undefined means Docker could not answer, which is not proof of death.
      if (await this.deps.containerManager.isTrackedContainerRunning(CLEANUP_CONTAINER_SESSION_ID) !== false) return;
      if (await this.deps.containerManager.markContainerGone(CLEANUP_CONTAINER_SESSION_ID, sc.id)) {
        // Leaving the recreate to the next request costs that request a
        // container start, and this one has already failed (req 8).
        console.warn("[cleanup-container] container is gone — recreating");
        this.noteContainerGone();
      }
    } catch (err) {
      console.warn("[cleanup-container] liveness check failed:", getErrorMessage(err));
    }
  }

  /**
   * Adoption is provisional: "running" does not show that the worker can still run
   * a cleanup or that its egress sidecars survived, and `forgetIfGone` acts only on
   * a container that stopped. After one successful run a failure no longer replaces it.
   */
  private async replaceUnverifiedAdoption(sc: SessionContainer): Promise<void> {
    if (this.adoptedUnverifiedId !== sc.id || this.stopped) return;
    this.adoptedUnverifiedId = null;
    if (this.deps.containerManager.get(CLEANUP_CONTAINER_SESSION_ID)?.id !== sc.id) return;
    // Take the lock before the first await: `destroyContainer` keeps the entry
    // tracked as "stopping" while it awaits Docker, and a second teardown started
    // in that window would run its session-wide resource cleanup on this one's
    // replacement.
    if (this.ensuring) return;
    console.warn("[cleanup-container] the adopted container did not clean a transcript — replacing it");
    this.ensuring = this.destroyAndRebuild().finally(() => { this.ensuring = null; });
    await this.ensuring;
  }

  private async destroyAndRebuild(): Promise<SessionContainer | null> {
    try {
      await this.deps.containerManager.destroy(
        CLEANUP_CONTAINER_SESSION_ID, { replacementFollows: true },
      );
    } catch (err) {
      console.warn("[cleanup-container] could not replace it:", getErrorMessage(err));
      return null;
    }
    // The teardown awaits Docker, so shutdown can land inside it — the same
    // window `acquire()` guards, reached by a different path.
    if (this.stopped) return null;
    // Rebuild inside the lock rather than leaving it to the retry timer: req 8
    // is about the container being up before the next dictation.
    const replacement = await this.create();
    if (!replacement) this.reviveSoon();
    return replacement;
  }

  private async cancelSpawn(sc: SessionContainer, spawnId: string): Promise<void> {
    try {
      await workerPost(sc.workerUrl, "/agent/spawn/cancel", { spawnId }, { timeoutMs: 5_000 });
    } catch (err) {
      console.warn(`[cleanup-container] cancel spawn=${spawnId} failed:`, getErrorMessage(err));
    }
  }
}
