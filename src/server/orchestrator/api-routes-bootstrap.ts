import { loginIntegrationForService, nativeServiceForHarness } from "../shared/catalogue/index.js";
import type { FastifyInstance } from "fastify";
import { releaseResidentForCredentialChange } from "./resident-spawn-guard.js";
import type { AgentId, CredentialBillingMode, CredentialRoute } from "../shared/types.js";
import { limitsModeKey } from "../shared/types/usage-limits-types.js";
import type { ApiDeps } from "./api-routes.js";
import type { GlobalSettingsPatch } from "../shared/settings-catalogue/index.js";
import type { ServiceManager } from "./service-manager.js";

import {
  applyCredentialRouteOrder,
  applyCredentialUpdate,
  applyGitIdentity,
  applyGlobalSettings,
  applyProviderAccountLabel,
  applyProviderAccountOrder,
  getBootstrapData,
  setAgent,
  setAgentEnv,
  setApiKey,
  clearApiKey,
  seedAndBuildAgentListPayload,
  fullReset,
  listProviderAccounts,
  createProviderAccount,
  deleteProviderAccount,
  startProviderAccountLogin,
  cancelProviderAccountLogin,
  submitProviderAccountCode,
  signOutProvider,
  listCredentialRoutes,
  createStringCredential,
  adoptVoiceKeyAsCredential,
  deleteCredentialRoute,
  pickDeclaredSettings,
  ServiceError,
} from "./services/index.js";
import {
  isAgentSecretsCapable,
  refreshAgentEnvForAllSessions,
  selectAgentEnvForPush,
} from "./session-agent-env.js";
import { releaseResidentsOnStatusCardToggle } from "./resident-spawn-guard.js";
import { markAllSessionStatusesStale } from "./services/session-status.js";
import { getErrorMessage } from "./validation.js";

