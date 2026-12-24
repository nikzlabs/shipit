import type { LoginIntegrationId } from "../../shared/catalogue/types.js";
import type { WsServerMessage, LogSource } from "../../shared/types.js";
import type { GitManager } from "../../shared/git.js";
import type { RepoGit } from "../repo-git.js";
import type { SessionManager } from "../sessions.js";
import type { ChatHistoryManager } from "../chat-history.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { UsageManager } from "../usage.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { AgentAuthManager } from "../agent-auth-manager.js";
import type { PrepareRunParamsFn } from "../agent-run-params-prep.js";
import type { SystemPromptScope } from "../global-system-prompt.js";
import type { CredentialStore } from "../credential-store.js";
import type { ProviderAccountManager } from "../provider-account-manager.js";
import type { AgentRegistry } from "../../shared/agent-registry.js";
import type { RepoStore } from "../repo-store.js";
import type { EgressAllowlistStore } from "../egress-allowlist-store.js";
import type { SettingsProposalStore } from "../settings-proposal-store.js";
import type { IssueTriggers } from "../services/issue-sessions.js";
import type { ScheduleProposalStore } from "../schedule-proposal-store.js";
import type { ScheduleNotesRequestStore } from "../schedule-notes-request-store.js";
import type { SessionInboxStore } from "../session-inbox-store.js";
import type { DisarmNoticeStore } from "../disarm-notice.js";
import type { SecretStore } from "../secret-store.js";
import type { ServiceManager } from "../service-manager.js";
import type { AgentMergeClaimStore } from "../agent-merge-claims.js";
import type { ScheduleRunner } from "../schedule-runner.js";
import type { SessionContainerManager } from "../session-container.js";
import type { PrStatusPoller } from "../pr-status-poller.js";
import type { ReleaseStatusPoller } from "../release-status-poller.js";
import type { AgentId, AgentProcess } from "../../shared/types.js";
import type { SubscriptionLimitsMap } from "../../shared/types.js";
import type { SessionRunnerInterface, SessionRunnerRegistry, QueuedMessage, SystemTurnDeps } from "../session-runner.js";
import type { GenerateText } from "../non-turn-model.js";
import type { RequestedRestartTurn } from "../services/agent-restart-request.js";
import type { QuotaContinuationManager } from "../services/quota-continuation.js";

export type { QueuedMessage };

export interface ActivateSessionOptions {
  /**
   * docs/295 — leave the composer's merge-continue controls alone.
   *
   * Activation normally pushes a freshly computed `reset_eligible` because a
   * viewer has just arrived and has nothing. A SEND also activates the session,
   * as bookkeeping, and there the same push is wrong twice over: the answer is
   * a PRE-turn one that the very message triggering it is about to invalidate,
   * and it reaches the browser about 10 ms later — cancelling the composer's
   * optimistic hide and putting the controls back on screen, re-ticked, while
   * the turn they belonged to is still running. The post-turn recompute is the
   * authoritative answer for that turn, and it already runs.
   */
  skipResetEligibleSignal?: boolean;
}

export interface ConnectionCtx {
  send: (msg: WsServerMessage) => void;
  broadcastLog: (source: LogSource, text: string) => void;
  sseBroadcast: (event: string, data: unknown) => void;

  getActiveDir: () => string;
  getActiveGitManager: () => GitManager;
  getActiveAppSessionId: () => string | undefined;
  setActiveAppSessionId: (id: string | undefined) => void;
  getActiveSessionDir: () => string | null;
  setActiveSessionDir: (dir: string | null) => void;
  activateSession: (sessionId: string, opts?: ActivateSessionOptions) => void | Promise<void>;

  checkGitIdentity: (dir: string) => void;
  readSystemPrompt: (scope: SystemPromptScope) => Promise<string | undefined>;
  scheduleAutoPush: (git: GitManager, sessionId?: string) => void;
  clearLogBuffer: () => void;
}

export interface RunnerCtx {
  agentFactory: (agentId: AgentId) => AgentProcess;

  getActiveAgentId: () => AgentId;
  setActiveAgentId: (id: AgentId) => void;
  getSelectedModel: () => string | undefined;
  setSelectedModel: (model: string | undefined) => void;
  getSelectedReasoning: () => string | undefined;
  setSelectedReasoning: (effort: string | undefined) => void;

