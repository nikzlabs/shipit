import { pinPreviewRelayImage, removePreviewRelay } from "./preview-relay.js";
import { initLocalBlock, assertLoopbackOnlyWithoutBlock } from "./local-block.js";
import type { LoginIntegrationId } from "../shared/catalogue/types.js";
import type { AgentMergeClaimStore } from "./agent-merge-claims.js";
import {
  credentialHarnessForLogin,
  loginIntegrationForService,
  nativeServiceForHarness,
  serviceForLoginIntegration,
} from "../shared/catalogue/index.js";
import path from "node:path";
import fs from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import type { FastifyInstance } from "fastify";
import { SessionContainerManager, resolveAgentDockerLimits } from "./session-container.js";
import { ContainerCreateCancelledError } from "./container-lifecycle.js";
import type { ResolvedEgressConfig } from "./egress-allowlist.js";
import { ContainerSessionRunner } from "./container-session-runner.js";
import type { PresentStore } from "./present-store.js";
import type { InProgressPersister } from "./chat-card-persistence.js";
import type { SessionRunnerFactory, SessionRunnerRegistry } from "./session-runner.js";
import { cleanupOrphanComposeResources } from "./container-discovery.js";
import { warnIfAddressPoolIsSmall } from "./docker-address-pool.js";
import { COMPOSE_HELPER_IMAGE_ENV, pinComposeHelperImage } from "./compose-helper.js";
import { preservePartialTurnOnWorkerLoss } from "./startup-tasks.js";
import { workerGet } from "./worker-http.js";
import { schedulingHealth, type SchedulingHealth } from "./scheduling-health.js";
import { isOverlayEnabled } from "./overlay-session.js";
import { newOverlayClaimToken, releaseOverlayBaseClaims } from "./overlay-base-claims.js";
import type { SessionOomCircuitBreaker } from "./oom-circuit-breaker.js";
import { createDockerProxy, resolveOwnContainerIp } from "./docker-proxy.js";
import { SessionImages } from "./session-images.js";
import type { SessionInfo as DockerProxySessionInfo } from "./docker-proxy.js";
import type { SessionInfo } from "../shared/types.js";
import { PrStatusPoller } from "./pr-status-poller.js";
import type { MergeWatchManager } from "./merge-watch.js";
import { applyMergedPrIssueRefs, type MergedPrInfo } from "./issue-lifecycle.js";
import type { IssueTriggers } from "./services/issue-sessions.js";
import { getErrorMessage } from "./validation.js";
import type { LogStore } from "./log-store.js";
import { fetchCIFailureLogs, buildCIFixPrompt, dispatchAutoFix } from "./services/github.js";
import type { AutoPushScheduler } from "./services/auto-push-scheduler.js";
import { markMergedAndPruneExcess } from "./services/session.js";
import { announceResetStateOnMerge } from "./services/pre-turn-reset.js";
import { runAutoResolveAttempt } from "./services/rebase-driver.js";
import type { AutoResolveResult, RebaseAndResolveCb } from "./auto-conflict-resolve-manager.js";
import { autoFixResultForOutcome, type AutoFixResult } from "./auto-fix-manager.js";
import type { ChatHistoryManager } from "./chat-history.js";
import type { UsageManager } from "./usage.js";
import type { CredentialStore } from "./credential-store.js";
import type { SessionManager } from "./sessions.js";
import { repushAgentToken, repushProviderAccountToken,
  readSessionAccountMarker,
} from "./session-credentials.js";
import type { RepoGit } from "./repo-git.js";
import type { GitManager } from "../shared/git.js";
import type { AgentAuthManager, AgentAuthFailedPayload } from "./agent-auth-manager.js";
import type { AgentAuthPendingDetails } from "../shared/types/ws-server-messages.js";
import type {
  AgentAuthLogPayload,
  AgentAuthProgressPayload,
} from "./agents/auth-diagnostics.js";
import type { GitHubAuthManager } from "./github-auth.js";
import type { ProviderAccountManager } from "./provider-account-manager.js";
import { accountServiceForHarness } from "./provider-account-manager.js";
import type { LocalAgentFactory } from "./local-agent-home.js";
import { resolveLocalAgentHome } from "./local-agent-home.js";
import type { LocalAgentMcpDeps } from "./local-agent-mcp.js";
import { applyLocalMcp } from "./local-agent-mcp.js";
import { stopLocalAgentOpsHost } from "./local-agent-ops.js";
import { refuseIfAlreadyConnected } from "./provider-account-identity.js";
import type { AgentRegistry } from "../shared/agent-registry.js";
import type { AgentId, AgentProcess, LogSource, LogRingEntry } from "../shared/types.js";
import type { AppDeps, RuntimeMode } from "./app-di.js";
import { SessionRunner } from "./session-runner.js";
import { seedAndBuildAgentListPayload } from "./services/settings.js";
import { sweepSubAgentCredentialsOnSignOut } from "./services/sub-agent.js";
import { setEgressDecisionTokenRecovery } from "./egress-decision-auth.js";
import { dockerEgressDecisionTokenRecovery } from "./egress-proxy-install.js";

export { createIdleEnforcer } from "./idle-enforcer.js";
export type { IdleEnforcementDeps, IdleServiceHooks } from "./idle-enforcer.js";

export {
  adoptExistingServiceManager,
  COMPOSE_STOP_WAIT_TIMEOUT_MS,
  trackComposeStop,
  awaitComposeStop,
  handleStackError,
} from "./service-manager-setup.js";

export { createRunnerRegistry } from "./runner-registry-factory.js";
export type { RunnerRegistryDeps } from "./runner-registry-factory.js";

export {
  createSessionDirFactory,
  createBareCacheDirHelper,
  createDepCacheDirHelper,
  bareCacheRoot,
  depCacheRoot,
} from "./session-dir-factory.js";
export type { SessionDirDeps } from "./session-dir-factory.js";

export { createWarmPool } from "./warm-pool-manager.js";
export type { WarmPoolDeps } from "./warm-pool-manager.js";

export {
  createWarmPreviewStarter,
  preStartWarmPreview,
  warmPreviewState,
  warmPreviewWanted,
  isRecentlyUsedRepo,
  WARM_PREVIEW_RECENCY_DAYS,
} from "./warm-preview.js";
export type { WarmPreviewDeps } from "./warm-preview.js";

export {
  failInterruptedClones,
  runRepoMigration,
  runRemoteCredentialScrub,
  clearUnrecordedRepoAddresses,
  runMcpOAuthStartupRefresh,
  retireWarmSessions,
  scheduleStartupTasks,
  handleContainerExited,
  setupContainerHealthMonitoring,
} from "./startup-tasks.js";
export type { StartupDeps } from "./startup-tasks.js";

export { registerShutdownHook } from "./shutdown-manager.js";
export type { ShutdownDeps } from "./shutdown-manager.js";

export interface ContainerSetupDeps {
  deps: AppDeps;
  isTestMode: boolean;
  credentialsDir: string;
  /** Orchestrator path to the volume named by WORKSPACE_VOLUME. */
  stateDir?: string;
  sessionManager: SessionManager;
  runtimeMode: RuntimeMode;
  resolveEgressConfig?: (sessionId: string) => ResolvedEgressConfig;
  gpuAccess?: () => boolean;
}

