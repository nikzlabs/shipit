import { reconcileAgentMergeClaims } from "./services/agent-merge-settlement.js";
import { goalAgentFor, reconcileAgentGoal } from "./services/agent-goal.js";
import type { FastifyInstance } from "fastify";
import { nativeServiceForHarness, selectionExists, selectionHonoursEffort } from "../shared/catalogue/index.js";
import { applyModelRetirement } from "./model-retirement.js";
import { buildAgentRerouteNotice } from "./agent-reroute-notice.js";
import {
  conformSelectionToAgent,
  describeSelectionMove,
  isEligibleOnAgent,
  modelSelectionFrom,
  selectionFrom,
  verifyExplicitSelection,
} from "./model-switch.js";
import type { BillingMode, ModelSelection } from "../shared/catalogue/index.js";
import type { AgentId } from "../shared/types.js";
import type { WsClientMessage, WsServerMessage, WsLogRecord, LogSource } from "../shared/types.js";
import { agentLogAppend } from "./log-emit.js";
import { getErrorMessage } from "./validation.js";
import { getGitIdentity } from "./git-config.js";
import { globalSystemPromptForTurn, type SystemPromptScope } from "./global-system-prompt.js";
import { notableFilesForBranch } from "./services/notable-files.js";
import { autoMergeForCard } from "./services/pr-lifecycle.js";
import { emitResetEligible } from "./services/pre-turn-reset.js";
import { refreshWorkspaceBlockOnActivation } from "./services/workspace-block.js";
import { AgentTurnAdmissionError, type SessionRunnerInterface } from "./session-runner.js";
import { registerPreviewProxy } from "./preview-proxy.js";
import {
  corsHeadersFor,
  isWebSocketOriginAllowed,
  markPreviewProxyRegistered,
  readOriginPolicyFromEnv,
} from "./api-origin-guard.js";
import { frameGuardHeaders, framePolicyFromEnv } from "../shared/frame-policy.js";
import { projectTurnSnapshotForWire } from "./transcript-projection.js";
import { normalizeTimeZone } from "../shared/schedule-timing.js";
import type { ActivateSessionOptions, ConnectionCtx, RunnerCtx, AppCtx } from "./ws-handlers/types.js";
import * as terminalHandlers from "./ws-handlers/terminal-handlers.js";
import * as miscHandlers from "./ws-handlers/misc-handlers.js";
import * as rollbackHandlers from "./ws-handlers/rollback-handlers.js";
import * as sendMessageHandlers from "./ws-handlers/send-message.js";
import * as bugReportHandlers from "./ws-handlers/bug-report-handlers.js";
import * as egressHandlers from "./ws-handlers/egress-handlers.js";
import * as settingsProposalHandlers from "./ws-handlers/settings-proposal-handlers.js";
import { SettingsProposalStore } from "./settings-proposal-store.js";
import { recoverInterruptedProposals } from "./services/settings-decision.js";
import { egressEnforcementActive, egressEnforcementStatus } from "./egress-firewall-install.js";
import { reconcileSessionEgress } from "./services/reconcile-session-egress.js";
import { egressDnsEnabled } from "./egress-dns-install.js";
import * as permissionHandlers from "./ws-handlers/permission-handlers.js";
import * as issueWriteHandlers from "./ws-handlers/issue-write-handlers.js";
import * as serviceHandlers from "./ws-handlers/service-handlers.js";
import { registerApiRoutes } from "./api-routes.js";
import { createPreviewCallerCheck } from "./api-container-guard.js";
import { buildTurnMessages, turnRowsFinalized } from "./chat-card-persistence.js";
import type { GitManager } from "../shared/git.js";
import { readDockerMemoryStats } from "./docker-memory.js";
import { pruneSessionVolumes } from "./disk-janitor.js";
import { ensureCatalogCloned, getCatalogCacheRoot } from "./services/marketplace.js";
import { finishRestore, materializeRunnerSync } from "./services/materialize-runner.js";
import { buildAgentListPayload } from "./services/settings.js";
import { serveStaticClient } from "./app-assembly.js";
import type { OrchestratorRuntime } from "./bootstrap-managers.js";
import type { StartupMonitors } from "./startup-monitors.js";
import { getContainerFreshness } from "./container-freshness.js";
import { userRestartPending } from "./services/agent-restart-request.js";
import { hostedPreviewsMessage } from "./hosted-previews.js";
import { buildComposeAttachReplay } from "./compose-attach-replay.js";
import { startSseKeepalive, startWebSocketKeepalive } from "./keepalive.js";
import { currentUpdateNotice, versionAnchor } from "./services/update-notice.js";
import { readHttpsNotice } from "./services/tailnet-https-notice.js";
import { applyRoleToSession, resolveUserRole } from "./services/session-role.js";
import { ServiceError } from "./services/types.js";
import { returnedMessages } from "./queue-return.js";

export function registerSseEndpoint(app: FastifyInstance, rt: OrchestratorRuntime): void {
  const {
    sseClients, sessionManager, runnerRegistry, prStatusPoller,
    githubAuthManager, repoStore, agentRegistry, providerAccountManager, authManagers,
    credentialStore,
    dockerForStats, latestHostCpu, limitsRegistry,
    processStartedAt, buildId, version, updateMode,
  } = rt;
  const originPolicy = readOriginPolicyFromEnv();

  app.get<{ Querystring: { timeZone?: string } }>("/api/events", (request, reply) => {
    rememberTimeZone(rt, request.query.timeZone);
    const headers: Record<string, string> = {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      // Raw responses bypass the headers set on reply by hooks.
      ...corsHeadersFor(request.headers.origin, request.headers, originPolicy),
      ...frameGuardHeaders(framePolicyFromEnv()),
    };
    reply.raw.writeHead(200, headers);

    const client = {
      write: (data: string) => reply.raw.write(data),
      closed: false,
    };
    sseClients.add(client);

    // Send runner and PR state before session_list to avoid false attention flags.
    const sessions = sessionManager.list();

    // Empty snapshots must clear state left over from a disconnected client.
    const activeRunnerSessions: string[] = [];
    const awaitingPermissionSessions: string[] = [];
    const backgroundTaskSessions: string[] = [];
    // Include warm sessions so viewers detect their replaced runners too.
    const runnerIncarnations: Record<string, number> = {};
    for (const session of sessionManager.listAll()) {
      const incarnation = runnerRegistry.incarnation(session.id);
      if (incarnation > 0) runnerIncarnations[session.id] = incarnation;
    }
    for (const session of sessions) {
      const runner = runnerRegistry.get(session.id);
      if (runner?.running) activeRunnerSessions.push(session.id);
      if (runner && runner.awaitingPermissionIds.size > 0) awaitingPermissionSessions.push(session.id);
      // Include brokered reviews as well as CLI-reported tasks.
      if (runner && runner.backgroundWorkDescriptions.length > 0) backgroundTaskSessions.push(session.id);
    }
    client.write(`event: active_runners\ndata: ${JSON.stringify({ sessionIds: activeRunnerSessions, runnerIncarnations })}\n\n`);
    client.write(`event: session_attention\ndata: ${JSON.stringify({ awaitingPermissionSessionIds: awaitingPermissionSessions, backgroundTaskSessionIds: backgroundTaskSessions })}\n\n`);

    // Only the sidebar's sessions: every PR a session ever had, body and comments
    // included, made this snapshot ~10 MB. An open session outside the sidebar
    // gets its own status on its socket (`session_pr_status`).
    const scope = sessions.map((s) => s.id);
    const prStatuses = prStatusPoller.getStatusesFor(scope);
    client.write(`event: pr_status\ndata: ${JSON.stringify({ updates: prStatuses, isSnapshot: true, scope })}\n\n`);

    // A viewer that was disconnected missed any change of connection state.
    client.write(`event: github_status\ndata: ${JSON.stringify(githubAuthManager.getStatus())}\n\n`);

    const rateLimit = githubAuthManager.getRateLimitState();
    if (rateLimit.limited && (rateLimit.resetAt === null || rateLimit.resetAt > Date.now())) {
      client.write(`event: gh_rate_limited\ndata: ${JSON.stringify({ resetAt: rateLimit.resetAt })}\n\n`);
    }

    client.write(`event: session_list\ndata: ${JSON.stringify({ sessions })}\n\n`);
    const repos = repoStore.list();
    client.write(`event: repo_list\ndata: ${JSON.stringify({ repos })}\n\n`);

    // The read-only builder: a viewer connecting changes no eligibility, and
    // seeding here would make the stored pin depend on someone opening a tab
    // (planning#578). A mutation uses `seedAndBuildAgentListPayload`.
    client.write(`event: agent_list\ndata: ${JSON.stringify(buildAgentListPayload(agentRegistry, credentialStore, providerAccountManager))}\n\n`);
    client.write(`event: provider_accounts\ndata: ${JSON.stringify({ accounts: providerAccountManager.list() })}\n\n`);

    // Login flows outlive connections; restore each challenge under its account.
    for (const [loginId, mgr] of authManagers) {
      const details = mgr.getPendingPayload();
      if (details) {
        const accountId = mgr.getActiveAccountId() ?? undefined;
        client.write(`event: agent_auth_pending\ndata: ${JSON.stringify({ loginId, ...(accountId ? { accountId } : {}), details })}\n\n`);
      }
    }

    client.write(`event: system_info\ndata: ${JSON.stringify({ processStartedAt, buildId, version, updateMode })}\n\n`);

    // Always sent, `null` included (docs/304): a reconnecting viewer keeps its
    // store, so silence would leave a banner up for an already-installed update.
    client.write(`event: update_notice\ndata: ${
      JSON.stringify(currentUpdateNotice(credentialStore, versionAnchor(version)))
    }\n\n`);

    void (async () => {
      const notice = await readHttpsNotice();
      if (!client.closed) client.write(`event: https_notice\ndata: ${JSON.stringify(notice)}\n\n`);
    })();

    if (dockerForStats) {
      void (async () => {
        const stats = await readDockerMemoryStats(dockerForStats);
        if (stats && !client.closed) {
          client.write(`event: docker_memory\ndata: ${JSON.stringify(stats)}\n\n`);
        }
      })();
    }

    if (latestHostCpu.value) {
      client.write(`event: host_cpu\ndata: ${JSON.stringify(latestHostCpu.value)}\n\n`);
    }

    if (limitsRegistry) {
      const snapshot = limitsRegistry.getSnapshot();
      if (Object.keys(snapshot).length > 0) {
        client.write(`event: subscription_limits\ndata: ${JSON.stringify({ limits: snapshot })}\n\n`);
      }
    }

    for (const held of prStatusPoller.takeUndeliveredHolds()) {
      client.write(`event: merge_held\ndata: ${JSON.stringify(held)}\n\n`);
    }

    const stopKeepalive = startSseKeepalive(client);

    request.raw.on("close", () => {
      client.closed = true;
      stopKeepalive();
      sseClients.delete(client);
    });
  });
}