  /** Connection-scoped; use resolveRunner(ctx) to survive disconnects. */
  getRunner: () => SessionRunnerInterface | null;
  getRunnerRegistry: () => SessionRunnerRegistry;
  attachToRunner: (runner: SessionRunnerInterface) => void;
  detachFromRunner: () => void;
}

export interface AppCtx {
  sessionManager: SessionManager;
  chatHistoryManager: ChatHistoryManager;
  createGitManager: (dir: string) => GitManager;
  createRepoGit: (dir: string) => RepoGit;
  githubAuthManager: GitHubAuthManager;
  usageManager: UsageManager;
  authManager: AuthManager;
  authManagers: Map<LoginIntegrationId, AgentAuthManager>;
  runParamsPreps?: Map<AgentId, PrepareRunParamsFn>;
  agentRegistry: AgentRegistry;
  credentialStore: CredentialStore;
  providerAccountManager: ProviderAccountManager;
  trackerFetchImpl?: typeof fetch;

  repoStore: RepoStore;
  warmSessionForRepo: (repoUrl: string) => Promise<void>;
  egressAllowlistStore?: EgressAllowlistStore;
  containerManager?: SessionContainerManager;

  // The settings proposal card is resolved over this connection, and its apply
  // is the whole act each settings route does — so the stores those writes
  // reach have to be here too (docs/299-agent-settings-access req 4).
  settingsProposals?: SettingsProposalStore;
  /** So a turn carries the outcome notice of a schedule proposal (docs/324-scheduled-sessions req 9). */
  scheduleProposals?: ScheduleProposalStore;
  scheduleNotesRequests?: ScheduleNotesRequestStore;
  /** docs/350-issue-event-triggers — the sessions attached to issues, and the rules on their comments. */
  issueTriggers?: IssueTriggers;
  /** So a turn the user starts carries the inbox notice (docs/328-session-message-inbox). */
  sessionInboxStore?: SessionInboxStore;
  /** So a turn the user starts says what they disarmed (docs/354-session-timers req 20). */
  disarmNotices?: DisarmNoticeStore;
  secretStore?: SecretStore;
  serviceManagers?: Map<string, ServiceManager>;
  agentMergeClaims?: AgentMergeClaimStore;
  /** docs/324-scheduled-sessions req 33 — the chat's stop control stops a scheduled run. */
  scheduledRuns?: Pick<ScheduleRunner, "markRunStopped">;

  generateText: GenerateText;
  getSharedRepoDir: (repoUrl: string) => string;
  prStatusPoller: PrStatusPoller;
  releaseStatusPoller: ReleaseStatusPoller;
  /** docs/321 — the same post-turn step dispatched turns get. */
  runRequestedRestart?: (turn: RequestedRestartTurn) => Promise<void>;
  /** docs/324-agent-requested-compaction — likewise. */
  runRequestedCompaction?: (turn: RequestedRestartTurn) => Promise<void>;
  /** docs/306-quota-continuation — likewise: a resident CLI starts its own turns here too. */
  quotaContinuation?: Pick<
    QuotaContinuationManager,
    "recordStandDown" | "continueNow" | "recordTransientProviderError" | "cancelTransientRetry"
  >;
  /** docs/235-agent-self-wake-liveness §9 — likewise, for a one-shot turn the user typed. */
  reportStoppedBackgroundJobs?: SystemTurnDeps["reportStoppedBackgroundJobs"];

  recordAgentRateLimits?: (
    agentId: AgentId,
    session: { usedPct: number | null; resetAt: string } | null,
    weekly: { usedPct: number | null; resetAt: string } | null,
    sessionId?: string,
    /** Consults can use a different credential from the owning session. */
    routeId?: string,
  ) => void;
  getSubscriptionLimitsSnapshot?: () => SubscriptionLimitsMap;
  /** until is epoch milliseconds. */
  markSessionAccountExhausted?: (sessionId: string, until: number, routeId?: string) => void;
  nudgeClaudeOAuthRefresh?: () => void;
  onAgentAuthRequired?: (agentId: AgentId, accountId?: string) => void;
  ensureAgentTokenFresh?: (agentId: AgentId, accountId?: string) => Promise<boolean>;
  removeSessionLogs?: (sessionId: string) => void;
  stopRetainedStack?: (sessionId: string) => Promise<void>;

  workspaceDir: string;
  sessionsRoot: string;
  defaultAgentId: AgentId;
  credentialsDir: string;
}
