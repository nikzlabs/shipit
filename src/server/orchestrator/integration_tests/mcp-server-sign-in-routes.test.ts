import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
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
  const accessToken = (headers: Record<string, string> = {}, url = MCP_URL) => app.inject({
    method: "POST", url: "/api/sessions/s1/mcp/access-token", headers, payload: { server: "tunes", url },
  });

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

  it("never gives a token to a page, or for another URL", async () => {
    await callback(fake.approve((await start()).authorizeUrl));
    expect((await accessToken({ origin: "http://localhost:80", host: "localhost:80" })).statusCode).toBe(403);
    expect((await accessToken({ "sec-fetch-site": "same-origin" })).statusCode).toBe(403);
    expect((await accessToken({}, "https://evil.example/mcp")).statusCode).toBe(409);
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
