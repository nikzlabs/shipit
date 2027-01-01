import fs from "node:fs";
import { withTreeDir } from "../shared/session-tree.js";
import { perSessionCredentialsDir, SUB_AGENT_HOME_SUBDIR } from "./session-credentials-scaffold.js";
import { restoreOpenCodeAccount } from "./openai-account-delivery.js";
import {
  accountCredentialHarness, accountOwnerHarness, accountServiceForHarness,
} from "./provider-account-manager.js";
import { AgentMergeClaimStore } from "./agent-merge-claims.js";
import { SettingsProposalStore } from "./settings-proposal-store.js";
import { reconcileAgentMergeClaims } from "./services/agent-merge-settlement.js";
import { AgentMergeExecutor } from "./services/agent-merge-executor.js";
import { isArchived } from "./archived-session.js";
import { MergeCheckGatekeeper } from "./services/merge-check.js";
import { serviceForLoginIntegration } from "../shared/catalogue/index.js";
import path from "node:path";
import { createDockerClient } from "./docker-client.js";
import type { AgentId, DockerMemoryStats, HostCpuStats, SessionInfo, VersionInfo } from "../shared/types.js";
import { globalSystemPromptForTurn, type SystemPromptScope } from "./global-system-prompt.js";
import { LogStore } from "./log-store.js";
import type { PrStatusPoller } from "./pr-status-poller.js";
import { ReleaseStatusPoller } from "./release-status-poller.js";
import type { SessionRunnerInterface, SessionRunnerRegistry } from "./session-runner.js";
import { isAgentWorking, sessionHasLiveAgent } from "./session-runner.js";
import { releaseQueuedTurn } from "./queue-drain.js";
import type { ServiceManager } from "./service-manager.js";
import type { ResolvedEgressConfig } from "./egress-allowlist.js";
import type { AppCtx } from "./ws-handlers/types.js";
import type { AppDeps, ManagerSet } from "./app-di.js";
import { buildAgentRuntime } from "./agents/index.js";
import { LimitsRegistry } from "./limits-registry.js";
import { ZaiLimitsProvider, ZAI_SERVICE_ID } from "./limits/zai-limits-provider.js";
import { XaiLimitsProvider, XAI_SERVICE_ID } from "./limits/xai-limits-provider.js";
import { limitsModeKey } from "../shared/types/usage-limits-types.js";
import { credentialOwnerForRouteId } from "./service-routing.js";
import {
  setupContainerManager,
  buildRunnerFactory,
  createIdleEnforcer,
  createRunnerRegistry,
  createSSE,
  createPrStatusPoller,
  createLogBuffer,
  wireEventHandlers,
  markProviderAccountUnauthenticated,
  markProviderAccountReauthenticated,
  createSessionDirFactory,
  createBareCacheDirHelper,
  bareCacheRoot,
  depCacheRoot,
  createDepCacheDirHelper,
  createWarmPool,
  createWarmPreviewStarter,
  warmPreviewState,
  warmPreviewWanted,
  failInterruptedClones,
  runRepoMigration,
  runRemoteCredentialScrub,
  clearUnrecordedRepoAddresses,
  retireWarmSessions,
  scheduleStartupTasks,
} from "./app-lifecycle.js";
import { refreshAllRepoDefaultBranches } from "./services/repo-default-branch.js";
import { repoMemoryDir } from "./repo-memory-manager.js";
import { restoreSessionWorkspace } from "./services/session.js";
import {
  liveWorkAfterRestart,
  reattachInFlightTurns,
  stopWorkerAgent,
  unprobedAfterRestart,
  workerHasLiveTurn,
  workAfterRestart,
  workerHasLiveWork,
} from "./restart-turn-reattach.js";
import { expireStashesOfEarlierProcess } from "./rewound-uploads.js";
import { ScheduleStore } from "./schedule-store.js";
import { ScheduleRunner } from "./schedule-runner.js";
import { mountableRunDir, ScheduleNotes } from "./schedule-notes.js";
import { ScheduleNotesRequestStore } from "./schedule-notes-request-store.js";
import { SessionInboxStore } from "./session-inbox-store.js";
import { SessionInbox } from "./services/session-inbox.js";
import { SessionTimerStore } from "./session-timer-store.js";
import { DisarmNoticeStore } from "./disarm-notice.js";
import { TimerRunner } from "./timer-runner.js";
import { ArmedItems } from "./services/armed-items.js";
import { disarmAllSessionTimers, type SessionTimersDeps } from "./services/session-timers.js";
import { ScheduleProposalStore } from "./schedule-proposal-store.js";
import { markIssueStartedFromSeed } from "./issue-lifecycle.js";
import { IssueRuleStarter } from "./issue-rule-starter.js";
import { IssueWatcher } from "./issue-watcher.js";
import { IssueRuleProposalStore } from "./issue-rule-proposal-store.js";
import { IssueRuleStore } from "./issue-rule-store.js";
import { IssueSessionStore } from "./issue-session-store.js";
import { listIssueRules } from "./services/issue-rules.js";
import type { IssueTriggers } from "./services/issue-sessions.js";
import { buildTrackerRegistry } from "./trackers/index.js";
import type { TurnEnd } from "./turn-settlement.js";
import { createClaimSessionService } from "./services/claim-session.js";
import {
  createHeadlessSession,
  headlessSessionDeps,
  redispatchHeadlessPrompt,
} from "./services/headless-sessions.js";
import { interruptAgentTurn } from "./services/agent-interrupt.js";
import { reportAbandonedRebases } from "./abandoned-rebase-sweep.js";
import { reconcileOrphanedConsultCards } from "./consult-card-reconcile.js";
import { createOomCircuitBreaker } from "./oom-circuit-breaker.js";
import { MergeWatchManager } from "./merge-watch.js";
import { QuotaContinuationManager } from "./services/quota-continuation.js";
import { runRequestedRestart, type RequestedRestartTurn } from "./services/agent-restart-request.js";
import { runRequestedCompaction } from "./services/agent-compaction-request.js";
import { SessionDoneMarks } from "./services/session-done-mark.js";
import { IdleCompaction } from "./services/idle-compaction.js";
import { bootSessionRunner, liveRunnerOf } from "./wake-session.js";
import { nextTurnRouteId } from "./session-agent-env.js";
import { reportStoppedBackgroundJobs, type StoppedBackgroundJobsReport } from "./services/stopped-background-jobs.js";
import { createSessionLoopDetector } from "./loop-detector.js";
import { CleanupContainerManager, CLEANUP_CONTAINER_SESSION_ID } from "./cleanup-container.js";
import {
  LocalBackgroundHarnessRunner,
  type BackgroundHarnessRunner,
} from "./background-harness-run.js";
import { createRepoPrefetcher, type RepoPrefetcher } from "./repo-prefetch.js";
import { RepoNoticeReporter } from "./services/repo-notices.js";
import { stopRetainedStack as stopRetainedStackOf } from "./retained-stack.js";
import { announceEgressOnContainerStart } from "./egress-container-start.js";
import { announceGpuOnContainerStart } from "./gpu-container-start.js";
import { isOverlayEligible, isOverlayEnabled } from "./overlay-session.js";
import {
  publishDepDirOverlayBases,
  type DepDirPublishOutcome,
  type OverlayPublishDeps,
} from "./overlay-publish.js";
import { buildVerifiedPnpmBase } from "./pnpm-base-builder.js";
import type { ContainerSessionRunner } from "./container-session-runner.js";
import { ClaudeOAuthRefresher } from "./agents/claude/oauth-refresher.js";
import { CodexOAuthRefresher } from "./agents/codex/oauth-refresher.js";
import { createOAuthAccountRepush } from "./oauth-account-repush.js";
import { MarketplaceStore } from "./marketplace-store.js";
import type { UpdateMode } from "./services/updates.js";
import type { GenerateText } from "./non-turn-model.js";
import { makeNonTurnGenerateText } from "./services/non-turn-work.js";
import { createAutoPushScheduler } from "./services/auto-push-scheduler.js";
import { listCredentialRoutes as listCredentialRoutesForWire } from "./services/credential-routes.js";
import { activateDeclaredPlugins, type PluginInstallHook } from "./services/plugin-activation.js";
import { refreshPluginRepos, type PluginRefreshResult } from "./services/plugin-refresh.js";
import { resolveSessionPluginServices } from "./services/plugin-services.js";
import { createStagedGenerationGate } from "./services/plugin-preflight.js";
import type { PluginComposeService } from "./plugin-compose.js";
import {
  emitPluginReposUpdated,
  projectComposeAccessFor,
  trackComposeStop,
  type ComposeHelperConfig,
} from "./service-manager-setup.js";
import { releaseSessionNetworkQueued } from "./session-network-release.js";
import { composeRegistryLoginDir } from "./compose-helper.js";
import { dockerDesktopCheck } from "./compose-persist.js";
import { createPluginInstallRunner, PLUGIN_INSTALL_NETWORK } from "./plugin-install.js";
import { registerExistingPluginNetworks } from "./plugin-container.js";
import { createGenerationDeletionLease } from "./plugin-leases.js";
import {
  runPluginCommand, PLUGIN_CLI_NETWORK, type PluginCliRequest, type PluginCliResult,
} from "./plugin-cli-run.js";
import { agentCardMode } from "./agent-card-mode.js";
import { sessionStateDirForWorkspace } from "./session-state-dir.js";
import { pinStorePath } from "./plugin-pins.js";
import { createPluginRepoFetcher } from "./plugin-fetch.js";

