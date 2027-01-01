import { readSessionAccountMarker, readSessionResidentRoute } from "./session-credentials.js";
import { codeModeFor } from "./code-mode.js";
import { autoMemoryFor } from "./claude-memory.js";
import { autoCompactWindowFor } from "./claude-compact-window.js";
import { releaseQueuedTurn } from "./queue-drain.js";
import type { GitManager } from "../shared/git.js";
import type { SessionRunnerFactory } from "./session-runner.js";
import { AgentTurnAdmissionError, SessionRunnerRegistry } from "./session-runner.js";
import type { SessionRunnerInterface, SystemTurnDeps } from "./session-runner.js";
import type { SessionManager } from "./sessions.js";
import { billingModeForRoute } from "./sessions.js";
import type { ProviderRouteKind } from "../shared/types/domain-types/provider.js";
import type { RepoStore } from "./repo-store.js";
import type { ChatHistoryManager } from "./chat-history.js";
import type { GitHubAuthManager } from "./github-auth.js";
import type { ServiceManager } from "./service-manager.js";
import type { SessionContainerManager } from "./session-container.js";
import type { CredentialStore } from "./credential-store.js";
import type { SecretStore } from "./secret-store.js";
import type { SettingsProposalStore } from "./settings-proposal-store.js";
import type { IssueTriggers } from "./services/issue-sessions.js";
import type { ScheduleProposalStore } from "./schedule-proposal-store.js";
import type { PrStatusPoller } from "./pr-status-poller.js";
import type { ReleaseStatusPoller } from "./release-status-poller.js";
import type { AutoConflictResolveManager } from "./auto-conflict-resolve-manager.js";
import type { AgentId, AgentProcess, LogSource, SubscriptionLimitsMap, SessionInfo } from "../shared/types.js";
import type { ContainerSessionRunner } from "./container-session-runner.js";
import type { DepDirPublishOutcome } from "./overlay-publish.js";
import type { RuntimeMode } from "./app-di.js";
import type { LogStore } from "./log-store.js";
import type { SessionImages } from "./session-images.js";
import type { UsageManager } from "./usage.js";
import type { PrepareRunParamsFn } from "./agent-run-params-prep.js";
import type { SystemPromptScope } from "./global-system-prompt.js";
import type { ProviderAccountManager } from "./provider-account-manager.js";
import type { TurnEnd, TurnOutcome } from "./turn-settlement.js";
import type { AutoPushScheduler } from "./services/auto-push-scheduler.js";
import type { QuotaContinuationManager, StandDownCause } from "./services/quota-continuation.js";
import type { TransientProviderErrorKind } from "../shared/provider-errors.js";
import type { RequestedRestartTurn } from "./services/agent-restart-request.js";
import {
  applyShipitConfigChange,
  emitPluginReposUpdated,
  setupServiceManager,
  type ComposeHelperConfig,
  type ServiceSetupDeps,
} from "./service-manager-setup.js";
import { closeTurnRows, emitNoticeInTurn, finalizeCutOffTurnRows, finalizeTurnRows } from "./chat-card-persistence.js";
import { clearActivationState } from "./services/plugin-activation.js";
import { buildAgentRunParams } from "./session-agent-run-params.js";
import { applyModelRetirement } from "./model-retirement.js";
import {
  agentEnvTurnArgs,
  finalizeSessionAgentEnvironment,
  prepareSessionAgentEnvironment,
  repushSessionAgentToken,
} from "./session-agent-env.js";
import { emitPrLifecycleAfterCommit } from "./services/pr-lifecycle.js";
import { buildPostTurnReleaseFlow } from "./services/release-flow.js";
import { detectAndReArmMergedSession, detectAndReArmResetSession } from "./services/pr-rearm.js";
import { applyPreTurnReset } from "./pre-turn-reset-hook.js";
import { shouldCompactBeforeTurn } from "./compact-before-turn.js";
import { emitResetEligible } from "./services/pre-turn-reset.js";
import { wireResetEligibleOnFileChange } from "./reset-eligible-watch.js";
import { postTurnCommit } from "./ws-handlers/post-turn.js";
import { takeRoleStandingInstructions } from "./services/session-role.js";
import { scheduledRunContext } from "./scheduled-run-context.js";
import type { ScheduleStore } from "./schedule-store.js";
import type { ScheduleNotes } from "./schedule-notes.js";
import type { ScheduleNotesRequestStore } from "./schedule-notes-request-store.js";
import { prepareCardOutcomeNotices } from "./services/card-kinds.js";
import { prepareRepoSessionOutcomeNotice } from "./services/repo-session-outcome-notice.js";
import { prepareSessionMessageOutcomeNotice } from "./services/session-message-outcome-notice.js";
import { containerPredatesShipIt, prepareInboxNotice } from "./services/session-inbox-notice.js";
import type { SessionInbox } from "./services/session-inbox.js";
import type { SessionInboxStore } from "./session-inbox-store.js";
import type { DisarmNoticeStore } from "./disarm-notice.js";
import type { TimerRunner } from "./timer-runner.js";
import type { MergeWatchManager } from "./merge-watch.js";
import { routeVoiceNote } from "./voice/voice-note-router.js";
import type { VoiceNotePayload, VoiceNoteSource } from "../shared/types/voice-note-types.js";
import { getAgentCapabilities } from "../shared/agent-registry.js";
import { getErrorMessage } from "../shared/utils.js";
import { goalAgentFor, refreshAgentGoalAfterTurn } from "./services/agent-goal.js";
import { residentRouteNeedsRelease} from "./service-routing.js";
import type { GenerateText } from "./non-turn-model.js";
import { agentCardMode } from "./agent-card-mode.js";
import { sessionStatusTurnContext } from "./services/session-status.js";
import { mcpSignInKey } from "./mcp-sign-in-spawn-record.js";
import { denyAbandonedPermissionCards } from "./permission-cards.js";

