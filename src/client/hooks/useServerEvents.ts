// eslint-disable-next-line no-restricted-imports -- useEffect: EventSource (SSE) connection lifecycle with cleanup (external system sync)
import { useEffect, useRef, useState } from "react";
import type { LoginIntegrationId } from "../../server/shared/catalogue/types.js";
import type { WsAgentAuthLog } from "../../server/shared/types/ws-server-messages/auth.js";
import { useSessionStore } from "../stores/session-store.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { usePrStore } from "../stores/pr-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useMcpStore } from "../stores/mcp-store.js";
import { useEgressStore } from "../stores/egress-store.js";
import { useScheduleStore } from "../stores/schedule-store.js";
import { useIssueRuleStore } from "../stores/issue-rule-store.js";
import type { ToastData } from "../components/Toast.js";
import { fullResetAllStores } from "../stores/actions/session-actions.js";
import type { AgentId, SessionListRow, RepoInfo, PrStatusSummary, DockerMemoryStats, HostCpuStats, SystemInfo, SubscriptionLimitsMap, PermissionMode, CredentialRoute, EgressSettings, HttpsNotice, UpdateNotice, ScheduleRun, ScheduleView, IssueRuleView, IssueSessionLink } from "../../server/shared/types.js";
import type { ReviewerSlotView, RoleView } from "../../server/shared/types/agent-types.js";
import type { EligibleModelOption, GoalActionModes } from "../agent-types.js";
import { getLoadedClientBuildId, shouldReloadForServerBuild } from "../utils/client-build.js";
import { reloadForUpdate } from "../utils/reload-for-update.js";
import {
  getParkedHarness,
  getSavedModelId,
  getSavedModelSelection,
  saveAgentId,
  saveModelId,
  saveParkedHarness,
} from "../utils/local-storage.js";
import { refreshGlobalSettings } from "../utils/session-data.js";
import { persistHarnessPick } from "../utils/harness-seed.js";
import { newSessionAgentId } from "../utils/new-session-agent.js";
import { resolveAuthedSelection, resolveParkedRestore } from "../utils/resolve-authed-selection.js";
import { useForegroundSignal } from "./useForegroundSignal.js";
import { notifySessionNetworkModeChanged } from "./useSessionNetworkMode.js";
import { notifyPreviewsStopped } from "./usePreviewsStopped.js";
import { retireRewindUndo } from "./message-handlers/rewind-complete.js";
import { adoptModelList } from "../../server/shared/catalogue/model-list.js";

let reloadingForClientUpdate = false;

function backoffMs(attempt: number): number {
  return Math.min(1000 * Math.pow(2, attempt), 30_000);
}

const AUTH_COPY: Partial<Record<LoginIntegrationId, {

  pendingDiagnostic?: string;

  completed?: string;

  failure?: Partial<Record<string, string>>;

  failureDefault?: string;

  expiry?: Partial<Record<"revoked" | "missing_credentials", string>>;
}>> = {
  "anthropic-oauth": {
    pendingDiagnostic:
      "Authentication link received. Paste the authorization code after signing in.",
    completed: "Claude sign-in completed.",
    failure: {
      missing_credentials: "Claude credentials are missing. Sign in again.",
    },
    failureDefault: "Claude sign-in failed. You can retry or copy the diagnostic details.",
    expiry: {
      revoked: "Claude authentication expired. Sign in again.",
      missing_credentials: "Claude credentials are missing. Sign in again.",
    },
  },
  "openai-chatgpt": {
    failure: {
      timeout: "Sign-in timed out. Try again.",
      denied: "Sign-in was denied.",
    },
    failureDefault: "Sign-in failed. Try again.",
  },

  "xai-oauth": {
    failure: {
      timeout: "Sign-in timed out. Try again.",
      denied: "Sign-in was denied.",
    },
    failureDefault: "Sign-in failed. Try again.",
  },

  // The CLI reads the code within 60 seconds of printing the link and gives up
  // there — measured, docs/301-antigravity-harness/probes/signin-exit-shape.md.
  "google-antigravity-oauth": {
    pendingDiagnostic:
      "Sign-in link received. Paste the authorization code within 60 seconds.",
    completed: "Antigravity sign-in completed.",
    failure: {
      timeout: "Sign-in timed out. Try again.",
    },
    failureDefault: "Antigravity sign-in failed. The CLI output below says what happened.",
  },
};