export interface BootstrapMeta {
  processStartedAt: number;
  buildId: string | undefined;
  version: VersionInfo;
  updateMode: UpdateMode;
  clientDir: string;
}

export interface BootstrapManagersDeps {
  deps: AppDeps;
  mgrs: ManagerSet;
  resolveEgressConfig: (sessionId: string) => ResolvedEgressConfig;
  meta: BootstrapMeta;
}

export async function bootstrapManagers(args: BootstrapManagersDeps) {
  const { deps, mgrs, resolveEgressConfig, meta } = args;
  const {
    defaultAgentId, workspaceDir, stateDir, credentialsDir, shouldServeStatic,
    autoPushDebounceMs, sessionsRoot, agentFactory, localAgentFactory,
    createGitManager, createRepoGit, databaseManager, sessionManager,
    repoStore, chatHistoryManager, usageManager, authManager, codexAuthManager,
    xaiAuthManager, antigravityAuthManager,
    credentialStore, providerAccountManager, agentRegistry, githubAuthManager,
    secretStore, reviewStore, egressAllowlistStore, presentStore, generateText,
    isTestMode, runtimeMode,
  } = mgrs;

  // Retire rows before discovery so old standbys cannot be adopted again.
  await retireWarmSessions({
    repoStore, sessionManager, chatHistoryManager, usageManager, presentStore,
  });
  clearUnrecordedRepoAddresses(sessionManager);

  const { containerManager, dockerProxyServer, sessionImages } = await setupContainerManager({
    deps, isTestMode, credentialsDir, stateDir, sessionManager, runtimeMode, resolveEgressConfig,
    gpuAccess: () => credentialStore.getDeclaredSetting("advanced.sessionGpu"),
  });

  // Restore untrusted network identities before requests can mistake plugin callers for browsers.
  if (containerManager) {
    await registerExistingPluginNetworks(
      containerManager.dockerClient,
      [PLUGIN_CLI_NETWORK, PLUGIN_INSTALL_NETWORK],
    );
  }

  const dockerForStats = containerManager ? createDockerClient() : null;

  const getBareCacheDir = createBareCacheDirHelper(stateDir);
  const getDepCacheDir = createDepCacheDirHelper(stateDir);

  const marketplaceStore = new MarketplaceStore(databaseManager);
  marketplaceStore.seedIfMissing({
    id: "claude-plugins-official",
    source: { kind: "github", ownerRepo: "anthropics/claude-plugins-official" },
    agentId: "claude",
    autoUpdate: true,
  });
  marketplaceStore.seedIfMissing({
    id: "openai-curated",
    source: { kind: "github", ownerRepo: "openai/plugins" },
    agentId: "codex",
    autoUpdate: true,
  });

  const { sseClients, sseBroadcast } = createSSE();

  const logStore = new LogStore(sessionsRoot);
  const { getLogBuffer, clearLogBuffer, removeLogBuffer, broadcastLog } = createLogBuffer(logStore);
  const removeSessionLogs = (sid: string): void => {
    logStore.remove(sid);
    removeLogBuffer(sid);
  };

  const oomBreaker = createOomCircuitBreaker();

  const loopDetector = createSessionLoopDetector();

  // One entry point for background work that must run a harness (docs/299 phase 4).
  // Container mode spawns into the always-on cleanup container; local mode, which
  // has no container manager at all, runs the same adapter from here.
  const cleanupContainer = containerManager && !isTestMode
    ? new CleanupContainerManager({ containerManager, sessionsRoot, credentialsDir })
    : null;
  const backgroundHarnessRunner: BackgroundHarnessRunner | null = cleanupContainer
    ?? (localAgentFactory
      ? new LocalBackgroundHarnessRunner({
          agentFactory: localAgentFactory,
          credentialsDir,
          sessionId: CLEANUP_CONTAINER_SESSION_ID,
        })
      : null);

  // docs/324-scheduled-sessions — inside the workspace volume, outside the session tree.
  const scheduleNotes = new ScheduleNotes(path.join(workspaceDir, "schedules"));
  const scheduleStore = new ScheduleStore(databaseManager);

  const effectiveRunnerFactory = buildRunnerFactory({
    deps, containerManager, credentialsDir, sessionManager, runtimeMode, broadcastLog,
    oomBreaker, presentStore, chatHistoryManager, credentialStore,
    ...(localAgentFactory ? { localAgentFactory } : {}),
    providerAccountManager,
    runNotesDir: (run) => mountableRunDir({ store: scheduleStore, notes: scheduleNotes }, run),
  });

  const serviceManagers = new Map<string, ServiceManager>();
  const composeStopPromises = new Map<string, Promise<void>>();
  const composeWarnings = new Map<string, string>();
  const composeNotConfigured = new Set<string>();

  const announcePreviewsStopped = (sessionId: string): void => {
    sseBroadcast("session_previews_stopped", { sessionId });
  };
  const stopRetainedStack = (sessionId: string): Promise<void> => stopRetainedStackOf(
    { serviceManagers, composeStopPromises, containerManager, onPreviewsStopped: announcePreviewsStopped },
    sessionId,
  );

  containerManager?.on("container_destroyed", (sessionId, previewsStopped) => {
    if (previewsStopped) announcePreviewsStopped(sessionId);
    // The agent can be the last container on the network of a stack that stopped before it (docs/091).
    releaseSessionNetworkQueued(
      containerManager.dockerClient, sessionId, () => serviceManagers.has(sessionId),
    );
  });
  if (containerManager) announceEgressOnContainerStart(containerManager, sseBroadcast);

  const latestMemoryStats: { value: DockerMemoryStats | null } = { value: null };
  const latestHostCpu: { value: HostCpuStats | null } = { value: null };

  const registryHolder: { ref: SessionRunnerRegistry | null } = { ref: null };
  if (containerManager) {
    announceGpuOnContainerStart({
      containerManager,
      getRunner: (sessionId) => registryHolder.ref?.get(sessionId),
      chatHistory: chatHistoryManager,
      sessionManager,
    });
  }
  // docs/333-idle-compaction — built once the registry exists; the enforcer reads it at call time.
  const idleCompactionRef: { ref: IdleCompaction | null } = { ref: null };
  // Reuse the enforcer: its state prevents repeated reclaim against a stale memory reading.
  let idleEnforcer: (() => void) | null = null;
  const enforceIdleContainerLimit = () => {
    if (!registryHolder.ref) return;
    idleEnforcer ??= createIdleEnforcer({
      containerManager,
      runnerRegistry: registryHolder.ref,
      sessionManager,
      getMemoryStats: () => latestMemoryStats.value,
      services: {
        liveSessions: () => [...serviceManagers.keys()],
        has: (sessionId) => serviceManagers.has(sessionId),
        stop: (sessionId) => {
          const mgr = serviceManagers.get(sessionId);
          if (!mgr) return;
          serviceManagers.delete(sessionId);
          // Drop browser iframes only after Compose stops successfully.
          trackComposeStop(composeStopPromises, sessionId, mgr, {
            onStopped: () => announcePreviewsStopped(sessionId),
          });
        },
      },
      sseBroadcast,
      broadcastLog,
      poolWarmSessionIds: () => new Set(
        repoStore.list().flatMap((repo) => (repo.warmSessionId ? [repo.warmSessionId] : [])),
      ),
      idleCompaction: {
        isWaiting: (sessionId) => idleCompactionRef.ref?.isWaiting(sessionId) ?? false,
        fire: (sessionId) => idleCompactionRef.ref?.fire(sessionId) ?? Promise.resolve(),
        wokenSessions: () => idleCompactionRef.ref?.wokenSessions() ?? new Map(),
        forgetWoken: (sessionId) => idleCompactionRef.ref?.forgetWoken(sessionId),
        isStarting: (sessionId) => idleCompactionRef.ref?.isStarting(sessionId) ?? false,
      },
    });
    idleEnforcer();
  };

  const effectiveGenerateText: GenerateText = deps.generateText ?? makeNonTurnGenerateText({
    credentialStore,
    providerAccountManager,
    getRunnerRegistry: () => registryHolder.ref ?? undefined,
    ensureAgentTokenFresh: (...args) => ensureAgentTokenFresh(...args),
    chatHistoryManager,
    usageManager,
    ...(credentialsDir ? { credentialsDir } : {}),
    fallback: (prompt, cwd, opts) => generateText(prompt, cwd, opts),
  });

  // Internal and host paths refer to the same secrets directory in different mount namespaces.
  const dockerSecretsConfig = process.env.SHIPIT_SECRETS_INTERNAL_DIR
    ? {
      internalDir: process.env.SHIPIT_SECRETS_INTERNAL_DIR,
      ...(process.env.SHIPIT_SECRETS_HOST_DIR ? { hostDir: process.env.SHIPIT_SECRETS_HOST_DIR } : {}),
      entrypointSourcePath: process.env.SHIPIT_SECRETS_ENTRYPOINT
        ?? "/usr/local/share/shipit/secrets-entrypoint.sh",
    }
    : undefined;

  // Keep service secrets outside the agent's workspace mount.
  const serviceEnvDir = process.env.SHIPIT_SERVICE_ENV_DIR
    ?? path.join(stateDir, "service-env");
  // The confined Compose containers bind these by their Docker-host paths (docs/318).
  const composeHelperConfig: ComposeHelperConfig = {
    registryLoginDir: composeRegistryLoginDir(stateDir),
    ...(process.env.SHIPIT_SERVICE_ENV_HOST_DIR
      ? { serviceEnvHostDir: process.env.SHIPIT_SERVICE_ENV_HOST_DIR }
      : {}),
  };
  const projectComposeAccess = deps.projectComposeAccess ?? ((sessionId: string, workspaceDir: string) => projectComposeAccessFor(
    sessionId, workspaceDir, { containerManager, serviceEnvDir, composeHelperConfig, sessionManager, repoStore },
  ));

  const prStatusPollerRef: { ref: PrStatusPoller | null } = { ref: null };
  const releaseStatusPollerRef: { ref: ReleaseStatusPoller | null } = { ref: null };

  // Pushes must survive runner disposal, so the scheduler belongs to the process.
  const autoPushScheduler = createAutoPushScheduler({
    debounceMs: autoPushDebounceMs,
    githubAuthManager,
    getRunner: (sessionId) => registryHolder.ref?.get(sessionId) ?? null,
    broadcastLog,
    chatHistory: chatHistoryManager,
    sessionManager,
    notifyAutoPush: (sessionId) => prStatusPollerRef.ref?.notifyAutoPush(sessionId),
    destructiveGitGuarded: (sessionId) => Boolean(sessionManager.get(sessionId)?.mergedHeadSha),
  });

  const mergeWatchManagerRef: { ref: MergeWatchManager | null } = { ref: null };
  // Set before the restart reattach below, which rebinds a scheduled run's first turn.
  const scheduleRunnerRef: { ref: ScheduleRunner | null } = { ref: null };
  const doneMarksRef: { ref: SessionDoneMarks | null } = { ref: null };
  const issueRuleStarterRef: { ref: IssueRuleStarter | null } = { ref: null };

  const claudeOAuthRefresherRef: { ref: ClaudeOAuthRefresher | null } = { ref: null };
  const codexOAuthRefresherRef: { ref: CodexOAuthRefresher | null } = { ref: null };
  // The refresher is made later, so each nudge reads the holder when it runs.
  const nudgeOAuthRefresh = (
    holder: { ref: Pick<ClaudeOAuthRefresher | CodexOAuthRefresher, "refreshNow"> | null },
    logPrefix: string,
  ) => (): void => {
    holder.ref?.refreshNow().catch((err: unknown) => {
      console.error(`[${logPrefix}] nudge failed:`, err);
    });
  };
  const nudgeClaudeOAuthRefresh = nudgeOAuthRefresh(claudeOAuthRefresherRef, "claude-oauth-refresh");
  const nudgeCodexOAuthRefresh = nudgeOAuthRefresh(codexOAuthRefresherRef, "codex-oauth-refresh");
  const agentAuthRequiredHooks = new Map<AgentId, () => void>();
  agentAuthRequiredHooks.set("claude", nudgeClaudeOAuthRefresh);
  agentAuthRequiredHooks.set("codex", nudgeCodexOAuthRefresh);
  // docs/340 — an OpenCode account can be a Claude login, which Claude's refresher owns.
  const refresherHarnessFor = (agentId: AgentId, accountId?: string): AgentId =>
    accountOwnerHarness(accountId
      ? accountCredentialHarness(agentId, credentialStore.getCredentialRoute(accountId)?.serviceId)
      : agentId);
  const onAgentAuthRequired = (agentId: AgentId, accountId?: string): void => {
    agentAuthRequiredHooks.get(refresherHarnessFor(agentId, accountId))?.();
  };
  const ensureTokenFreshHooks = new Map<
    AgentId,
    (accountId?: string, opts?: { force?: boolean }) => Promise<boolean>
  >();
  ensureTokenFreshHooks.set("claude", async (accountId?: string, opts?: { force?: boolean }): Promise<boolean> => {
    const r = claudeOAuthRefresherRef.ref;
    if (!r) return false;
    try {
      return await r.ensureFresh(accountId, opts);
    } catch (err) {
      console.error("[claude-oauth-refresh] ensureFresh failed:", err);
      return false;
    }
  });
  ensureTokenFreshHooks.set("codex", async (accountId, opts) => {
    if (!accountId) return false;
    return codexOAuthRefresherRef.ref?.ensureFresh(accountId, opts) ?? false;
  });
  const ensureAgentTokenFresh = async (
    agentId: AgentId,
    accountId?: string,
    opts?: { force?: boolean },
  ): Promise<boolean> => {
    const hook = ensureTokenFreshHooks.get(refresherHarnessFor(agentId, accountId));
    return hook ? hook(accountId, opts) : true;
  };
  const readSystemPromptApp = (scope: SystemPromptScope): Promise<string | undefined> =>
    globalSystemPromptForTurn(workspaceDir, scope);

  const agentRuntime = buildAgentRuntime({
    authManager,
    codexAuthManager,
    xaiAuthManager,
    antigravityAuthManager,
    ...(providerAccountManager ? { providerAccountManager } : {}),
  });
  const { authManagers, limitsProviders, runParamsPreps } = agentRuntime;

  providerAccountManager.attachAuthManagers(authManagers);

  // Serialize shared-cache fetches: recovery can delete and clone the cache again.
  const cacheOps = new Map<string, Promise<void>>();
  const fetchPluginRepo = createPluginRepoFetcher({ authority: githubAuthManager, createRepoGit });
  const pluginInstallHook = (sessionId: string, workspaceDir: string): PluginInstallHook | undefined => {
    if (!containerManager) return undefined;
    let sessionStateDir: string;
    try {
      sessionStateDir = sessionStateDirForWorkspace(workspaceDir);
    } catch {
      return undefined;
    }
    return createPluginInstallRunner({
      docker: containerManager.dockerClient,
      image: containerManager.workerImageName,
      sessionId,
      stateDir: sessionStateDir,
      depStoreDir: stateDir,
      stackName: process.env.DOCKER_STACK,
      egress: () => containerManager.pluginEgressPolicy(sessionId),
      ...(containerManager.workspaceVolumeName
        ? { workspaceVolume: containerManager.workspaceVolumeName, stateRoot: stateDir }
        : {}),
    });
  };
  const pluginActivationDeps = (
    sessionId: string,
    workspaceDir: string,
    onSettled?: (id: string) => void,
  ) => {
    const runInstall = pluginInstallHook(sessionId, workspaceDir);
    const beginGenerationDeletion = containerManager
      ? createGenerationDeletionLease({ docker: containerManager.dockerClient, sessionId })
      : undefined;
    const remoteUrl = sessionManager.get(sessionId)?.remoteUrl;
    return {
      getBareCacheDir,
      pinStorePath: pinStorePath(stateDir),
      ...(onSettled ? { onSettled } : {}),
      ...(runInstall ? { runInstall } : {}),
      ...(beginGenerationDeletion ? { beginGenerationDeletion } : {}),
      validateStaged: createStagedGenerationGate({
        workspaceDir,
        containEgress: () => containerManager?.isEgressContained(sessionId) ?? false,
        projectCompose: projectComposeAccess(sessionId, workspaceDir),
      }),
      ...(remoteUrl ? { consumerKey: remoteUrl } : {}),
      ensureCache: (cacheDir: string, repoUrl: string) => {
        const previous = cacheOps.get(cacheDir) ?? Promise.resolve();
        // eslint-disable-next-line no-restricted-syntax -- chaining a serial queue in a sync factory
        const next = previous
          .catch(() => undefined)
          .then(() => fetchPluginRepo(cacheDir, repoUrl));
        cacheOps.set(cacheDir, next.catch(() => undefined));
        return next;
      },
    };
  };

  const activatePluginRepos = (
    sessionId: string,
    workspaceDir: string,
    onSettled?: (id: string) => void,
  ): void => {
    const deps = pluginActivationDeps(sessionId, workspaceDir, onSettled);
    void activateDeclaredPlugins(sessionId, workspaceDir, deps, deps.consumerKey)
      .catch((err: unknown) => {
        console.warn(`[plugins:${sessionId}] activation failed:`, err);
      });
  };

  const pluginDockerDesktop = containerManager ? dockerDesktopCheck(containerManager.dockerClient) : undefined;
  const resolvePluginServices = (
    sessionId: string,
    workspaceDir: string,
  ): Promise<PluginComposeService[]> =>
    resolveSessionPluginServices(sessionId, workspaceDir, {
      ...(containerManager ? { docker: containerManager.dockerClient } : {}),
      depStoreDir: stateDir,
      ...(containerManager?.workspaceVolumeName
        ? { workspaceVolume: containerManager.workspaceVolumeName, stateRoot: stateDir }
        : {}),
      ...(pluginDockerDesktop ? { isDockerDesktop: pluginDockerDesktop } : {}),
      containEgress: containerManager?.isEgressContained(sessionId) ?? false,
      stackName: process.env.DOCKER_STACK,
      projectCompose: projectComposeAccess(sessionId, workspaceDir),
    });

  const refreshPluginReposForSession = async (
    sessionId: string,
    workspaceDir: string,
    repoName?: string,
    force?: boolean,
  ): Promise<PluginRefreshResult> => {
    const remoteUrl = sessionManager.get(sessionId)?.remoteUrl;
    if (remoteUrl && !repoStore.isTrusted(remoteUrl)) {
      return {
        rows: [],
        error: "This repository is not trusted yet, so ShipIt will not fetch or run "
          + "anything a plugin repository declares. Trust it in the UI first.",
      };
    }
    const runner = registryHolder.ref?.get(sessionId);
    // Also re-link the worker's plugin generation and skills after refresh.
    const onSettled = runner
      ? emitPluginReposUpdated(runner, { sessionManager, serviceManagers, resolvePluginServices })
      : undefined;
    return await refreshPluginRepos(
      sessionId,
      workspaceDir,
      pluginActivationDeps(sessionId, workspaceDir, onSettled),
      repoName,
      force,
    );
  };

  const runPluginCommandForSession = !containerManager
    ? undefined
    : async (
      sessionId: string,
      workspaceDir: string,
      request: PluginCliRequest,
    ): Promise<PluginCliResult> => {
      const remoteUrl = sessionManager.get(sessionId)?.remoteUrl ?? null;
      if (remoteUrl && !repoStore.isTrusted(remoteUrl)) {
        return {
          error: "This repository is not trusted yet, so ShipIt will not run anything a plugin "
            + "repository declares. Trust it in the UI first.",
          exitCode: 126,
          stdout: "",
          stderr: "",
        };
      }
      return await runPluginCommand(
        {
          docker: containerManager.dockerClient,
          image: containerManager.workerImageName,
          sessionId,
          workspaceDir,
          consumerRepoUrl: remoteUrl,
          secretStore,
          // Archived rows still exist, but their mounts can be removed.
          isCancelled: () => {
            const live = sessionManager.get(sessionId);
            return !live || live.userArchived === true;
          },
          depStoreDir: stateDir,
          stackName: process.env.DOCKER_STACK,
          egress: () => containerManager.pluginEgressPolicy(sessionId),
          overlayDepDirs: async () => {
            const live = sessionManager.get(sessionId);
            if (!live || !isOverlayEligible(live)) return [];
            return containerManager.resolveSiblingOverlayDepDirs({
              sessionId,
              workspaceDir,
              session: live,
            });
          },
          ...(containerManager.workspaceVolumeName
            ? { workspaceVolume: containerManager.workspaceVolumeName, stateRoot: stateDir }
            : {}),
        },
        request,
      );
    };

  // A pnpm repo's base is BUILT here, not pulled from the session (docs/276 section 5). Without a
  // container manager there is no Docker to build in, so a pnpm session installs privately.
  const buildPnpmBase: OverlayPublishDeps["buildPnpmBase"] = containerManager
    ? (req) =>
        buildVerifiedPnpmBase(
          {
            docker: containerManager.dockerClient,
            image: containerManager.workerImageName,
            stateDir,
            stackName: process.env.DOCKER_STACK,
            ...(containerManager.workspaceVolumeName
              ? { workspaceVolume: containerManager.workspaceVolumeName, stateRoot: stateDir }
              : {}),
          },
          req,
        )
    : undefined;

  const publishOverlayBases = async ({ runner, session, installOk, installCommands }: {
    runner: ContainerSessionRunner;
    session: SessionInfo;
    installOk: boolean;
    installCommands?: string[];
  }): Promise<DepDirPublishOutcome[]> => {
    if (!isOverlayEnabled() || !session.remoteUrl) return [];
    await runner.whenWorkerReady();
    // Disposal also resolves whenWorkerReady.
    if (runner.disposed) return [];

    const controller = new AbortController();
    const onDisposed = (): void => controller.abort(new Error("session runner disposed"));
    runner.on("disposed", onDisposed);
    try {
      return await publishDepDirOverlayBases(
        { session, workerUrl: runner.getWorkerUrl(), installOk, installCommands, signal: controller.signal },
        { stateDir, createRepoGit, getBareCacheDir, ...(buildPnpmBase ? { buildPnpmBase } : {}) },
      );
    } finally {
      runner.off("disposed", onDisposed);
    }
  };

  const markSessionAccountExhausted = (sessionId: string, until: number, capturedRouteId?: string): void => {
    // Attribute exhaustion only to the turn's captured route.
    const routeId = capturedRouteId;
    if (!routeId) return;
    const account = providerAccountManager?.getByRouteId(routeId);
    if (account) {
      const marked = providerAccountManager?.markAccountExhausted(account.serviceId, routeId, until);
      if (marked) {
        console.log(
          `[quota] account ${routeId} reported exhausted by session `
          + `${sessionId}; benched until ${new Date(until).toISOString()}`,
        );
      }
      return;
    }
    const benched = credentialStore.markCredentialRouteExhausted(routeId, until);
    if (benched) {
      console.log(
        `[quota] ${benched.serviceId}:${benched.billingMode} credential ${benched.id} reported exhausted `
        + `by session ${sessionId}; benched until ${new Date(until).toISOString()}`,
      );
    }
  };

  const markCredentialRouteAuthFailed = (routeId: string): void => {
    if (!credentialStore.markCredentialRouteAuthFailed(routeId)) return;
    console.log(`[auth] credential ${routeId} refused a turn; marked auth_failed`);
    sseBroadcast("credential_routes", { routes: listCredentialRoutesForWire(credentialStore) });
  };

  const clearCredentialRouteAuthFailed = (routeId: string): void => {
    if (!credentialStore.clearCredentialRouteAuthFailed(routeId)) return;
    console.log(`[auth] credential ${routeId} authenticated a turn; cleared auth_failed`);
    sseBroadcast("credential_routes", { routes: listCredentialRoutesForWire(credentialStore) });
  };

  const agentMergeClaims = new AgentMergeClaimStore(databaseManager);
  // A second handle over the same table as the routes' own: the store holds a
  // database and no state, and a turn needs it before the route layer exists.
  const settingsProposals = new SettingsProposalStore(databaseManager);
  const scheduleProposals = new ScheduleProposalStore(databaseManager);
  const scheduleNotesRequests = new ScheduleNotesRequestStore(databaseManager);
  // Its rows reference `sessions`, so it uses the session manager's database.
  const sessionInboxStore = new SessionInboxStore(sessionManager.database);
  const sessionInboxRef: { ref: SessionInbox | null } = { ref: null };
  // docs/354-session-timers — a disarm and its notice are one transaction, so they share the database.
  const timerStore = new SessionTimerStore(sessionManager.database);
  const disarmNotices = new DisarmNoticeStore(sessionManager.database);
  const timerRunnerRef: { ref: TimerRunner | null } = { ref: null };
  // The links reference `sessions`, and a hand-over writes the inbox and the rule in one transaction.
  const issueTriggers: IssueTriggers = {
    links: new IssueSessionStore(sessionManager.database),
    rules: new IssueRuleStore(sessionManager.database),
    proposals: new IssueRuleProposalStore(sessionManager.database),
  };
  const hasRepo = (repoUrl: string): boolean => repoStore.get(repoUrl) !== undefined;
  issueTriggers.links.setChangeListener(() => sseBroadcast("issue_sessions", { links: issueTriggers.links.list() }));
  issueTriggers.rules.setChangeListener(() =>
    sseBroadcast("issue_rules", { rules: listIssueRules({ rules: issueTriggers.rules, hasRepo }) }));

  const quotaContinuationRef: { ref: QuotaContinuationManager | null } = { ref: null };
  const restoreWorkspace = (sessionId: string) =>
    restoreSessionWorkspace(
      sessionManager, createRepoGit, getBareCacheDir, githubAuthManager, repoStore, sessionId,
    );
  // Resolves the registry at call time: it is built below, with this step wired into it.
  const runRequestedRestartForTurn = async (turn: RequestedRestartTurn): Promise<void> => {
    const registry = registryHolder.ref;
    if (!registry) return;
    await runRequestedRestart({
      sessionManager,
      runnerRegistry: registry,
      defaultAgentId,
      credentialsDir,
      credentialStore,
      providerAccountManager,
      containerManager,
      restoreWorkspace,
      quotaContinuation: quotaContinuationRef.ref ?? undefined,
    }, turn);
  };
  const runRequestedCompactionForTurn = async (turn: RequestedRestartTurn): Promise<void> => {
    const registry = registryHolder.ref;
    if (!registry) return;
    await runRequestedCompaction({
      sessionManager,
      runnerRegistry: registry,
      chatHistoryManager,
      isEnabled: () => credentialStore.getAgentCompaction(),
      getContextTokens: (id) => usageManager.latestContextTokens(id, chatHistoryManager.latestCompactionCard(id)),
      getCompactionMinimum: () => credentialStore.getCompactionMinContextTokens(),
    }, turn);
  };

  const reportStoppedBackgroundJobsForTurn = async (report: StoppedBackgroundJobsReport): Promise<void> => {
    const registry = registryHolder.ref;
    if (!registry) return;
    await reportStoppedBackgroundJobs({
      sessionManager,
      runnerRegistry: registry,
      chatHistoryManager,
      defaultAgentId,
      credentialsDir,
      credentialStore,
      providerAccountManager,
      containerManager,
      restoreWorkspace,
      quotaContinuation: quotaContinuationRef.ref ?? undefined,
    }, report);
  };

  const runnerRegistry = createRunnerRegistry({
    effectiveRunnerFactory, sessionManager, repoStore, createGitManager,
    githubAuthManager, agentFactory, chatHistoryManager,
    autoPushScheduler, sseBroadcast, enforceIdleContainerLimit,
    getDepCacheDir, serviceManagers, composeStopPromises, composeWarnings, composeNotConfigured, containerManager,
    credentialStore, secretStore, runtimeMode, broadcastLog,
    usageManager, runParamsPreps,
    markSessionAccountExhausted,
    getQuotaContinuation: () => quotaContinuationRef.ref ?? undefined,
    runRequestedRestart: runRequestedRestartForTurn,
    runRequestedCompaction: runRequestedCompactionForTurn,
    reportStoppedBackgroundJobs: reportStoppedBackgroundJobsForTurn,
    markCredentialRouteAuthFailed,
    clearCredentialRouteAuthFailed,
    onAgentAuthRequired,
    ensureAgentTokenFresh,
    publishOverlayBases,
    activatePluginRepos,
    resolvePluginServices,
    settingsProposals,
    scheduleProposals,
    scheduleNotesRequests,
    issueTriggers,
    sessionInboxStore,
    getSessionInbox: () => sessionInboxRef.ref ?? undefined,
    disarmNotices,
    getTimerRunner: () => timerRunnerRef.ref ?? undefined,
    getMergeWatchManager: () => mergeWatchManagerRef.ref ?? undefined,
    scheduledRuns: { store: scheduleStore, notes: scheduleNotes },
    logStore,
    ...(dockerSecretsConfig ? { dockerSecretsConfig } : {}),
    serviceEnvDir,
    composeHelperConfig,
    ...(sessionImages ? { sessionImages } : {}),
    ...(credentialsDir ? { credentialsDir } : {}),
    ...(providerAccountManager ? { providerAccountManager } : {}),
    readSystemPrompt: readSystemPromptApp,
    generateText: effectiveGenerateText,
    getPrStatusPoller: () => prStatusPollerRef.ref ?? undefined,
    getReleaseStatusPoller: () => releaseStatusPollerRef.ref ?? undefined,
    rebindDelivery: (deliveryId: string) =>
      mergeWatchManagerRef.ref?.rebindDelivery(deliveryId) ?? scheduleRunnerRef.ref?.rebindDelivery(deliveryId),
    onTurnEnd: (end: TurnEnd) => {
      scheduleRunnerRef.ref?.noteTurnEnd(end);
      issueRuleStarterRef.ref?.noteTurnEnd(end);
    },
    onRunnerSettled: (sessionId: string) => {
      scheduleRunnerRef.ref?.decideRunFinished(sessionId);
      doneMarksRef.ref?.onRunnerSettled(sessionId);
    },
    getAutoConflictResolveManager: () => prStatusPollerRef.ref?.autoConflictResolveManager,
    isAgentMergeInFlight: (sessionId: string) => agentMergeClaims.isMergeInFlight(sessionId),
    reconcileAgentMergeClaimsFor: (sessionId: string) => {
      void reconcileAgentMergeClaims({
        claims: agentMergeClaims,
        sessionManager,
        chatHistoryManager,
        ...(prStatusPollerRef.ref ? { prStatusPoller: prStatusPollerRef.ref } : {}),
        ...(registryHolder.ref ? { runnerRegistry: registryHolder.ref } : {}),
      }, { sessionId }).catch((err: unknown) => {
        console.error(`[agent-merge] end-of-turn reconciliation for ${sessionId} failed:`, err);
      });
    },
  });
  registryHolder.ref = runnerRegistry;
  sessionManager.setAgentWorkingTest((sessionId) => isAgentWorking(runnerRegistry.get(sessionId)));

  const idleCompaction = new IdleCompaction({
    isEnabled: () => credentialStore.getIdleCompaction(),
    getCompactionMinimum: () => credentialStore.getCompactionMinContextTokens(),
    defaultAgentId,
    sessionManager,
    usageManager,
    chatHistoryManager,
    runnerRegistry,
    containerManager,
    wake: (session) => bootSessionRunner(
      { sessionManager, runnerRegistry, defaultAgentId, containerManager, restoreWorkspace },
      session,
    ),
    ...(credentialsDir ? {
      nextTurnRouteId: (session: SessionInfo, agentId: AgentId, runner: SessionRunnerInterface | undefined) => nextTurnRouteId(
        agentId,
        session,
        { credentialsDir, credentialStore, ...(providerAccountManager ? { providerAccountManager } : {}) },
        runner,
        usageManager.lastTurnCredentialRouteId(session.id),
      ),
    } : {}),
    hasPreview: (sessionId) => serviceManagers.has(sessionId),
  });
  idleCompactionRef.ref = idleCompaction;
  // Before any turn can end: an adopted turn's result arms a deadline too.
  usageManager.onAnchoredTurn((turn) => idleCompaction.arm(turn));

  const repoPrefetcher: RepoPrefetcher | null = isTestMode ? null : createRepoPrefetcher({
    repoStore, getBareCacheDir, createRepoGit, githubAuthManager,
    notices: new RepoNoticeReporter(repoStore, sseBroadcast),
  });
  repoPrefetcher?.start();

  const drainQueueForSession = (sessionId: string): void => {
    const runner = runnerRegistry.get(sessionId);
    if (!runner) return;
    releaseQueuedTurn(runner);
  };

  const quotaContinuationManager = new QuotaContinuationManager({
    sessionManager,
    runnerRegistry,
    chatHistoryManager,
    defaultAgentId,
    credentialsDir,
    credentialStore,
    providerAccountManager,
    containerManager,
    transientRetryEnabled: () => credentialStore.getRetryTransientProviderErrors(),
    // One row, patched in both of the client's lists: an open session can be past the sidebar's cap.
    onTransientRetryChanged: (id) => sseBroadcast("session_transient_retry", {
      sessionId: id,
      transientRetryAt: sessionManager.get(id)?.transientRetryAt ?? null,
    }),
    restoreWorkspace,
  });
  quotaContinuationRef.ref = quotaContinuationManager;

  const sessionInbox = new SessionInbox({
    store: sessionInboxStore,
    sessionManager,
    runnerRegistry,
    defaultAgentId,
    credentialsDir,
    credentialStore,
    providerAccountManager,
    containerManager,
    restoreWorkspace,
    probeLiveWork: (sessionId) => workerHasLiveWork(containerManager, sessionId),
  });
  sessionInboxRef.ref = sessionInbox;
  agentMergeClaims.setAgentInbox(sessionInbox);

  const mergeWatchManager = new MergeWatchManager({
    sessionManager,
    runnerRegistry,
    chatHistoryManager,
    sessionInbox,
    defaultAgentId,
    credentialsDir,
    credentialStore,
    providerAccountManager,
    containerManager,
    restoreWorkspace,
  });
  mergeWatchManagerRef.ref = mergeWatchManager;

  const prStatusPoller = createPrStatusPoller({
    deps, githubAuthManager, sessionManager, sseBroadcast, browserConnected: () => sseClients.size > 0,
    runnerRegistry, defaultAgentId, createRepoGit, createGitManager, getBareCacheDir,
    mergeWatchManager,
    ...(repoPrefetcher ? { onRepoMainAdvanced: (url: string) => repoPrefetcher.prefetchRepo(url) } : {}),
    chatHistoryManager,
    credentialStore,
    drainQueueForSession,
    autoPushScheduler,
    agentMergeClaims,
    issueTriggers,
    workAfterRestart: (sessionId) => workAfterRestart(containerManager, sessionId),
  });
  prStatusPollerRef.ref = prStatusPoller;

  mergeWatchManager.setPrStatusLookup((id) => prStatusPoller.getStatus(id));
  mergeWatchManager.setPrStatusRefresh((id) => prStatusPoller.forceRefreshSession(id, { waitForMissingVerify: true }));

  const sessionTimers: SessionTimersDeps = {
    timers: timerStore, disarmNotices, sessionManager, chatHistoryManager, runnerRegistry,
  };
  const armedItems = new ArmedItems({
    ...sessionTimers, runnerRegistry, claims: agentMergeClaims, mergeWatchManager,
  });
  const doneMarks = new SessionDoneMarks({
    sessionManager, runnerRegistry, createGitManager, sseBroadcast,
    workAfterRestart: (sessionId) => workAfterRestart(containerManager, sessionId),
    hasUnreadMessages: (sessionId) => sessionInboxStore.unread(sessionId).length > 0,
    hasUndecidedCard: (sessionId) => chatHistoryManager.hasUndecidedProposal(sessionId)
      || [settingsProposals, scheduleProposals, scheduleNotesRequests, issueTriggers.proposals]
        .some((cards) => cards.hasUnresolved(sessionId)),
  });
  doneMarksRef.ref = doneMarks;
  sessionManager.setDoneMarkEndedListener((sessionId, wasMarked) => {
    doneMarks.cancelRequest(sessionId);
    if (wasMarked) sseBroadcast("session_list", { sessions: sessionManager.list() });
  });
  sessionManager.setArmedListener((sessionId) => armedItems.changed(sessionId));
  agentMergeClaims.setChangeListener((sessionId) => armedItems.changed(sessionId));
  timerStore.setChangeListener((sessionId, nextDueChanged) => {
    armedItems.changed(sessionId);
    timerRunnerRef.ref?.onTimersChanged();
    if (!nextDueChanged) return;
    sseBroadcast("session_list", { sessions: sessionManager.list() });
    // A run with an armed timer is not finished; without one, that is decided again.
    scheduleRunnerRef.ref?.decideRunFinished(sessionId);
  });
  sessionManager.setArchiveListener((sessionId) => issueTriggers.links.releaseSession(sessionId));
  sessionManager.setArchiveWrites((sessionId) => disarmAllSessionTimers(sessionTimers, sessionId));
  const timerRunner = new TimerRunner({
    timers: timerStore,
    sessionManager,
    runnerRegistry,
    defaultAgentId,
    credentialsDir,
    credentialStore,
    providerAccountManager,
    containerManager,
    restoreWorkspace,
    liveSteering: () => credentialStore.getLiveSteering(),
    probeUnseenTurn: async (sessionId) =>
      unprobedAfterRestart.has(sessionId) && await workerHasLiveTurn(containerManager, sessionId),
  });
  timerRunnerRef.ref = timerRunner;
  const releaseStatusPoller = new ReleaseStatusPoller({
    githubAuth: githubAuthManager,
    onCard: (card) => {
      chatHistoryManager.upsertReleaseCard(card.sessionId, card);
      runnerRegistry
        .get(card.sessionId)
        ?.emitMessage({ type: "release_card", sessionId: card.sessionId, card });
    },
    runnerRegistry,
    isSessionLive: (sessionId) => {
      const session = sessionManager.get(sessionId);
      return session !== undefined && !session.userArchived;
    },
  });
  releaseStatusPollerRef.ref = releaseStatusPoller;
  releaseStatusPoller.restore(
    chatHistoryManager.listReleaseCards(),
    (sessionId) => sessionManager.get(sessionId)?.remoteUrl,
  );

  let limitsRegistry: LimitsRegistry | null = null;

  wireEventHandlers({
    authManagers,
    githubAuthManager, agentRegistry,
    providerAccountManager,
    sseBroadcast, credentialsDir, sessionManager,
    credentialStore,
    onCredentialReplaced: (agentId, accountId) => {
      const provider = limitsProviders.get(agentId);
      if (!provider) return;
      limitsRegistry?.markSignedOut(limitsModeKey(provider), accountId);
    },
    hasLiveAgent: (sessionId) => sessionHasLiveAgent(runnerRegistry, sessionId),
  });

  if (!isTestMode) {
    const repushOAuthAccountToken = (logPrefix: string) => createOAuthAccountRepush({
      credentialsDir,
      listSessions: () => sessionManager.list(),
      hasLiveAgent: (sessionId) => sessionHasLiveAgent(runnerRegistry, sessionId),
    }, logPrefix);
    const accountStatusDeps = { providerAccountManager, agentRegistry, sseBroadcast, credentialStore };
    const markUnauthenticated = (agentId: AgentId, accountId: string) =>
      markProviderAccountUnauthenticated({ agentId, accountId, ...accountStatusDeps });
    const markReauthenticated = (agentId: AgentId, accountId: string) =>
      markProviderAccountReauthenticated({ agentId, accountId, ...accountStatusDeps });
    const refresher = new ClaudeOAuthRefresher({
      credentialsDir,
      providerAccountManager,
      repushAccountToken: repushOAuthAccountToken("claude-oauth-refresh"),
      sseBroadcast,
      runtimeMode,
    });
    claudeOAuthRefresherRef.ref = refresher;
    // Local mode keeps naming in the account root, where its turn CLIs run as well.
    if (runtimeMode === "containerized") {
      providerAccountManager.attachClaudeCredentialCopy((accountId, run) => refresher.runInPrivateCopy(accountId, run));
    }
    refresher.start();
    refresher.on("account_unauthenticated", (accountId: string) => { markUnauthenticated("claude", accountId); });
    refresher.on("account_reauthenticated", (accountId: string) => { markReauthenticated("claude", accountId); });
    // After `wireEventHandlers`' own listener, which can refuse the sign-in and remove its credentials:
    // a refresh before that could copy them into sessions.
    authManager.on("complete", () => {
      refresher.refreshNow().catch((err: unknown) => {
        console.error("[claude-oauth-refresh] post-auth refresh failed:", err);
      });
    });

    const codexRefresher = new CodexOAuthRefresher({
      credentialsDir,
      providerAccountManager,
      repushAccountToken: repushOAuthAccountToken("codex-oauth-refresh"),
      sseBroadcast,
      runtimeMode,
    });
    // Reattach durable consumers before the owner can publish a new token.
    for (const session of sessionManager.listAll()) {
      const home = perSessionCredentialsDir(credentialsDir, session.id);
      const sourceForAccount = (id: string) => providerAccountManager.resolveCredentialRoot("codex", id);
      restoreOpenCodeAccount(home, sourceForAccount);
      const spawns = withTreeDir(home, SUB_AGENT_HOME_SUBDIR, (dir) => fs.readdirSync(dir, { withFileTypes: true })) ?? [];
      for (const entry of spawns) {
        if (entry.isDirectory()) {
          restoreOpenCodeAccount(path.join(home, SUB_AGENT_HOME_SUBDIR, entry.name), sourceForAccount);
        }
      }
    }
    codexOAuthRefresherRef.ref = codexRefresher;
    codexRefresher.start();
    codexRefresher.on("account_unauthenticated", (accountId: string) => { markUnauthenticated("codex", accountId); });
    codexRefresher.on("account_reauthenticated", (accountId: string) => { markReauthenticated("codex", accountId); });
    authManagers.get("openai-chatgpt")?.on("complete", () => {
      codexRefresher.refreshNow().catch((err: unknown) => {
        console.error("[codex-oauth-refresh] post-auth refresh failed:", err);
      });
    });
  }

  const zaiLimitsProvider = new ZaiLimitsProvider({
    listRouteIds: () =>
      credentialStore
        .listCredentialRoutes(ZAI_SERVICE_ID, "sub")
        .filter((route) => route.via === "string" && credentialStore.getCredentialSecret(route.id) !== undefined)
        .map((route) => route.id),
    secretForRoute: (routeId) => credentialStore.getCredentialSecret(routeId),
  });

  const xaiLimitsProvider = new XaiLimitsProvider({
    listRouteIds: () =>
      providerAccountManager
        ?.list(XAI_SERVICE_ID)
        .filter((account) => account.status === "ready" || account.status === "authenticating")
        .map((account) => account.id) ?? [],
    credentialDirForRoute: (routeId) =>
      providerAccountManager?.get(XAI_SERVICE_ID, routeId)
        ? providerAccountManager.resolveCredentialRoot("grok", routeId)
        : undefined,
  });

  const pulledLimitsProviders = [zaiLimitsProvider, xaiLimitsProvider];

  const limitsProvidersByMode = new Map(
    [...limitsProviders.values(), ...pulledLimitsProviders].map((p) => [limitsModeKey(p), p]),
  );
  limitsRegistry = !isTestMode
    ? new LimitsRegistry({ providers: limitsProvidersByMode, sseBroadcast })
    : null;
  if (limitsRegistry) {
    providerAccountManager?.attachSubscriptionLimits(() => limitsRegistry.getSnapshot());
    for (const [loginId, mgr] of authManagers) {
      const loginServiceId = serviceForLoginIntegration(loginId);
      const provider = [...limitsProvidersByMode.values()].find(
        (candidate) => candidate.serviceId === loginServiceId && candidate.billingMode === "sub",
      );
      if (!provider) continue;
      const modeKey = limitsModeKey(provider);
      mgr.on("complete", () => {
        const accountId = mgr.getActiveAccountId() ?? undefined;
        if (!accountId) return;
        limitsRegistry.markAuthRefreshed(modeKey);
        void limitsRegistry.refreshNow(modeKey, "seed", accountId);
      });
    }

    for (const provider of pulledLimitsProviders) {
      const modeKey = limitsModeKey(provider);
      for (const routeId of provider.routeIds()) {
        void limitsRegistry.refreshNow(modeKey, "seed", routeId);
      }
    }
  }

  const recordAgentRateLimits: AppCtx["recordAgentRateLimits"] = (agentId, session, weekly, sessionId, explicitRouteId) => {
    const routeId = explicitRouteId
      ?? providerAccountManager?.selectRouteForTurn(accountServiceForHarness(agentId))?.id;
    if (!routeId) return;
    const owner = credentialOwnerForRouteId(routeId, credentialStore);
    if (owner?.billingMode !== "sub") return;
    const modeKey = limitsModeKey(owner);
    limitsProvidersByMode.get(modeKey)?.setRateLimits(session, weekly, routeId);
    limitsRegistry?.markAuthRefreshed(modeKey);
    const reading = { session, weekly, fetchedAt: Date.now() };
    providerAccountManager?.clearRefusalOnHealthyReading(owner.serviceId, routeId, reading);
    credentialStore.clearCredentialRefusalOnHealthyReading(routeId, reading);
  };

  const createSessionDir = createSessionDirFactory({
    sessionsRoot, sessionManager,
  });

  const preStartWarmPreview = containerManager
    ? createWarmPreviewStarter({
        repoStore, sessionManager, serviceManagers, composeStopPromises,
        containerManager, secretStore, credentialStore, serviceEnvDir, composeHelperConfig, logStore,
        ...(dockerSecretsConfig ? { dockerSecretsConfig } : {}),
        ...(sessionImages ? { sessionImages } : {}),
        isSessionActive: (sessionId: string) => !!registryHolder.ref?.get(sessionId),
      })
    : undefined;

  const {
    warmSessionForRepo, waitForWarmSession, ensureStandbyForWarmSession, repairWarmPreview, refreshWarmSession,
  } = createWarmPool({
    repoStore, sessionManager, chatHistoryManager, createRepoGit,
    githubAuthManager, containerManager,
    credentialsDir, getBareCacheDir, getDepCacheDir, createSessionDir, sseBroadcast,
    oomBreaker,
    getMemoryStats: () => latestMemoryStats.value,
    ...(preStartWarmPreview ? { preStartPreview: preStartWarmPreview } : {}),
    previewWanted: (target) => warmPreviewWanted(target, { repoStore, serviceManagers }),
    // The claim service is built below and needs this pool; the sweep calls this only after startup.
    refreshWarmClone: (repoUrl: string, sessionId: string) =>
      claimSessionService.refreshWarm(repoUrl, sessionId),
    previewGate: (sessionId: string) => serviceManagers.get(sessionId),
  });

  // Scrub before migration creates repo rows; move directories keyed by the old URL hash too.
  await runRemoteCredentialScrub({
    repoStore, sessionManager, secretStore,
    repoKeyedDirs: [
      (hash: string): string => path.join(bareCacheRoot(stateDir), hash),
      (hash: string): string => path.join(depCacheRoot(stateDir), hash),
      ...(credentialsDir ? [(hash: string): string => repoMemoryDir(credentialsDir, hash)] : []),
    ],
  });

  const migratedRepoUrls = await runRepoMigration({
    repoStore, sessionManager, getSharedRepoDir: getBareCacheDir,
  });

  await failInterruptedClones({ repoStore, getSharedRepoDir: getBareCacheDir });
  void expireStashesOfEarlierProcess(sessionsRoot);

  const startupTimer = scheduleStartupTasks({
    repoStore, sessionManager, chatHistoryManager, usageManager,
    containerManager, warmSessionForRepo, credentialStore,
  }, migratedRepoUrls);

  // Shared with the routes: its per-repo lock lives in the instance's closure.
  const claimSessionService = createClaimSessionService({
    sessionManager,
    repoStore,
    createGitManager,
    createRepoGit,
    githubAuthManager,
    getSharedRepoDir: getBareCacheDir,
    createSessionDirFull: createSessionDir,
    chatHistoryManager,
    warmSessionForRepo,
    waitForWarmSession,
    ...(repoPrefetcher ? { shouldSkipClaimFetch: (url: string) => repoPrefetcher.coveredRecently(url) } : {}),
    ...(containerManager ? { containerManager } : {}),
    egressAllowlistStore,
    previewState: (sessionId: string) => warmPreviewState(serviceManagers.get(sessionId)),
  });

  // Scheduled runs and issue rules start sessions through the same headless start as Quick Capture.
  const headlessStart = headlessSessionDeps({
    sessionManager,
    runnerRegistry,
    claimService: claimSessionService,
    createSessionDir,
    defaultAgentId,
    credentialsDir,
    credentialStore,
    providerAccountManager,
    graduationDeps: {
      sessionManager,
      runnerRegistry,
      repoStore,
      createGitManager,
      prStatusPoller,
      sseBroadcast,
      ensureAgentTokenFresh,
      providerAccountManager,
      credentialsDir,
      credentialStore,
      chatHistoryManager,
      usageManager,
    },
    githubAuthManager,
    prStatusPoller,
    egressAllowlistStore,
    containerManager,
    oomBreaker,
    loopDetector,
    sseBroadcast,
  });
  const scheduleRunner = new ScheduleRunner({
    store: scheduleStore,
    sessionManager,
    runnerRegistry,
    chatHistoryManager,
    repoStore,
    credentialStore,
    runtimeMode,
    sseBroadcast,
    startSession: (opts) => createHeadlessSession(headlessStart, opts),
    redispatch: (sessionId, opts) => redispatchHeadlessPrompt(headlessStart, sessionId, opts),
    unprobedSessions: unprobedAfterRestart,
    liveWorkSessions: liveWorkAfterRestart,
    probeLiveWork: (sessionId) => workerHasLiveWork(containerManager, sessionId),
    stopLiveWork: (sessionId) => stopWorkerAgent(containerManager, sessionId),
    interruptTurn: (sessionId) => interruptAgentTurn({
      sessionManager,
      broadcastLog: (source, text) => broadcastLog(sessionId, source, text),
      cancelTransientRetry: (id) => quotaContinuationRef.ref?.cancelTransientRetry(id) ?? false,
      postInterruptCommitDeps: {
        sessionManager,
        chatHistoryManager,
        prStatusPoller,
        githubAuthManager,
        credentialStore,
        generateText: effectiveGenerateText,
        createGitManager,
        scheduleAutoPush: (git, id) => autoPushScheduler.schedule(git, id ?? sessionId),
        sseBroadcast,
      },
    }, runnerRegistry.get(sessionId) ?? null) === "turn",
    statusCardEnabled: (sessionId) => agentCardMode({ sessionManager, credentialStore }, sessionId) === "status",
    notes: scheduleNotes,
  });
  scheduleRunnerRef.ref = scheduleRunner;
  prStatusPoller.setPrStateListener((sessionId) => scheduleRunner.decideRunFinished(sessionId));

  const issueRuleStarter = new IssueRuleStarter({
    rules: issueTriggers.rules,
    links: issueTriggers.links,
    sessionManager,
    runnerRegistry,
    chatHistoryManager,
    repoStore,
    credentialStore,
    startSession: (opts) => createHeadlessSession(headlessStart, opts),
    redispatch: (sessionId, opts) => redispatchHeadlessPrompt(headlessStart, sessionId, opts),
    isBusy: (sessionId) => scheduleRunner.sessionBusy(sessionId),
    markIssueStarted: (sessionId, issue) => markIssueStartedFromSeed({
      credentialStore,
      ...(deps.trackerFetchImpl ? { trackerFetchImpl: deps.trackerFetchImpl } : {}),
      githubAuthManager,
      sessionManager,
      chatHistoryManager,
      runnerRegistry,
      issueTriggers,
    }, sessionId, issue, { onlyUnstarted: true }),
  });
  issueRuleStarterRef.ref = issueRuleStarter;
  const issueWatcher = new IssueWatcher({
    rules: issueTriggers.rules,
    links: issueTriggers.links,
    inbox: sessionInbox,
    starter: issueRuleStarter,
    getSession: (sessionId) => sessionManager.get(sessionId),
    hasRepo,
    trackerFor: (id) =>
      buildTrackerRegistry(credentialStore, deps.trackerFetchImpl, { token: githubAuthManager.getToken(), repo: null }).getRecorded(id),
    checkMinutes: () => credentialStore.getIssueCheckMinutes(),
    agentPrefix: () => credentialStore.getAgentCommentPrefix(),
  });

  // Finish consult cards before adopted turns replace their in-progress history rows.
  reconcileOrphanedConsultCards(chatHistoryManager);

  // Adopt surviving turns before merge automation can mistake the empty registry for idle sessions.
  try {
    await reattachInFlightTurns({
      containerManager, runnerRegistry, sessionManager, defaultAgentId, chatHistoryManager, sessionInbox,
      orchestratorBuildId: process.env.SHIPIT_BUILD_ID,
    });
  } catch (err: unknown) {
    console.error("[turn-reattach] startup sweep failed:", err);
  }
  // After adoption: a fire that is due at once must see the turns the sweep adopted as running.
  try {
    idleCompaction.rederive();
  } catch (err: unknown) {
    console.error("[idle-compaction] re-deriving the deadlines at boot failed:", err);
  }
  void reconcileAgentMergeClaims({
    claims: agentMergeClaims,
    sessionManager,
    chatHistoryManager,
    prStatusPoller,
    runnerRegistry,
  }).catch((err: unknown) => {
    console.error("[agent-merge] startup reconciliation failed:", err);
  });

  const mergeCheck = new MergeCheckGatekeeper({
    githubAuthManager,
    createGitManager,
    runnerFor: async (sessionId) => {
      const wakeDeps = { sessionManager, runnerRegistry, defaultAgentId, containerManager, restoreWorkspace };
      const session = sessionManager.get(sessionId);
      if (!session) throw new Error("the session is gone");
      // As for the install and the services: nothing from a repository runs before the user trusts it.
      if (session.remoteUrl && !repoStore.isTrusted(session.remoteUrl)) throw new Error("the user has not trusted this repository");
      // Before the boot, which would first restore the files of an archived session.
      if (isArchived(sessionManager, sessionId)) throw new Error("the session is archived, and ShipIt does not work in it");
      const live = liveRunnerOf(wakeDeps, sessionId);
      if (live) return live;
      return bootSessionRunner(wakeDeps, session);
    },
    onRunEnded: (sessionId) => {
      void agentMergeExecutor.tick();
      prStatusPoller.noteMergeCheckEnded(sessionId);
    },
  });
  prStatusPoller.setMergeCheck(mergeCheck);
  const agentMergeExecutor = new AgentMergeExecutor({
    claims: agentMergeClaims,
    sessionManager,
    chatHistoryManager,
    repoStore,
    githubAuthManager,
    prStatusPoller,
    runnerRegistry,
    mergeCheck,
  });
  agentMergeExecutor.start();

  sessionInbox.start();
  quotaContinuationManager.start();

  void (async () => {
    try {
      await mergeWatchManager.reconcilePending();
    } catch (err: unknown) {
      console.error("[merge-watch] startup reconcile failed:", err);
    }
  })();

  // A restart drops the rebase driver but not the half-applied rebase on disk.
  void reportAbandonedRebases({
    sessionManager, runnerRegistry, createGitManager,
  }).catch((err: unknown) => {
    console.error("[abandoned-rebase] startup sweep failed:", err);
  });

  void refreshAllRepoDefaultBranches({
    repoStore, createRepoGit, getBareCacheDir, sseBroadcast,
  }).catch((err: unknown) => {
    console.error("[repo-default-branch] startup sweep failed:", err);
  });

  return {
    ...meta,
    deps,
    defaultAgentId, workspaceDir, stateDir, credentialsDir, shouldServeStatic,
    sessionsRoot, agentFactory,
    createGitManager, createRepoGit, databaseManager, sessionManager,
    repoStore, chatHistoryManager, usageManager, authManager, codexAuthManager,
    credentialStore, providerAccountManager, agentRegistry, githubAuthManager,
    secretStore, reviewStore, egressAllowlistStore, presentStore,
    generateText: effectiveGenerateText,
    isTestMode, runtimeMode,
    containerManager, dockerProxyServer, sessionImages, dockerForStats,
    getBareCacheDir,
    marketplaceStore,
    sseClients, sseBroadcast,
    logStore, getLogBuffer, clearLogBuffer, broadcastLog, removeSessionLogs,
    oomBreaker, loopDetector,
    cleanupContainer, backgroundHarnessRunner,
    serviceManagers, composeStopPromises, stopRetainedStack, composeWarnings, composeNotConfigured,
    latestMemoryStats, latestHostCpu,
    enforceIdleContainerLimit,
    autoPushScheduler,
    claudeOAuthRefresherRef, codexOAuthRefresherRef,
    markCredentialRouteAuthFailed,
    clearCredentialRouteAuthFailed,
    onAgentAuthRequired,
    ensureAgentTokenFresh,
    authManagers, runParamsPreps,
    refreshPluginReposForSession,
    runPluginCommandForSession,
    projectComposeAccess,
    runnerRegistry,
    repoPrefetcher,
    mergeWatchManager,
    sessionInbox,
    sessionInboxStore,
    sessionTimers,
    armedItems,
    doneMarks,
    timerRunner,
    quotaContinuationManager,
    runRequestedRestartForTurn,
    runRequestedCompactionForTurn,
    reportStoppedBackgroundJobsForTurn,
    idleCompaction,
    prStatusPoller,
    releaseStatusPoller,
    limitsRegistry,
    recordAgentRateLimits,
    markSessionAccountExhausted,
    createSessionDir,
    warmSessionForRepo, waitForWarmSession, ensureStandbyForWarmSession, repairWarmPreview, refreshWarmSession,
    startupTimer,
    agentMergeClaims,
    agentMergeExecutor,
    mergeCheck,
    claimSessionService,
    scheduleStore,
    scheduleRunner,
    scheduleProposals,
    scheduleNotes,
    scheduleNotesRequests,
    issueTriggers,
    issueWatcher,
  };
}

export type OrchestratorRuntime = Awaited<ReturnType<typeof bootstrapManagers>>;