export interface RunnerRegistryDeps {
  effectiveRunnerFactory: SessionRunnerFactory | undefined;
  sessionManager: SessionManager;
  repoStore: RepoStore;
  createGitManager: (dir: string) => GitManager;
  githubAuthManager: GitHubAuthManager;
  agentFactory: ((agentId: AgentId) => AgentProcess) | undefined;
  chatHistoryManager: ChatHistoryManager;
  autoPushScheduler: AutoPushScheduler;
  sseBroadcast: (event: string, data: unknown) => void;
  enforceIdleContainerLimit: () => void;
  getDepCacheDir: (repoUrl: string) => string;
  serviceManagers: Map<string, ServiceManager>;
  /** New setup must await the previous stop: both use the same Compose project. */
  composeStopPromises: Map<string, Promise<void>>;
  composeWarnings: Map<string, string>;
  composeNotConfigured: Set<string>;
  containerManager: SessionContainerManager | null;
  credentialStore?: CredentialStore;
  secretStore?: SecretStore;
  dockerSecretsConfig?: {
    internalDir: string;
    hostDir?: string;
    entrypointSourcePath: string;
  };
  /** Orchestrator-private directory outside the agent's workspace mount. */
  serviceEnvDir: string;
  composeHelperConfig?: ComposeHelperConfig;
  sessionImages?: SessionImages;
  logStore?: LogStore;
  runtimeMode: RuntimeMode;
  broadcastLog: (sessionId: string, source: LogSource, text: string) => void;
  credentialsDir?: string;
  providerAccountManager?: ProviderAccountManager;
  readSystemPrompt?: (scope: SystemPromptScope) => Promise<string | undefined>;
  generateText?: GenerateText;
  /** Lazy because the poller depends on this registry and is constructed later. */
  getPrStatusPoller?: () => PrStatusPoller | undefined;
  /** Lazy for the same reason as `getPrStatusPoller`. */
  getReleaseStatusPoller?: () => ReleaseStatusPoller | undefined;
  reconcileAgentMergeClaimsFor?: (sessionId: string) => void;
  isAgentMergeInFlight?: (sessionId: string) => boolean;
  getAutoConflictResolveManager?: () => AutoConflictResolveManager | undefined;
  /** Rebind a worker's adopted turn to its original delivery after restart. */
  rebindDelivery?: (deliveryId: string) => ((outcome: TurnOutcome) => void) | undefined;
  onTurnEnd?: (end: TurnEnd) => void;
  /** docs/324-scheduled-sessions — a hold on a runner came off, or its background work changed. */
  onRunnerSettled?: (sessionId: string) => void;
  usageManager: UsageManager;
  recordAgentRateLimits?: (
    agentId: AgentId,
    session: { usedPct: number | null; resetAt: string } | null,
    weekly: { usedPct: number | null; resetAt: string } | null,
  ) => void;
  getSubscriptionLimitsSnapshot?: () => SubscriptionLimitsMap;
  markSessionAccountExhausted?: (sessionId: string, until: number, routeId?: string) => void;
  /** Lazy: the continuation manager wakes through this registry, so it is built after it. */
  getQuotaContinuation?: () => QuotaContinuationManager | undefined;
  /** docs/321 — resolves the registry lazily for the same reason. */
  runRequestedRestart?: (turn: RequestedRestartTurn) => Promise<void>;
  /** docs/324-agent-requested-compaction — likewise. */
  runRequestedCompaction?: (turn: RequestedRestartTurn) => Promise<void>;
  /** docs/235-agent-self-wake-liveness §9 — likewise. */
  reportStoppedBackgroundJobs?: SystemTurnDeps["reportStoppedBackgroundJobs"];
  markCredentialRouteAuthFailed?: (routeId: string) => void;
  clearCredentialRouteAuthFailed?: (routeId: string) => void;
  onAgentAuthRequired?: (agentId: AgentId) => void;
  ensureAgentTokenFresh?: (agentId: AgentId, accountId?: string) => Promise<boolean>;
  runParamsPreps?: Map<AgentId, PrepareRunParamsFn>;
  publishOverlayBases?: (args: {
    runner: ContainerSessionRunner;
    session: SessionInfo;
    installOk: boolean;
    installCommands?: string[];
  }) => Promise<DepDirPublishOutcome[]>;
  activatePluginRepos?: (
    sessionId: string,
    workspaceDir: string,
    onSettled?: (sessionId: string) => void,
  ) => void;
  resolvePluginServices?: ServiceSetupDeps["resolvePluginServices"];
  /** Absent in minimal setups; without it a turn simply carries no settings notice. */
  settingsProposals?: SettingsProposalStore;
  scheduleProposals?: ScheduleProposalStore;
  issueTriggers?: IssueTriggers;
  scheduleNotesRequests?: ScheduleNotesRequestStore;
  /** Absent in minimal setups; a turn then carries no inbox notice (docs/328-session-message-inbox). */
  sessionInboxStore?: SessionInboxStore;
  getSessionInbox?: () => SessionInbox | undefined;
  /** Absent in minimal setups; a turn is then not told what the user disarmed (docs/354-session-timers). */
  disarmNotices?: DisarmNoticeStore;
  getTimerRunner?: () => TimerRunner | undefined;
  getMergeWatchManager?: () => MergeWatchManager | undefined;
  /** Absent in minimal setups; a run's first turn then carries no `<scheduled_run>` block. */
  scheduledRuns?: { store: ScheduleStore; notes: ScheduleNotes };
}

