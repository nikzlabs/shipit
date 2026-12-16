import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { registerMcpRoutes } from "../api-routes-mcp.js";
import { registerAgentOpsRoutes } from "../../session/agent-ops-routes.js";
import { OrchestratorClient } from "../../session/orchestrator-client.js";
import { requestAccessToken } from "../../session/mcp-oauth-bridge.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import { StubAuthManager, StubGitHubAuthManager, FakeClaudeProcess, createTestDatabaseManager } from "./test-helpers.js";
import { GitHubAuthManager } from "../github-auth.js";
import { CredentialStore } from "../credential-store.js";
import { initGlobalGitConfig } from "../git-config.js";
import { MCP_URL, startFakeMcpOAuth, type FakeMcpOAuth } from "./fake-mcp-oauth.js";

describe("Integration: sign-in to a hand-added MCP server (docs/344-mcp-server-sign-in)", () => {
  let app: FastifyInstance;
  let dir: string;
  let store: CredentialStore;
  let db: DatabaseManager;
  let fake: FakeMcpOAuth;

  beforeEach(async () => {
    db = createTestDatabaseManager();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sign-in-routes-"));
    initGlobalGitConfig(dir);
    store = new CredentialStore(dir);
    fake = await startFakeMcpOAuth();
    app = await buildApp({
      createGitManager: (d: string) => new GitManager(d),
      sessionManager: new SessionManager(db),
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: new StubGitHubAuthManager() as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as any,
      credentialStore: store,
      workspaceDir: dir,
      serveStatic: false,
      mcpOAuthFetchImpl: fake.fetchImpl,
    });
    await app.inject({
      method: "POST", url: "/api/mcp-servers",
      payload: { config: { name: "tunes", type: "http", url: MCP_URL, enabled: true } },
    });
  });

  afterEach(async () => {
    await app.close();
    await fake.close();
    db.close();
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const start = async () => (await app.inject({ method: "POST", url: "/api/mcp-servers/tunes/sign-in" }))
    .json() as { authorizeUrl: string; source: string; state: string };
  const callback = (query: Record<string, string>) =>
    app.inject({ method: "GET", url: `/api/mcp-servers/oauth/callback?${new URLSearchParams(query)}` });
  const signIns = async () =>
    ((await app.inject({ method: "GET", url: "/api/mcp-servers" })).json() as { signIns: object }).signIns;
  /** The route as a session's container reaches it, with its worker token. */
  const accessToken = async (opts: { token?: string; session?: string; url?: string } = {}) => {
    const routes = Fastify();
    await registerMcpRoutes(routes, {
      credentialStore: store,
      runnerRegistry: {} as never,
      serviceManagers: new Map(),
      sseBroadcast: () => undefined,
      workerTokenFor: (id) => id === "s1" ? "worker-secret" : undefined,
      oauthFetchImpl: fake.fetchImpl,
    });
    return routes.inject({
      method: "POST", url: `/api/sessions/${opts.session ?? "s1"}/mcp/access-token`,
      headers: { "x-shipit-worker-token": opts.token ?? "worker-secret" },
      payload: { server: "tunes", url: opts.url ?? MCP_URL },
    });
  };

  it("connects, gives the session its token, and disconnects", async () => {
    const started = await start();
    expect(started.source).toBe("server_tunes");
    const done = await callback(fake.approve(started.authorizeUrl));
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain('"source":"server_tunes"');
    expect(await signIns()).toMatchObject({ tunes: { connected: true } });

    const token = (await accessToken()).json() as { accessToken: string };
    expect(fake.validAccessToken(token.accessToken)).toBe(true);

    expect((await app.inject({ method: "DELETE", url: "/api/mcp-servers/tunes/sign-in" })).statusCode).toBe(200);
    expect(await signIns()).toEqual({});
    expect((await accessToken()).statusCode).toBe(409);
  });

  it("finishes a sign-in from the address the user pastes back (req 10)", async () => {
    const finish = (payload: object) => app.inject({ method: "POST", url: "/api/mcp-servers/tunes/sign-in/finish", payload });
    expect((await finish({})).statusCode).toBe(400);
    const bogus = await finish({ address: "http://127.0.0.1/api/mcp-servers/oauth/callback?code=c&state=unknown" });
    expect(bogus.statusCode).toBe(400);
    expect(bogus.json()).toMatchObject({ error: expect.stringContaining("not from the sign-in") });

    const { code, state } = fake.approve((await start()).authorizeUrl);
    const done = await finish({ address: `http://127.0.0.1/api/mcp-servers/oauth/callback?${new URLSearchParams({ code, state })}` });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ ok: true, message: "Connected to tunes.", signIn: { connected: true, needsReconnect: false } });
    expect(await signIns()).toMatchObject({ tunes: { connected: true } });
  });

  it("gives a token only to the session's own worker, and only for the server's URL", async () => {
    await callback(fake.approve((await start()).authorizeUrl));
    expect((await accessToken({ token: "wrong" })).statusCode).toBe(403);
    expect((await accessToken({ token: "" })).statusCode).toBe(403);
    expect((await accessToken({ session: "s2" })).statusCode).toBe(403);
    expect((await accessToken({ url: "https://evil.example/mcp" })).statusCode).toBe(409);
    const direct = await app.inject({
      method: "POST", url: "/api/sessions/s1/mcp/access-token", payload: { server: "tunes", url: MCP_URL },
    });
    expect(direct.statusCode).toBe(403);
    expect(direct.body).not.toContain(store.getMcpOAuthTokens("server_tunes")!.accessToken);
  });

  it("reaches the bridge through the session's worker, which proves whose it is", async () => {
    await callback(fake.approve((await start()).authorizeUrl));
    const routes = Fastify();
    await registerMcpRoutes(routes, {
      credentialStore: store, runnerRegistry: {} as never, serviceManagers: new Map(), sseBroadcast: () => undefined,
      workerTokenFor: () => "worker-secret", oauthFetchImpl: fake.fetchImpl,
    });
    const baseUrl = await routes.listen({ host: "127.0.0.1", port: 0 });
    const worker = Fastify();
    registerAgentOpsRoutes(worker, {
      createOrchestratorClient: () => new OrchestratorClient({ baseUrl, sessionId: "s1" }), workerToken: "worker-secret",
    });
    const workerUrl = await worker.listen({ host: "127.0.0.1", port: 0 });
    try {
      const token = await requestAccessToken(workerUrl, { serverName: "tunes", url: MCP_URL });
      expect(fake.validAccessToken(token)).toBe(true);
      await expect(requestAccessToken(workerUrl, { serverName: "other", url: MCP_URL })).rejects.toThrow(/changed or turned off/);
    } finally {
      await worker.close();
      await routes.close();
    }
  });

  it("a sign-in left open does not come back after Disconnect, or over a newer one", async () => {
    const older = fake.approve((await start()).authorizeUrl);
    const newer = fake.approve((await start()).authorizeUrl);
    expect((await callback(older)).statusCode).toBe(400);
    expect((await callback(newer)).statusCode).toBe(200);

    const open = fake.approve((await start()).authorizeUrl);
    await app.inject({ method: "DELETE", url: "/api/mcp-servers/tunes/sign-in" });
    expect((await callback(open)).statusCode).toBe(400);
    expect(await signIns()).toEqual({});
  });

  it("no read of the servers carries token material", async () => {
    await callback(fake.approve((await start()).authorizeUrl));
    const { accessToken: at, refreshToken } = store.getMcpOAuthTokens("server_tunes")!;
    const body = (await app.inject({ method: "GET", url: "/api/mcp-servers" })).body;
    expect(body).not.toContain(at);
    expect(body).not.toContain(refreshToken);
  });

  it("a declined sign-in is reported to the page that waits for it", async () => {
    const { state } = await start();
    const res = await callback({ error: "access_denied", error_description: "You said no", state });
    expect(res.body).toContain('"source":"server_tunes"');
    expect(res.body).toContain("You said no");
    // The flow has ended with it.
    expect((await callback({ code: "x", state })).statusCode).toBe(400);
  });

  it("the provider's text cannot end the callback page's script", async () => {
    const res = await callback({ error: "x", error_description: "</script><script>alert(1)</script>" });
    expect(res.body.match(/<\/script>/g)).toHaveLength(1);
    expect(res.body).not.toContain("<script>alert");
  });

  it("gives the reason when the server cannot be signed in to", async () => {
    fake.config.asMetadata.issuer = "https://other.example";
    const res = await app.inject({ method: "POST", url: "/api/mcp-servers/tunes/sign-in" });
    expect(res.statusCode).toBe(502);
    expect((res.json() as { error: string }).error).toMatch(/issuer/);
    expect((await app.inject({ method: "POST", url: "/api/mcp-servers/none/sign-in" })).statusCode).toBe(404);
  });
});
