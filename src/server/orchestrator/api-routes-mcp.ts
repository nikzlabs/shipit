import type { FastifyInstance, FastifyReply } from "fastify";
import type { CredentialStore } from "./credential-store.js";
import type { ServiceManager } from "./service-manager.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import {
  ServiceError,
  listMcpServers,
  applyMcpServerAdd,
  applyMcpServerUpdate,
  applyMcpServerRemove,
  startOAuthFlow,
  startServerOAuthFlow,
  finishServerSignInFromAddress,
  handleOAuthCallback,
  abandonOAuthFlow,
  accessTokenForServer,
  boundOAuthSource,
  listServerSignIns,
  tokenDigest,
  listMcpOAuthProviders,
  disconnectMcpOAuth,
  InMemoryOAuthStateStore,
  refreshOAuthTokens,
} from "./services/index.js";
import {
  announceMcpSignInChange,
  applyMcpRelayKeyRenewal,
  applyMcpServerDisconnect,
  type McpApplyDeps,
} from "./services/settings-apply.js";
import {
  MAX_RELAY_CALLS_PER_SESSION,
  relayTarget,
  sendToRelayedServer,
  testRelayedServer,
  type RelayNetwork,
} from "./services/mcp-relay.js";
import type { McpHttpServerConfig } from "../shared/types/mcp-types.js";
import {
  isAgentSecretsCapable,
  refreshAgentEnvForAllSessions,
  selectAgentEnvForPush,
  type AccountAgentEnvSource,
} from "./session-agent-env.js";
import { isServerOAuthSource, serverOAuthSource } from "./mcp-oauth-providers.js";
import { WORKER_AUTH_HEADER, tokensMatch } from "../shared/worker-auth.js";
import { getErrorMessage } from "./validation.js";
import { parseOrigin } from "./api-origin-guard.js";

export interface McpRoutesDeps {
  credentialStore: CredentialStore;
  runnerRegistry: SessionRunnerRegistry;
  serviceManagers: Map<string, ServiceManager>;
  sseBroadcast: (event: string, data: unknown) => void;
  /** The secret that only this session's container and the orchestrator hold. */
  workerTokenFor: (sessionId: string) => string | undefined;
  /** docs/358 — what the server is told about the caller. */
  repositoryFor?: (sessionId: string) => string | undefined;
  relayNetwork?: RelayNetwork;
  oauthStateStore?: InMemoryOAuthStateStore;
  oauthRedirectUri?: string;
  oauthFetchImpl?: typeof fetch;
}

interface McpTestCapableRunner {
  proxyMcpTest(config: unknown): Promise<unknown>;
}

function isMcpTestCapable(runner: unknown): runner is McpTestCapableRunner {
  return (
    !!runner &&
    typeof (runner as McpTestCapableRunner).proxyMcpTest === "function"
  );
}

function serviceErrorBody(reply: FastifyReply, err: unknown): { error: string } {
  if (!(err instanceof ServiceError)) throw err;
  reply.code(err.statusCode);
  return { error: err.message };
}

export function extractPlatformSourcesFromMcpConfig(config: unknown): string[] {
  const found = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      const re = /\$platform:([a-z][a-z0-9_]*)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(value))) found.add(m[1]);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value && typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) visit(item);
    }
  };
  visit(config);
  return [...found];
}

function isMcpAuthFailure(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const ok = (result as { ok?: unknown }).ok;
  const error = (result as { error?: unknown }).error;
  if (ok !== false || typeof error !== "string") return false;
  return /\b401\b/.test(error) || /invalid[_ -]?token|unauthori[sz]ed/i.test(error);
}

async function pushAgentEnvToRunner(
  runner: unknown,
  deps: {
    credentialStore: AccountAgentEnvSource;
  },
): Promise<void> {
  if (!isAgentSecretsCapable(runner)) return;
  await runner.tryPushAgentSecrets(
    selectAgentEnvForPush({
      serviceManager: runner.serviceManager ?? null,
      credentialStore: deps.credentialStore,
    }),
  );
}

