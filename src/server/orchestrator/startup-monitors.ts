import path from "node:path";
import type { FastifyInstance } from "fastify";
import { isUnderEvictionPressure, resolveMemoryTargets } from "./memory-pressure.js";
import { resolveDeploymentMode } from "./deployment-mode.js";
import { readDockerMemoryStats } from "./docker-memory.js";
import {
  createMissingContainerReconciler,
  setupContainerHealthMonitoring,
  registerShutdownHook,
} from "./app-lifecycle.js";
import { resolveAgentDockerLimits } from "./session-container.js";
import { PreviewRelay, previewRelayImage, previewRelayPort } from "./preview-relay.js";
import { PreviewRelayCredentials } from "./preview-relay-credentials.js";
import { ServiceEventRouter } from "./service-event-router.js";
import { readTailnetPreviewHost } from "./services/misc.js";
import { sweepRetainedSessionData } from "./data-retention-sweep.js";
import { isRestoreInFlight } from "./services/session.js";
import { runDiskJanitor, runSteadyStateReclaim, pruneSessionVolumes, escalateDiskTiers, statfsFreeBytes, statfsTotalBytes, resolveDiskWatermarks, COLD_ARTIFACT_RETENTION_DAYS } from "./disk-janitor.js";
import { overlayLiveScopeSource, pluginLiveArtifactSource } from "./disk-liveness-sources.js";
import { DEFAULT_DISK_LADDER, assertDiskLadderOrdering, type DiskLadderThresholds } from "./sessions.js";
import type { OrchestratorRuntime } from "./bootstrap-managers.js";
import { createKeepPreviewRestartSupervisor, restoreReservedPreviews } from "./keep-preview-running.js";
import { downComposeStackByProject, reapSurvivingComposeStacks } from "./compose-stack-reaper.js";
import { reapParentlessEgressSidecars } from "./egress-orphan-reaper.js";
import { liveWorkAfterRestart, unprobedAfterRestart } from "./restart-turn-reattach.js";
import { serializeStackOp } from "./stack-op-queue.js";
import { startWarmTierSweep } from "./warm-tier-sweep.js";
import { sweepWorkspaceBlocksAtStartup } from "./services/workspace-block.js";
import { stopWarmPreview } from "./warm-preview.js";
import { HTTPS_NOTICE_TICK_MS, readHttpsNotice } from "./services/tailnet-https-notice.js";
import { runUpdateCheckIfDue, versionAnchor, UPDATE_CHECK_TICK_MS } from "./services/update-notice.js";
import type { UpdateNotice } from "../shared/types.js";
import { startEventLoopLagMonitor } from "./event-loop-lag.js";
import { startSchedulingHeartbeat } from "./scheduling-health.js";
import { createHostCpuSampler, HOST_CPU_SAMPLE_MS } from "./host-cpu.js";
import { MODEL_LIST_REFRESH_MS, refreshPublishedModelList } from "./services/published-model-list.js";
import { seedAndBuildAgentListPayload } from "./services/settings.js";

export interface StartupMonitors {
  kickDiskEscalation: (excludeSessionId?: string) => void;
  previewRelay?: PreviewRelay;
}