export interface ContainerSetupResult {
  containerManager: SessionContainerManager | null;
  dockerProxyServer: HttpServer | null;
  /** The one instance for this Docker daemon: it caches its record of downloaded images. */
  sessionImages?: SessionImages;
}

/**
 * Without the workspace volume, Docker gets a session's workspace paths as host paths, which the
 * session can redirect, so ShipIt does not run session containers (docs/318-compose-remaining-escapes req 9).
 */
export function assertWorkspaceVolumeConfigured(env: NodeJS.ProcessEnv = process.env): void {
  if (env.WORKSPACE_VOLUME) return;
  throw new Error(
    "ShipIt does not start: WORKSPACE_VOLUME is not set. Set it to the Docker volume that holds "
    + "/workspace, as ShipIt's deployments do (deployment/README.md). Without it, ShipIt cannot keep "
    + "a session's Compose mounts inside that session.",
  );
}

export async function setupContainerManager(
  setupDeps: ContainerSetupDeps,
): Promise<ContainerSetupResult> {
  const { deps, isTestMode, credentialsDir, sessionManager, runtimeMode } = setupDeps;

  if (runtimeMode === "local") {
    console.log("[server] Runtime mode: local — skipping Docker container setup");
    return { containerManager: null, dockerProxyServer: null };
  }

  let containerManager: SessionContainerManager | null = null;
  if (deps.sessionContainerManager) {
    containerManager = deps.sessionContainerManager;
  } else if (!isTestMode && !deps.runnerFactory) {
    assertWorkspaceVolumeConfigured();
    containerManager = new SessionContainerManager({
      workspaceVolume: process.env.WORKSPACE_VOLUME,
      stateDir: setupDeps.stateDir,
      credentialsVolume: process.env.CREDENTIALS_VOLUME,
      stackName: process.env.DOCKER_STACK,
      // Set here as well as in setDockerProxy: an ops session does not use that proxy, so its
      // image must not depend on the proxy having started.
      dockerImageName: process.env.SESSION_WORKER_DOCKER_IMAGE,
      ...(setupDeps.resolveEgressConfig ? { resolveEgressConfig: setupDeps.resolveEgressConfig } : {}),
      ...(setupDeps.gpuAccess ? { gpuAccess: setupDeps.gpuAccess } : {}),
    });
    const dockerAvailable = await containerManager.isAvailable();
    if (dockerAvailable) {
      await containerManager.ensureNetwork();
      // docs/319: decide once whether session containers get the local block,
      // and refuse a non-loopback binding where they cannot.
      await initLocalBlock(containerManager.getDockerClient());
      await assertLoopbackOnlyWithoutBlock(containerManager.getDockerClient());
      const helperImage = await pinComposeHelperImage(
        containerManager.getDockerClient(), process.env[COMPOSE_HELPER_IMAGE_ENV],
      );
      await pinPreviewRelayImage(containerManager.getDockerClient(), process.env.SESSION_EGRESS_SIDECAR_IMAGE);
      if (helperImage.status === "ready") {
        console.log(`[server] Compose helper image ${helperImage.name} pinned to ${helperImage.id}`);
      } else {
        console.warn(
          `[server] Compose helper image unavailable (${helperImage.reason}) — `
          + "Compose commands that read project files will be refused",
        );
      }
      if (isOverlayEnabled() && !process.env.SESSION_WORKER_IMAGE_ID) {
        const workerImageId = await containerManager.resolveWorkerImageId();
        if (workerImageId) {
          process.env.SESSION_WORKER_IMAGE_ID = workerImageId;
          console.log(`[server] Overlay runtime scope pinned to worker image ${workerImageId}`);
        }
      }
      // Base digest keeps overlays reusable across app-only image changes.
      if (isOverlayEnabled() && !process.env.BASE_IMAGE_DIGEST) {
        const baseDigest = await containerManager.resolveWorkerBaseDigest();
        if (baseDigest) {
          process.env.BASE_IMAGE_DIGEST = baseDigest;
          console.log(`[server] Overlay runtime scope pinned to base image ${baseDigest}`);
        }
      }
      // Separate native-addon overlays when a repository changes the Node ABI.
      if (isOverlayEnabled() && !process.env.WORKER_IMAGE_NODE_VERSION) {
        const nodeVersion = await containerManager.resolveWorkerNodeVersion();
        if (nodeVersion) {
          process.env.WORKER_IMAGE_NODE_VERSION = nodeVersion;
          console.log(`[server] Worker image runs Node ${nodeVersion}`);
        }
      }
      // Not allIds(): an archived session's container was destroyed at archive time, so a
      // survivor is a leak. Including it here both spared it the orphan sweep and re-adopted
      // it, which made a container that nothing else reclaims outlive every deploy.
      const activeIds = new Set(sessionManager.unarchivedIds());
      try {
        await removePreviewRelay(containerManager.getDockerClient(), process.env.DOCKER_STACK);
      } catch (err) {
        console.warn("[server] Could not remove the preview relay of an earlier run:", err);
      }
      const orphans = await containerManager.cleanupOrphans(activeIds);
      if (orphans > 0) console.log(`[server] Cleaned up ${orphans} orphan container(s)`);
      const composeOrphans = await cleanupOrphanComposeResources(
        containerManager.getDockerClient(), activeIds, { stackName: process.env.DOCKER_STACK },
      );
      if (composeOrphans > 0) console.log(`[server] Cleaned up ${composeOrphans} orphan compose container(s)`);
      const rediscovered = await containerManager.rediscover(activeIds, (sessionId) => {
        const session = sessionManager.get(sessionId);
        if (!session?.workspaceDir) return undefined;
        const limits = resolveAgentDockerLimits(session.workspaceDir);
        return {
          workspaceDir: session.workspaceDir,
          dockerAccess: limits.dockerAccess,
          resourceLimits: limits.dockerAccess ? {
            memory: limits.memoryLimit,
            cpuQuota: limits.cpuQuota,
            pidsLimit: limits.pidsLimit,
          } : undefined,
        };
      });
      if (rediscovered > 0) console.log(`[server] Rediscovered ${rediscovered} container(s) from previous run`);
      // Recover tokens from sidecars that survived the orchestrator restart.
      setEgressDecisionTokenRecovery(
        dockerEgressDecisionTokenRecovery(containerManager.getDockerClient()),
      );
      await containerManager.startHealthMonitor();
      console.log("[server] Docker container mode enabled");
      void warnIfAddressPoolIsSmall(containerManager.getDockerClient());
      if (!process.env.SESSION_WORKER_DOCKER_IMAGE) {
        console.warn(
          "[server] SESSION_WORKER_DOCKER_IMAGE is not set — ops sessions and Docker-access sessions "
          + "will run the base worker image, which has no docker CLI and no journalctl",
        );
      }
    } else {
      throw new Error("Docker is not available (is /var/run/docker.sock mounted?)");
    }
  }

  // Include injected managers. Claimed standbys retain their label, so check live session IDs.
  if (containerManager) {
    const liveIds = new Set(sessionManager.allIds());
    await containerManager.reapStandbyContainers(liveIds);
    // Compose previews carry parent-session labels, not the standby label.
    const docker = containerManager.getDockerClient?.();
    if (docker) {
      await cleanupOrphanComposeResources(docker, liveIds, { stackName: process.env.DOCKER_STACK });
    }
  }

  let dockerProxyServer: HttpServer | null = null;
  const sessionImages = containerManager && !isTestMode
    ? new SessionImages({ docker: containerManager.getDockerClient(), dir: credentialsDir })
    : undefined;
  if (containerManager && sessionImages) {
    try {
      const proxyAdvertiseIp = await resolveOwnContainerIp(process.env.DOCKER_NETWORK);
      const proxy = createDockerProxy({
        getSessionByContainerIp: (ip: string): DockerProxySessionInfo | undefined => {
          const sc = containerManager.getSessionByContainerIp(ip);
          if (!sc) return undefined;
          return {
            sessionId: sc.sessionId,
            hostWorkspaceDir: sc.hostWorkspaceDir,
            dockerAccess: sc.dockerAccess,
            sessionNetworkName: sc.sessionNetworkName,
            resourceLimits: sc.resourceLimits,
            ...(sc.gpu ? { gpu: sc.gpu } : {}),
          };
        },
        images: sessionImages,
        onTopologyChange: () => containerManager.beginContainerTopologyChange(),
        stackName: process.env.DOCKER_STACK,
      });
      await new Promise<void>((resolve) => {
        proxy.listen(0, "0.0.0.0", () => {
          const addr = proxy.address();
          if (addr && typeof addr === "object") {
            containerManager.setDockerProxy(proxyAdvertiseIp, addr.port, process.env.SESSION_WORKER_DOCKER_IMAGE);
            console.log(`[server] Docker API proxy listening on 0.0.0.0:${addr.port} (advertised as ${proxyAdvertiseIp})`);
          }
          resolve();
        });
        proxy.on("error", (err) => {
          console.warn(`[server] Docker API proxy failed to start: ${err.message}`);
          resolve();
        });
      });
      dockerProxyServer = proxy;
    } catch (err) {
      console.warn(`[server] Docker API proxy setup skipped: ${(err as Error).message}`);
    }
    // After the Docker proxy: its port is one of ShipIt's own that agents may use.
    void containerManager.reconcileAdoptedFirewalls().catch((err: unknown) => {
      console.warn("[egress] reconciling adopted firewalls failed:", err);
    });
  }

  return { containerManager, dockerProxyServer, ...(sessionImages ? { sessionImages } : {}) };
}