export async function registerBootstrapRoutes(
  app: FastifyInstance,
  deps: ApiDeps,
): Promise<void> {
  const propagateCredentialChange = (): void => {
    // Auth status is cached; refresh every harness before building the broadcast.
    for (const agent of deps.agentRegistry.list()) deps.agentRegistry.refreshAuth(agent.id);
    deps.sseBroadcast("agent_list", seedAndBuildAgentListPayload(deps.agentRegistry, deps.credentialStore, deps.providerAccountManager));

    refreshAgentEnvForAllSessions(deps.serviceManagers ?? new Map<string, ServiceManager>());
    for (const sessionId of deps.runnerRegistry.ids()) {
      const runner = deps.runnerRegistry.get(sessionId);
      // Resident CLIs retain spawn-time credentials; release idle ones for the next turn.
      releaseResidentForCredentialChange(deps.runnerRegistry.get(sessionId));
      if (!isAgentSecretsCapable(runner)) continue;
      void runner
        .tryPushAgentSecrets(
          selectAgentEnvForPush({
            serviceManager: runner.serviceManager ?? null,
            credentialStore: deps.credentialStore,
          }),
        )
        .catch((err: unknown) => {
          console.warn(`[credentials] agent-env push failed for ${sessionId}:`, getErrorMessage(err));
        });
    }
  };

  // A replaced secret needs a manual refresh; seed can retain the old route's cache.
  const refreshQuotaForCredential = (
    route: { serviceId: string; billingMode: CredentialBillingMode; id: string },
    reason: "manual" | "seed",
  ): void => {
    if (route.billingMode !== "sub" || !deps.refreshSubscriptionLimits) return;
    void deps.refreshSubscriptionLimits(limitsModeKey(route), reason, route.id).catch((err: unknown) => {
      console.warn(`[limits] quota refresh for ${route.id} failed:`, getErrorMessage(err));
    });
  };

  // The layer owns the whole credential write, so its two required side effects
  // are supplied once here rather than remembered at four call sites.
  const credentialApplyDeps = {
    sseBroadcast: deps.sseBroadcast,
    credentialStore: deps.credentialStore,
    propagateCredentialChange,
    broadcastCredentialRoutes: (routes: CredentialRoute[]) => {
      deps.sseBroadcast("credential_routes", { routes });
    },
  };
  const providerAccountApplyDeps = {
    sseBroadcast: deps.sseBroadcast,
    credentialStore: deps.credentialStore,
    providerAccountManager: deps.providerAccountManager,
    broadcastProviderAccounts: (accounts: CredentialRoute[]) => {
      deps.sseBroadcast("provider_accounts", { accounts });
    },
  };

  const forgetQuotaForCredential = (
    route: { serviceId: string; billingMode: CredentialBillingMode; id: string },
  ): void => {
    if (route.billingMode !== "sub") return;
    deps.forgetSubscriptionLimits?.(limitsModeKey(route), route.id);
  };

  app.get("/api/bootstrap", async () => {
    return getBootstrapData(deps);
  });

  app.post<{ Body: { name: string; email: string } }>(
    "/api/settings/git-identity",
    async (request, reply) => {
      try {
        const { identity, outcome } = await applyGitIdentity(deps, request.body.name, request.body.email);
        // A half-written identity is not a saved one: the name can land and the
        // email throw, and answering 200 would report a change that did not
        // happen (docs/299 → "Saved" has to mean saved).
        if (outcome.status !== "applied") {
          reply.code(500).send({ error: outcome.detail ?? "Failed to set git identity", outcome });
          return;
        }
        return identity;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to set git identity: ${getErrorMessage(err)}` });
      }
    },
  );

  // The declared settings' half of the body derives from the catalogue, so an
  // undeclared setting cannot be saved (docs/299-agent-settings-access req 7).
  app.put<{ Body: GlobalSettingsPatch & {
    failoverCutoffs?: Record<string, { session?: number; weekly?: number }>;
    accountSelectionMode?: Record<string, "strict" | "balanced">;
    reviewers?: Record<string, unknown>;
    roles?: Record<string, unknown>;
  } }>(
    "/api/settings",
    async (request, reply) => {
      try {
        const { settings, outcome } = await applyGlobalSettings(deps, {
          agentRegistry: deps.agentRegistry,
          appWorkspaceDir: deps.workspaceDir,
          credentialStore: deps.credentialStore,
          providerAccountManager: deps.providerAccountManager,
          onAutoResolveConflictsEnabled: () => {
            deps.prStatusPoller?.broadcastAllSnapshots();
          },
          onAutoFixCiEnabled: () => {
            deps.prStatusPoller?.broadcastAllSnapshots();
          },
          onAutoFixCiDisabled: () => {
            deps.prStatusPoller?.withdrawAllAutoFix();
          },
          onSessionStatusCardEnabled: () => {
            void markAllSessionStatusesStale({ sessionManager: deps.sessionManager });
          },
          onSessionStatusCardToggled: (enabled) => {
            releaseResidentsOnStatusCardToggle(deps.runnerRegistry, enabled);
          },
          ...pickDeclaredSettings(request.body),
          ...(request.body.failoverCutoffs !== undefined ? { failoverCutoffs: request.body.failoverCutoffs } : {}),
          ...(request.body.accountSelectionMode !== undefined ? { accountSelectionMode: request.body.accountSelectionMode } : {}),
          ...(request.body.reviewers !== undefined ? { reviewers: request.body.reviewers } : {}),
          ...(request.body.roles !== undefined ? { roles: request.body.roles } : {}),
        });
        // A save touches the credential store, the instructions files and the
        // git config, and any of the three can fail on its own. Answering 200
        // for a save that partly landed is the defect docs/299 ("Saved" has to
        // mean saved) removes — so the settings still come back, because they
        // say what actually persisted, but the status says not to trust it.
        if (outcome.status !== "applied") {
          reply.code(500).send({
            error: outcome.detail ?? "Failed to save settings",
            outcome,
            settings,
          });
          return;
        }
        return settings;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to save settings: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Body: { agentId: AgentId } }>(
    "/api/settings/agent",
    async (request, reply) => {
      try {
        return setAgent(deps.agentRegistry, request.body.agentId);
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to set agent: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { key: string; value: string } }>(
    "/api/agents/:id/env",
    async (request, reply) => {
      try {
        const result = setAgentEnv(
          deps.agentRegistry, deps.credentialStore,
          request.params.id as AgentId, request.body.key, request.body.value,
        );
        propagateCredentialChange();
        if (result.route) refreshQuotaForCredential(result.route, "manual");
        deps.sseBroadcast("credential_routes", { routes: listCredentialRoutes(deps.credentialStore) });
        return { agentId: result.agentId, key: result.key, success: true, agents: result.agents };
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to set agent env: ${getErrorMessage(err)}` });
      }
    },
  );

  app.get("/api/credential-routes", async () => {
    return { routes: listCredentialRoutes(deps.credentialStore) };
  });

  app.post<{ Body: { serviceId: string; billingMode: string; secret: string; label?: string } }>(
    "/api/credential-routes",
    async (request, reply) => {
      try {
        const result = createStringCredential(deps.credentialStore, request.body);
        propagateCredentialChange();
        refreshQuotaForCredential(result.route, "seed");
        deps.sseBroadcast("credential_routes", { routes: result.routes });
        return result;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to save credential: ${getErrorMessage(err)}` });
      }
    },
  );

  /*
    The Voice tab's adoption offer (docs/299-direct-provider-calls req 5). It
    sits with the other credential writes because that is what it is: the
    browser cannot POST the key to `/api/credential-routes` itself, since a
    voice key is never sent back to it.

    `propagateCredentialChange` is what seeds background work onto the new
    credential — through `seedAndBuildAgentListPayload`, which writes only when
    nothing is set. Nothing here chooses a model for the user.
  */
  app.post<{ Body: { provider?: string } }>(
    "/api/credential-routes/adopt-voice-key",
    async (request, reply) => {
      try {
        const result = adoptVoiceKeyAsCredential(deps.credentialStore, request.body?.provider ?? "openai");
        propagateCredentialChange();
        refreshQuotaForCredential(result.route, "seed");
        deps.sseBroadcast("credential_routes", { routes: result.routes });
        return result;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to add the voice key as a model provider: ${getErrorMessage(err)}` });
      }
    },
  );

  app.patch<{ Params: { routeId: string }; Body: { label?: string; secret?: string } }>(
    "/api/credential-routes/:routeId",
    async (request, reply) => {
      try {
        const { outcome, ...result } = await applyCredentialUpdate(
          credentialApplyDeps,
          request.params.routeId,
          request.body ?? {},
        );
        if (request.body?.secret !== undefined && result.route) {
          refreshQuotaForCredential(result.route, "manual");
        }
        if (outcome.status !== "applied") {
          reply.code(500).send({ error: outcome.detail ?? "Failed to update credential", outcome });
          return;
        }
        return result;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to update credential: ${getErrorMessage(err)}` });
      }
    },
  );

  app.delete<{ Params: { routeId: string } }>(
    "/api/credential-routes/:routeId",
    async (request, reply) => {
      try {
        const removed = deps.credentialStore.getCredentialRoute(request.params.routeId);
        const result = deleteCredentialRoute(deps.credentialStore, request.params.routeId, deps.runnerRegistry);
        propagateCredentialChange();
        if (removed) forgetQuotaForCredential(removed);
        deps.sseBroadcast("credential_routes", { routes: result.routes });
        return result;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to remove credential: ${getErrorMessage(err)}` });
      }
    },
  );

  app.put<{ Params: { serviceId: string; billingMode: string }; Body: { routeIds?: unknown } }>(
    "/api/credential-routes/:serviceId/:billingMode/order",
    async (request, reply) => {
      try {
        const { outcome, ...result } = await applyCredentialRouteOrder(
          credentialApplyDeps,
          request.params.serviceId,
          request.params.billingMode,
          request.body?.routeIds,
        );
        if (outcome.status !== "applied") {
          reply.code(500).send({ error: outcome.detail ?? "Failed to reorder credentials", outcome });
          return;
        }
        return result;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to reorder credentials: ${getErrorMessage(err)}` });
      }
    },
  );

  app.get("/api/provider-accounts", async () => {
    return listProviderAccounts(deps.providerAccountManager);
  });

  app.post<{ Body: { provider: AgentId; label?: string } }>(
    "/api/provider-accounts",
    async (request, reply) => {
      try {
        const result = createProviderAccount(deps.providerAccountManager, request.body.provider, request.body.label);
        deps.sseBroadcast("provider_accounts", { accounts: result.accounts });
        return result;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to create provider account: ${getErrorMessage(err)}` });
      }
    },
  );

  app.patch<{ Params: { provider: AgentId; accountId: string }; Body: { label: string } }>(
    "/api/provider-accounts/:provider/:accountId",
    async (request, reply) => {
      try {
        const { outcome, ...result } = await applyProviderAccountLabel(
          providerAccountApplyDeps,
          request.params.provider,
          request.params.accountId,
          request.body.label,
        );
        if (outcome.status !== "applied") {
          reply.code(500).send({ error: outcome.detail ?? "Failed to rename provider account", outcome });
          return;
        }
        return result;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to rename provider account: ${getErrorMessage(err)}` });
      }
    },
  );

  app.put<{ Params: { provider: AgentId }; Body: { accountIds?: unknown } }>(
    "/api/provider-accounts/:provider/order",
    async (request, reply) => {
      try {
        const { outcome, ...result } = await applyProviderAccountOrder(
          providerAccountApplyDeps,
          request.params.provider,
          request.body?.accountIds,
        );
        if (outcome.status !== "applied") {
          reply.code(500).send({ error: outcome.detail ?? "Failed to reorder provider accounts", outcome });
          return;
        }
        return result;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to reorder provider accounts: ${getErrorMessage(err)}` });
      }
    },
  );


  app.delete<{
    Params: { provider: AgentId; accountId: string };
    Querystring: { replacementAccountId?: string };
  }>(
    "/api/provider-accounts/:provider/:accountId",
    async (request, reply) => {
      try {
        const replacementAccountId = request.query.replacementAccountId?.trim();
        const result = deleteProviderAccount(
          deps.providerAccountManager,
          deps.sessionManager,
          deps.runnerRegistry,
          request.params.provider,
          request.params.accountId,
          {
            credentialsDir: deps.credentialsDir,
            ...(replacementAccountId ? { replacementAccountId } : {}),
          },
        );
        const disconnectedLogin = loginIntegrationForService(
          nativeServiceForHarness(request.params.provider),
        );
        if (disconnectedLogin) deps.agentRegistry.refreshAuthForLogin(disconnectedLogin);
        else deps.agentRegistry.refreshAuth(request.params.provider);
        deps.sseBroadcast("provider_accounts", { accounts: result.accounts });
        deps.sseBroadcast("agent_list", seedAndBuildAgentListPayload(deps.agentRegistry, deps.credentialStore, deps.providerAccountManager));
        return result;
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to disconnect provider account: ${getErrorMessage(err)}` });
      }
    },
  );

  app.delete<{ Params: { provider: AgentId } }>(
    "/api/provider-accounts/:provider",
    async (request, reply) => {
      try {
        const { provider } = request.params;
        signOutProvider(deps.providerAccountManager, deps.sessionManager, deps.runnerRegistry, provider, {
          credentialsDir: deps.credentialsDir,
        });
        const loginId = loginIntegrationForService(nativeServiceForHarness(provider));
        if (loginId) deps.agentRegistry.refreshAuthForLogin(loginId);
        const payload = seedAndBuildAgentListPayload(deps.agentRegistry, deps.credentialStore, deps.providerAccountManager);
        const accounts = deps.providerAccountManager.list();
        deps.sseBroadcast("agent_list", payload);
        deps.sseBroadcast("provider_accounts", { accounts });
        deps.sseBroadcast("credential_routes", { routes: listCredentialRoutes(deps.credentialStore) });
        return { agents: payload.agents, accounts };
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to clear provider accounts: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Params: { provider: AgentId; accountId: string } }>(
    "/api/provider-accounts/:provider/:accountId/login",
    async (request, reply) => {
      try {
        const result = startProviderAccountLogin(
          deps.providerAccountManager,
          request.params.provider,
          request.params.accountId,
        );
        deps.sseBroadcast("provider_accounts", { accounts: result.accounts });
        reply.code(202).send({ success: true, account: result.account });
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to start account login: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Params: { provider: AgentId; accountId: string } }>(
    "/api/provider-accounts/:provider/:accountId/login/cancel",
    async (request, reply) => {
      try {
        const result = cancelProviderAccountLogin(
          deps.providerAccountManager,
          request.params.provider,
          request.params.accountId,
        );
        deps.sseBroadcast("provider_accounts", { accounts: result.accounts });
        // Cancelling can restore a credentialed account to ready; refresh before broadcast.
        const cancelledLogin = loginIntegrationForService(
          nativeServiceForHarness(request.params.provider),
        );
        if (cancelledLogin) deps.agentRegistry.refreshAuthForLogin(cancelledLogin);
        else deps.agentRegistry.refreshAuth(request.params.provider);
        deps.sseBroadcast("agent_list", seedAndBuildAgentListPayload(deps.agentRegistry, deps.credentialStore, deps.providerAccountManager));
        return { success: true, account: result.account };
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to cancel account login: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Params: { provider: AgentId; accountId: string }; Body: { code: string } }>(
    "/api/provider-accounts/:provider/:accountId/login/code",
    async (request, reply) => {
      try {
        submitProviderAccountCode(
          deps.providerAccountManager,
          request.params.provider,
          request.params.accountId,
          request.body.code,
        );
        return { success: true };
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to submit account login code: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Body: { key: string } }>(
    "/api/auth/api-key",
    async (request, reply) => {
      try {
        setApiKey(deps.credentialStore, request.body.key);
        propagateCredentialChange();
        deps.authManager.kill();
        deps.authManager.checkCredentials();
        deps.sseBroadcast("agent_auth_complete", { loginId: "anthropic-oauth" });
        deps.sseBroadcast("credential_routes", { routes: listCredentialRoutes(deps.credentialStore) });
        return { success: true };
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to set API key: ${getErrorMessage(err)}` });
      }
    },
  );

  app.delete(
    "/api/auth/api-key",
    async (_request, reply) => {
      try {
        // Sign-out can refuse an active turn; clear the API key only after it succeeds.
        signOutProvider(
          deps.providerAccountManager,
          deps.sessionManager,
          deps.runnerRegistry,
          "claude",
          { credentialsDir: deps.credentialsDir },
        );
        clearApiKey(deps.credentialStore);
        propagateCredentialChange();
        deps.agentRegistry.refreshAuthForLogin("anthropic-oauth");
        const payload = seedAndBuildAgentListPayload(deps.agentRegistry, deps.credentialStore, deps.providerAccountManager);
        deps.sseBroadcast("agent_list", payload);
        deps.sseBroadcast("provider_accounts", { accounts: deps.providerAccountManager.list() });
        deps.sseBroadcast("credential_routes", { routes: listCredentialRoutes(deps.credentialStore) });
        return { success: true, agents: payload.agents };
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to sign out of Claude: ${getErrorMessage(err)}` });
      }
    },
  );

  app.delete(
    "/api/codex-auth",
    async (_request, reply) => {
      try {
        signOutProvider(
          deps.providerAccountManager,
          deps.sessionManager,
          deps.runnerRegistry,
          "codex",
          { credentialsDir: deps.credentialsDir },
        );
        // Cancel the legacy flow only after sign-out passes its active-turn guard.
        deps.codexAuthManager.cancel();
        deps.agentRegistry.refreshAuthForLogin("openai-chatgpt");
        const payload = seedAndBuildAgentListPayload(deps.agentRegistry, deps.credentialStore, deps.providerAccountManager);
        deps.sseBroadcast("agent_list", payload);
        deps.sseBroadcast("provider_accounts", { accounts: deps.providerAccountManager.list() });
        deps.sseBroadcast("credential_routes", { routes: listCredentialRoutes(deps.credentialStore) });
        return { success: true, agents: payload.agents };
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to sign out of Codex: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post(
    "/api/reset",
    async (_request, reply) => {
      try {
        await fullReset(
          deps.sessionManager,
          deps.usageManager,
          deps.runnerRegistry,
          deps.workspaceDir,
          deps.repoStore,
          deps.databaseManager,
          deps.composeStopPromises,
          deps.credentialsDir,
          deps.serviceManagers,
        );
        deps.sseBroadcast("full_reset_complete", {});
        return { success: true };
      } catch (err) {
        reply.code(500).send({ error: `Full reset failed: ${getErrorMessage(err)}` });
      }
    },
  );
}