/** docs/354-session-timers — "wake me at 9" is in the user's zone, which only their browser knows. */
function rememberTimeZone(rt: OrchestratorRuntime, named: string | undefined): void {
  const timeZone = typeof named === "string" ? normalizeTimeZone(named) : null;
  if (!timeZone) return;
  try {
    rt.sessionTimers.timers.setUserTimeZone(timeZone);
  } catch (err) {
    console.error("[timers] could not store the user's time zone:", err);
  }
}

/** The composer's saved choices, seeded on the session WebSocket's URL. */
export interface SessionSeedQuery {
  agent?: string;
  model?: string;
  reasoning?: string;
  service?: string;
  billingMode?: string;
  role?: string;
}

const REBASE_BANNER_OPENERS: ReadonlySet<WsServerMessage["type"]> = new Set([
  "auto_resolve_started",
  "rebase_started",
  "rebase_conflicts",
]);

export async function registerRoutes(
  app: FastifyInstance,
  rt: OrchestratorRuntime,
  monitors: StartupMonitors,
): Promise<void> {
  const {
    deps,
    defaultAgentId, workspaceDir, stateDir, credentialsDir, shouldServeStatic,
    autoPushScheduler, sessionsRoot, agentFactory,
    createGitManager, createRepoGit, databaseManager, sessionManager,
    repoStore, chatHistoryManager, usageManager, authManager, codexAuthManager,
    credentialStore, providerAccountManager, agentRegistry, githubAuthManager,
    secretStore, reviewStore, egressAllowlistStore, presentStore, generateText,
    isTestMode, runtimeMode,
    containerManager, getBareCacheDir, marketplaceStore, sseBroadcast,
    getLogBuffer, clearLogBuffer, broadcastLog, removeSessionLogs,
    oomBreaker, loopDetector, backgroundHarnessRunner,
    serviceManagers, composeStopPromises, stopRetainedStack, composeWarnings, composeNotConfigured,
    onAgentAuthRequired, ensureAgentTokenFresh,
    authManagers, runParamsPreps,
    runnerRegistry, repoPrefetcher, mergeWatchManager,
    refreshPluginReposForSession, runPluginCommandForSession, projectComposeAccess,
    prStatusPoller, releaseStatusPoller, limitsRegistry, recordAgentRateLimits, markSessionAccountExhausted,
    markCredentialRouteAuthFailed, clearCredentialRouteAuthFailed,
    runRequestedRestartForTurn,
    runRequestedCompactionForTurn,
    quotaContinuationManager,
    reportStoppedBackgroundJobsForTurn,
    createSessionDir, warmSessionForRepo, waitForWarmSession,
    clientDir, logStore, buildId, version,
  } = rt;
  const { kickDiskEscalation, previewRelay } = monitors;
  const {
    agentMergeClaims, agentMergeExecutor, mergeCheck, claimSessionService, scheduleStore, scheduleRunner, scheduleProposals,
    scheduleNotes, scheduleNotesRequests, sessionInbox, sessionInboxStore, issueTriggers,
    sessionTimers, armedItems, doneMarks,
  } = rt;
  const wsOriginPolicy = readOriginPolicyFromEnv();

  const settingsProposals = new SettingsProposalStore(databaseManager);
  // Before any route exists, so no decision can reach a card that is actionable
  // and mid-apply at once. An interrupted apply is never retried — ShipIt cannot
  // know which side of the write it stopped on (docs/299 → Applying).
  recoverInterruptedProposals({
    proposals: settingsProposals,
    chatHistoryManager,
    getRunnerRegistry: () => runnerRegistry,
  });

  // planning#668: the own-container API denial is skipped only where ShipIt's own
  // UI calls the API over the orchestrator's loopback — the single-container dev
  // stack (SHIPIT_TRUST_OWN_LOOPBACK), local mode, and test mode.
  const trustOwnContainerLoopback = deps.trustOwnContainerLoopback
    ?? (isTestMode || runtimeMode === "local" || process.env.SHIPIT_TRUST_OWN_LOOPBACK === "1");

  await registerApiRoutes(app, {
    sessionManager,
    quotaContinuation: quotaContinuationManager,
    kickDiskEscalation,
    cancelAutoPush: (sessionId: string) => autoPushScheduler.cancel(sessionId),
    onBranchPublished: autoPushScheduler.branchPublished,
    scheduleAutoPush: (git: GitManager, sessionId?: string) => autoPushScheduler.schedule(git, sessionId),
    repoStore,
    createGitManager,
    createRepoGit,
    agentRegistry,
    githubAuthManager,
    credentialStore,
    providerAccountManager,
    ensureAgentTokenFresh,
    defaultAgentId,
    workspaceDir,
    stateDir,
    runtimeMode,
    credentialsDir,
    marketplaceStore,
    usageManager,
    agentMergeClaims,
    agentMergeExecutor,
    mergeCheck,
    runnerRegistry,
    chatHistoryManager,
    authManager,
    codexAuthManager,
    authManagers,
    runParamsPreps,
    broadcastLog,
    sseBroadcast,
    ...(limitsRegistry
      ? {
          refreshSubscriptionLimits: (modeKey: string, reason: "manual" | "seed", routeId?: string) =>
            limitsRegistry.refreshNow(modeKey, reason, routeId),
          forgetSubscriptionLimits: (modeKey: string, routeId: string) =>
            limitsRegistry.markSignedOut(modeKey, routeId),
          recordAgentRateLimits,
        }
      : {}),
    getSharedRepoDir: getBareCacheDir,
    createSessionDir,
    generateText,
    sessionsRoot,
    warmSessionForRepo,
    waitForWarmSession: (repoUrl: string) => waitForWarmSession(repoUrl),
    ...(repoPrefetcher ? { shouldSkipClaimFetch: (url: string) => repoPrefetcher.coveredRecently(url) } : {}),
    claimSessionService,
    scheduleStore,
    scheduleRunner,
    scheduleProposals,
    scheduleNotes,
    scheduleNotesRequests,
    issueTriggers,
    containerManager: containerManager ?? undefined,
    trustOwnContainerLoopback,
    prStatusPoller,
    releaseStatusPoller,
    mergeWatchManager,
    sessionInbox,
    sessionTimers,
    armedItems,
    doneMarks,
    databaseManager,
    settingsProposals,
    secretStore,
    reviewStore,
    egressAllowlistStore,
    egressEnforcementActive: egressEnforcementActive(),
    egressEnforcementStatus: egressEnforcementStatus(),
    reconcileSessionEgress: (sid: string) => reconcileSessionEgress(
      {
        containerManager: containerManager ?? null,
        egressAllowlistStore,
        ...(oomBreaker ? { oomBreaker } : {}),
        recovery: {
          sessionManager,
          containerManager: containerManager ?? null,
          runnerRegistry,
          defaultAgentId,
          ...(oomBreaker ? { oomBreaker } : {}),
          ...(loopDetector ? { loopDetector } : {}),
          sseBroadcast,
        },
      },
      sid,
    ),
    egressDnsControlDeployed: egressDnsEnabled(),
    presentStore,
    serviceManagers,
    composeStopPromises,
    stopRetainedStack,
    refreshPluginReposForSession,
    runPluginCommandForSession,
    projectComposeAccess,
    // Tests must not invoke Docker or an agent CLI.
    pruneSessionVolumes: isTestMode ? undefined : pruneSessionVolumes,
    ...(isTestMode ? { bugReportModelRunner: async () => null } : {}),
    getLogBuffer,
    removeSessionLogs,
    logStore,
    oomBreaker,
    loopDetector,
    backgroundHarnessRunner,
    version,
    ...(deps.mcpOAuthFetchImpl !== undefined
      ? { mcpOAuthFetchImpl: deps.mcpOAuthFetchImpl }
      : {}),
    ...(deps.trackerFetchImpl !== undefined
      ? { trackerFetchImpl: deps.trackerFetchImpl }
      : {}),
  });

  if (!isTestMode) {
    const cacheRoot = getCatalogCacheRoot(stateDir);
    for (const mkt of marketplaceStore.list()) {
      void ensureCatalogCloned(marketplaceStore, mkt.id, cacheRoot).catch((err: unknown) => {
        console.warn(
          `[marketplace] pre-clone failed for ${mkt.id}:`,
          (err as Error).message,
        );
      });
    }
  }

  if (containerManager) {
    registerPreviewProxy(app, {
      containerManager, serviceManagers, runnerRegistry, broadcastLog,
      upgradeRefusal: createPreviewCallerCheck({ containerManager, trustOwnContainerLoopback }),
      ...(previewRelay ? { webrtcRelay: previewRelay } : {}),
    });
    // Exempt preview hosts from the API origin guard only when this proxy exists.
    markPreviewProxyRegistered(app);
  }

  if (isTestMode) {
    app.post<{ Body: { title?: string } }>(
      "/api/_test/sessions",
      async (_request) => {
        const title = _request.body?.title?.trim() || "Test session";
        const { appSessionId, sessionDir, workspaceDir } = await createSessionDir(title);
        const git = createGitManager(workspaceDir);
        await git.init();
        return { sessionId: appSessionId, sessionDir, workspaceDir };
      },
    );

    app.post<{ Params: { sessionId: string } }>(
      "/api/_test/dispose-runner/:sessionId",
      async (request, reply) => {
        const { sessionId } = request.params;
        const runner = runnerRegistry.get(sessionId);
        if (!runner) {
          reply.code(404);
          return { error: "Runner not found" };
        }
        runnerRegistry.dispose(sessionId, { force: true });
        return { ok: true };
      },
    );

    app.get<{ Params: { sessionId: string } }>(
      "/api/_test/runner/:sessionId",
      async (request, reply) => {
        const { sessionId } = request.params;
        const runner = runnerRegistry.get(sessionId);
        if (!runner) {
          reply.code(404);
          return { error: "Runner not found" };
        }
        return {
          viewerCount: runner.viewerCount,
          running: runner.running,
          lastViewerDetachAt: runner.lastViewerDetachAt,
          disposed: runner.disposed,
          queueLength: runner.queueLength,
          turnEventBufferSize: runner.getTurnEventBuffer().length,
          turnEventBufferTypes: runner.getTurnEventBuffer().map((m) => m.type),
        };
      },
    );

    const testLeases = new WeakMap<object, number>();
    app.post<{ Params: { sessionId: string }; Body: { running?: unknown; postTurnWork?: unknown } }>(
      "/api/_test/runner/:sessionId/running",
      async (request, reply) => {
        const { sessionId } = request.params;
        const session = sessionManager.get(sessionId);
        if (!session?.workspaceDir) {
          reply.code(404);
          return { error: "Session not found or has no workspaceDir" };
        }
        const runner = runnerRegistry.getOrCreate(sessionId, session.workspaceDir, defaultAgentId);
        if (request.body?.running !== undefined) runner.running = request.body.running === true;
        if (request.body?.postTurnWork !== undefined) {
          const want = request.body.postTurnWork === true;
          if (want !== runner.postTurnWorkInFlight) {
            if (want) testLeases.set(runner, runner.beginPostTurnWork());
            else {
              const lease = testLeases.get(runner);
              testLeases.delete(runner);
              if (lease !== undefined) runner.endPostTurnWork(lease);
            }
          }
        }
        return {
          ok: true,
          running: runner.running,
          postTurnWorkInFlight: runner.postTurnWorkInFlight,
          agentBusy: runner.agentBusy,
        };
      },
    );
  }

  await serveStaticClient(app, clientDir, shouldServeStatic);

  app.get<{ Params: { sessionId: string }; Querystring: SessionSeedQuery }>(
    "/ws/sessions/:sessionId",
    { websocket: true },
    (socket, request) => {
      const { sessionId } = request.params;
      // CORS does not protect WebSocket handshakes.
      if (!isWebSocketOriginAllowed(request.headers, wsOriginPolicy, {
        requestIsSecure: (request.headers["x-forwarded-proto"] ?? "").toString().startsWith("https"),
      })) {
        console.warn(`[ws] refused upgrade from origin ${String(request.headers.origin)}`);
        socket.close(4403, "Cross-origin connection refused");
        return;
      }
      const session = sessionManager.get(sessionId);
      if (!session) {
        socket.close(4004, "Session not found");
        return;
      }
      console.log(`[ws] session client connected: ${sessionId}`);

      const stopKeepalive = startWebSocketKeepalive(socket, {
        onUnresponsive: () => {
          console.log(`[ws] session client unresponsive, terminating: ${sessionId}`);
        },
      });

      let activeAppSessionId: string | undefined = sessionId;
      let activeSessionDir: string | null = session.workspaceDir ?? null;
      // Browser seeds apply only to unpinned sessions; persisted choices take precedence.
      // The first turn pins the harness only when its credentials are in place, and it already uses them.
      const harnessLocked = (target: ReturnType<typeof sessionManager.get>): boolean =>
        target !== undefined && (target.agentPinned === true || runnerRegistry.get(target.id)?.running === true);

      let perConnectionAgentId: AgentId;
      let selectedModel: string | undefined;
      let agentRerouteNotice: string | undefined;
      // Resolve retirements before an unknown model can fall back to models[0].
      const sessionModel = applyModelRetirement(
        sessionManager,
        session,
        session.agentId ?? (request.query.agent as AgentId | undefined) ?? defaultAgentId,
      );
      if (harnessLocked(session)) {
        perConnectionAgentId = session.agentId ?? defaultAgentId;
        const agentInfo = agentRegistry.get(perConnectionAgentId);
        selectedModel = sessionModel ?? agentInfo?.capabilities.models[0];
        if (selectedModel && agentInfo && !agentInfo.capabilities.models.includes(selectedModel)) {
          selectedModel = agentInfo.capabilities.models[0];
        }
      } else {
        const requestedAgent = request.query.agent as AgentId | undefined;
        const requestedModel = request.query.model;
        perConnectionAgentId = session.agentId ?? requestedAgent ?? defaultAgentId;
        selectedModel = sessionModel ?? requestedModel;
        const model = selectedModel;
        // A role fixes the harness; reconnects must not derive another one.
        const roleDecidesHarness = !!session.roleName;
        // Prefer a named, installed harness that supports the model over registry order.
        const namedAgents = [session.agentId, requestedAgent].filter(
          (id): id is AgentId => !!id,
        );
        const honouredAgent = model && !roleDecidesHarness
          ? namedAgents.find((id) => {
              const info = agentRegistry.get(id);
              return info?.installed && info.capabilities.models.includes(model);
            })
          : undefined;
        const modelOwner = model && !roleDecidesHarness && !honouredAgent
          ? agentRegistry.list().find((a) => a.installed && a.capabilities.models.includes(model))
          : undefined;
        if (honouredAgent) {
          perConnectionAgentId = honouredAgent;
        }
        if (modelOwner) {
          perConnectionAgentId = modelOwner.id;
          if (model && requestedAgent && requestedAgent !== modelOwner.id) {
            agentRerouteNotice = buildAgentRerouteNotice(requestedAgent, modelOwner.id, model);
          }
        } else {
          const agentInfo = agentRegistry.get(perConnectionAgentId);
          if (selectedModel && agentInfo && !agentInfo.capabilities.models.includes(selectedModel)) {
            selectedModel = agentInfo.capabilities.models[0];
          }
        }
      }
      if (!harnessLocked(session) && perConnectionAgentId !== session.agentId) {
        try { sessionManager.setAgentId(sessionId, perConnectionAgentId); } catch { /* ignore */ }
        // Append once per persisted reroute without replacing branch or LFS notices.
        if (agentRerouteNotice) {
          try {
            sessionManager.appendPendingAgentNotice(sessionId, agentRerouteNotice);
          } catch { /* ignore */ }
        }
      }
      if (selectedModel && selectedModel !== sessionModel) {
        // A fallback model must not inherit the browser seed's service.
        const seededMode: BillingMode | undefined =
          request.query.billingMode === "sub" || request.query.billingMode === "key"
            ? request.query.billingMode
            : undefined;
        const seeded: ModelSelection | undefined =
          request.query.service && seededMode && selectedModel === request.query.model
            ? {
                serviceId: request.query.service,
                billingMode: seededMode,
                modelId: selectedModel,
              }
            : undefined;
        try {
          // Browser seeds can outlive the credentials that made them eligible.
          const seedEligible = isEligibleOnAgent(agentRegistry.get(perConnectionAgentId), seeded);
          if (seeded && selectionExists(seeded) && seedEligible) {
            sessionManager.setModelSelection(sessionId, seeded);
          } else {
            sessionManager.setModel(
              sessionId,
              selectedModel,
              nativeServiceForHarness(perConnectionAgentId),
            );
          }
        } catch { /* ignore */ }
      }
      // A role in force decided the level, including deciding it has none
      // (docs/272-user-selectable-roles req 2). The `?reasoning=` seed is the
      // browser's GLOBAL last pick, so filling that hole from it reads as a
      // parameter change below and unnames a role that is still running exactly
      // what it set — once per reconnect, silently.
      const requestedReasoning =
        !session.agentPinned && !session.roleName && typeof request.query.reasoning === "string"
          ? request.query.reasoning
          : undefined;
      let selectedReasoning: string | undefined = session.reasoningEffort ?? requestedReasoning;
      {
        const reasoningSelection = selectionFrom(session);
        if (
          selectedReasoning
          && !selectionHonoursEffort(perConnectionAgentId, reasoningSelection, selectedReasoning)
        ) {
          selectedReasoning = undefined;
        }
        if (selectedReasoning !== (session.reasoningEffort ?? undefined)) {
          try { sessionManager.setReasoning(sessionId, selectedReasoning ?? null); } catch { /* ignore */ }
        }
      }
      // Remove the role name if reconciliation changed its parameters.
      const movedByReconciliation = session.roleName
        ? [
            perConnectionAgentId !== session.agentId ? "harness" : null,
            selectedModel !== session.model ? "model" : null,
            (selectedReasoning ?? undefined) !== (session.reasoningEffort ?? undefined)
              ? "reasoning level"
              : null,
          ].filter((name): name is string => name !== null)
        : [];
      let autoClearedRole: string | undefined;
      if (movedByReconciliation.length > 0) {
        try {
          sessionManager.setRoleName(sessionId, null);
          autoClearedRole = session.roleName;
          console.log(
            `[role] ${sessionId}: cleared "${session.roleName}" — connect reconciliation moved the ${movedByReconciliation.join(", ")}`,
          );
        } catch { /* ignore */ }
      }

      // Apply a role last so its parameters replace the separate browser seeds.
      const requestedRole =
        typeof request.query.role === "string" && request.query.role.length > 0
          ? request.query.role
          : undefined;
      // The clear above rewrote the row this block reads. Read it again: against
      // the connect-time snapshot a connect that cleared a role could never
      // repair itself, so the seed re-applied it on the NEXT connect and the one
      // after that cleared it again.
      const reconciled = sessionManager.get(sessionId) ?? session;
      // …but the re-read may only REPAIR. The URL is memoized per session, so it
      // can still name a role the user has since replaced with another; letting
      // that one in would answer "this role had to be dropped" with a different
      // role's standing instructions, which nothing authorised.
      const repairsItsOwnClear = !autoClearedRole || requestedRole === autoClearedRole;
      // A stale WebSocket URL must not restore a role the user explicitly cleared.
      let seededRoleApplied = false;
      if (
        requestedRole
        && repairsItsOwnClear
        && !harnessLocked(reconciled)
        && !reconciled.roleName
        && !sessionManager.roleExplicitlyCleared(sessionId)
      ) {
        try {
          const seededRole = resolveUserRole(requestedRole, { credentialStore });
          applyRoleToSession(sessionId, seededRole, { sessionManager });
          perConnectionAgentId = seededRole.params.harnessId;
          selectedModel = seededRole.params.modelId;
          selectedReasoning = seededRole.params.reasoningEffort;
          seededRoleApplied = true;
        } catch {
          // An unavailable browser seed does not prevent connection.
        }
      }
      // A clear that was NOT repaired is recorded the way the user's own clear is
      // (req 18's `''` sentinel), because `NULL` says only "no role" and the next
      // connect's memoized URL is then free to start a role this session never
      // ran — one reconnect later than `repairsItsOwnClear` refused it.
      if (autoClearedRole && !seededRoleApplied) {
        try { sessionManager.clearRoleName(sessionId); } catch { /* ignore */ }
      }

      let attachedRunner: SessionRunnerInterface | null = null;
      let runnerMessageListener: ((msg: WsServerMessage) => void) | null = null;

      const send = (msg: WsServerMessage) => {
        if (socket.readyState === 1) {
          socket.send(JSON.stringify(msg));
        }
      };

      const sendContainerFreshness = (sid: string) => {
        const container = containerManager?.get(sid);
        send({
          type: "session_container_freshness",
          sessionId: sid,
          freshness: getContainerFreshness(container?.workerBuildId, buildId),
          restartScheduled: userRestartPending({ sessionManager, containerManager }, sid),
        });
      };

      const sendSecretBlock = (sid: string) => {
        send({
          type: "secret_block_status",
          sessionId: sid,
          block: sessionManager.getSecretBlock(sid) ?? null,
        });
      };

      // Read when sent, and sent on this socket only, so the last one to arrive is the newest.
      const sendSessionDetails = (sid: string) => {
        const session = sessionManager.get(sid);
        const agentCardsOffBy = sessionManager.agentCardsOffBy(sid);
        const agentMergeSetBy = sessionManager.agentMergeSetBy(sid);
        const childLimit = sessionManager.childLimit(sid);
        send({
          type: "session_details",
          sessionId: sid,
          sessionStatus: session?.sessionStatus ?? null,
          agentGoal: session?.agentGoal ?? null,
          compactAfterMergeOff: session?.compactAfterMergeOff === true,
          ...(agentCardsOffBy ? { agentCardsOffBy } : {}),
          ...(agentMergeSetBy ? { agentMergeSetBy } : {}),
          ...(childLimit !== undefined ? { childLimit } : {}),
          ...(session?.instructions ? { instructions: session.instructions } : {}),
        });
      };
      const offDetailsChanged = sessionManager.onDetailsChanged((sid) => {
        if (sid === activeAppSessionId) sendSessionDetails(sid);
      });
      // Once per session on this socket; after that the listener keeps it current.
      let detailsSeededFor: string | undefined;
      const seedSessionDetails = (sid: string) => {
        if (detailsSeededFor === sid) return;
        detailsSeededFor = sid;
        sendSessionDetails(sid);
      };

      // Report persisted values without buffering a selection that could become stale.
      const sendSelectionChanged = (
        agentId: AgentId,
        notice?: string,
        // Distinguishes a clear ShipIt decided from one the user picked: only the
        // latter is what the browser remembers for the next new session (req 12).
        roleAutoCleared?: boolean,
      ): void => {
        const session = activeAppSessionId ? sessionManager.get(activeAppSessionId) : undefined;
        if (!activeAppSessionId || !session) {
          if (notice) send({ type: "error", message: notice });
          return;
        }
        const selection = selectionFrom(session);
        send({
          type: "model_selection_changed",
          sessionId: activeAppSessionId,
          agentId,
          selection: selection ?? null,
          modelId: session.model ?? null,
          reasoningEffort: session.reasoningEffort ?? null,
          roleName: session.roleName ?? null,
          ...(notice ? { notice } : {}),
          ...(roleAutoCleared ? { roleAutoCleared: true } : {}),
        });
      };

      // Rejected or unchanged parameter picks must preserve the role.
      const roleRelevantSnapshot = (): string => {
        const s = activeAppSessionId ? sessionManager.get(activeAppSessionId) : undefined;
        return [s?.agentId, s?.serviceId, s?.billingMode, s?.model, s?.reasoningEffort]
          .map((v) => v ?? "")
          .join("|");
      };
      const leaveRoleOnParameterChange = (before: string): void => {
        if (!activeAppSessionId) return;
        if (!sessionManager.get(activeAppSessionId)?.roleName) return;
        if (roleRelevantSnapshot() === before) return;
        try { sessionManager.setRoleName(activeAppSessionId, null); } catch { /* ignore */ }
      };

      const onContainerStarted = (sid: string) => {
        if (sid === activeAppSessionId) sendContainerFreshness(sid);
      };
      containerManager?.on("container_started", onContainerStarted);

      let socketClosed = false;
      const attachToRunner = (runner: SessionRunnerInterface) => {
        // The close handler has detached already, so nothing would remove this viewer again.
        if (socketClosed || attachedRunner === runner) return;
        detachFromRunner();
        attachedRunner = runner;
        runnerMessageListener = (msg: WsServerMessage) => { send(msg); };
        runner.on("message", runnerMessageListener);
        runner.attachViewer();
        // Viewing affects disk cleanup, not lastUsedAt or the Active session list.
        sessionManager.setLastViewedAt(runner.sessionId);
        prStatusPoller.notifyViewerAttached();
        releaseStatusPoller.notifyViewerAttached();
        // Subscribe and snapshot synchronously so no turn events fall between them.
        // Final rows are in the HTTP history already; as a snapshot they would show twice.
        if (runner.running && !turnRowsFinalized(runner)) {
          send({
            type: "turn_snapshot",
            sessionId: runner.sessionId,
            messages: projectTurnSnapshotForWire(
              runner.sessionId,
              buildTurnMessages(
                runner.chatMessageGroups,
                runner.steeredMessages,
                runner.recordedCards,
                { inProgress: true },
              ),
              runner.committedBodyIds,
            ),
          });
        }
        const presented = new Map(presentStore.listForClient(runner.sessionId).map((p) => [p.presentId, p.createdAt]));
        let replayedRebaseStart = false;
        // Transcript snapshots, log snapshots, and xterm handle their own replay.
        for (const buffered of runner.getTurnEventBuffer().slice(runner.lastPersistedBufferIndex)) {
          if (REBASE_BANNER_OPENERS.has(buffered.type)) replayedRebaseStart = true;
          if (buffered.type === "agent_event") continue;
          if (buffered.type === "turn_snapshot") continue;
          if (buffered.type === "log_append") continue;
          if (buffered.type === "terminal_output") continue;
          if (buffered.type === "terminal_exit") continue;
          if (buffered.type === "terminal_reconnecting") continue;
          // HTTP history carries the current tasks; buffered ones can be stale.
          if (buffered.type === "background_tasks") continue;
          // Sent below. A stale "not configured" would drop the frames of a running preview.
          if (buffered.type === "armed_items") continue;
          if (buffered.type === "compose_not_configured" || buffered.type === "hosted_previews") continue;
          // A full buffer drops events, so a file's later present or clear can be missing here.
          if (buffered.type === "present_content" && presented.get(buffered.presentId) !== buffered.createdAt) continue;
          if (
            buffered.type === "present_cleared"
            && (buffered.presentId === undefined ? presented.size > 0 : presented.has(buffered.presentId))
          ) continue;
          // The returned messages are state: the snapshot below names those that still wait.
          if (buffered.type === "queue_updated" && buffered.returned) {
            const { returned: _taken, ...rest } = buffered;
            send(rest);
            continue;
          }
          // Keep system_user_message for its activity label; clientRequestId deduplicates it.
          send(buffered);
        }
        // Every rebase flow holds the runner, so a replayed start with no hold is one whose
        // terminator was lost; left alone it keeps the banner up and Sync disabled.
        if (replayedRebaseStart && !runner.running && !runner.sessionHold) {
          send({ type: "rebase_aborted", sessionId: runner.sessionId });
        }
        // A change between the page's history load and this attach reached no viewer.
        send({ type: "armed_items", sessionId: runner.sessionId, items: armedItems.list(runner.sessionId) });
        // An empty queue snapshot clears messages drained while disconnected. The messages
        // that a Stop returned wait on the runner until an input box has them (docs/330).
        const returned = returnedMessages(runner);
        send({
          type: "queue_updated",
          sessionId: runner.sessionId,
          queue: runner.getQueueSnapshot(),
          ...(returned.length > 0 ? { returned } : {}),
        });
        if (runner.running || runner.queueLength > 0) {
          send({ type: "session_status", sessionId: runner.sessionId, running: runner.running, queueLength: runner.queueLength });
        }
        const hosted = hostedPreviewsMessage(runner, { sessionManager, repoStore });
        if (hosted) send(hosted);
        const mgr = serviceManagers.get(runner.sessionId);
        if (mgr) {
          for (const msg of buildComposeAttachReplay(mgr, runner.sessionId)) send(msg);
        }
        if (runner.presentations && runner.presentations.length > 0) {
          send({
            type: "present_state",
            sessionId: runner.sessionId,
            presentations: runner.presentations,
          });
        }
        // Also when empty: the browser can hold an error from before it left the session.
        if (!mgr?.startError) {
          send({
            type: "compose_error",
            sessionId: runner.sessionId,
            message: composeWarnings.get(runner.sessionId) ?? "",
          });
        }
        if (!mgr && composeNotConfigured.has(runner.sessionId)) {
          send({
            type: "compose_not_configured",
            sessionId: runner.sessionId,
          });
        }
      };

      const detachFromRunner = () => {
        if (attachedRunner) {
          if (runnerMessageListener) attachedRunner.off("message", runnerMessageListener);
          attachedRunner.detachViewer();
          prStatusPoller.notifyViewerDetached();
          releaseStatusPoller.notifyViewerDetached();
        }
        attachedRunner = null;
        runnerMessageListener = null;
      };

      const scheduleAutoPush = (git: GitManager, sessionId?: string) => {
        autoPushScheduler.schedule(git, sessionId ?? attachedRunner?.sessionId);
      };

      const getActiveDir = (): string => activeSessionDir ?? workspaceDir;
      const getActiveGitManager = (): GitManager => {
        if (!activeSessionDir) throw new Error("No active session — git operations require a session");
        return createGitManager(activeSessionDir);
      };

      const activateSession = async (sid: string, opts?: ActivateSessionOptions) => {
        const s = sessionManager.get(sid);
        activeAppSessionId = sid;
        const dir = s?.workspaceDir ?? null;

        // Keep normal attachment synchronous to preserve the connect-frame order.
        const materializeDeps = {
          sessionManager, runnerRegistry, createRepoGit, getBareCacheDir, githubAuthManager, repoStore,
        };
        const sync = materializeRunnerSync(materializeDeps, sid, perConnectionAgentId);
        const outcome = sync.status === "needs-restore"
          ? await finishRestore(materializeDeps, sid, sync)
          : sync;
        if (outcome.status === "ready") {
          attachToRunner(outcome.runner);
          const goalRunner = outcome.runner;
          void reconcileAgentGoal(
            { sessionManager }, sid, goalRunner.agentId,
            () => goalAgentFor(goalRunner, goalRunner.agentId, agentFactory),
          ).catch((err: unknown) => {
            console.warn(`[goal] activation read for ${sid} failed: ${getErrorMessage(err)}`);
          });
        } else if (outcome.status === "restore-failed") {
          broadcastLog(sid, "server", `Session workspace could not be restored: ${outcome.message}`);
          send({
            type: "session_status",
            sessionId: sid,
            running: false,
            error: "This session's workspace was lost and could not be restored from the repository.",
          });
          // The card and goal need no workspace, so a lost one must not hide them.
          seedSessionDetails(sid);
          detachFromRunner();
          if (dir !== activeSessionDir) activeSessionDir = dir;
          return;
        } else {
          detachFromRunner();
          if (outcome.status === "archived") {
            if (dir !== activeSessionDir) activeSessionDir = dir;
            seedSessionDetails(sid);
            return;
          }
        }
        if (dir !== activeSessionDir) {
          activeSessionDir = dir;
        }
        void reconcileAgentMergeClaims({
          claims: agentMergeClaims,
          sessionManager,
          chatHistoryManager,
          prStatusPoller,
          runnerRegistry,
        }, { sessionId: sid }).catch((err: unknown) => {
          console.error(`[agent-merge] activation reconciliation for ${sid} failed:`, err);
        });
        if (s?.remoteUrl) {
          prStatusPoller.trackSession(sid, s.remoteUrl);
          void prStatusPoller.forceRefreshSession(sid).catch((err: unknown) => {
            // `sid` activated the refresh; the refresh itself is repo-wide, so
            // a `baseDir` on the error may name a different session on the repo.
            console.error(`[pr-poller] Error on session-activated repo-wide refresh for ${sid}:`, err);
          });
          if (dir) {
            const seedDir = dir;
            void (async () => {
              try {
                const git = createGitManager(seedDir);
                const base =
                  prStatusPoller.getStatus(sid)?.baseBranch
                  ?? s.previousMergedPr?.baseBranch
                  ?? await git.getDefaultBranch();
                const notableFiles = await notableFilesForBranch(git, base);
                send({
                  type: "pr_notable_files",
                  sessionId: sid,
                  cardId: `pr-card-${sid}`,
                  notableFiles,
                });
              } catch (err) {
                console.error(`[pr-lifecycle] notableFiles re-seed failed for ${sid}:`, getErrorMessage(err));
              }
            })();
          }
          // docs/295 — a send suppresses this: see `skipResetEligibleSignal`.
          if (dir && !opts?.skipResetEligibleSignal) {
            const eligibleDir = dir;
            void (async () => {
              try {
                await emitResetEligible(
                  {
                    getSession: (id) => sessionManager.get(id),
                    getPrStatus: (id) => sessionManager.getPrStatus(id),
                    createGitManager,
                  },
                  { sessionId: sid, sessionDir: eligibleDir, origin: "activation", emit: send },
                );
              } catch (err) {
                console.error(`[pre-turn-reset] eligibility signal failed for ${sid}:`, getErrorMessage(err));
              }
            })();
          }
        }
        if (dir) void checkGitIdentity(dir);
        // docs/298 — the janitor only ever sees an idle session, so a checkout the
        // user is sitting in is marked (or cleared) here instead. Off the critical
        // path: it is a few git reads, and the sidebar learns via its own broadcast.
        if (dir) {
          void refreshWorkspaceBlockOnActivation(
            {
              sessionManager,
              createGitManager,
              onSessionsChanged: () =>
                sseBroadcast("session_list", { sessions: sessionManager.list() }),
            },
            sid,
            dir,
          ).catch((err: unknown) => {
            console.warn(`[workspace-block] activation check for ${sid} failed:`, getErrorMessage(err));
          });
        }
        sendContainerFreshness(sid);
        sendSecretBlock(sid);
        // After the attach frames: a client takes the first frame on connect as the runner being ready.
        seedSessionDetails(sid);
        kickDiskEscalation(sid);
      };

      const checkGitIdentity = async (_sessionDir: string) => {
        if (getGitIdentity()) return;
        send({ type: "git_identity_required" });
      };

      // The global prompt belongs to the orchestrator workspace.
      const readSystemPrompt = (scope: SystemPromptScope): Promise<string | undefined> =>
        globalSystemPromptForTurn(workspaceDir, scope);

      const sessionBroadcastLog = (source: LogSource, text: string) => {
        // A send can move this socket to another session.
        const sid = activeAppSessionId ?? sessionId;
        broadcastLog(sid, source, text);
        const msg = agentLogAppend(source, text);
        if (attachedRunner) {
          attachedRunner.emitMessage(msg);
        } else {
          send(msg);
          // After a close, work that this connection began still reports to the other viewers.
          runnerRegistry.get(sid)?.emitMessage(msg);
        }
      };

      const ctx: ConnectionCtx & RunnerCtx & AppCtx & serviceHandlers.ServiceCtx = {
        send, broadcastLog: sessionBroadcastLog, sseBroadcast,
        getActiveDir, getActiveGitManager,
        getActiveAppSessionId: () => activeAppSessionId,
        getActiveSessionDir: () => activeSessionDir,
        activateSession,
        agentFactory: (agentId: AgentId) => {
          const r = attachedRunner ?? runnerRegistry.get(sessionId) ?? null;
          if (r?.createAgent) return r.createAgent(agentId);
          if (agentFactory) return agentFactory(agentId);
          throw new Error("No agent factory available");
        },
        getActiveAgentId: () => (attachedRunner ?? runnerRegistry.get(sessionId))?.agentId ?? perConnectionAgentId,
        setActiveAgentId: (id) => {
          perConnectionAgentId = id;
          const r = attachedRunner ?? runnerRegistry.get(sessionId);
          if (r) r.agentId = id;
        },
        getSelectedModel: () => selectedModel,
        setSelectedModel: (m) => { selectedModel = m; },
        getSelectedReasoning: () => selectedReasoning,
        setSelectedReasoning: (r) => { selectedReasoning = r; },
        clearLogBuffer: () => { clearLogBuffer(sessionId); },
        getRunner: () => attachedRunner,
        getRunnerRegistry: () => runnerRegistry,
        attachToRunner,
        sessionManager, chatHistoryManager, createGitManager,
        githubAuthManager,
        usageManager, runParamsPreps, agentRegistry, credentialStore, providerAccountManager,
        ...(deps.trackerFetchImpl !== undefined ? { trackerFetchImpl: deps.trackerFetchImpl } : {}),
        repoStore, warmSessionForRepo, generateText,
        egressAllowlistStore,
        settingsProposals, version, scheduleProposals, scheduleNotesRequests, sessionInboxStore, issueTriggers,
        disarmNotices: sessionTimers.disarmNotices,
        secretStore, serviceManagers, agentMergeClaims,
        ...(scheduleRunner ? { scheduledRuns: scheduleRunner } : {}),
        ...(containerManager ? { containerManager } : {}),
        getSharedRepoDir: getBareCacheDir, readSystemPrompt, scheduleAutoPush,
        prStatusPoller,
        releaseStatusPoller,
        runRequestedRestart: runRequestedRestartForTurn,
        runRequestedCompaction: runRequestedCompactionForTurn,
        quotaContinuation: quotaContinuationManager,
        reportStoppedBackgroundJobs: reportStoppedBackgroundJobsForTurn,
        recordAgentRateLimits,
        markSessionAccountExhausted,
        getSubscriptionLimitsSnapshot: () => limitsRegistry?.getSnapshot() ?? {},
        markCredentialRouteAuthFailed,
        clearCredentialRouteAuthFailed,
        onAgentAuthRequired,
        ensureAgentTokenFresh,
        workspaceDir, sessionsRoot, credentialsDir,
        getServiceManager: () => serviceManagers.get(sessionId) ?? null,
        logStore,
        removeSessionLogs,
        stopRetainedStack,
      };

      // The SSE snapshot covers only the sidebar; an archived or older done session is not in it.
      const [prStatus] = prStatusPoller.getStatusesFor([sessionId]);
      if (prStatus) send({ type: "session_pr_status", sessionId, status: prStatus });

      void activateSession(sessionId);

      if (seededRoleApplied) sendSelectionChanged(perConnectionAgentId);
      else if (autoClearedRole) {
        // A role that vanished with no word for it reads as a fault in ShipIt.
        sendSelectionChanged(
          perConnectionAgentId,
          `The "${autoClearedRole}" role no longer names this session: its ${movedByReconciliation.join(" and ")} had to change.`,
          true,
        );
      }

      send({
        type: "log_snapshot",
        channel: "agent",
        records: logStore.snapshotEntries(sessionId, "agent").map(
          (e): WsLogRecord => ({ ts: e.ts, source: (e.source || undefined) as LogSource | undefined, text: e.text }),
        ),
      });
      if (!getGitIdentity()) { send({ type: "git_identity_required" }); }

      {
        const runner = runnerRegistry.get(sessionId);
        if (runner) send(runner.buildPreviewStatus());
      }

      {
        const session = sessionManager.get(sessionId);
        if (session?.remoteUrl && session.workspaceDir && session.branchRenamed) {
          const prStatus = prStatusPoller.getStatus(sessionId);
          if (!prStatus && !session.mergedAt) {
            void (async () => {
              try {
                const git = createGitManager(session.workspaceDir!);
                const headBranch = session.branch || await git.getCurrentBranch();
                // previousMergedPr lets the client replace a stale merged card.
                const previousMergedPr = session.previousMergedPr;
                const readyBase = previousMergedPr?.baseBranch ?? await git.getDefaultBranch();
                const { insertions, deletions } = await git.diffStatVsBranch(readyBase);
                send({
                  type: "pr_lifecycle_update",
                  sessionId,
                  cardId: `pr-card-${sessionId}`,
                  phase: "ready",
                  headBranch,
                  totalInsertions: insertions,
                  totalDeletions: deletions,
                  autoMerge: autoMergeForCard(prStatusPoller, sessionId),
                  ...(previousMergedPr ? { previousMergedPr } : {}),
                });
              } catch (err) {
                send({
                  type: "pr_lifecycle_update",
                  sessionId,
                  cardId: `pr-card-${sessionId}`,
                  phase: "error",
                  errorMessage: err instanceof Error ? err.message : "Failed to read git status",
                });
              }
            })();
          }
        }
      }

      const dispatchSessionMessage = (msg: WsClientMessage): void | Promise<void> => {
        switch (msg.type) {
          // docs/311 — a liveness probe answers from the socket alone and must
          // touch no session state; first so it stays that way. The id is
          // echoed, so it is bounded here rather than reflected at whatever
          // size the client chose to send.
          case "ping": {
            // Declared `string`, but this is the wire: a client sends what it likes.
            const probeId: unknown = msg.id;
            send({ type: "pong", id: typeof probeId === "string" ? probeId.slice(0, 64) : "" });
            return;
          }
          case "terminal_start": return terminalHandlers.handleTerminalStart(ctx, msg);
          case "terminal_input": return terminalHandlers.handleTerminalInput(ctx, msg);
          case "terminal_resize": return terminalHandlers.handleTerminalResize(ctx, msg);
          case "subscribe_logs": return serviceHandlers.handleSubscribeLogs(ctx, msg);
          case "log_clear": { serviceHandlers.handleLogClear(ctx, msg); return; }
          case "set_agent": {
            const agentId = msg.agentId;
            const roleBefore = roleRelevantSnapshot();
            // Credential provisioning pins the harness for the session's lifetime.
            if (activeAppSessionId) {
              const pinnedSession = sessionManager.get(activeAppSessionId);
              const currentId = pinnedSession?.agentId ?? ctx.getActiveAgentId();
              if (harnessLocked(pinnedSession) && currentId !== agentId) {
                send({
                  type: "error",
                  message: `This session is locked to ${currentId} and the agent can't be changed after the first message.`,
                });
                return;
              }
            }
            const info = agentRegistry.get(agentId);
            if (!info) { send({ type: "error", message: `Unknown agent: ${agentId}` }); return; }
            if (!info.installed) { send({ type: "error", message: `${info.name} CLI is not installed` }); return; }
            if (!info.hasRunnableModels) {
              send({
                type: "error",
                message: `${info.name} has no models available. Add a credential for a provider it can reach in Settings → Model providers.`,
              });
              return;
            }
            ctx.setActiveAgentId(agentId);
            const currentReasoning = ctx.getSelectedReasoning();
            const move = conformSelectionToAgent({
              agent: info,
              current: selectionFrom(
                activeAppSessionId ? sessionManager.get(activeAppSessionId) : undefined,
              ),
              currentModelId: ctx.getSelectedModel(),
              currentReasoning,
            });
            if (move.selection) {
              ctx.setSelectedModel(move.selection.modelId);
              if (activeAppSessionId) {
                sessionManager.setModelSelection(activeAppSessionId, move.selection);
              }
            }
            if (move.reasoningCleared) {
              ctx.setSelectedReasoning(undefined);
              if (activeAppSessionId) {
                sessionManager.setReasoning(activeAppSessionId, null);
              }
            }
            if (activeAppSessionId) {
              sessionManager.setAgentId(activeAppSessionId, agentId);
            }
            const movedTo = move.selection
              ? info.eligibleModels.find(
                  (m) =>
                    m.serviceId === move.selection!.serviceId
                    && m.billingMode === move.selection!.billingMode
                    && m.modelId === move.selection!.modelId,
                )
              : undefined;
            leaveRoleOnParameterChange(roleBefore);
            sendSelectionChanged(
              agentId,
              describeSelectionMove({
                agentName: info.name,
                move,
                ...(movedTo
                  ? {
                      movedTo: {
                        label: movedTo.label,
                        serviceName: movedTo.serviceName,
                        billingMode: movedTo.billingMode,
                      },
                    }
                  : {}),
              }),
            );
            return;
          }
          case "set_model": {
            const roleBefore = roleRelevantSnapshot();
            const currentAgentId = ctx.getActiveAgentId();
            const activeAgent = agentRegistry.get(currentAgentId);
            // Validate the full selection before changing any session parameter.
            const modelOwner =
              activeAgent && !activeAgent.capabilities.models.includes(msg.model)
                ? agentRegistry.available().find((a) => a.capabilities.models.includes(msg.model))
                : activeAgent;
            if (activeAgent && !modelOwner) {
              send({ type: "error", message: `Model "${msg.model}" is not available for ${activeAgent.name}` });
              return;
            }
            const verdict = verifyExplicitSelection(
              modelOwner,
              modelSelectionFrom(msg.model, msg.serviceId, msg.billingMode),
            );
            if (verdict && !verdict.ok) {
              // Restore the picker's optimistic value to the unchanged session selection.
              sendSelectionChanged(ctx.getActiveAgentId(), verdict.message);
              return;
            }
            if (activeAgent && modelOwner && modelOwner.id !== currentAgentId) {
              // set_model can arrive without a successful set_agent.
              if (activeAppSessionId) {
                const pinnedSession = sessionManager.get(activeAppSessionId);
                if (harnessLocked(pinnedSession)) {
                  send({
                    type: "error",
                    message: `This session is locked to ${activeAgent.name}. Model "${msg.model}" requires ${modelOwner.name}, which can't be selected after the first message. Switch models within ${activeAgent.name} instead.`,
                  });
                  return;
                }
              }
              ctx.setActiveAgentId(modelOwner.id);
              if (activeAppSessionId) {
                sessionManager.setAgentId(activeAppSessionId, modelOwner.id);
              }
              const currentReasoning = ctx.getSelectedReasoning();
              if (
                currentReasoning
                && !selectionHonoursEffort(modelOwner.id, verdict?.selection, currentReasoning)
              ) {
                ctx.setSelectedReasoning(undefined);
                if (activeAppSessionId) {
                  sessionManager.setReasoning(activeAppSessionId, null);
                }
              }
            }
            ctx.setSelectedModel(msg.model);
            if (activeAppSessionId) {
              if (verdict?.ok) {
                sessionManager.setModelSelection(activeAppSessionId, verdict.selection);
              } else {
                sessionManager.setModel(
                  activeAppSessionId,
                  msg.model,
                  nativeServiceForHarness(ctx.getActiveAgentId()),
                );
              }
            }
            leaveRoleOnParameterChange(roleBefore);
            sendSelectionChanged(ctx.getActiveAgentId());
            return;
          }
          case "set_reasoning": {
            const reasoningAgent = agentRegistry.get(ctx.getActiveAgentId());
            const effort = msg.effort;
            if (effort !== null) {
              const active = activeAppSessionId ? sessionManager.get(activeAppSessionId) : undefined;
              const reasoningSelection = selectionFrom(active);
              if (!selectionHonoursEffort(ctx.getActiveAgentId(), reasoningSelection, effort)) {
                send({ type: "error", message: `Invalid reasoning effort "${effort}" for ${reasoningAgent?.name ?? "this agent"}` });
                return;
              }
            }
            const roleBefore = roleRelevantSnapshot();
            ctx.setSelectedReasoning(effort ?? undefined);
            if (activeAppSessionId) {
              sessionManager.setReasoning(activeAppSessionId, effort);
            }
            leaveRoleOnParameterChange(roleBefore);
            sendSelectionChanged(ctx.getActiveAgentId());
            return;
          }
          case "set_role": {
            if (!activeAppSessionId) {
              send({ type: "error", message: "No session to apply a role to." });
              return;
            }
            const roleSession = sessionManager.get(activeAppSessionId);
            if (harnessLocked(roleSession)) {
              send({
                type: "error",
                message: "A role can only be chosen before the session's first message.",
              });
              return;
            }
            // Clearing a role preserves its parameters but removes its instructions.
            if (msg.roleName === null) {
              // Record the explicit clear so reconnects cannot restore the browser seed.
              sessionManager.clearRoleName(activeAppSessionId);
              sendSelectionChanged(ctx.getActiveAgentId());
              return;
            }
            let resolvedRole;
            try {
              resolvedRole = resolveUserRole(msg.roleName, { credentialStore });
            } catch (err) {
              send({
                type: "error",
                message: err instanceof ServiceError ? err.message : `Could not start the "${msg.roleName}" role.`,
              });
              return;
            }
            applyRoleToSession(activeAppSessionId, resolvedRole, { sessionManager });
            // Spawn reads connection state as well as the persisted row.
            ctx.setActiveAgentId(resolvedRole.params.harnessId);
            ctx.setSelectedModel(resolvedRole.params.modelId);
            ctx.setSelectedReasoning(resolvedRole.params.reasoningEffort);
            sendSelectionChanged(resolvedRole.params.harnessId);
            return;
          }
          case "rewind_at_gap": return rollbackHandlers.handleRewindAtGap(ctx, msg);
          case "rewind_preview_request": return rollbackHandlers.handleRewindPreviewRequest(ctx, msg);
          case "rewind_restore_request": return rollbackHandlers.handleRewindRestoreRequest(ctx, msg);
          case "cancel_queued_message": { miscHandlers.handleCancelQueuedMessage(ctx, msg); return; }
          case "queue_returned_taken": { miscHandlers.handleQueueReturnedTaken(ctx, msg); return; }
          case "interrupt_agent": { miscHandlers.handleInterruptAgent(ctx); return; }
          case "pr_tab_active": { miscHandlers.handlePrTabActive(ctx, msg); return; }
          case "start_service": return serviceHandlers.handleStartService(ctx, msg);
          case "stop_service": return serviceHandlers.handleStopService(ctx, msg);
          case "send_message": {
            // Synthetic messages must not reset the remediation budget.
            const sessionIdForReset = ctx.getActiveAppSessionId();
            if (sessionIdForReset) {
              prStatusPoller.resetRemediationForUserActivity(sessionIdForReset);
            }
            return sendMessageHandlers.handleSendMessage(ctx, msg);
          }
          case "answer_question": {
            const sessionIdForReset = ctx.getActiveAppSessionId();
            if (sessionIdForReset) {
              prStatusPoller.resetRemediationForUserActivity(sessionIdForReset);
            }
            return sendMessageHandlers.handleAnswerQuestion(ctx, msg);
          }
          case "submit_bug_report": return bugReportHandlers.handleSubmitBugReport(ctx, msg);
          case "dismiss_bug_report": { bugReportHandlers.handleDismissBugReport(ctx, msg); return; }
          case "egress_decision": return egressHandlers.handleEgressDecision(ctx, msg);
          case "settings_proposal_decision":
            return settingsProposalHandlers.handleSettingsProposalDecision(ctx, msg);
          case "resolve_permission": { permissionHandlers.handleResolvePermission(ctx, msg); return; }
          case "undo_issue_write": return issueWriteHandlers.handleUndoIssueWrite(ctx, msg);
        }
      };

      socket.on("message", async (raw: Buffer) => {
        let msg: WsClientMessage;
        try { msg = JSON.parse(raw.toString()) as WsClientMessage; } catch { send({ type: "error", message: "Invalid JSON" }); return; }
        try {
          // Await returned promises so handler rejections reach this catch.
          await dispatchSessionMessage(msg);
        } catch (err) {
          console.error(`[ws] handler error for "${msg.type}" (session ${sessionId}):`, err);
          try {
            if (err instanceof AgentTurnAdmissionError) {
              const requestId = "requestId" in msg && typeof msg.requestId === "string" ? msg.requestId : undefined;
              send({ type: "error", message: err.message, code: err.code, sessionId: err.sessionId, ...(requestId ? { requestId } : {}) });
            } else {
              send({ type: "error", message: err instanceof Error ? err.message : "Request failed" });
            }
          } catch { /* socket may already be closed */ }
        }
      });

      socket.on("close", () => {
        console.log(`[ws] session client disconnected: ${sessionId}`);
        socketClosed = true;
        stopKeepalive();
        containerManager?.off("container_started", onContainerStarted);
        offDetailsChanged();
        detachFromRunner();
        // Disconnects must not stop agents or dispose runners and containers.
      });
    },
  );
}