export interface RunnerFactoryDeps {
  deps: AppDeps;
  containerManager: SessionContainerManager | null;
  credentialsDir: string;
  sessionManager?: SessionManager;
  runtimeMode: RuntimeMode;
  broadcastLog?: (sessionId: string, source: LogSource, text: string) => void;
  oomBreaker?: SessionOomCircuitBreaker;
  presentStore?: PresentStore;
  chatHistoryManager?: InProgressPersister;
  localAgentFactory?: LocalAgentFactory;
  providerAccountManager?: ProviderAccountManager;
  credentialStore?: LocalAgentMcpDeps["credentialStore"];
  /** A scheduled run's notes folder to mount, while it and its schedule exist (docs/324). */
  runNotesDir?: (run: { scheduleId: string; runId: string }) => string | undefined;
}

interface CreateContainerForRunnerOpts {
  mgr: SessionContainerManager;
  runner: ContainerSessionRunner;
  sessionId: string;
  /** Parent of workspaceDir. */
  sessionDir: string;
  workspaceDir: string;
  credentialsDir: string;
  depCacheDir?: string;
  destroyExisting: boolean;
  opsSession?: boolean;
  session?: Pick<SessionInfo, "remoteUrl" | "kind" | "capabilities" | "scheduleId" | "scheduleRunId">;
  runNotesDir?: RunnerFactoryDeps["runNotesDir"];
  failureContext?: string;
  broadcastLog?: (sessionId: string, source: LogSource, text: string) => void;
  oomBreaker?: SessionOomCircuitBreaker;
}

const MAX_CONTAINER_CREATE_ATTEMPTS = 3;

const CONTAINER_CREATE_RETRY_DELAYS_MS = [1000, 3000];

function isRetryableCreateFailure(errMsg: string): boolean {
  return !/Session workspace is missing|SESSION_EGRESS_SIDECAR_IMAGE is not set/i.test(errMsg);
}