function failureCopy(
  copy: (typeof AUTH_COPY)[LoginIntegrationId],
  reason: string | undefined,
): string {
  return (
    (reason ? copy?.failure?.[reason] : undefined)
    ?? copy?.failureDefault
    ?? "Sign-in failed. Try again."
  );
}

/**
 * Global push events, for every page.
 * Reopens on foreground through `useForegroundSignal`, the same set as the WebSocket, because a
 * killed mobile stream still reads OPEN; the server then re-sends its snapshot.
 * Retries with backoff on CLOSED, because `EventSource` never retries a response that is not
 * `200 text/event-stream`, and an orchestrator restart behind the ingress produces one.
 */
export function useServerEvents(): void {
  const eventSourceRef = useRef<EventSource | null>(null);
  const [connectAttempt, setConnectAttempt] = useState(0);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Every open after the first is a recovery, whatever closed the last one. */
  const hasConnectedRef = useRef(false);

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    const apiHost = import.meta.env.VITE_API_HOST as string | undefined;
    const baseUrl = apiHost ? `${window.location.protocol}//${apiHost}` : "";
    // The server keeps the zone: an agent that sets a timer for "9:00" cannot know the user's.
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    const query = timeZone ? `?timeZone=${encodeURIComponent(timeZone)}` : "";
    const es = new EventSource(`${baseUrl}/api/events${query}`);
    eventSourceRef.current = es;

    es.addEventListener("session_list", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { sessions: SessionListRow[] };
      const store = useSessionStore.getState();
      store.setSessions(data.sessions);
      // Later on the same stream than any event, so these rows are current, also after a reconnect.
      store.forgetTransientRetries(data.sessions.map((s) => s.id));
      // This list has no archived rows, and All sessions has its own copy of every row.
      if (store.allSessionsDialogOpen) {
        void store.fetchAllSessions().catch((err: unknown) => {
          console.error("[sse] refreshing All sessions failed:", err);
        });
      }
    });

    es.addEventListener("session_started", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { session: SessionListRow };
      useSessionStore.getState().setSessions((prev) => {
        const exists = prev.some((s) => s.id === data.session.id);
        if (exists) return prev.map((s) => s.id === data.session.id ? data.session : s);
        return [data.session, ...prev];
      });
    });

    es.addEventListener("session_renamed", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { session: SessionListRow };
      useSessionStore.getState().setSessions((prev) =>
        prev.map((s) => s.id === data.session.id ? data.session : s),
      );
    });

    es.addEventListener("session_transient_retry", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { sessionId: string; transientRetryAt: string | null };
      useSessionStore.getState().setTransientRetryAt(data.sessionId, data.transientRetryAt ?? undefined);
    });

    es.addEventListener("session_agent_started", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { sessionId: string; activity?: string };
      const store = useSessionStore.getState();
      retireRewindUndo(data.sessionId);
      store.setActiveRunnerSessions((prev) => {
        const next = new Set(prev);
        next.add(data.sessionId);
        return next;
      });

      // A system-initiated turn has no client send to set `isLoading`.
      if (data.sessionId === store.sessionId) {
        store.setIsLoading(true);
        if (data.activity) store.setActivity({ label: data.activity });
      }
    });

    es.addEventListener("session_agent_finished", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { sessionId: string };
      const store = useSessionStore.getState();
      store.setActiveRunnerSessions((prev) => {
        const next = new Set(prev);
        next.delete(data.sessionId);
        return next;
      });

      if (data.sessionId === store.sessionId) {
        store.setIsLoading(false);
        store.setActivity(undefined);
      }
    });

    es.addEventListener("active_runners", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        sessionIds: string[];
        runnerIncarnations?: Record<string, number>;
      };
      useSessionStore.getState().setActiveRunnerSessions(() => new Set(data.sessionIds));

      // The recovery path for a viewer whose runner was replaced while its stream was down.
      if (data.runnerIncarnations) {
        useSessionStore.getState().noteRunnerIncarnations(data.runnerIncarnations);
      }
    });

    // Makes the composer and the Session settings dialog read the mode again.
    es.addEventListener("session_egress_changed", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { sessionId: string };
      notifySessionNetworkModeChanged(data.sessionId);
    });

    // Sent only where previews really stop, never for an agent restart that keeps them serving.
    es.addEventListener("session_previews_stopped", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { sessionId: string };
      notifyPreviewsStopped(data.sessionId);
    });

    // This event reattaches a viewer even when no earlier generation is known; the
    // `active_runners` snapshot needs one to see the change.
    es.addEventListener("runner_replaced", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { sessionId: string; incarnation: number };
      useSessionStore
        .getState()
        .noteRunnerIncarnations(
          { [data.sessionId]: data.incarnation },
          { merge: true, live: true },
        );
    });

    es.addEventListener("session_attention", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        awaitingPermissionSessionIds?: string[];
        backgroundTaskSessionIds?: string[];
        sessionId?: string;
        awaitingPermission?: boolean;
        backgroundTasks?: string[];
      };
      const store = useSessionStore.getState();
      if (Array.isArray(data.awaitingPermissionSessionIds)) {
        store.setAwaitingPermissionSessions(() => new Set(data.awaitingPermissionSessionIds));

        // The snapshot replaces the set, so a session that drained its tasks loses its marker.
        store.setBackgroundTaskSessions(
          () => new Map((data.backgroundTaskSessionIds ?? []).map((id) => [id, []])),
        );
        return;
      }
      if (!data.sessionId) return;
      const sid = data.sessionId;

      if (data.awaitingPermission !== undefined) {
        store.setAwaitingPermissionSessions((prev) => {
          const next = new Set(prev);
          if (data.awaitingPermission) next.add(sid);
          else next.delete(sid);
          return next;
        });
      }

      if (data.backgroundTasks) {
        const descriptions = data.backgroundTasks;
        store.setBackgroundTaskSessions((prev) => {
          const next = new Map(prev);
          if (descriptions.length > 0) next.set(sid, descriptions);
          else next.delete(sid);
          return next;
        });
      }
    });

    es.addEventListener("repo_list", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { repos: RepoInfo[] };
      useRepoStore.getState().setRepos(data.repos);
    });

    es.addEventListener("repo_status", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { url: string; status: "cloning" | "ready" };
      useRepoStore.getState().updateRepoStatus(data.url, data.status);
    });

    es.addEventListener("repo_warm_ready", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { url: string; sessionId: string };
      useRepoStore.getState().updateRepoWarmSession(data.url, data.sessionId);
    });

    es.addEventListener("agent_auth_pending", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        loginId: LoginIntegrationId;
        accountId?: string;
        details:
          | { kind: "code-paste-url"; verificationUri: string }
          | { kind: "device-code"; verificationUri: string; userCode: string; expiresInSec: number };
      };

      if (!data.accountId) return;
      useSettingsStore.getState().setProviderAccountAuth(data.loginId, data.accountId, {
        loginId: data.loginId,
        accountId: data.accountId,
        verificationUri: data.details.verificationUri,
        ...(data.details.kind === "device-code" ? { userCode: data.details.userCode } : {}),
      });
      useSettingsStore.getState().setProviderAccountAuthError(data.loginId, data.accountId, null);

      const currentAttemptId =
        useSettingsStore.getState().authDiagnostics[data.accountId]?.attemptId;
      if (currentAttemptId) {
        useSettingsStore.getState().setAuthProgress(data.accountId, {
          attemptId: currentAttemptId,
          message: AUTH_COPY[data.loginId]?.pendingDiagnostic
            ?? "Authentication link received.",
        });
      }
    });

    es.addEventListener("agent_auth_complete", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        loginId: LoginIntegrationId;
        accountId?: string;
      };
      if (!data.accountId) return;
      useSettingsStore.getState().setProviderAccountAuth(data.loginId, data.accountId, null);
      useSettingsStore.getState().setProviderAccountAuthError(data.loginId, data.accountId, null);

      useSettingsStore.getState().finishAuthDiagnostics(
        data.accountId,
        "complete",
        AUTH_COPY[data.loginId]?.completed,
      );
    });

    es.addEventListener("agent_auth_failed", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        loginId: LoginIntegrationId;
        accountId?: string;
        reason?: "timeout" | "denied" | "error" | "revoked" | "missing_credentials" | "duplicate";
        message?: string;
      };
      const copy = AUTH_COPY[data.loginId];

      if (data.reason === "duplicate") {
        useSettingsStore.getState().setProviderAccountNotice(data.loginId, {
          kind: "error",
          message: data.message ?? "That account is already connected.",
        });
        if (data.accountId) {
          useSettingsStore.getState().setProviderAccountAuth(data.loginId, data.accountId, null);
        }
        return;
      }
      const failure = data.message ?? failureCopy(copy, data.reason);
      if (data.accountId) {

        useSettingsStore.getState().setProviderAccountAuth(data.loginId, data.accountId, null);
        useSettingsStore.getState().setProviderAccountAuthError(data.loginId, data.accountId, failure);
        useSettingsStore.getState().finishAuthDiagnostics(data.accountId, "failed", failure);
      }
      // Absent copy means no toast.
      const expiryToast = data.reason === "revoked" || data.reason === "missing_credentials"
        ? copy?.expiry?.[data.reason]
        : undefined;
      if (expiryToast) {
        useUiStore.getState().setToast({
          message: data.message ?? expiryToast,
          action: {
            label: "Sign in",
            onClick: () => {
              useUiStore.getState().setSettingsTab("services");
              useUiStore.getState().setSettingsOpen(true);
            },
          },
          duration: 12000,
        });
      }
    });

    es.addEventListener("agent_auth_progress", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        loginId: LoginIntegrationId;
        accountId?: string;
        attemptId: string;
        message: string;
      };

      if (!data.accountId) return;
      useSettingsStore.getState().setAuthProgress(data.accountId, {
        attemptId: data.attemptId,
        message: data.message,
      });
    });

    es.addEventListener("agent_auth_log", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        loginId: LoginIntegrationId;
        accountId?: string;
        attemptId: string;
        timestamp: string;
        level: WsAgentAuthLog["level"];
        source: WsAgentAuthLog["source"];
        message: string;
      };

      if (!data.accountId) return;
      useSettingsStore.getState().appendAuthLog(data.accountId, {
        attemptId: data.attemptId,
        timestamp: data.timestamp,
        level: data.level,
        source: data.source,
        message: data.message,
      });
    });

    es.addEventListener("github_status", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        authenticated: boolean;
        onboarded: boolean;
        username?: string;
        avatarUrl?: string;
        tokenInvalidReason?: string;
      };
      useSettingsStore.getState().setGithubStatus({
        authenticated: data.authenticated,
        onboarded: data.onboarded,
        ...(data.username ? { username: data.username } : {}),
        ...(data.avatarUrl ? { avatarUrl: data.avatarUrl } : {}),
      });
      if (data.tokenInvalidReason && !data.authenticated) {
        const toast: ToastData = {
          message: "Your GitHub token is invalid or expired. Sign in again to keep pushing.",
          action: {
            label: "Sign in",
            onClick: () => {
              useUiStore.getState().setSettingsTab("integrations");
              useUiStore.getState().setSettingsOpen(true);
            },
          },
          duration: 12000,
        };
        useUiStore.getState().setToast(toast);
      }
    });

    es.addEventListener("agent_list", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        agents: {
          id: string;
          name: string;
          installed: boolean;
          hasRunnableModels: boolean;
          models?: string[];

          supportsReview?: boolean;

          supportsCompaction?: boolean;
          supportsGoals?: boolean;
          goalActions?: GoalActionModes;

          supportedPermissionModes?: PermissionMode[];

          reasoning?: { label: string; options: { value: string; label: string }[] };
          skillInvocationPrefix?: string;
        }[];
        // Resolved server-side; absent means an older server, so keep the bootstrap value.
        canRunTurns?: boolean;
        // Absent means no news, never "cleared".
        harnessOnboardingCompletedAt?: string;

        reviewers?: ReviewerSlotView[];

        roles?: RoleView[];

        nonTurnModel?: { serviceId: string; billingMode: "sub" | "key"; modelId: string } | null;
        nonTurnModelResolved?: {
          serviceId: string;
          billingMode: "sub" | "key";
          modelId: string;
          serviceName: string;
          label: string;
          harnessId?: string;
          execution?: "harness" | "direct";
          source: "pinned" | "default";
        } | null;

        backgroundWorkModels?: EligibleModelOption[];

        modelList?: unknown;
      };
      if (data.reviewers) {
        useSettingsStore.getState().setReviewers(data.reviewers);
      }
      if (data.roles) {
        useSettingsStore.getState().setRoles(data.roles);
      }
      /* An absent field means "not in this event", never "the value is gone". */
      if (data.nonTurnModel !== undefined) {
        useSettingsStore.getState().setSettingValue("services.nonTurnModel", data.nonTurnModel);
      }
      if (data.nonTurnModelResolved !== undefined) {
        useSettingsStore.getState().setNonTurnModelResolved(data.nonTurnModelResolved);
      }
      // req 3 — a credential added while Settings is open has to fill the
      // background-work pickers now, not on the next reload.
      if (data.backgroundWorkModels) {
        useSettingsStore.getState().setBackgroundWorkModels(data.backgroundWorkModels);
      }
      if (typeof data.canRunTurns === "boolean") {
        useSettingsStore.getState().setCanRunTurns(data.canRunTurns);
      }
      if (typeof data.harnessOnboardingCompletedAt === "string") {
        useSettingsStore.getState()
          .setHarnessOnboardingCompletedAt(data.harnessOnboardingCompletedAt);
      }
      const agents = data.agents.map((a) => ({
        ...a,
        models: a.models ?? [],
        supportsReview: a.supportsReview ?? false,
        supportsCompaction: a.supportsCompaction ?? false,
        supportsGoals: a.supportsGoals ?? false,
        supportedPermissionModes: a.supportedPermissionModes,
      }));
      // docs/318 — before the agent list, whose store update re-renders the pickers.
      adoptModelList(data.modelList);
      useUiStore.getState().setAgentList(agents);

      // Persist the redirect, because the WebSocket connect reads the saved seed (docs/142).
      // The restore runs first: a credential can come back on this same event.
      const activeAgentId = useUiStore.getState().activeAgentId;
      const parked = getParkedHarness();
      const restoreTo = resolveParkedRestore(agents, parked);
      if (restoreTo) {
        const agentId = restoreTo.id as AgentId;

        const seedMoved = newSessionAgentId(agents) !== agentId;
        persistHarnessPick({ agentId, agents, ...(parked?.model ? { current: parked.model } : {}) });
        useUiStore.getState().setActiveAgentId(agentId);
        if (seedMoved) {
          useUiStore.getState().setToast({
            message: `${restoreTo.name} is available again — switched back to it.`,
            duration: 8000,
          });
        }
        return;
      }
      const redirect = resolveAuthedSelection(agents, activeAgentId, getSavedModelId());
      if (redirect) {
        // Gate the park on the seed, not on `activeAgentId`, which follows the session being
        // viewed.
        const seedAgentId = newSessionAgentId(agents);
        const seedModelId = getSavedModelId();
        const displacesSeed =
          redirect.agentId !== seedAgentId
          || (!!redirect.modelId && redirect.modelId !== seedModelId);
        // Do not overwrite an existing park: it holds the user's own choice.
        if (displacesSeed && !parked) {
          const saved = getSavedModelSelection();
          saveParkedHarness({
            agentId: seedAgentId,
            ...(seedModelId
              ? {
                  model: {
                    modelId: seedModelId,
                    ...(saved ? { serviceId: saved.serviceId, billingMode: saved.billingMode } : {}),
                  },
                }
              : {}),
          });
        }
        useUiStore.getState().setActiveAgentId(redirect.agentId);
        saveAgentId(redirect.agentId);
        if (redirect.modelId) saveModelId(redirect.modelId);

        if (displacesSeed) {
          const from = agents.find((a) => a.id === seedAgentId);
          const to = agents.find((a) => a.id === redirect.agentId);
          useUiStore.getState().setToast({
            message:
              `${from?.name ?? seedAgentId} has no usable credential right now — `
              + `new sessions will run on ${to?.name ?? redirect.agentId}.`,
            action: {
              label: "Settings",
              onClick: () => {
                useUiStore.getState().setSettingsTab("services");
                useUiStore.getState().setSettingsOpen(true);
              },
            },
            duration: 12000,
          });
        }
      }
    });

    es.addEventListener("provider_accounts", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { accounts: CredentialRoute[] };
      useSettingsStore.getState().setProviderAccounts(data.accounts);
    });

    es.addEventListener("credential_routes", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { routes: CredentialRoute[] };
      useSettingsStore.getState().setCredentialRoutes(data.routes);
    });

    es.addEventListener("egress_settings", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as EgressSettings;
      const store = useEgressStore.getState();
      // The global fields always apply, because the composer shows them; the rest is fetched
      // only when Settings was opened.
      useEgressStore.setState({
        globalEnabled: data.globalEnabled,
        enforcementActive: data.enforcementActive,
        enforcementStatus: data.enforcementStatus
          ?? (data.enforcementActive ? "active" : "no-sidecar"),
        globalLoaded: true,
      });

      if (!store.loaded) return;
      void store.refresh().catch(() => {});
    });

    /* The event carries keys only, so read the settings again. An editor with unsaved edits
       keeps its draft (docs/299-agent-settings-access). */
    es.addEventListener("settings_changed", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { keys?: string[] };
      void refreshGlobalSettings().catch((err: unknown) => {
        console.error("[settings] refresh after a settings change failed:", err);
      });
      // Nor is the MCP panel's list. It is loaded only once the panel was opened.
      if (data.keys?.some((key) => key.startsWith("mcp.")) && useMcpStore.getState().servers.length > 0) {
        void useMcpStore.getState().fetchServers();
        void useMcpStore.getState().fetchOAuthProviders();
      }
      // The allowlist and the containment toggle are not in that payload; the
      // egress store reads them, and only when something is looking at them.
      if (!data.keys?.some((key) => key.startsWith("network."))) return;
      // A session that inherits the workspace default resolves differently now.
      const activeSession = useSessionStore.getState().sessionId;
      if (activeSession) notifySessionNetworkModeChanged(activeSession);
      const egress = useEgressStore.getState();
      if (!egress.loaded) return;
      void egress.refresh().catch(() => {});
    });

    es.addEventListener("pr_status", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        updates: PrStatusSummary[];
        removals?: string[];

        isSnapshot?: boolean;
        scope?: string[];
      };
      usePrStore.getState().applyPrStatusUpdates(data.updates, data.removals, data.isSnapshot, data.scope);
    });

    es.addEventListener("merge_held", (e: MessageEvent) => {
      const { sessionId, message, prUrl } = JSON.parse(e.data as string) as { sessionId: string; message: string; prUrl?: string };
      useUiStore.getState().setToast({
        message, variant: "error", duration: Infinity, key: `merge-held:${sessionId}`, sessionId, ...(prUrl ? { prRepoUrl: prUrl } : {}),
      });
    });

    es.addEventListener("gh_rate_limited", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { resetAt: number | null };
      useSettingsStore.getState().setGithubRateLimit({ resetAt: data.resetAt });
    });

    es.addEventListener("gh_rate_limited_cleared", () => {
      useSettingsStore.getState().setGithubRateLimit(null);
    });

    es.addEventListener("docker_memory", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as DockerMemoryStats;
      useUiStore.getState().setDockerMemory(data);
    });

    es.addEventListener("host_cpu", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as HostCpuStats;
      useUiStore.getState().setHostCpu(data);
    });

    es.addEventListener("subscription_limits", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { limits: SubscriptionLimitsMap };
      useUiStore.getState().setSubscriptionLimits(data.limits);
    });

    es.addEventListener("system_info", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as SystemInfo;
      const loadedClientBuildId = getLoadedClientBuildId();
      if (shouldReloadForServerBuild(loadedClientBuildId, data.buildId) && !reloadingForClientUpdate) {
        reloadingForClientUpdate = true;
        void reloadForUpdate();
        return;
      }
      useUiStore.getState().setProcessStartedAt(data.processStartedAt);
      if (data.version) useUiStore.getState().setVersion(data.version);
      useUiStore.getState().setUpdateMode(data.updateMode ?? "manual");
    });

    // null clears: it is how a reconnect says the install has since been updated.
    es.addEventListener("update_notice", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as UpdateNotice | null;
      useUiStore.getState().setUpdateNotice(data);
    });

    es.addEventListener("https_notice", (e: MessageEvent) => {
      useUiStore.getState().setHttpsNotice(JSON.parse(e.data as string) as HttpsNotice | null);
    });

    es.addEventListener("session_status", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as {
        sessionId: string;
        running?: boolean;
        reason?: "agent-reclaimed" | "memory-pressure";
        idleMs?: number;
      };

      useSessionStore.getState().setActiveRunnerSessions((prev) => {
        if (!prev.has(data.sessionId)) return prev;
        const next = new Set(prev);
        next.delete(data.sessionId);
        return next;
      });

      useSessionStore.getState().setBackgroundTaskSessions((prev) => {
        if (!prev.has(data.sessionId)) return prev;
        const next = new Map(prev);
        next.delete(data.sessionId);
        return next;
      });

      // The global stream is the only path here: the enforcer has disposed the runner that the
      // WebSocket needs.
      if (
        (data.reason === "agent-reclaimed" || data.reason === "memory-pressure")
        && useSessionStore.getState().sessionId === data.sessionId
      ) {
        useSessionStore.getState().setPauseNotice({
          reason: data.reason,
          ...(data.idleMs !== undefined ? { idleMs: data.idleMs } : {}),
          at: Date.now(),
        });
      }
    });

    es.addEventListener("schedules", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { schedules: ScheduleView[] };
      useScheduleStore.getState().setSchedules(data.schedules);
    });

    es.addEventListener("schedule_run", (e: MessageEvent) => {
      const data = JSON.parse(e.data as string) as { run: ScheduleRun };
      useScheduleStore.getState().applyRun(data.run);
    });

    es.addEventListener("issue_rules", (e: MessageEvent) => {
      useIssueRuleStore.getState().setRules((JSON.parse(e.data as string) as { rules: IssueRuleView[] }).rules);
    });

    es.addEventListener("issue_sessions", (e: MessageEvent) => {
      useIssueRuleStore.getState().setLinks((JSON.parse(e.data as string) as { links: IssueSessionLink[] }).links);
    });

    es.addEventListener("full_reset_complete", () => {
      fullResetAllStores();

      if (window.location.pathname !== "/") {
        window.location.href = "/";
      }
    });

    es.addEventListener("server_error", (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data as string) as { message: string };
        console.error("[sse] Server error:", data.message);
      } catch {
        // Malformed data — ignore
      }
    });

    es.onopen = () => {
      reconnectAttemptRef.current = 0;
      // No snapshot of the schedules comes with the connection, and an earlier one missed events.
      const schedules = useScheduleStore.getState();
      void schedules.load();
      void schedules.reloadRuns();
      void useIssueRuleStore.getState().load();
      /* A broadcast does not reach a viewer that was away. The refetch belongs on this
         connection, because the Settings dialog can be open with no session. Not on the first
         open: bootstrap reads the same values. */
      if (!hasConnectedRef.current) {
        hasConnectedRef.current = true;
        return;
      }
      // docs/342-transient-provider-retry — an event missed while away; rows past the sidebar's
      // cap come only from All sessions, so that is read again too.
      const sessionStore = useSessionStore.getState();
      if (Object.keys(sessionStore.transientRetries).length > 0) {
        useSessionStore.setState({ transientRetries: {} });
        void sessionStore.fetchAllSessions().catch((err: unknown) => {
          console.error("[sse] refreshing All sessions after a reconnect failed:", err);
        });
      }
      void refreshGlobalSettings().catch((err: unknown) => {
        console.error("[settings] refresh after reconnecting failed:", err);
      });
      // The allowlist and the containment toggle are not in that payload, and a
      // viewer that was away missed their broadcast too.
      const activeSession = useSessionStore.getState().sessionId;
      if (activeSession) notifySessionNetworkModeChanged(activeSession);
      const egress = useEgressStore.getState();
      if (egress.loaded) void egress.refresh().catch(() => {});
    };

    es.onerror = () => {
      // CLOSED means the browser will not retry (non-200 or wrong content type).
      if (es.readyState !== EventSource.CLOSED) return;
      const attempt = reconnectAttemptRef.current;
      reconnectAttemptRef.current = attempt + 1;
      const delay = backoffMs(attempt);
      console.warn(`[sse] Connection closed — reconnecting in ${delay}ms`);
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = setTimeout(() => setConnectAttempt((n) => n + 1), delay);
    };

    return () => {
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      es.onopen = null;
      es.onerror = null;
      es.close();
      eventSourceRef.current = null;
    };
  }, [connectAttempt]);

  useForegroundSignal({
    onForeground: () => {
      reconnectAttemptRef.current = 0;
      setConnectAttempt((n) => n + 1);
    },
    isConnectionLive: () =>
      eventSourceRef.current !== null &&
      eventSourceRef.current.readyState !== EventSource.CLOSED,
  });
}