export async function startStartupMonitors(
  app: FastifyInstance,
  rt: OrchestratorRuntime,
): Promise<StartupMonitors> {
  const {
    dockerForStats, latestMemoryStats, latestHostCpu, sseBroadcast, enforceIdleContainerLimit,
    containerManager, runnerRegistry, broadcastLog, sessionManager,
    credentialStore,
    isTestMode, stateDir, repoStore, credentialsDir, githubAuthManager,
    createRepoGit, getBareCacheDir, serviceManagers, sessionImages, composeStopPromises, createGitManager,
    loopDetector, oomBreaker, chatHistoryManager,
    repoPrefetcher, claudeOAuthRefresherRef, codexOAuthRefresherRef,
    startupTimer, authManagers, dockerProxyServer, databaseManager,
    mergeWatchManager, sessionInbox, quotaContinuationManager, autoPushScheduler, agentMergeExecutor,
    cleanupContainer, version, agentRegistry, providerAccountManager, scheduleRunner, timerRunner, issueWatcher,
    idleCompaction,
  } = rt;

  let previewRelay: PreviewRelay | undefined;

  // docs/324-scheduled-sessions — a pass now, which also finishes what a restart cut off,
  // then every 30 seconds. Tests drive their passes themselves.
  scheduleRunner.start({ interval: !isTestMode });
  // docs/354-session-timers — the turns that survived a restart are adopted by now. A due timer makes
  // the agent call back at once, so none is told before the server listens or after it closes.
  app.addHook("onListen", async () => timerRunner.start({ interval: !isTestMode }));
  app.addHook("preClose", async () => timerRunner.stop());
  // docs/350-issue-event-triggers
  if (!isTestMode) issueWatcher.start();

  // Held for the process: the first dictation after a quiet period must not pay
  // a container start (docs/299-direct-provider-calls req 8). Creation is off the boot critical path.
  if (cleanupContainer) {
    void cleanupContainer.start().catch((err: unknown) => {
      console.error("[cleanup-container] startup failed:", err);
    });
    app.addHook("onClose", async () => { cleanupContainer.stop(); });
  }

  const deployment = resolveDeploymentMode();
  // Docker reads can outlast the interval; overlapping reads publish stale snapshots.
  let memoryReadInFlight = false;
  const pollMemory = async (): Promise<void> => {
    if (memoryReadInFlight) return;
    memoryReadInFlight = true;
    try {
      const raw = await readDockerMemoryStats(dockerForStats!);
      if (!raw) return;
      // The client and enforcer consume the same resolved budget.
      const stats = {
        ...raw,
        ...resolveMemoryTargets(raw.totalBytes, credentialStore.getMemoryBudgetMb(), deployment),
      };
      const wasUnderPressure = isUnderEvictionPressure(latestMemoryStats.value);
      latestMemoryStats.value = stats;
      sseBroadcast("docker_memory", stats);
      const nowUnderPressure = isUnderEvictionPressure(stats);
      if (nowUnderPressure && !wasUnderPressure) {
        try { enforceIdleContainerLimit(); }
        catch (err) { console.error("[memory-pressure] immediate eviction failed:", err); }
      }
    } finally {
      memoryReadInFlight = false;
    }
  };
  // Seed pressure data before the first timer tick without blocking boot on Docker.
  if (dockerForStats) void pollMemory().catch(() => {});
  const memoryStatsInterval = dockerForStats
    ? setInterval(() => { void pollMemory().catch(() => {}); }, 10_000)
    : null;

  // Enforcement is independent of WebSocket activity.
  const reconcileMissingContainers = containerManager
    ? createMissingContainerReconciler({
        containerManager,
        runnerRegistry,
        broadcastLog,
        chatHistoryManager,
        sessionInfoResolver: (sessionId) => {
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
        },
      })
    : null;
  // Concurrent reconciliation could race disposal against adoption of the same runner.
  let reconcileInFlight = false;
  const idleEnforcementInterval = containerManager ? setInterval(() => {
    try {
      enforceIdleContainerLimit();
    } catch (err) {
      console.error("[idle-cleanup] periodic enforcement failed:", err);
    }
    if (reconcileMissingContainers && !reconcileInFlight) {
      reconcileInFlight = true;
      void reconcileMissingContainers()
        .catch((err: unknown) => {
          console.error("[orphan-runner] periodic reconciliation failed:", err);
        })
        .finally(() => { reconcileInFlight = false; });
    }
  }, 30_000) : null;
  if (idleEnforcementInterval && typeof idleEnforcementInterval.unref === "function") {
    idleEnforcementInterval.unref();
  }

  // Standbys have no runner, so missing-container reconciliation cannot repair them.
  const warmSweepInterval = containerManager && !isTestMode
    ? startWarmTierSweep({
        repoStore, sessionManager, containerManager,
        warmSessionForRepo: rt.warmSessionForRepo,
        ensureStandbyForWarmSession: rt.ensureStandbyForWarmSession,
        waitForWarmSession: rt.waitForWarmSession,
        stopPreview: (sessionId: string) => stopWarmPreview(serviceManagers, sessionId, composeStopPromises),
        // Through the warm pool, so a repair passes the same trust and install gates (docs/288 req 2).
        repairPreview: rt.repairWarmPreview,
        refreshWarm: rt.refreshWarmSession,
        getMemoryStats: () => latestMemoryStats.value,
      })
    : null;

  const coldArtifactRetentionRaw = parseFloat(process.env.DISK_JANITOR_COLD_ARTIFACT_RETENTION_DAYS ?? "");
  const coldArtifactRetentionDays = Number.isFinite(coldArtifactRetentionRaw)
    ? coldArtifactRetentionRaw
    : COLD_ARTIFACT_RETENTION_DAYS;
  const sessionIsLive = (sid: string): boolean =>
    runnerRegistry.get(sid) !== undefined
    || serviceManagers.has(sid)
    || containerManager?.get(sid) !== undefined
    || isRestoreInFlight(sid);
  if (!isTestMode) {
    const janitorPaceMs = parseFloat(process.env.DISK_JANITOR_PACE_MS ?? "");
    // Recover failed teardown at boot; ongoing cache growth is handled below.
    void runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir,
      sessionsRoot: rt.sessionsRoot,
      credentialsDir,
      coldArtifactRetentionDays,
      paceMs: Number.isFinite(janitorPaceMs) ? janitorPaceMs : 500,
      githubAuthManager,
      createRepoGit,
      createGitManager,
      getBareCacheDir,
      sweepOrphanBranches: process.env.DISK_JANITOR_ORPHAN_BRANCHES !== "false",
      stackName: process.env.DOCKER_STACK,
      isSessionLive: sessionIsLive,
      ...(containerManager ? { docker: containerManager.dockerClient } : {}),
    });
  }

  const ladder: DiskLadderThresholds = {
    lightAfterMs: parseFloat(process.env.DISK_IDLE_LIGHT_MS ?? "") || DEFAULT_DISK_LADDER.lightAfterMs,
    evictMergedAfterMs: parseFloat(process.env.DISK_IDLE_EVICT_MERGED_MS ?? "") || DEFAULT_DISK_LADDER.evictMergedAfterMs,
    evictUnmergedAfterMs: parseFloat(process.env.DISK_IDLE_EVICT_MS ?? "") || DEFAULT_DISK_LADDER.evictUnmergedAfterMs,
  };
  assertDiskLadderOrdering(ladder);
  const escalationPaceMsRaw = parseFloat(process.env.DISK_ESCALATION_PACE_MS ?? "");
  const escalationPaceMs = Number.isFinite(escalationPaceMsRaw) ? escalationPaceMsRaw : 500;
  const diskTotalBytes = isTestMode ? null : await statfsTotalBytes(stateDir);
  const { diskFreeLow, diskFreeHigh } = resolveDiskWatermarks({
    lowBytes: parseFloat(process.env.DISK_FREE_LOW_BYTES ?? "") || undefined,
    highBytes: parseFloat(process.env.DISK_FREE_HIGH_BYTES ?? "") || undefined,
    lowPct: parseFloat(process.env.DISK_FREE_LOW_PCT ?? "") || undefined,
    highPct: parseFloat(process.env.DISK_FREE_HIGH_PCT ?? "") || undefined,
    totalBytes: diskTotalBytes,
  });
  if (!isTestMode && (diskFreeLow === undefined || diskFreeHigh === undefined)) {
    console.warn(
      "[disk-janitor] disk-pressure eviction is DISABLED — set DISK_FREE_LOW_PCT/DISK_FREE_HIGH_PCT "
      + "(or DISK_FREE_LOW_BYTES/DISK_FREE_HIGH_BYTES) to enable the under-pressure LRU descent. "
      + "Age-based tier escalation still runs.",
    );
  }
  // Startup, activation, and hourly triggers share this guard.
  let escalationInFlight = false;
  const notifiedEvictBlocked = new Set<string>();
  const evictStuckLog = new Map<string, string>();
  const pruneImages = async (): Promise<void> => {
    const removed = await sessionImages?.sweep(() => sessionManager.allIds(), (id) => {
      const session = sessionManager.get(id);
      return session !== undefined && !session.userArchived && session.diskTier !== "evicted";
    });
    if (removed) console.log(`[disk-janitor] removed ${removed} image(s) of archived or evicted sessions`);
  };
  const kickDiskEscalation = (excludeSessionId?: string): void => {
    if (isTestMode || !containerManager) return;
    if (escalationInFlight) return;
    escalationInFlight = true;
    void (async () => {
      try {
        // Backstop for sidecars whose parent was removed while no destroy event reached us.
        await reapParentlessEgressSidecars(containerManager.dockerClient, { paceMs: escalationPaceMs });
        await escalateDiskTiers(
          {
            sessionManager,
            runnerRegistry,
            serviceManagers,
            containerManager,
            pruneVolumes: (sid) => pruneSessionVolumes(sid),
            // Find stacks from earlier processes and serialize teardown with concurrent starts.
            stopComposeStack: (sid) => serializeStackOp(
              sid, () => downComposeStackByProject(containerManager.dockerClient, sid),
            ),
            createGitManager,
            ladder,
            chatHistory: chatHistoryManager,
            notifiedEvictBlocked,
            evictStuckLog,
            onSessionsChanged: () =>
              sseBroadcast("session_list", { sessions: sessionManager.list() }),
            paceMs: escalationPaceMs,
            diskFreeLow,
            diskFreeHigh,
            getFreeDiskBytes: () => statfsFreeBytes(stateDir),
            pruneImages,
          },
          excludeSessionId,
        );
        await runSteadyStateReclaim({
          stateDir,
          repoStore,
          credentialsDir,
          cacheDays: coldArtifactRetentionDays,
          paceMs: escalationPaceMs,
          // Resolve live mounts at sweep time, not from a boot snapshot.
          liveOverlayScopeHashes: overlayLiveScopeSource(sessionManager),
          livePluginStoreArtifacts: pluginLiveArtifactSource(sessionManager),
          sessionsRoot: rt.sessionsRoot,
          sessionIds: () => new Set(sessionManager.allIds()),
          isSessionEvicted: (id) => sessionManager.get(id)?.diskTier === "evicted",
          sessionRepoUse: () => sessionManager.listAllIncludingWarm(),
        });
      } catch (err) {
        console.error("[disk-janitor] steady-state reclaim pass failed:", err);
      }
      try {
        await sweepRetainedSessionData({
          sessionManager,
          chatHistory: chatHistoryManager,
          sessionsRoot: rt.sessionsRoot,
          isSessionLive: sessionIsLive,
          stopComposeStack: (sid) => serializeStackOp(
            sid, () => downComposeStackByProject(containerManager.dockerClient, sid),
          ),
          onSessionsChanged: () =>
            sseBroadcast("session_list", { sessions: sessionManager.list() }),
          paceMs: escalationPaceMs,
        });
      } catch (err) {
        console.error("[data-retention] sweep failed:", err);
      } finally {
        escalationInFlight = false;
      }
    })();
  };
  kickDiskEscalation();

  // docs/298 — the janitor above never inspects a checkout it is not about to evict,
  // so a broken session that stays hot is invisible until someone opens it. Off the
  // critical path, and read-only: a redeploy must not commit anybody's work.
  if (!isTestMode) {
    void sweepWorkspaceBlocksAtStartup({
      sessionManager,
      createGitManager,
      onSessionsChanged: () =>
        sseBroadcast("session_list", { sessions: sessionManager.list() }),
      paceMs: escalationPaceMs,
    }).catch((err: unknown) => {
      console.error("[startup] workspace sweep failed:", err);
    });
  }

  // Reclaim must still run when a full disk prevents new session activations.
  const diskEscalationIntervalMs = parseFloat(process.env.DISK_ESCALATION_INTERVAL_MS ?? "")
    || 3_600_000;
  const diskEscalationInterval = (!isTestMode && containerManager)
    ? setInterval(() => { kickDiskEscalation(); }, diskEscalationIntervalMs)
    : null;
  if (diskEscalationInterval && typeof diskEscalationInterval.unref === "function") {
    diskEscalationInterval.unref();
  }

  // docs/304. The tick only asks whether a check is due; `lastCheckedAt` is
  // persisted, so restarting does not earn an extra check.
  const updateNoticeDeps = {
    store: credentialStore,
    anchor: versionAnchor(version),
    broadcast: (notice: UpdateNotice | null) => sseBroadcast("update_notice", notice),
  };
  const updateCheckInterval = isTestMode
    ? null
    : setInterval(() => { void runUpdateCheckIfDue(updateNoticeDeps); }, UPDATE_CHECK_TICK_MS);
  if (updateCheckInterval?.unref) updateCheckInterval.unref();
  if (!isTestMode) void runUpdateCheckIfDue(updateNoticeDeps);

  const httpsNoticeInterval = isTestMode
    ? null
    : setInterval(() => {
        void (async () => sseBroadcast("https_notice", await readHttpsNotice()))();
      }, HTTPS_NOTICE_TICK_MS);
  if (httpsNoticeInterval?.unref) httpsNoticeInterval.unref();

  // docs/318 — the published model list: at startup and hourly.
  const modelListDeps = {
    stateDir,
    onChange: () => {
      for (const agent of agentRegistry.list()) agentRegistry.refreshAuth(agent.id);
      sseBroadcast("agent_list", seedAndBuildAgentListPayload(agentRegistry, credentialStore, providerAccountManager));
    },
  };
  const modelListInterval = isTestMode
    ? null
    : setInterval(() => { void refreshPublishedModelList(modelListDeps); }, MODEL_LIST_REFRESH_MS);
  if (modelListInterval?.unref) modelListInterval.unref();
  if (!isTestMode) void refreshPublishedModelList(modelListDeps);

  const stopEventLoopLagMonitor = isTestMode ? null : startEventLoopLagMonitor({
    profileDir: path.join(stateDir, "cpu-profiles"),
  });
  const stopSchedulingHeartbeat = isTestMode ? null : startSchedulingHeartbeat();

  // Not gated on Docker: the machine has a CPU load in local mode too.
  const sampleHostCpu = isTestMode ? null : createHostCpuSampler();
  const hostCpuInterval = sampleHostCpu
    ? setInterval(() => {
        const stats = sampleHostCpu();
        if (!stats) return;
        latestHostCpu.value = stats;
        sseBroadcast("host_cpu", stats);
      }, HOST_CPU_SAMPLE_MS)
    : null;
  if (hostCpuInterval?.unref) hostCpuInterval.unref();

  if (containerManager) {
    const keepPreviewSupervisor = createKeepPreviewRestartSupervisor({
      sessionManager,
      runnerRegistry,
      containerManager,
      defaultAgentId: rt.defaultAgentId,
      broadcastLog,
    });
    const restored = restoreReservedPreviews({
      sessionManager,
      runnerRegistry,
      containerManager,
      defaultAgentId: rt.defaultAgentId,
      broadcastLog,
    });
    if (restored.length > 0) {
      console.log(`[keep-preview] Restoring ${restored.length} reserved preview runtime(s)`);
    }
    // Reap only after turn reattachment and preview restoration have registered their runners.
    if (!isTestMode) {
      void (async () => {
        const reaped = await reapSurvivingComposeStacks({
          docker: containerManager.dockerClient,
          sessionManager,
          runnerRegistry,
          serviceManagers,
          unprobed: unprobedAfterRestart,
          liveWork: liveWorkAfterRestart,
          paceMs: 500,
          stackName: process.env.DOCKER_STACK,
        });
        if (reaped > 0) {
          console.log(`[compose-reap] Took down ${reaped} compose stack(s) left by a previous orchestrator`);
        }
        // The boot janitor's sidecar sweep runs before this reap has removed their parents.
        await reapParentlessEgressSidecars(containerManager.dockerClient, { paceMs: 500 });
      })();
    }
    setupContainerHealthMonitoring(
      containerManager,
      runnerRegistry,
      broadcastLog,
      loopDetector,
      oomBreaker,
      chatHistoryManager,
      keepPreviewSupervisor.handleUnexpectedExit,
      sseBroadcast,
    );
    app.addHook("onClose", async () => keepPreviewSupervisor.dispose());

    // Compose service status is event-driven; this is what replaced the per-session poll (docs/332).
    const serviceEventRouter = new ServiceEventRouter({
      docker: containerManager.dockerClient,
      serviceManagers,
      containerManager,
      ...(process.env.DOCKER_STACK ? { stackName: process.env.DOCKER_STACK } : {}),
    });
    serviceEventRouter.start();
    app.addHook("onClose", async () => serviceEventRouter.stop());

    if (!isTestMode) {
      const credentials = new PreviewRelayCredentials(credentialsDir);
      const relay = new PreviewRelay({
        docker: containerManager.dockerClient,
        serviceManagers,
        password: (sessionId) => credentials.password(sessionId),
        tailnetHost: readTailnetPreviewHost,
        image: previewRelayImage(),
        port: previewRelayPort(),
        ownPort: Number(process.env.PORT) || 3000,
        ...(process.env.DOCKER_STACK ? { stackName: process.env.DOCKER_STACK } : {}),
      });
      previewRelay = relay;
      const changed = (): void => relay.request();
      containerManager.on("service_exited", changed);
      containerManager.on("compose_project_changed", changed);
      containerManager.on("session_network_changed", changed);
      containerManager.on("health_monitor_resumed", changed);
      app.addHook("onClose", async () => relay.stop());
      await relay.start();
    }
  }

  app.addHook("onClose", async () => {
    // Stop timers before shutdown closes the database they query.
    agentMergeExecutor.stop();
    scheduleRunner.stop();
    issueWatcher.stop();
    if (memoryStatsInterval) clearInterval(memoryStatsInterval);
    if (idleEnforcementInterval) clearInterval(idleEnforcementInterval);
    if (diskEscalationInterval) clearInterval(diskEscalationInterval);
    if (warmSweepInterval) clearInterval(warmSweepInterval);
    if (updateCheckInterval) clearInterval(updateCheckInterval);
    if (httpsNoticeInterval) clearInterval(httpsNoticeInterval);
    if (modelListInterval) clearInterval(modelListInterval);
    if (hostCpuInterval) clearInterval(hostCpuInterval);
    stopEventLoopLagMonitor?.();
    stopSchedulingHeartbeat?.();
    if (repoPrefetcher) repoPrefetcher.stop();
    claudeOAuthRefresherRef.ref?.stop();
    codexOAuthRefresherRef.ref?.stop();
    mergeWatchManager?.stopRetryLoop();
    sessionInbox?.stop();
    quotaContinuationManager?.stop();
    idleCompaction.stop();
  });
  registerShutdownHook(app, {
    startupTimer, authManagers, runnerRegistry, autoPushScheduler,
    dockerProxyServer, containerManager, databaseManager, serviceManagers,
  });

  return { kickDiskEscalation, ...(previewRelay ? { previewRelay } : {}) };
}