export function assertSessionCanDispatch(
  sessionId: string,
  session: Pick<SessionInfo, "kind" | "remoteUrl"> | undefined,
  isTrusted: (remoteUrl: string) => boolean,
): void {
  if (!session) throw new AgentTurnAdmissionError(sessionId);
  if (session.kind === "ops" || session.kind === "sandbox") return;
  if (session.remoteUrl && !isTrusted(session.remoteUrl)) {
    throw new AgentTurnAdmissionError(sessionId);
  }
}

export function createRunnerRegistry(
  registryDeps: RunnerRegistryDeps,
): SessionRunnerRegistry {
  const {
    effectiveRunnerFactory, sessionManager, repoStore, createGitManager,
    githubAuthManager, agentFactory, chatHistoryManager,
    autoPushScheduler, sseBroadcast, enforceIdleContainerLimit,
    getDepCacheDir, serviceManagers, composeStopPromises, composeWarnings, composeNotConfigured, containerManager,
    credentialStore, secretStore, dockerSecretsConfig, serviceEnvDir, composeHelperConfig, sessionImages, logStore, runtimeMode, broadcastLog,
    credentialsDir, providerAccountManager, readSystemPrompt, generateText, getPrStatusPoller, getReleaseStatusPoller, rebindDelivery,
    onTurnEnd,
    onRunnerSettled,
    reconcileAgentMergeClaimsFor,
    isAgentMergeInFlight,
    usageManager, recordAgentRateLimits, getSubscriptionLimitsSnapshot,
    markSessionAccountExhausted,
    getQuotaContinuation,
    runRequestedRestart,
    runRequestedCompaction,
    reportStoppedBackgroundJobs,
    markCredentialRouteAuthFailed,
    clearCredentialRouteAuthFailed,
    onAgentAuthRequired, ensureAgentTokenFresh, runParamsPreps,
    publishOverlayBases,
    activatePluginRepos,
    resolvePluginServices,
    settingsProposals,
    scheduleProposals,
    issueTriggers,
    scheduleNotesRequests,
    sessionInboxStore,
    getSessionInbox,
    disarmNotices,
    getTimerRunner,
    getMergeWatchManager,
    scheduledRuns,
  } = registryDeps;

  // The last one per session. Weak: a runner that nothing else holds has no save left to make.
  const disposedRunners = new Map<string, WeakRef<SessionRunnerInterface>>();

  return new SessionRunnerRegistry({
    ...(effectiveRunnerFactory ? { runnerFactory: effectiveRunnerFactory } : {}),
    depCacheDirResolver: (sessionId: string) => {
      const session = sessionManager.get(sessionId);
      if (session?.remoteUrl) {
        return getDepCacheDir(session.remoteUrl);
      }
      return undefined;
    },
    onRunnerIdle: (sessionId: string) => {
      enforceIdleContainerLimit();
      getPrStatusPoller?.()?.notifyRunnerIdle(sessionId);
      reconcileAgentMergeClaimsFor?.(sessionId);
      getSessionInbox?.()?.onRunnerIdle(sessionId);
      getTimerRunner?.()?.onRunnerIdle(sessionId);
      void getMergeWatchManager?.()?.onChildIdle(sessionId);
    },
    // Same event restartContainer sends: it tells an open tab to reconnect.
    onViewersOrphaned: (sessionId, incarnation) => {
      sseBroadcast("runner_replaced", { sessionId, incarnation });
    },
    onRunnerCreated: (runner) => {
      // Files that outlived a failed deletion can get new commits from here on.
      sessionManager.forgetPublishedBranch(runner.sessionId);
      // A new container holds no earlier turn, so inherited in-progress rows belong to one
      // that ended with the old container; the next turn's replaceInProgress would delete
      // them (docs/240-turn-survives-orchestrator-restart).
      if (runner.awaitingContainer) {
        try {
          chatHistoryManager.finalizeInheritedInProgress(runner.sessionId);
        } catch (err) {
          console.error(`[runner] finalizing ${runner.sessionId}'s ended turn rows failed:`, err);
        }
      }
      // A merge can start before this runner exists; seed both dispatch and disposal holds.
      if (isAgentMergeInFlight?.(runner.sessionId)) {
        runner.mergeHold = true;
        runner.mergeLease = runner.beginPostTurnWork();
      }
      // docs/297 — idle is last of all, but a resident CLI outlives the turn and
      // may already be in one of its own, so the adapter's refusal is the guard.
      runner.on("idle", () => {
        void refreshAgentGoalAfterTurn(
          { sessionManager },
          runner.sessionId,
          runner.agentId,
          () => goalAgentFor(runner, runner.agentId, agentFactory),
        ).catch((err: unknown) => {
          console.warn(`[goal] post-turn read for ${runner.sessionId} failed: ${getErrorMessage(err)}`);
        });
      });
      runner.on("background_work", () => {
        sseBroadcast("session_attention", {
          sessionId: runner.sessionId,
          backgroundTasks: runner.backgroundWorkDescriptions,
        });
        // The release re-enters dispatch, preserving the entry's settlement callback, and
        // leaves it queued in order if another gate (a session hold) still holds.
        if (runner.backgroundWorkDescriptions.length === 0) {
          releaseQueuedTurn(runner);
          // Background work can outlive the turn, and its end fires no `idle`.
          void getMergeWatchManager?.()?.onChildIdle(runner.sessionId);
        }
        onRunnerSettled?.(runner.sessionId);
      });
      // A queued message can fail before it becomes a turn, and a clean rebase needs none.
      runner.on("message", ({ type }) => {
        if (type === "message_queued" || type === "rebase_complete") sessionManager.endDoneMark(runner.sessionId);
      });
      if (onRunnerSettled) runner.on("work_released", () => onRunnerSettled(runner.sessionId));
      // `idle` fires inside the post-turn hold, where reconciliation reads the session as busy (#3296).
      if (reconcileAgentMergeClaimsFor) {
        runner.on("work_released", () => reconcileAgentMergeClaimsFor(runner.sessionId));
      }
      // The turn ends with no event of its agent's: nothing else saves its last output or makes its
      // rows final, which the next turn's replaceInProgress would delete, and nothing can answer a
      // request it raised. A throw here would stop the disposal, or the release of the queue.
      const keepCutOffTurn = (): void => {
        try {
          finalizeCutOffTurnRows(chatHistoryManager, runner, runner.sessionId);
          denyAbandonedPermissionCards(runner, runner.sessionId, { chatHistoryManager, sseBroadcast });
        } catch (err) {
          console.error(`[runner] keeping ${runner.sessionId}'s cut-off turn failed:`, err);
        }
      };
      runner.on("turn_abandoning", keepCutOffTurn);
      runner.on("disposing", () => {
        keepCutOffTurn();
        closeTurnRows(runner);
      });
      // A killed local agent can exit after its replacement's turn began, and its last save would
      // replace that turn's rows. So the old turn is closed here, before the new one can start.
      const previous = disposedRunners.get(runner.sessionId)?.deref();
      disposedRunners.delete(runner.sessionId);
      if (previous) {
        try {
          finalizeTurnRows(chatHistoryManager, previous, runner.sessionId, { skipEmpty: true });
        } catch (err) {
          console.error(`[runner] closing ${runner.sessionId}'s cut-off turn failed:`, err);
        } finally {
          closeTurnRows(previous);
        }
      }
      runner.on("disposed", () => { disposedRunners.set(runner.sessionId, new WeakRef(runner)); });
      wireResetEligibleOnFileChange(
        {
          getSession: (id) => sessionManager.get(id),
          getPrStatus: (id) => sessionManager.getPrStatus(id),
          createGitManager,
        },
        runner,
      );
      const listenerDeps = {
        sessionManager,
        chatHistoryManager,
        usageManager,
        sseBroadcast,
        broadcastLog: (source: LogSource, text: string) =>
          broadcastLog(runner.sessionId, source, text),
        // Resolve retirement here so spawn parameters and usage attribution agree.
        getSelectedModel: () =>
          applyModelRetirement(sessionManager, sessionManager.get(runner.sessionId), runner.agentId),
        getSelectedReasoning: () => sessionManager.get(runner.sessionId)?.reasoningEffort,
        ...(recordAgentRateLimits ? { recordAgentRateLimits } : {}),
        ...(getSubscriptionLimitsSnapshot ? { getSubscriptionLimitsSnapshot } : {}),
        ...(markSessionAccountExhausted ? { markSessionAccountExhausted } : {}),
        ...(markCredentialRouteAuthFailed ? { markCredentialRouteAuthFailed } : {}),
        ...(clearCredentialRouteAuthFailed ? { clearCredentialRouteAuthFailed } : {}),
        ...(onAgentAuthRequired ? { onAgentAuthRequired } : {}),
        ...(credentialStore
          ? {
              deliverVoiceNote: (
                payload: VoiceNotePayload,
                runner: SessionRunnerInterface,
                source: VoiceNoteSource,
              ) =>
                void routeVoiceNote(payload, {
                  runner,
                  sessionId: runner.sessionId,
                  credentialStore,
                  source,
                  chatHistoryManager,
                }),
            }
          : {}),
      };
      const schedulePushGit = (git: GitManager): void => {
        autoPushScheduler.schedule(git, runner.sessionId);
      };
      const systemTurnDeps: SystemTurnDeps = {
        answerHold: sessionManager,
        authorizeDispatch: (sessionId) => {
          const session = sessionManager.get(sessionId);
          assertSessionCanDispatch(sessionId, session, (remoteUrl) =>
            repoStore.isTrusted(remoteUrl),
          );
        },
        agentFactory: (agentId) => {
          if (runner.createAgent) return runner.createAgent(agentId);
          if (agentFactory) return agentFactory(agentId);
          throw new Error("No agent factory available for a dispatched turn");
        },
        ...(ensureAgentTokenFresh ? { ensureAgentTokenFresh } : {}),
        ...(rebindDelivery ? { rebindDelivery } : {}),
        ...(onTurnEnd ? { onTurnEnd } : {}),
        autoCommit: async (sessionDir, summary) => {
          const git = createGitManager(sessionDir);
          const parentHash = await git.getHeadHash();
          const { commitHash, conflictedFiles, rebaseInProgress, secretFindings, unreadable, hookFailure } =
            await git.autoCommit(summary);
          return {
            commitHash, parentHash, conflictedFiles, rebaseInProgress,
            secretFindings, unreadable, hookFailure,
          };
        },
        scheduleAutoPush: (sessionDir) => schedulePushGit(createGitManager(sessionDir)),
        listenerDeps,
        buildRunParams: async (sessionId, agentId, prompt, turnRoute, runParamOpts) => {
          const session = sessionManager.get(sessionId);
          const permissionMode = runParamOpts?.permissionMode;
          if (!credentialStore) {
            return {
              prompt,
              cwd: runner.sessionDir,
              ...(session?.agentSessionId !== undefined ? { sessionId: session.agentSessionId } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
            };
          }
          return buildAgentRunParams({
            deps: {
              credentialStore,
              githubAuthManager,
              sessionManager,
              readSystemPrompt: readSystemPrompt ?? (() => Promise.resolve(undefined)),
              getSelectedModel: () => applyModelRetirement(sessionManager, session, agentId),
              getSelectedReasoning: () => session?.reasoningEffort,
              ...(runParamsPreps ? { runParamsPreps } : {}),
            },
            sessionId,
            agentId,
            prompt,
            ...(turnRoute ? { turnRoute } : {}),
            sessionDir: runner.sessionDir,
            ...(session?.agentSessionId !== undefined ? { agentSessionId: session.agentSessionId } : {}),
            ...(permissionMode !== undefined ? { permissionMode } : {}),
            ...(runParamOpts?.compact ? { compact: true } : {}),
            serviceMcp: runner.serviceMcp?.() ?? null,
          });
        },
        ...(credentialsDir && credentialStore ? {
          finalizeAgentEnv: (sessionId, agentId, capturedRoute) => {
            finalizeSessionAgentEnvironment(runner, {
              sessionId,
              agentId,
              ...(capturedRoute ? { capturedRoute } : {}),
              deps: { credentialsDir, credentialStore, sessionManager },
            });
          },
          repushSessionAgentToken: (sessionId, agentId) => {
            repushSessionAgentToken(runner, {
              sessionId,
              agentId,
              deps: { credentialsDir, sessionManager },
            });
          },
          prepareAgentEnv: async (sessionId, agentId, envOpts) => {
            return prepareSessionAgentEnvironment(runner, {
              sessionId,
              agentId,
              enforceAccountRouting: true,
              ...agentEnvTurnArgs(envOpts),
              deps: {
                credentialsDir, credentialStore, sessionManager,
                ...(providerAccountManager ? { providerAccountManager } : {}),
                ...(ensureAgentTokenFresh ? { ensureAgentTokenFresh } : {}),
              },
            });
          },
          // Older spawns have only an account marker; string credentials require the route record.
          ...(credentialsDir ? {
            recoverResidentRoute: (sessionId: string, agentId: AgentId) => {
              const recorded = readSessionResidentRoute(credentialsDir, sessionId)[agentId];
              if (recorded) return recorded;
              const marked = readSessionAccountMarker(credentialsDir, sessionId)[agentId];
              return marked !== undefined ? { kind: "account" as const, id: marked } : undefined;
            },
          } : {}),
          routeLabel: (routeId: string) =>
            providerAccountManager?.getByRouteId(routeId)?.label
            ?? credentialStore.getCredentialRoute(routeId)?.label,
          routeProfile: (kind: ProviderRouteKind, routeId: string) => {
            const row = providerAccountManager?.getByRouteId(routeId)
              ?? credentialStore.getCredentialRoute(routeId);
            if (row) return { billingMode: row.billingMode, serviceId: row.serviceId };
            const mode = billingModeForRoute(kind, routeId);
            return mode ? { billingMode: mode } : undefined;
          },
          needsAccountFailover: (sessionId: string) =>
            residentRouteNeedsRelease(sessionManager.get(sessionId), runner.agentId, runner, {
              credentialStore,
              ...(providerAccountManager ? { providerAccountManager } : {}),
            }),
        } : {}),
        ...(getQuotaContinuation ? {
          recordStandDown: (args: {
            sessionId: string;
            agentId: AgentId;
            benchedRouteId?: string;
            cause?: StandDownCause;
          }) => getQuotaContinuation()?.recordStandDown(args) ?? { continues: false },
          continueAfterStandDown: async (sessionId: string) => {
            await getQuotaContinuation()?.continueNow(sessionId);
          },
          recordTransientProviderError: (args: {
            sessionId: string;
            agentId: AgentId;
            kind: TransientProviderErrorKind;
            deliveryId?: string | undefined;
          }) => getQuotaContinuation()?.recordTransientProviderError(args) ?? false,
        } : {}),
        ...(runRequestedRestart ? { runRequestedRestart } : {}),
        ...(runRequestedCompaction ? { runRequestedCompaction } : {}),
        ...(reportStoppedBackgroundJobs ? { reportStoppedBackgroundJobs } : {}),
        commitTurn: ({ sessionDir, sessionId, summary, turnStartHeadHash, runner: turnRunner, emit, deferPushArm }) =>
          postTurnCommit(
            {
              createGitManager,
              chatHistoryManager,
              sessionManager,
              sseBroadcast,
              scheduleAutoPush: (git) => schedulePushGit(git),
            },
            {
              sessionDir, sessionId, emit, turnSummary: summary, turnStartHeadHash, runner: turnRunner,
              ...(deferPushArm ? { deferPushArm } : {}),
            },
          ),
        agentCardMode: (sessionId) =>
          credentialStore ? agentCardMode({ sessionManager, credentialStore }, sessionId) : "actions",
        ...(credentialStore ? { mcpSignInKey: () => mcpSignInKey(credentialStore) } : {}),
        codeModeFor: (agentId) => codeModeFor(agentId, credentialStore, sessionManager.get(runner.sessionId)),
        autoMemoryFor: (agentId) => autoMemoryFor(agentId, credentialStore),
        autoCompactWindowFor: (agentId) => autoCompactWindowFor(agentId, credentialStore),
        sessionStatusContext: (sessionId) =>
          credentialStore
            ? sessionStatusTurnContext({ sessionManager, credentialStore }, sessionId)
            : "",
        steerInputs: () => ({
          liveSteering: credentialStore?.getLiveSteering() ?? false,
          steeringCapable: getAgentCapabilities(runner.agentId)?.supportsSteering ?? false,
        }),
        preTurnReset: async (runner, sessionId, sessionDir, intent) => {
          const prStatusPoller = getPrStatusPoller?.();
          if (!prStatusPoller || !credentialStore) return { agentPrefix: "" };
          return await applyPreTurnReset({
            deps: {
              sessionManager,
              prStatusPoller,
              createGitManager,
              sseBroadcast,
              chatHistoryManager,
              getAutoResetMergedBranch: () => credentialStore.getAutoResetMergedBranch(),
            },
            runner,
            sessionId,
            sessionDir,
            ...(intent !== undefined ? { intent } : {}),
          });
        },
        shouldCompactBeforeTurn: async (runner, agentId, sessionId, sessionDir, intent) => {
          if (!credentialStore) return false;
          const prStatusPoller = getPrStatusPoller?.();
          return await shouldCompactBeforeTurn({
            deps: {
              getSession: (id) => sessionManager.get(id),
              getPrStatus: (id) => sessionManager.getPrStatus(id),
              createGitManager,
              getAutoResetMergedBranch: () => credentialStore.getAutoResetMergedBranch(),
              markCompacted: (id, anchor) => sessionManager.setMergeContinueCompacted(id, anchor),
              getContextTokens: (id) =>
                usageManager.latestContextTokens(id, chatHistoryManager.latestCompactionCard(id)),
              getCompactionMinimum: () => credentialStore.getCompactionMinContextTokens(),
              ...(prStatusPoller
                ? {
                    mergeRecheckDeps: {
                      verifyPrState: (id: string) =>
                        prStatusPoller.forceVerifySessionPrState(id, { armAbsentDebounce: false }),
                      awaitMergeHandling: (id: string) => prStatusPoller.awaitMergeHandling(id),
                    },
                  }
                : {}),
            },
            runner,
            agentId,
            sessionId,
            sessionDir,
            ...(intent !== undefined ? { intent } : {}),
          });
        },
        consumePendingAgentNotice: (sessionId) => sessionManager.consumePendingAgentNotice(sessionId),
        consumeBugOutcomes: (sessionId) => chatHistoryManager.consumeUnreportedBugOutcomes(sessionId),
        cardOutcomeNotices: (sessionId) =>
          prepareCardOutcomeNotices(
            { chatHistoryManager, settingsProposals, scheduleProposals, scheduleNotesRequests, issueRuleProposals: issueTriggers?.proposals },
            sessionId,
          ),
        ...(scheduledRuns
          ? {
              scheduledRunContext: (sessionId: string, deliveryId: string | undefined) =>
                scheduledRunContext({ sessionManager, ...scheduledRuns, runtimeMode }, sessionId, deliveryId),
            }
          : {}),
        repoSessionOutcomeNotice: (sessionId) =>
          prepareRepoSessionOutcomeNotice({ chatHistoryManager }, sessionId),
        sessionMessageOutcomeNotice: (sessionId) =>
          prepareSessionMessageOutcomeNotice({ chatHistoryManager }, sessionId),
        ...(sessionInboxStore
          ? {
              inboxNotice: (sessionId: string) =>
                prepareInboxNotice(sessionInboxStore, sessionId, {
                  inline: containerPredatesShipIt(containerManager, sessionId),
                }),
            }
          : {}),
        ...(disarmNotices ? { disarmNotice: (sessionId: string) => disarmNotices.prepare(sessionId) } : {}),
        ...(credentialStore
          ? { takeRoleInstructions: (sessionId: string) =>
              takeRoleStandingInstructions(sessionId, { sessionManager, credentialStore }) }
          : {}),
        // Appended, not set: a notice recorded while the failed turn ran describes a LATER
        // branch move, and this one must not overwrite it (planning#609).
        restorePendingAgentNotice: (sessionId, notice) => sessionManager.appendPendingAgentNotice(sessionId, notice),
        postTurnReleaseFlow: buildPostTurnReleaseFlow({
          getReleaseStatusPoller: () => getReleaseStatusPoller?.(),
          sessionManager,
        }),
        ...(generateText ? {
          postTurnPrFlow: async (sessionId, sessionDir, _commitHash, emit) => {
            const prStatusPoller = getPrStatusPoller?.();
            if (!prStatusPoller || !credentialStore) return;
            await detectAndReArmMergedSession({
              deps: { sessionManager, prStatusPoller, createGitManager, sseBroadcast },
              sessionId,
              sessionDir,
            });
            await emitPrLifecycleAfterCommit({
              deps: {
                sessionManager,
                prStatusPoller,
                githubAuthManager,
                credentialStore,
                chatHistoryManager,
                generateText,
                createGitManager,
              },
              sessionId,
              sessionDir,
              emit,
            });
          },
          postTurnReArmReset: async (sessionId, sessionDir, emit) => {
            const prStatusPoller = getPrStatusPoller?.();
            if (!prStatusPoller) return;
            await detectAndReArmResetSession({
              deps: { sessionManager, prStatusPoller, createGitManager, sseBroadcast },
              sessionId,
              sessionDir,
              emit,
            });
            try {
              await emitResetEligible(
                {
                  getSession: (id) => sessionManager.get(id),
                  getPrStatus: (id) => sessionManager.getPrStatus(id),
                  createGitManager,
                },
                { sessionId, sessionDir, origin: "post-turn", emit },
              );
            } catch (err) {
              console.error(`[pre-turn-reset] post-turn eligibility signal failed for ${sessionId}:`, err);
            }
          },
        } : {}),
      };
      runner.setSystemTurnDeps(systemTurnDeps);

      // Local mode has no Docker daemon for Compose.
      if (runtimeMode !== "local") {
        const setupDeps = {
          sessionManager,
          repoStore,
          serviceManagers,
          composeStopPromises,
          composeWarnings,
          composeNotConfigured,
          containerManager,
          secretStore,
          dockerSecretsConfig,
          serviceEnvDir,
          ...(composeHelperConfig ? { composeHelperConfig } : {}),
          ...(sessionImages ? { sessionImages } : {}),
          logStore,
          broadcastLog,
          credentialStore,
          publishOverlayBases,
          activatePluginRepos,
          resolvePluginServices,
        };
        setupServiceManager(runner, setupDeps);

        if ("onComposeConfigChanged" in runner) {
          (runner as { onComposeConfigChanged?: () => void }).onComposeConfigChanged = () => {
            applyShipitConfigChange(runner, setupDeps);
          };
        }

        if ("rerunServiceSetup" in runner) {
          (runner as { rerunServiceSetup?: () => void }).rerunServiceSetup = () => {
            setupServiceManager(runner, setupDeps);
          };
        }

        if ("onDependenciesUnverified" in runner) {
          (runner as { onDependenciesUnverified?: (message: string) => void })
            .onDependenciesUnverified = (message: string) => {
              emitNoticeInTurn(runner, runner.sessionId, message, chatHistoryManager, "warn");
            };
        }
      } else if (activatePluginRepos) {
        // This path bypasses setupServiceManager, so it needs its own trust check.
        const activateIfTrusted = () => {
          const session = sessionManager.get(runner.sessionId);
          const workspaceDir = session?.workspaceDir ?? runner.sessionDir;
          const remoteUrl = session?.remoteUrl;
          if (remoteUrl && !repoStore.isTrusted(remoteUrl)) return;
          activatePluginRepos(
            runner.sessionId,
            workspaceDir,
            emitPluginReposUpdated(runner, { sessionManager, serviceManagers }),
          );
        };
        activateIfTrusted();
        runner.on("disposed", () => clearActivationState(runner.sessionId));
        // Local runners lack the container file watcher; check after each turn.
        runner.on("idle", activateIfTrusted);
        // The local runner does not declare this property, so an `in` guard would skip it.
        (runner as { rerunServiceSetup?: () => void }).rerunServiceSetup = activateIfTrusted;
      }
    },
  });
}