async function createContainerForRunner(opts: CreateContainerForRunnerOpts): Promise<void> {
  const { mgr, runner, sessionId } = opts;

  if (opts.oomBreaker?.isTripped(sessionId)) {
    const errMsg = "Session disabled — agent container OOM-killed too many times. Use \"Restart all\" on the health strip in the Terminal tab to retry. "
      + "Session memory is sized from host capacity; to give sessions more, raise `DEFAULT_SESSION_MEMORY_MB` on the ShipIt host.";
    console.warn(`[container] Refusing to create container for ${sessionId}: OOM circuit breaker tripped`);
    mgr.recordCreateError(sessionId, errMsg);
    opts.broadcastLog?.(sessionId, "server", errMsg);
    runner.markWorkerUnavailable(errMsg);
    runner.dispose({ force: true });
    return;
  }

  for (let attempt = 0; attempt < MAX_CONTAINER_CREATE_ATTEMPTS; attempt++) {
    const destroyFirst = attempt > 0 || opts.destroyExisting;
    const err = await attemptContainerCreate({ ...opts, destroyFirst });
    if (!err) return;

    const errMsg = getErrorMessage(err);
    const lastAttempt = attempt === MAX_CONTAINER_CREATE_ATTEMPTS - 1;

    if (runner.disposed) {
      console.warn(`[container] Abandoning container creation for ${sessionId} — runner disposed: ${errMsg}`);
      return;
    }

    // Retrying would undo the requested teardown.
    if (err instanceof ContainerCreateCancelledError) {
      console.warn(`[container] Container creation for ${sessionId} cancelled by a concurrent teardown — not retrying.`);
      mgr.recordCreateError(sessionId, errMsg);
      runner.markWorkerUnavailable(errMsg);
      runner.dispose({ force: true });
      return;
    }

    if (!lastAttempt && isRetryableCreateFailure(errMsg)) {
      const delayMs = CONTAINER_CREATE_RETRY_DELAYS_MS[attempt] ?? 3000;
      console.warn(
        `[container] Container creation for ${sessionId} failed (attempt ${attempt + 1}/${MAX_CONTAINER_CREATE_ATTEMPTS}), `
        + `retrying in ${delayMs}ms: ${errMsg}`,
      );
      opts.broadcastLog?.(
        sessionId,
        "server",
        `Container creation failed (attempt ${attempt + 1}/${MAX_CONTAINER_CREATE_ATTEMPTS}) — retrying: ${errMsg}`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
      continue;
    }

    console.error(`[container] Failed to start container for ${sessionId}:`, errMsg);
    mgr.recordCreateError(sessionId, errMsg);
    const qualifier = opts.failureContext ? ` (${opts.failureContext})` : "";
    opts.broadcastLog?.(sessionId, "server", `Container creation failed${qualifier}: ${errMsg}`);
    // Dispose releases waiting turns; record the error before they can use the placeholder URL.
    runner.markWorkerUnavailable(errMsg);
    runner.dispose({ force: true });
    return;
  }
}

async function attemptContainerCreate(
  opts: CreateContainerForRunnerOpts & { destroyFirst: boolean },
): Promise<unknown> {
  const { mgr, runner, sessionId } = opts;
  // One token per ATTEMPT, not per session: a standby create the runner stopped waiting for can
  // still be mounting while this cold-create fallback runs, and a session-keyed release would drop
  // the other attempt's protection.
  const claimToken = newOverlayClaimToken();
  try {
    if (opts.destroyFirst) await mgr.destroy(sessionId, { replacementFollows: true });
    // A retry or a standby wait can end after an archive: nothing would stop this container.
    if (runner.disposed) return null;
    // Exclude our own teardown, but detect cancellations during preflight awaits.
    const intentEpoch = mgr.teardownEpoch(sessionId);
    try {
      await fs.stat(opts.workspaceDir);
    } catch {
      throw new Error(
        `Session workspace is missing at ${opts.workspaceDir} — it could not be restored from the `
        + `repository (the clone may have been reclaimed and no recoverable copy remains).`,
      );
    }
    const overlaySpecs = opts.session
      ? await mgr.prepareOverlaySpecs({
        sessionId, workspaceDir: opts.workspaceDir, session: opts.session, claimToken,
      })
      : [];
    const pnpmStoreDir = opts.session
      ? mgr.preparePnpmStore({ sessionId, workspaceDir: opts.workspaceDir, session: opts.session })
      : undefined;
    const sandboxDockerAccess = opts.session?.kind === "sandbox"
      ? !!opts.session.capabilities?.docker
      : undefined;
    // Read at every create: a run whose schedule was deleted has lost its folder (req 32).
    const { scheduleId, scheduleRunId } = opts.session ?? {};
    const scheduleNotesDir = scheduleId && scheduleRunId
      ? opts.runNotesDir?.({ scheduleId, runId: scheduleRunId })
      : undefined;
    const config = mgr.buildConfigForWorkspace({
      sessionId,
      sessionDir: opts.sessionDir,
      workspaceDir: opts.workspaceDir,
      credentialsDir: opts.credentialsDir,
      depCacheDir: opts.depCacheDir,
      pnpmStoreDir,
      opsSession: opts.opsSession,
      ...(sandboxDockerAccess !== undefined ? { dockerAccess: sandboxDockerAccess } : {}),
      overlaySpecs,
      ...(scheduleNotesDir ? { scheduleNotesDir } : {}),
    });
    const createStart = Date.now();
    const sc = await mgr.create(config, { intentEpoch });
    console.log(`[timing] container.create for ${sessionId} took ${Date.now() - createStart}ms`);
    // Keep the Docker grant snapshot. Egress may read newer grants during create.
    if (opts.session?.kind === "sandbox" && opts.session.capabilities) {
      mgr.recordCapabilitiesAtStart(sessionId, opts.session.capabilities);
    }
    console.log(`[container] Container ready for ${sessionId} at ${sc.workerUrl}`);
    // Containers can outlive runners; do not reopen a disposed runner's SSE stream.
    if (runner.disposed) {
      console.warn(
        `[container] Container for ${sessionId} came up after its runner was disposed — `
        + "not wiring it to the runner.",
      );
      mgr.clearCreateError(sessionId);
      return null;
    }
    runner.setWorkerUrl(sc.workerUrl);
    mgr.clearCreateError(sessionId);
    return null;
  } catch (err) {
    return err ?? new Error("Container creation failed");
  } finally {
    // The base-generation claim covers select→mount; from here Docker shows the mount, and a throw
    // anywhere in between must not leave a generation pinned for the life of the process.
    releaseOverlayBaseClaims(claimToken);
  }
}

export function buildRunnerFactory(
  factoryDeps: RunnerFactoryDeps,
): SessionRunnerFactory | undefined {
  const {
    deps, containerManager, credentialsDir, sessionManager, runtimeMode, broadcastLog,
    oomBreaker, presentStore, chatHistoryManager, localAgentFactory, providerAccountManager,
    credentialStore, runNotesDir,
  } = factoryDeps;

  if (deps.runnerFactory) return deps.runnerFactory;

  if (runtimeMode === "local") {
    return (o: Parameters<SessionRunnerFactory>[0]) => {
      const runner = new SessionRunner({
        sessionId: o.sessionId,
        sessionDir: o.sessionDir,
        defaultAgentId: o.defaultAgentId,
      });
      if (localAgentFactory && sessionManager) {
        const homeDeps = {
          sessionManager,
          credentialsDir,
          getTurnRoute: () => runner.residentRoute,
          ...(providerAccountManager ? { providerAccountManager } : {}),
        };
        runner.createAgent = (agentId: AgentId): AgentProcess => {
          // Resolve HOME at spawn: environment preparation and failover can change the route.
          const agent = localAgentFactory(agentId, () =>
            resolveLocalAgentHome(o.sessionId, agentId, homeDeps));
          return credentialStore
            ? applyLocalMcp(agent, {
              credentialStore,
              sessionId: o.sessionId,
              onServerFailed: (name, reason) => {
                runner.emitMessage({
                  type: "mcp_server_status",
                  sessionId: o.sessionId,
                  name,
                  state: "failed",
                  reason,
                });
              },
            })
            : agent;
        };
      }
      runner.once("disposed", () => {
        stopLocalAgentOpsHost(o.sessionId).catch((err: unknown) => {
          console.warn(
            `[local-agent-ops] ${o.sessionId} teardown failed: ${getErrorMessage(err)}`,
          );
        });
      });
      return runner;
    };
  }

  return containerManager ? ((o: Parameters<SessionRunnerFactory>[0]) => {
    const mgr = containerManager;
    // The factory receives the workspace path as sessionDir.
    const parentSessionDir = path.dirname(o.sessionDir);
    const acquireStart = Date.now();

    const existing = mgr.get(o.sessionId);
    // Made before the GPU switch moved, so a new session must not inherit it (docs/325-session-gpu-access req 5).
    const staleStandby = (): boolean => mgr.standbyGpuOutOfDate(o.sessionId);

    if (existing?.status === "running" && !staleStandby()) {
      const standby = mgr.isStandby(o.sessionId);
      mgr.claimStandby(o.sessionId);
      console.log(
        `[timing] container.acquire for ${o.sessionId} ` +
          `path=${standby ? "standby-hit" : "reconnect"} took=${Date.now() - acquireStart}ms`,
      );
      console.log(`[container] Reconnecting to existing container for ${o.sessionId} at ${existing.workerUrl}`);
      return new ContainerSessionRunner({
        sessionId: o.sessionId,
        sessionDir: o.sessionDir,
        defaultAgentId: o.defaultAgentId,
        workerUrl: existing.workerUrl,
        ...(presentStore ? { presentStore } : {}),
      ...(chatHistoryManager ? { chatHistoryManager } : {}),
      });
    }

    if (existing?.status === "starting") {
      console.log(`[container] Waiting for in-progress container creation for ${o.sessionId}...`);
      const runner = new ContainerSessionRunner({
        sessionId: o.sessionId,
        sessionDir: o.sessionDir,
        defaultAgentId: o.defaultAgentId,
        workerUrl: "http://0.0.0.0:0",
        ...(presentStore ? { presentStore } : {}),
      ...(chatHistoryManager ? { chatHistoryManager } : {}),
      });

      void (async () => {
        const deadline = Date.now() + 30_000;
        let stale = false;
        while (Date.now() < deadline) {
          const sc = mgr.get(o.sessionId);
          if (sc?.status === "running" && staleStandby()) {
            stale = true;
            break;
          }
          if (sc?.status === "running") {
            mgr.claimStandby(o.sessionId);
            console.log(
              `[timing] container.acquire for ${o.sessionId} path=standby-wait ` +
                `took=${Date.now() - acquireStart}ms`,
            );
            console.log(`[container] Standby container ready for ${o.sessionId} at ${sc.workerUrl}`);
            runner.setWorkerUrl(sc.workerUrl);
            mgr.clearCreateError(o.sessionId);
            return;
          }
          if (!sc) break;
          await new Promise((r) => setTimeout(r, 500));
        }
        console.log(
          `[timing] container.acquire for ${o.sessionId} path=standby-abandoned ` +
            `took=${Date.now() - acquireStart}ms (a cold create follows, timed separately)`,
        );
        console.log(`[container] Standby not ready, creating fresh container for ${o.sessionId}...`);
        await createContainerForRunner({
          mgr, runner,
          sessionId: o.sessionId,
          sessionDir: parentSessionDir,
          workspaceDir: o.sessionDir,
          credentialsDir,
          depCacheDir: o.depCacheDir,
          destroyExisting: stale,
          opsSession: sessionManager?.get(o.sessionId)?.kind === "ops",
          session: sessionManager?.get(o.sessionId),
          runNotesDir,
          failureContext: "from standby fallback",
          broadcastLog,
          oomBreaker,
        });
      })();

      return runner;
    }

    const runner = new ContainerSessionRunner({
      sessionId: o.sessionId,
      sessionDir: o.sessionDir,
      defaultAgentId: o.defaultAgentId,
      workerUrl: "http://0.0.0.0:0",
      ...(presentStore ? { presentStore } : {}),
      ...(chatHistoryManager ? { chatHistoryManager } : {}),
    });
    console.log(`[container] ${existing ? "Replacing stale" : "Creating"} container for session ${o.sessionId}...`);
    console.log(
      `[timing] container.acquire for ${o.sessionId} path=cold took=${Date.now() - acquireStart}ms ` +
        `(the create it starts is timed separately)`,
    );
    void createContainerForRunner({
      mgr, runner,
      sessionId: o.sessionId,
      sessionDir: parentSessionDir,
      workspaceDir: o.sessionDir,
      credentialsDir,
      depCacheDir: o.depCacheDir,
      destroyExisting: !!existing,
      opsSession: sessionManager?.get(o.sessionId)?.kind === "ops",
      session: sessionManager?.get(o.sessionId),
      runNotesDir,
      broadcastLog,
      oomBreaker,
    });

    return runner;
  }) : undefined;
}

export const WORKER_UNREACHABLE_MS = 90_000;

const WORKER_PROBE_TIMEOUT_MS = 3_000;

/** One timed-out probe can be our own backlog; a wedge must fail several passes (30 s apart) in a row. */
export const WEDGE_PROBE_FAILURES = 3;

const VANISHED_NOTICE =
  "This session's container is gone — no Docker exit event was received, and Docker reports it is no longer running. "
  + "The agent's progress up to this point has been preserved. Send a message to start a fresh container.";

const WEDGED_NOTICE =
  "This session's agent container is running but its worker has stopped responding, so the session is not live. "
  + "The agent's progress up to this point has been preserved. To recover it, use Restart agent container "
  + "on the health strip in the Terminal tab.";

async function probeWorkerHealth(workerUrl: string): Promise<boolean> {
  try {
    await workerGet(workerUrl, "/health", { timeoutMs: WORKER_PROBE_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

export interface MissingContainerReconcilerDeps {
  containerManager: SessionContainerManager | null;
  runnerRegistry: SessionRunnerRegistry;
  broadcastLog: (sessionId: string, source: LogSource, text: string) => void;
  chatHistoryManager?: ChatHistoryManager;
  workerResponds?: (workerUrl: string) => Promise<boolean>;
  schedulingHealth?: Pick<SchedulingHealth, "isDegraded" | "listeningMsSince">;
  now?: () => number;
  sessionInfoResolver?: (sessionId: string) => {
    workspaceDir: string;
    dockerAccess: boolean;
    resourceLimits?: { memory: number; cpuQuota: number; pidsLimit: number };
  } | undefined;
}

/** Recover missed Docker exit events; a tracked container may no longer be alive. */
export function createMissingContainerReconciler(
  deps: MissingContainerReconcilerDeps,
): () => Promise<void> {
  const {
    containerManager, runnerRegistry, broadcastLog, sessionInfoResolver, chatHistoryManager,
    workerResponds = probeWorkerHealth,
    schedulingHealth: health = schedulingHealth,
    now = Date.now,
  } = deps;
  const failedProbes = new Map<string, { downSince: number; containerId: string; count: number }>();
  return async () => {
    if (!containerManager) return;
    const ids = runnerRegistry.ids();
    for (const sid of failedProbes.keys()) if (!ids.includes(sid)) failedProbes.delete(sid);
    for (const sid of ids) {
      const runner = runnerRegistry.get(sid);
      if (!runner) continue;
      if (containerManager.isStandby(sid)) continue;
      // Runners register before container creation adds the manager entry.
      if (runner.awaitingContainer) continue;
      let containerGone = false;
      let notice = VANISHED_NOTICE;
      const tracked = containerManager.get(sid);
      if (tracked) {
        const downSince = runner.workerStreamDownSince ?? 0;
        if (downSince === 0) { failedProbes.delete(sid); continue; }
        // Time our own main thread was stalled is not time the worker failed to answer.
        const downMs = health.listeningMsSince(downSince, now());
        if (downMs < WORKER_UNREACHABLE_MS) continue;
        const downSeconds = Math.round(downMs / 1000);
        // Capture the ID before awaiting so this probe cannot delete a replacement.
        const probedId = tracked.id;
        const alive = await containerManager.isTrackedContainerRunning(sid);
        // A Docker outage is not proof that a container died.
        if (alive === undefined) continue;
        if (alive) {
          if (health.isDegraded(now())) continue;
          if (await workerResponds(tracked.workerUrl)) { failedProbes.delete(sid); continue; }
          // A probe that overlapped our own stall proves nothing about the worker.
          if (health.isDegraded(now())) continue;
          if ((runner.workerStreamDownSince ?? 0) !== downSince) { failedProbes.delete(sid); continue; }
          const prev = failedProbes.get(sid);
          const streak = prev?.downSince === downSince && prev.containerId === probedId
            ? prev
            : { downSince, containerId: probedId, count: 0 };
          streak.count += 1;
          failedProbes.set(sid, streak);
          if (streak.count < WEDGE_PROBE_FAILURES) {
            console.warn(
              `[orphan-runner] Session ${sid} worker missed health probe ${streak.count}/${WEDGE_PROBE_FAILURES} `
              + `(stream down ${downSeconds}s of orchestrator listening time) — checking again before declaring it wedged`,
            );
            continue;
          }
          failedProbes.delete(sid);
          // The probes were about this container; a replacement has not failed any.
          if (containerManager.get(sid)?.id !== probedId) continue;
          console.error(
            `[orphan-runner] Session ${sid} worker has not answered for ${downSeconds}s and failed ${WEDGE_PROBE_FAILURES} health probes (container still running) — reporting it unreachable`,
          );
          notice = WEDGED_NOTICE;
        } else {
          console.error(
            `[orphan-runner] Session ${sid} worker unreachable for ${downSeconds}s and Docker reports its container not running — applying the missed exit`,
          );
          if (!await containerManager.markContainerGone(sid, probedId)) continue;
          containerGone = true;
        }
      }
      if (sessionInfoResolver && !containerGone && !tracked) {
        try {
          const adopted = await containerManager.adoptRunningContainer(sid, sessionInfoResolver);
          if (adopted) {
            console.error(
              `[orphan-runner] Session ${sid} had a live container with no manager entry — re-adopted instead of disposing`,
            );
            broadcastLog(
              sid,
              "server",
              "Recovered a session container that had lost its orchestrator tracking entry — no restart needed.",
            );
            continue;
          }
        } catch (err) {
          console.error(`[orphan-runner] adoptRunningContainer failed for ${sid}:`, err);
        }
      }
      console.error(
        `[orphan-runner] Session ${sid} has runner but no reachable worker — force-disposing`,
      );
      broadcastLog(sid, "server", notice);
      // Persist before dispose discards the turn buffer and closes the channel.
      if (chatHistoryManager) {
        preservePartialTurnOnWorkerLoss(sid, runner, chatHistoryManager, notice);
      }
      runner.emitMessage({
        type: "session_status",
        sessionId: sid,
        running: false,
        error: notice,
      });
      runner.dispose({ force: true });
    }
  };
}

export interface SSEClient { write: (data: string) => boolean; closed: boolean }

export function createSSE(): {
  sseClients: Set<SSEClient>;
  sseBroadcast: (event: string, data: unknown) => void;
} {
  const sseClients = new Set<SSEClient>();

  const sseBroadcast = (event: string, data: unknown) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      if (!client.closed) client.write(payload);
    }
  };

  return { sseClients, sseBroadcast };
}

export interface PrPollerDeps {
  deps: AppDeps;
  githubAuthManager: GitHubAuthManager;
  sessionManager: SessionManager;
  sseBroadcast: (event: string, data: unknown) => void;
  runnerRegistry: SessionRunnerRegistry;
  defaultAgentId: AgentId;
  createRepoGit: (dir: string) => RepoGit;
  createGitManager: (dir: string) => GitManager;
  getBareCacheDir: (repoUrl: string) => string;
  pruneSessionVolumes?: (sessionId: string) => Promise<void>;
  onRepoMainAdvanced?: (repoUrl: string) => void;
  containerManager?: SessionContainerManager | null;
  mergeWatchManager?: MergeWatchManager;
  chatHistoryManager?: ChatHistoryManager;
  usageManager?: UsageManager;
  credentialStore?: CredentialStore;
  drainQueueForSession?: (sessionId: string) => Promise<void> | void;
  agentFactory?: (agentId: AgentId) => AgentProcess;
  /** The process-lived scheduler, so the poller can heal a branch left ahead. */
  autoPushScheduler?: AutoPushScheduler;
  /** docs/343-agent-merge-cancel-notice — an auto-resolve rebase moves a pending merge request with it. */
  agentMergeClaims?: AgentMergeClaimStore;
  issueTriggers?: IssueTriggers;
}

export function createPrStatusPoller(
  pollerDeps: PrPollerDeps,
): PrStatusPoller {
  const {
    deps, githubAuthManager, sessionManager, sseBroadcast,
    runnerRegistry, defaultAgentId, createRepoGit, getBareCacheDir, pruneSessionVolumes,
    onRepoMainAdvanced, containerManager, mergeWatchManager,
    createGitManager, chatHistoryManager, usageManager, credentialStore,
    drainQueueForSession, agentFactory, autoPushScheduler, agentMergeClaims, issueTriggers,
  } = pollerDeps;

  // The constructor needs a callback that later reads the constructed poller.
  const pollerHolder: { current: PrStatusPoller | null } = { current: null };

  let rebaseAndResolveCb: RebaseAndResolveCb | undefined;
  if (createGitManager && chatHistoryManager && usageManager) {
    rebaseAndResolveCb = async (sessionId, baseBranch, opts): Promise<AutoResolveResult> => {
      const runner = runnerRegistry.get(sessionId);
      if (!runner) {
        return { outcome: "deferred", lastError: "no_runner", didWork: false };
      }
      // `new GitManager(dir)` throws SYNCHRONOUSLY from simple-git's
      // gitInstanceFactory when the directory is absent, and the disk janitor
      // reclaims an idle session's tree routinely (docs/161). Outside this
      // guard the rejection reached the manager's catch-all, which records an
      // "error" and SPENDS one of the three attempts — so a checkout that was
      // merely evicted burnt the session's whole auto-resolve budget. Deferred
      // costs no attempt and retries after the shorter cooldown.
      let git: GitManager;
      try {
        git = createGitManager(runner.sessionDir);
      } catch (err) {
        console.log(
          `[auto-resolve] ${sessionId}: skipping — checkout unavailable at ${runner.sessionDir}:`,
          getErrorMessage(err),
        );
        return { outcome: "deferred", lastError: "no_checkout", didWork: false };
      }
      return await runAutoResolveAttempt(
        {
          git,
          githubAuthManager,
          runner,
          sessionManager,
          chatHistoryManager,
          usageManager,
          sseBroadcast,
          prStatusPoller: pollerHolder.current,
          ...(agentFactory ? { agentFactory } : {}),
          ...(drainQueueForSession ? { drainQueue: () => drainQueueForSession(sessionId) } : {}),
          ...(opts?.byUser ? { userStarted: true } : {}),
          ...(agentMergeClaims ? { agentMergeClaims } : {}),
        },
        baseBranch,
      );
    };
  }

  const prStatusPoller = deps.prStatusPoller ?? new PrStatusPoller({
    githubAuth: githubAuthManager,
    sessionManager,
    sseBroadcast,
    runnerRegistry,
    getSharedRepoDir: getBareCacheDir,
    createGitManager,
    isAutoResolveEnabled: credentialStore ? (() => credentialStore.getAutoResolveConflicts()) : (() => false),
    isAutoFixEnabled: credentialStore ? (() => credentialStore.getAutoFixCi()) : (() => false),
    ...(autoPushScheduler
      ? {
          scheduleAutoPush: (git: GitManager, sessionId: string) =>
            autoPushScheduler.schedule(git, sessionId),
          autoPushArmed: (sessionId: string) => autoPushScheduler.pending(sessionId),
        }
      : {}),
    ensureRunner: async (sessionId) => {
      const session = sessionManager.get(sessionId);
      if (!session?.workspaceDir) return undefined;
      return runnerRegistry.getOrCreate(
        sessionId,
        session.workspaceDir,
        session.agentId ?? defaultAgentId,
      );
    },
    ...(rebaseAndResolveCb ? { rebaseAndResolveCb } : {}),
    fetchAndFixCb: async (sessionId, owner, repo, failedChecks): Promise<AutoFixResult> => {
      const checkLabel = failedChecks.map((c) => `${c.name}#${c.databaseId}`).join(", ") || "(none)";
      const noop = (lastError: string): AutoFixResult => {
        console.log(`[auto-fix] ${sessionId} ${owner}/${repo} — no attempt sent (${lastError}); checks: ${checkLabel}`);
        return { outcome: "noop", lastError };
      };
      const runner = runnerRegistry.get(sessionId);
      if (!runner) return noop("no_runner");
      if (failedChecks.length === 0) return noop("no_failed_checks");

      const logs = await fetchCIFailureLogs(githubAuthManager, owner, repo, failedChecks, runner.sessionDir);
      if (logs.length === 0) return noop("no_logs");
      // Turned off during the log fetch; once dispatched, turning it off withdraws it instead.
      if (sessionManager.get(sessionId)?.autoFixCiPaused) return noop("paused");
      if (!credentialStore?.getAutoFixCi()) return noop("turned_off");
      const prompt = buildCIFixPrompt(logs);
      console.log(`[auto-fix] ${sessionId} ${owner}/${repo} — dispatching a fix turn for ${checkLabel}`);

      // Settlement also resolves on disposal; onTurnComplete alone can wait forever.
      const outcome = await dispatchAutoFix(runner, prompt).settled;
      const detail = outcome.detail ? ` (${outcome.detail})` : "";
      console.log(`[auto-fix] ${sessionId} ${owner}/${repo} — fix turn settled as ${outcome.status}${detail}`);
      return autoFixResultForOutcome(outcome);
    },
    ...(credentialStore && chatHistoryManager
      ? {
          onMergedPr: (info: MergedPrInfo) =>
            applyMergedPrIssueRefs(
              {
                credentialStore,
                ...(deps.trackerFetchImpl ? { trackerFetchImpl: deps.trackerFetchImpl } : {}),
                githubAuthManager,
                sessionManager,
                chatHistoryManager,
                runnerRegistry,
                issueTriggers,
              },
              info,
            ),
        }
      : {}),
    ...(mergeWatchManager
      ? { onPrTerminalState: (info) => mergeWatchManager.handleChildPrTerminal(info) }
      : {}),
    onMergeDetectedCb: async (sessionId) => {
      try {
        const result = await markMergedAndPruneExcess(
          sessionManager, runnerRegistry, getBareCacheDir, sessionId,
          pruneSessionVolumes, createRepoGit, githubAuthManager, containerManager,
        );
        sseBroadcast("session_list", { sessions: result.sessions });
        console.log(`[pr-poller] Post-merge: marked ${sessionId} as merged`);
        const mergedRunner = runnerRegistry.get(sessionId);
        const mergedSessionDir = mergedRunner?.sessionDir ?? sessionManager.get(sessionId)?.workspaceDir;
        if (mergedSessionDir) {
          await announceResetStateOnMerge(
            {
              getSession: (id) => sessionManager.get(id),
              getPrStatus: (id) => sessionManager.getPrStatus(id),
              createGitManager,
              chatHistory: chatHistoryManager,
            },
            { sessionId, sessionDir: mergedSessionDir, runner: mergedRunner ?? null },
          );
        }
        const repoUrl = sessionManager.get(sessionId)?.remoteUrl;
        if (repoUrl) onRepoMainAdvanced?.(repoUrl);
      } catch (err) {
        console.error(`[pr-poller] Post-merge handling failed for ${sessionId}:`, err);
      }

      // Wake after branch cleanup, even if cleanup failed: this callback fires once per merge.
      if (mergeWatchManager) {
        try {
          await mergeWatchManager.handleSelfMerge(sessionId);
        } catch (err) {
          console.error(`[pr-poller] self merge-watch delivery failed for ${sessionId}:`, err);
        }
      }
    },
  });

  pollerHolder.current = prStatusPoller;

  // Load before tracking so active sessions retain their snapshot until the first poll.
  prStatusPoller.loadPersisted();

  for (const session of sessionManager.list()) {
    if (session.remoteUrl) {
      prStatusPoller.trackSession(session.id, session.remoteUrl);
    }
  }

  return prStatusPoller;
}

const MAX_LOG_ENTRIES = 500;

export function createLogBuffer(logStore?: LogStore): {
  getLogBuffer: (sessionId: string) => LogRingEntry[];
  clearLogBuffer: (sessionId: string) => void;
  removeLogBuffer: (sessionId: string) => void;
  broadcastLog: (sessionId: string, source: LogSource, text: string) => void;
} {
  const buffers = new Map<string, LogRingEntry[]>();

  const broadcastLog = (
    sessionId: string,
    source: LogSource,
    text: string,
  ) => {
    const entry: LogRingEntry = {
      source,
      text,
      timestamp: new Date().toISOString(),
    };
    logStore?.appendEntry(sessionId, "agent", { ts: entry.timestamp, source, text });
    let buf = buffers.get(sessionId);
    if (!buf) {
      buf = [];
      buffers.set(sessionId, buf);
    }
    buf.push(entry);
    if (buf.length > MAX_LOG_ENTRIES) {
      buffers.set(sessionId, buf.slice(-MAX_LOG_ENTRIES));
    }
  };

  return {
    getLogBuffer: (sessionId: string) => buffers.get(sessionId) ?? [],
    clearLogBuffer: (sessionId: string) => {
      buffers.set(sessionId, []);
      logStore?.clearSync(sessionId, "agent");
    },
    removeLogBuffer: (sessionId: string) => { buffers.delete(sessionId); },
    broadcastLog,
  };
}

export interface EventWiringDeps {
  authManagers: Map<LoginIntegrationId, AgentAuthManager>;
  githubAuthManager: GitHubAuthManager;
  agentRegistry: AgentRegistry;
  providerAccountManager: ProviderAccountManager;
  sseBroadcast: (event: string, data: unknown) => void;
  credentialsDir: string;
  sessionManager: SessionManager;
  hasLiveAgent?: (sessionId: string) => boolean;
  credentialStore: CredentialStore | undefined;
  onCredentialReplaced?: (agentId: AgentId, accountId: string) => void;
}

// One account can serve several harnesses.
function refreshAuthForAccountHarness(agentRegistry: AgentRegistry, agentId: AgentId, serviceId?: string): void {
  const loginId = loginIntegrationForService(serviceId ?? nativeServiceForHarness(agentId));
  if (loginId) agentRegistry.refreshAuthForLogin(loginId);
  else agentRegistry.refreshAuth(agentId);
}

// The id names the account's own service; OpenCode's can be Claude's (docs/340).
function accountServiceOf(manager: ProviderAccountManager, agentId: AgentId, accountId: string): string {
  return manager.getByRouteId(accountId)?.serviceId ?? accountServiceForHarness(agentId);
}

export function markProviderAccountUnauthenticated(opts: {
  agentId: AgentId;
  accountId: string;
  providerAccountManager: ProviderAccountManager;
  agentRegistry: AgentRegistry;
  sseBroadcast: (event: string, data: unknown) => void;
  credentialStore: CredentialStore | undefined;
}): void {
  const { agentId, accountId, providerAccountManager, agentRegistry, sseBroadcast, credentialStore } = opts;
  const serviceId = accountServiceOf(providerAccountManager, agentId, accountId);
  try {
    providerAccountManager.setAccountStatus(serviceId, accountId, "auth_failed");
  } catch (err) {
    console.error(`[auth] failed to mark account ${accountId} auth_failed:`, err);
  }
  refreshAuthForAccountHarness(agentRegistry, agentId, serviceId);
  sseBroadcast("provider_accounts", { accounts: providerAccountManager.list() });
  sseBroadcast("agent_list", seedAndBuildAgentListPayload(agentRegistry, credentialStore, providerAccountManager));
}

export function markProviderAccountReauthenticated(opts: {
  agentId: AgentId;
  accountId: string;
  providerAccountManager: ProviderAccountManager;
  agentRegistry: AgentRegistry;
  sseBroadcast: (event: string, data: unknown) => void;
  credentialStore: CredentialStore | undefined;
}): void {
  const { agentId, accountId, providerAccountManager, agentRegistry, sseBroadcast, credentialStore } = opts;
  const serviceId = accountServiceOf(providerAccountManager, agentId, accountId);
  const current = providerAccountManager.get(serviceId, accountId);
  if (!current || current.status === "ready") return;
  try {
    providerAccountManager.setAccountStatus(serviceId, accountId, "ready");
  } catch (err) {
    console.error(`[auth] failed to mark account ${accountId} ready:`, err);
    return;
  }
  refreshAuthForAccountHarness(agentRegistry, agentId, serviceId);
  sseBroadcast("provider_accounts", { accounts: providerAccountManager.list() });
  sseBroadcast("agent_list", seedAndBuildAgentListPayload(agentRegistry, credentialStore, providerAccountManager));
}

export function wireEventHandlers(eventDeps: EventWiringDeps): void {
  const { authManagers, githubAuthManager, agentRegistry, providerAccountManager, sseBroadcast, credentialsDir, sessionManager, hasLiveAgent, credentialStore } = eventDeps;

  const repushTokenToPinnedSessions = (agentId: AgentId, accountId: string): void => {
    let healed = 0;
    for (const session of sessionManager.list()) {
      if (!session.agentPinned || session.agentId !== agentId) continue;
      // The subtree marker identifies its account; the session row may have changed.
      const marked = readSessionAccountMarker(credentialsDir, session.id)[agentId];
      if (marked !== undefined && marked !== accountId) continue;
      try {
        // Unlinking credentials during repair would interrupt a live CLI.
        const opts = { repairLeakedSubtrees: !hasLiveAgent?.(session.id) };
        // An unmarked subtree may belong to another account; update only its existing flat token.
        const wrote = marked !== undefined
          ? repushProviderAccountToken(credentialsDir, session.id, agentId, accountId, opts)
          : repushAgentToken(credentialsDir, session.id, agentId, opts);
        if (wrote) healed++;
      } catch (err) {
        console.error(`[auth] A3 token re-push failed for session ${session.id}:`, err);
      }
    }
    if (healed > 0) console.log(`[auth] re-pushed refreshed ${agentId} token into ${healed} pinned session(s)`);
  };

  if (typeof agentRegistry.on === "function") {
    agentRegistry.on("sign-out", (agentId: AgentId) => {
      sweepSubAgentCredentialsOnSignOut(agentId, { sessionManager, credentialsDir });
    });
  }

  for (const [loginId, mgr] of authManagers) {
    const serviceId = serviceForLoginIntegration(loginId);
    const credentialHarness = credentialHarnessForLogin(loginId);
    mgr.on("progress", (payload: AgentAuthProgressPayload) => {
      sseBroadcast("agent_auth_progress", payload);
    });

    mgr.on("log", (payload: AgentAuthLogPayload) => {
      sseBroadcast("agent_auth_log", payload);
    });

    mgr.on("pending", (details: AgentAuthPendingDetails) => {
      const accountId = mgr.getActiveAccountId() ?? undefined;
      sseBroadcast("agent_auth_pending", { loginId, ...(accountId ? { accountId } : {}), details });
    });

    mgr.on("complete", () => {
      const accountId = mgr.getActiveAccountId() ?? undefined;
      if (accountId) {
        // Reject duplicates before routing can select the account.
        const refusal = credentialHarness
          ? refuseIfAlreadyConnected(credentialHarness, accountId, providerAccountManager)
          : null;
        if (refusal) {
          agentRegistry.refreshAuthForLogin(loginId);
          sseBroadcast("agent_auth_failed", {
            loginId,
            accountId,
            reason: "duplicate",
            message: refusal,
          });
          sseBroadcast("agent_list", seedAndBuildAgentListPayload(agentRegistry, credentialStore, providerAccountManager));
          sseBroadcast("provider_accounts", { accounts: providerAccountManager.list() });
          return;
        }
        // Clear old exhaustion state before the account becomes selectable.
        try {
          providerAccountManager.clearAccountExhaustion(serviceId!, accountId);
          if (credentialHarness) eventDeps.onCredentialReplaced?.(credentialHarness, accountId);
          providerAccountManager.setAccountStatus(serviceId!, accountId, "ready");
        } catch (err) {
          console.error(`[auth] failed to mark account ${accountId} ready:`, err);
          return;
        }
      } else {
        console.warn(`[auth] ${loginId} reported a completed sign-in with no account scope; nothing to mark ready, and no token re-push`);
      }
      agentRegistry.refreshAuthForLogin(loginId);
      if (credentialHarness && accountId) repushTokenToPinnedSessions(credentialHarness, accountId);
      sseBroadcast("agent_auth_complete", { loginId, ...(accountId ? { accountId } : {}) });
      sseBroadcast("agent_list", seedAndBuildAgentListPayload(agentRegistry, credentialStore, providerAccountManager));
      sseBroadcast("provider_accounts", { accounts: providerAccountManager.list() });
    });

    mgr.on("failed", (payload?: AgentAuthFailedPayload) => {
      const accountId = mgr.getActiveAccountId() ?? undefined;
      console.log(`[${loginId}] flow failed:`, payload?.reason ?? "", payload?.message ?? "");
      if (accountId) {
        try {
          providerAccountManager.setAccountStatus(serviceId!, accountId, "auth_failed");
        } catch (err) {
          console.error(`[auth] failed to mark account ${accountId} auth_failed:`, err);
        }
        sseBroadcast("provider_accounts", { accounts: providerAccountManager.list() });
      }
      sseBroadcast("agent_auth_failed", {
        loginId,
        ...(accountId ? { accountId } : {}),
        ...(payload?.reason ? { reason: payload.reason } : {}),
        ...(payload?.message ? { message: payload.message } : {}),
      });
      agentRegistry.refreshAuthForLogin(loginId);
      sseBroadcast("agent_list", seedAndBuildAgentListPayload(agentRegistry, credentialStore, providerAccountManager));
    });
  }

  githubAuthManager.on("token_invalid", (ev: { reason: string }) => {
    sseBroadcast("github_status", { ...githubAuthManager.getStatus(), tokenInvalidReason: ev.reason });
  });

  githubAuthManager.on("auth_complete", () => {
    sseBroadcast("github_status", githubAuthManager.getStatus());  });
}

export function resolveAutoStartDeps(env: NodeJS.ProcessEnv = process.env): AppDeps {
  const localStateDir = env.RUNTIME_MODE === "local"
    ? env.SHIPIT_STATE_DIR
    : undefined;
  return {
    serveStatic: true,
    ...(localStateDir ? { credentialsDir: path.join(localStateDir, "credentials") } : {}),
  };
}

export async function autoStart(buildApp: (deps: AppDeps) => Promise<FastifyInstance>): Promise<void> {
  const app = await buildApp(resolveAutoStartDeps());

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // One rejected worker request must not stop every session.
  process.on("unhandledRejection", (reason: unknown) => {
    console.error("[orchestrator] unhandled promise rejection (kept process alive):", reason);
  });

  const port = Number(process.env.PORT) || 3000;
  await app.listen({ port, host: "0.0.0.0" });
  // No URL: 0.0.0.0 is a bind address, and a browser opened on it has no secure context and no previews.
  console.log(`[server] listening on port ${port}`);
}