export async function registerMcpRoutes(
  app: FastifyInstance,
  deps: McpRoutesDeps,
): Promise<void> {
  const {
    credentialStore,
    runnerRegistry,
    serviceManagers,
    oauthFetchImpl,
  } = deps;
  const oauthStateStore = deps.oauthStateStore ?? new InMemoryOAuthStateStore();
  const applyDeps: McpApplyDeps = {
    credentialStore,
    serviceManagers,
    sseBroadcast: deps.sseBroadcast,
  };

  app.get("/api/mcp-servers", async () => {
    return { servers: listMcpServers(credentialStore), signIns: listServerSignIns(credentialStore) };
  });

  app.post<{ Body: { config?: unknown; secrets?: unknown } }>(
    "/api/mcp-servers",
    async (request, reply) => {
      const { config, secrets } = request.body ?? {};
      try {
        const { value: saved, outcome } = await applyMcpServerAdd(applyDeps, config, secrets);
        if (outcome.status !== "applied") {
          reply.code(500);
          return { error: outcome.detail ?? "Failed to save the MCP server", outcome };
        }
        const relayKey = credentialStore.getMcpRelayKey(saved.name);
        // Shown this once: no read returns it.
        return { server: saved, ...(relayKey !== undefined ? { relayKey } : {}) };
      } catch (err) {
        return serviceErrorBody(reply, err);
      }
    },
  );

  app.put<{ Params: { id: string }; Body: { config?: unknown; secrets?: unknown } }>(
    "/api/mcp-servers/:id",
    async (request, reply) => {
      const { config, secrets } = request.body ?? {};
      try {
        const { value, outcome } = await applyMcpServerUpdate(
          applyDeps,
          request.params.id,
          config,
          secrets,
        );
        if (outcome.status !== "applied") {
          reply.code(500);
          return { error: outcome.detail ?? "Failed to save the MCP server", outcome };
        }
        return { server: value.config };
      } catch (err) {
        return serviceErrorBody(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/mcp-servers/:id/relay-key",
    async (request, reply) => {
      try {
        const { value: relayKey, outcome } = await applyMcpRelayKeyRenewal(applyDeps, request.params.id);
        if (outcome.status !== "applied") {
          reply.code(500);
          return { error: outcome.detail ?? "Failed to save the new key" };
        }
        return { relayKey };
      } catch (err) {
        return serviceErrorBody(reply, err);
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/mcp-servers/:id",
    async (request, reply) => {
      try {
        const { outcome } = await applyMcpServerRemove(applyDeps, request.params.id);
        if (outcome.status !== "applied") {
          reply.code(500);
          return { error: outcome.detail ?? "Failed to remove the MCP server", outcome };
        }
        return { deleted: true };
      } catch (err) {
        return serviceErrorBody(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/mcp-servers/:id/test",
    async (request, reply) => {
      const server = credentialStore.getMcpServer(request.params.id);
      if (!server) {
        reply.code(404);
        return { error: `MCP server "${request.params.id}" not found` };
      }

      if (server.type === "http" && server.viaShipIt) {
        return testRelayedServer(credentialStore, server, deps.relayNetwork);
      }

      // User-supplied MCP commands must run inside a session container.
      let runner: McpTestCapableRunner | undefined;
      for (const id of runnerRegistry.ids()) {
        const candidate = runnerRegistry.get(id);
        if (isMcpTestCapable(candidate)) {
          runner = candidate;
          break;
        }
      }
      if (!runner) {
        reply.code(409);
        return {
          error: "No active session container. Start a session first to test MCP servers.",
        };
      }

      const source = boundOAuthSource(credentialStore, server);
      if (server.type === "http" && source && isServerOAuthSource(source)) {
        return testSignedInServer(runner, server);
      }

      try {
        const first = await runner.proxyMcpTest(server);
        if (!isMcpAuthFailure(first)) return first;

        const platformSources = extractPlatformSourcesFromMcpConfig(server);
        if (platformSources.length === 0) return first;

        const refreshed: string[] = [];
        const failed: string[] = [];
        for (const source of platformSources) {
          try {
            await refreshOAuthTokens({
              source,
              credentialStore,
              ...(oauthFetchImpl !== undefined ? { fetchImpl: oauthFetchImpl } : {}),
            });
            refreshed.push(source);
          } catch (err) {
            failed.push(`${source}: ${getErrorMessage(err)}`);
          }
        }

        if (refreshed.length === 0) {
          return {
            ok: false,
            error:
              `MCP OAuth token was rejected and refresh failed. ` +
              `Reconnect this provider in Settings. ${failed.join("; ")}`,
          };
        }

        refreshAgentEnvForAllSessions(serviceManagers);
        await pushAgentEnvToRunner(runner, { credentialStore });
        const retry = await runner.proxyMcpTest(server);
        if (!isMcpAuthFailure(retry)) return retry;
        return {
          ok: false,
          error:
            `MCP OAuth token was rejected even after refreshing ` +
            `${refreshed.join(", ")}. Reconnect this provider in Settings.`,
        };
      } catch (err) {
        return { ok: false, error: getErrorMessage(err) };
      }
    },
  );

  async function testSignedInServer(
    runner: McpTestCapableRunner,
    server: McpHttpServerConfig,
  ): Promise<unknown> {
    const request = { credentialStore, serverName: server.name, url: server.url,
      ...(oauthFetchImpl !== undefined ? { fetchImpl: oauthFetchImpl } : {}) };
    const before = JSON.stringify(listServerSignIns(credentialStore));
    const test = async (token: string): Promise<unknown> => {
      const others = Object.entries(server.headers ?? {})
        .filter(([name]) => name.trim().toLowerCase() !== "authorization");
      return runner.proxyMcpTest({
        ...server,
        headers: { ...Object.fromEntries(others), Authorization: `Bearer ${token}` },
      });
    };
    try {
      const token = await accessTokenForServer(request);
      const first = await test(token);
      if (!isMcpAuthFailure(first)) return first;
      const refreshed = await accessTokenForServer({ ...request, rejected: tokenDigest(token) });
      if (refreshed === token) {
        return { ok: false, error: "The server rejected the sign-in although its token is new. Reconnect it." };
      }
      const retry = await test(refreshed);
      return isMcpAuthFailure(retry)
        ? { ok: false, error: "The server rejected the sign-in even after a refresh. Reconnect it." }
        : retry;
    } catch (err) {
      return { ok: false, error: getErrorMessage(err) };
    } finally {
      if (JSON.stringify(listServerSignIns(credentialStore)) !== before) announceMcpSignInChange(applyDeps);
    }
  }

  app.get("/api/mcp-servers/oauth/providers", async () => {
    return {
      providers: listMcpOAuthProviders(credentialStore).map(({ provider, status }) => ({
        id: provider.id,
        label: provider.label,
        description: provider.description,
        mcpUrl: provider.mcpUrl,
        defaultServerName: provider.defaultServerName,
        status,
      })),
    };
  });

  app.post<{ Body: { source?: string; redirectUri?: string } }>(
    "/api/mcp-servers/oauth/start",
    async (request, reply) => {
      const source = typeof request.body?.source === "string" ? request.body.source : "";
      if (!source) {
        reply.code(400);
        return { error: "source is required" };
      }
      const redirectUri =
        deps.oauthRedirectUri ??
        request.body?.redirectUri ??
        deriveCallbackUrl(request.headers);
      try {
        const result = await startOAuthFlow({
          source,
          stateStore: oauthStateStore,
          redirectUri,
          credentialStore,
          ...(oauthFetchImpl !== undefined ? { fetchImpl: oauthFetchImpl } : {}),
        });
        return result;
      } catch (err) {
        return serviceErrorBody(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/mcp-servers/:id/sign-in",
    async (request, reply) => {
      const server = credentialStore.getMcpServer(request.params.id);
      if (server?.type === "http" && server.viaShipIt) {
        reply.code(400);
        return { error: "ShipIt calls this server with a key of its own, so there is nothing to sign in to" };
      }
      try {
        return await startServerOAuthFlow({
          serverName: request.params.id,
          stateStore: oauthStateStore,
          redirectUri: deps.oauthRedirectUri ?? deriveCallbackUrl(request.headers),
          credentialStore,
          ...(oauthFetchImpl !== undefined ? { fetchImpl: oauthFetchImpl } : {}),
        });
      } catch (err) {
        return serviceErrorBody(reply, err);
      }
    },
  );

  // docs/344 req 10 — the address a paste-back sign-in ended on.
  app.post<{ Params: { id: string }; Body: { address?: unknown } | null }>(
    "/api/mcp-servers/:id/sign-in/finish",
    async (request, reply) => {
      const address = request.body?.address;
      if (typeof address !== "string" || !address.trim()) {
        reply.code(400);
        return { error: "address is required" };
      }
      try {
        const result = await finishServerSignInFromAddress({
          serverName: request.params.id,
          address,
          stateStore: oauthStateStore,
          credentialStore,
          ...(oauthFetchImpl !== undefined ? { fetchImpl: oauthFetchImpl } : {}),
        });
        announceMcpSignInChange(applyDeps);
        // The row shows this even when its next read of the list fails.
        const signIn = listServerSignIns(credentialStore)[request.params.id];
        return { ok: true, message: `Connected to ${result.label}.`, ...(signIn ? { signIn } : {}) };
      } catch (err) {
        return serviceErrorBody(reply, err);
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/mcp-servers/:id/sign-in",
    async (request, reply) => {
      try {
        oauthStateStore.cancel(serverOAuthSource(request.params.id));
        await applyMcpServerDisconnect(applyDeps, request.params.id);
        return { disconnected: true };
      } catch (err) {
        return serviceErrorBody(reply, err);
      }
    },
  );

  // docs/344 — the session's MCP bridge asks for the token of each request. Everything that
  // decides it is here: the bridge runs where the agent can call this route itself.
  app.post<{ Params: { sessionId: string }; Body: { server?: unknown; url?: unknown; rejected?: unknown } | null }>(
    "/api/sessions/:sessionId/mcp/access-token",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      // The answer is a credential, so not being a known container's address is not enough. A
      // local-mode session has no container, and no bridge that would ask.
      if (!tokensMatch(deps.workerTokenFor(request.params.sessionId), request.headers[WORKER_AUTH_HEADER])) {
        reply.code(403);
        return { error: "This endpoint is for session containers." };
      }
      const { server, url, rejected } = request.body ?? {};
      if (typeof server !== "string" || typeof url !== "string") {
        reply.code(400);
        return { error: "server and url are required" };
      }
      const before = JSON.stringify(listServerSignIns(credentialStore));
      try {
        return {
          accessToken: await accessTokenForServer({
            credentialStore,
            serverName: server,
            url,
            ...(typeof rejected === "string" ? { rejected } : {}),
            ...(oauthFetchImpl !== undefined ? { fetchImpl: oauthFetchImpl } : {}),
          }),
        };
      } catch (err) {
        return serviceErrorBody(reply, err);
      } finally {
        if (JSON.stringify(listServerSignIns(credentialStore)) !== before) announceMcpSignInChange(applyDeps);
      }
    },
  );

  // docs/358-private-mcp-servers — a context of its own, for the body as the session sent it.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => { done(null, body); });
    const running = new Map<string, number>();
    scope.post<{ Params: { sessionId: string; server: string }; Body: Buffer | undefined }>(
      "/api/sessions/:sessionId/mcp/relay/:server",
      { config: { containerAccessible: true } },
      async (request, reply) => {
        const { sessionId, server } = request.params;
        if (!tokensMatch(deps.workerTokenFor(sessionId), request.headers[WORKER_AUTH_HEADER])) {
          return reply.code(403).send({ error: "This endpoint is for session containers." });
        }
        const calls = running.get(sessionId) ?? 0;
        if (calls >= MAX_RELAY_CALLS_PER_SESSION) {
          return reply.code(429).send({ error: "Too many calls to MCP servers through ShipIt at the same time in this session" });
        }
        running.set(sessionId, calls + 1);
        const left = new AbortController();
        reply.raw.once("close", () => {
          left.abort();
          const rest = (running.get(sessionId) ?? 1) - 1;
          if (rest > 0) running.set(sessionId, rest);
          else running.delete(sessionId);
        });
        try {
          const response = await sendToRelayedServer({
            target: relayTarget(credentialStore, server),
            headers: request.headers,
            body: request.body ?? Buffer.alloc(0),
            caller: { sessionId, repository: deps.repositoryFor?.(sessionId) },
            signal: left.signal,
            network: deps.relayNetwork,
          });
          reply.code(response.statusCode ?? 502);
          const contentType = response.headers["content-type"];
          if (contentType !== undefined) reply.header("content-type", contentType);
          return await reply.send(response);
        } catch (err) {
          if (!(err instanceof ServiceError)) throw err;
          return reply.code(err.statusCode).send({ error: err.message });
        }
      },
    );
  });

  app.get<{ Querystring: {
    code?: string; state?: string; iss?: string; error?: string; error_description?: string;
  } }>(
    "/api/mcp-servers/oauth/callback",
    {
      // Permit the provider's redirect; handleOAuthCallback validates one-time state.
      config: { crossOriginNavigation: true },
    },
    async (request, reply) => {
      const { code, state, iss, error, error_description: errorDescription } = request.query;
      if (error) {
        reply.type("text/html");
        return renderClosePopupHtml({
          ok: false,
          // The page that waits knows its own source, not the state.
          source: (state ? abandonOAuthFlow(oauthStateStore, state) : undefined) ?? "",
          message: errorDescription ?? error,
        });
      }
      if (!code || !state) {
        reply.code(400).type("text/html");
        return renderClosePopupHtml({
          ok: false,
          source: state ?? "",
          message: "Missing code or state parameter",
        });
      }
      const source = oauthStateStore.sourceOf(state) ?? "";
      try {
        const result = await handleOAuthCallback({
          input: { code, state, ...(iss !== undefined ? { iss } : {}) },
          stateStore: oauthStateStore,
          credentialStore,
          fetchImpl: oauthFetchImpl,
        });
        announceMcpSignInChange(applyDeps);
        reply.type("text/html");
        return renderClosePopupHtml({
          ok: true,
          source: result.source,
          message: `Connected to ${result.label}.`,
        });
      } catch (err) {
        const message = err instanceof ServiceError ? err.message : getErrorMessage(err);
        reply.code(err instanceof ServiceError ? err.statusCode : 500).type("text/html");
        return renderClosePopupHtml({ ok: false, source, message });
      }
    },
  );

  app.delete<{ Params: { source: string } }>(
    "/api/mcp-servers/oauth/:source",
    async (request, reply) => {
      try {
        disconnectMcpOAuth(credentialStore, request.params.source);
        refreshAgentEnvForAllSessions(serviceManagers);
        return { deleted: true };
      } catch (err) {
        return serviceErrorBody(reply, err);
      }
    },
  );
}

function deriveCallbackUrl(headers: Record<string, string | string[] | undefined>): string {
  // The origin guard has matched Origin to ShipIt's own address, and unlike the headers below it
  // keeps the page's https behind a TLS proxy that sends no X-Forwarded-Proto (#3439).
  const origin = parseOrigin(headerString(headers.origin) ?? "");
  if (origin) return `${origin.protocol}//${origin.host}/api/mcp-servers/oauth/callback`;
  const proto = headerString(headers["x-forwarded-proto"]) ?? "http";
  const host = headerString(headers["x-forwarded-host"]) ?? headerString(headers.host) ?? "localhost:3000";
  return `${proto}://${host}/api/mcp-servers/oauth/callback`;
}

function headerString(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v[0];
  return v;
}

function renderClosePopupHtml(opts: { ok: boolean; source: string; message: string }): string {
  const payload = JSON.stringify({
    type: "shipit-mcp-oauth-result",
    ok: opts.ok,
    source: opts.source,
    message: opts.message,
    // The message can be the provider's text: `</script>` in it must not end the script.
  }).replace(/</g, "\\u003c");
  const safeMessage = escapeHtml(opts.message);
  const title = opts.ok ? "Connected" : "Connection failed";
  const color = opts.ok ? "#10b981" : "#ef4444";
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${title} — ShipIt</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0a0a0a; color: #f5f5f5; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { background: #171717; border: 1px solid #262626; border-radius: 12px; padding: 24px 32px; max-width: 420px; text-align: center; }
    h1 { color: ${color}; font-size: 18px; margin: 0 0 8px; }
    p { color: #a3a3a3; font-size: 14px; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${safeMessage}</p>
    <p style="margin-top:12px;font-size:12px;color:#525252;">You can close this window.</p>
  </div>
  <script>
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage(${payload}, window.location.origin);
      }
    } catch (e) {}
    try {
      // For a window without an opener, which is how a hand-added server's login page is opened.
      new BroadcastChannel("shipit-mcp-oauth").postMessage(${payload});
    } catch (e) {}
    setTimeout(function() { window.close(); }, 800);
  </script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
