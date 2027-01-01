import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../session-namer.js", () => ({
  generateSessionName: vi.fn().mockResolvedValue({ name: null }),
}));

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { RepoStore } from "../repo-store.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "../github-auth.js";
import { DatabaseManager } from "../../shared/database.js";
import type { CredentialStore } from "../credential-store.js";
import type { SessionInfo } from "../../shared/types.js";
import { INBOX_TURN_TEXT } from "../services/session-inbox-notice.js";
import { clearSessionReportRateLimits } from "../services/session-report.js";
import { DEFAULT_MAX_SPAWNED_SESSIONS_PER_TURN } from "../services/child-sessions.js";
import {
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  pinGitToLocalTransports,
  seedRepoCacheWithLocalBare,
} from "./test-helpers.js";
import { waitFor } from "./container-test-helpers.js";

const API = "https://github.com/acme/api.git";
const WEB = "https://github.com/Acme/Web";
const UNTRUSTED = "https://github.com/acme/untrusted.git";
const CLONING = "https://github.com/acme/cloning.git";

describe("Integration: child sessions from a sandbox (docs/359)", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let credentialStore: CredentialStore;
  let githubAuth: StubGitHubAuthManager;
  let sessionManager: SessionManager;
  let repoStore: RepoStore;
  let agents: FakeClaudeProcess[];
  let restoreGit: () => void;

  /** On disk, so that a second app reads what the first one left. */
  const openDatabase = () => new DatabaseManager(path.join(tmpDir, "restart.db"));

  async function boot(): Promise<void> {
    agents = [];
    githubAuth = new StubGitHubAuthManager();
    sessionManager = new SessionManager(dbManager);
    repoStore = new RepoStore(dbManager);
    app = await buildApp({
      credentialStore,
      databaseManager: dbManager,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      repoStore,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: githubAuth as unknown as GitHubAuthManager,
      agentFactory: () => {
        const agent = new FakeClaudeProcess();
        agents.push(agent);
        return agent as never;
      },
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    await app.ready();
  }

  beforeEach(async () => {
    clearSessionReportRateLimits();
    restoreGit = pinGitToLocalTransports();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-sandbox-spawn-"));
    dbManager = openDatabase();
    credentialStore = createTestCredentialStore(tmpDir);
    const repos = new RepoStore(dbManager);
    for (const url of [API, WEB, UNTRUSTED]) {
      seedRepoCacheWithLocalBare({ tmpDir, repoUrl: url, bare: true });
      repos.add(url);
      repos.setReady(url);
      repos.setTrusted(url, url !== UNTRUSTED);
    }
    await boot();
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    restoreGit();
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  async function createSandbox(capabilities: Record<string, boolean>): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/sessions/sandbox", payload: { capabilities } });
    expect(res.statusCode).toBe(200);
    expect(res.json().capabilities).toMatchObject(capabilities);
    return res.json<{ session: { id: string } }>().session.id;
  }

  const spawn = (parentId: string, payload: Record<string, unknown>) => app.inject({
    method: "POST",
    url: `/api/sessions/${parentId}/spawn`,
    payload: { prompt: "Add the endpoint", title: "Endpoint", ...payload },
  });

  const setGrant = (id: string, sessions: boolean) =>
    app.inject({ method: "PUT", url: `/api/sessions/${id}/capabilities`, payload: { capabilities: { sessions } } });

  const childrenOf = (id: string) => sessionManager.findChildren(id);

  /** Every started session, and every clone made of a repository that must be refused. */
  const startedRows = () => dbManager.db
    .prepare("SELECT id FROM sessions WHERE warm = 0 OR remote_url IN (?, ?)").all(UNTRUSTED, CLONING);

  const repoGrants = () => repoStore.list().map(({ url, status, trusted }) => ({ url, status, trusted }));

  async function inbox(id: string): Promise<string[]> {
    const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/inbox/read`, payload: {} });
    return res.json<{ messages: { text: string }[] }>().messages.map((m) => m.text);
  }

  /** The turn that ShipIt starts so that the sandbox's agent hears of its inbox. */
  async function inboxTurn(): Promise<FakeClaudeProcess> {
    const isTurn = (a: FakeClaudeProcess) => a.runCalled && a.lastPrompt.endsWith(INBOX_TURN_TEXT);
    await waitFor(() => agents.some(isTurn), 10_000, "the turn that tells the sandbox");
    return agents.find(isTurn)!;
  }

  it("refuses without the grant and names it; the user's grant then applies at once, and a revoke too", { timeout: 20_000 }, async () => {
    const sandbox = await createSandbox({ git: true });
    for (const payload of [{ repoUrl: "acme/api" }, {}, { repoUrl: "acme/api", detached: true }]) {
      const refused = await spawn(sandbox, payload);
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error).toContain("Start sessions in your repositories");
    }
    const list = await app.inject({ method: "GET", url: `/api/sessions/${sandbox}/spawn-repos` });
    expect(list.statusCode).toBe(400);
    expect(list.json().repos).toBeUndefined();

    const granted = await setGrant(sandbox, true);
    expect(granted.json()).toMatchObject({ capabilities: { git: true, sessions: true }, pendingRestart: false });
    expect((await spawn(sandbox, { repoUrl: "acme/api" })).statusCode).toBe(200);

    await setGrant(sandbox, false);
    expect((await spawn(sandbox, { repoUrl: "acme/api" })).statusCode).toBe(400);
    expect(childrenOf(sandbox)).toHaveLength(1);
  });

  it("starts ordinary children in two repositories, whatever the spelling, with none of the grants", { timeout: 20_000 }, async () => {
    const sandbox = await createSandbox({ git: true, docker: true, dangerousGitHubOps: true, sessions: true });
    const list = await app.inject({ method: "GET", url: `/api/sessions/${sandbox}/spawn-repos` });
    expect(list.json().repos.map((r: { name: string }) => r.name).sort()).toEqual(["acme/api", "acme/web"]);

    for (const [repoUrl, stored] of [
      ["ACME/Api", API], ["acme/api.git", API], ["git@github.com:acme/API.git", API],
      ["acme/web", WEB], ["https://github.com/acme/web.git", WEB],
    ]) {
      const res = await spawn(sandbox, { repoUrl, title: `Child for ${repoUrl}` });
      expect(res.statusCode, repoUrl).toBe(200);
      const child = sessionManager.get(res.json<{ sessionId: string }>().sessionId)!;
      expect(child).toMatchObject({ remoteUrl: stored, parentSessionId: sandbox, rootSessionId: sandbox });
      expect(child.kind).toBeUndefined();
      expect(child.capabilities).toBeUndefined();
    }
  });

  it("refuses a missing, unknown, untrusted or unready repository, and leaves no session and no new repository", { timeout: 20_000 }, async () => {
    const sandbox = await createSandbox({ sessions: true });
    // The warm pool clones an untrusted repository too, and runs nothing in it.
    await waitFor(() => !!repoStore.get(UNTRUSTED)?.warmSessionId, 10_000, "the warm pool");
    // After the start, which marks a clone that a restart cut off as failed.
    repoStore.add(CLONING);
    repoStore.setTrusted(CLONING, true);
    const before = { rows: startedRows(), repos: repoGrants() };

    for (const payload of [{}, { repoUrl: " " }, { repoUrl: 7 }]) {
      const res = await spawn(sandbox, payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("--repo");
    }
    for (const repoUrl of [
      "acme/unknown", "https://user:hunter2@attacker.example/github.com/acme/api.git",
      "https://user:hunter2@github.com:bad/acme/api.git", "acme/tool?token=hunter2",
    ]) {
      const res = await spawn(sandbox, { repoUrl });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("shipit session repos");
      expect(res.json().error).not.toContain("hunter2");
    }
    const untrusted = await spawn(sandbox, { repoUrl: "acme/untrusted" });
    expect(untrusted.statusCode).toBe(403);
    expect(untrusted.json()).toMatchObject({ code: "repository_untrusted" });
    const cloning = await spawn(sandbox, { repoUrl: "acme/cloning" });
    expect(cloning.statusCode).toBe(400);
    expect(cloning.json().error).toContain("still cloning");

    expect(startedRows()).toEqual(before.rows);
    expect(repoGrants()).toEqual(before.repos);
  });

  const spawnRepos = (id: string) => app.inject({ method: "GET", url: `/api/sessions/${id}/spawn-repos` });

  async function expectRepoRefused(id: string): Promise<void> {
    const before = childrenOf(id).length;
    for (const repoUrl of ["acme/web", "acme/api", ""]) {
      const res = await spawn(id, { repoUrl });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain("propose_repo_session");
    }
    expect((await spawnRepos(id)).statusCode).toBe(400);
    expect(childrenOf(id)).toHaveLength(before);
  }

  it("lets every repository session below the sandbox name a repository, while the grant is on (req 17)", { timeout: 30_000 }, async () => {
    const sandbox = await createSandbox({ sessions: true });
    const child = (await spawn(sandbox, { repoUrl: "acme/api" })).json<{ sessionId: string }>().sessionId;

    const named = await spawn(child, { repoUrl: "acme/web" });
    expect(named.statusCode).toBe(200);
    const grandchild = named.json<{ sessionId: string }>().sessionId;
    expect(sessionManager.get(grandchild)).toMatchObject({
      remoteUrl: WEB, parentSessionId: child, rootSessionId: sandbox,
    });
    expect((await spawnRepos(grandchild)).json().repos.map((r: { name: string }) => r.name).sort()).toEqual(["acme/api", "acme/web"]);
    expect((await spawn(grandchild, { repoUrl: "acme/api" })).statusCode).toBe(200);

    // Without a name: its own repository, as before.
    const own = await spawn(grandchild, {});
    expect(sessionManager.get(own.json<{ sessionId: string }>().sessionId)?.remoteUrl).toBe(WEB);

    const untrusted = await spawn(child, { repoUrl: "acme/untrusted" });
    expect(untrusted.statusCode).toBe(403);
    expect(untrusted.json()).toMatchObject({ code: "repository_untrusted" });
    expect((await spawn(child, { repoUrl: "acme/unknown" })).statusCode).toBe(400);

    await setGrant(sandbox, false);
    await expectRepoRefused(child);
    await expectRepoRefused(grandchild);
    expect((await spawn(child, {})).statusCode).toBe(200);
  });

  it("fails a spawn whose grant goes away during the claim, and leaves no session", { timeout: 20_000 }, async () => {
    const sandbox = await createSandbox({ sessions: true });
    const child = (await spawn(sandbox, { repoUrl: "acme/api" })).json<{ sessionId: string }>().sessionId;
    const rows = startedRows().length;
    const isTrusted = repoStore.isTrusted.bind(repoStore);
    // The last check before the claim.
    const spy = vi.spyOn(repoStore, "isTrusted").mockImplementation((url) => {
      sessionManager.setCapabilities(sandbox, { ...sessionManager.get(sandbox)!.capabilities!, sessions: false });
      return isTrusted(url);
    });
    const res = await spawn(child, { repoUrl: "acme/web" });
    spy.mockRestore();
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("propose_repo_session");
    expect(childrenOf(child)).toHaveLength(0);
    expect(startedRows()).toHaveLength(rows);
  });

  it("keeps a child in another repository when its parent's repository is removed", { timeout: 20_000 }, async () => {
    const sandbox = await createSandbox({ sessions: true });
    const id = async (parent: string, repoUrl: string) =>
      (await spawn(parent, { repoUrl })).json<{ sessionId: string }>().sessionId;
    const api = await id(sandbox, "acme/api");
    const inner = await id(api, "acme/api");
    const web = await id(inner, "acme/web");
    await app.inject({ method: "POST", url: `/api/sessions/${inner}/children/${web}/notify-on-merge` });
    expect(sessionManager.armedChildWatches(inner)).toHaveLength(1);
    const res = await app.inject({ method: "DELETE", url: `/api/repos/${encodeURIComponent(API)}` });
    expect(res.statusCode).toBe(200);
    expect(sessionManager.get(inner)?.userArchived).toBe(true);
    expect(sessionManager.get(web)?.userArchived).toBeUndefined();
    expect(sessionManager.armedChildWatches(inner)).toEqual([]);
    expect(sessionManager.get(web)).toMatchObject({ parentSessionId: sandbox, rootSessionId: sandbox });
  });

  it("keeps a child that a session started while its sibling was archived with the repository", { timeout: 20_000 }, async () => {
    const sandbox = await createSandbox({ sessions: true });
    const id = async (parent: string, repoUrl: string) =>
      (await spawn(parent, { repoUrl })).json<{ sessionId: string }>().sessionId;
    const api = await id(sandbox, "acme/api");
    const siblings = [await id(api, "acme/api"), await id(api, "acme/api")];
    const web = await id(sandbox, "acme/web");
    const archive = sessionManager.archive.bind(sessionManager);
    let first: string | undefined;
    sessionManager.archive = (sessionId, ...rest) => {
      first ??= sessionId;
      if (sessionId === first) sessionManager.moveToParent(web, siblings.find((s) => s !== first)!);
      return archive(sessionId, ...rest);
    };
    await app.inject({ method: "DELETE", url: `/api/repos/${encodeURIComponent(API)}` });
    expect(siblings).toContain(first);
    for (const gone of [api, ...siblings]) expect(sessionManager.get(gone)?.userArchived).toBe(true);
    expect(sessionManager.get(web)?.userArchived).toBeUndefined();
    expect(sessionManager.get(web)?.parentSessionId).toBe(sandbox);
  });

  it("keeps a name refused for a session with no granted sandbox above it", { timeout: 20_000 }, async () => {
    const sandbox = await createSandbox({ sessions: true });
    const detached = (await spawn(sandbox, { repoUrl: "acme/api", detached: true })).json<{ sessionId: string }>().sessionId;
    await expectRepoRefused(detached);
    expect((await spawn(detached, {})).statusCode).toBe(200);

    const child = (await spawn(sandbox, { repoUrl: "acme/api" })).json<{ sessionId: string }>().sessionId;
    sessionManager.archive(sandbox);
    await expectRepoRefused(child);
  });

  it("keeps the cap per turn over all repositories, and one session per idempotency key", { timeout: 30_000 }, async () => {
    const sandbox = await createSandbox({ sessions: true });
    const first = { repoUrl: "acme/api", spawnedByTurn: "t1", idempotencyKey: "k" };
    const created = await spawn(sandbox, first);
    const repeated = await spawn(sandbox, first);
    expect(repeated.json()).toMatchObject({ sessionId: created.json().sessionId, deduplicated: true });

    await setGrant(sandbox, false);
    expect((await spawn(sandbox, first)).statusCode).toBe(400);
    await setGrant(sandbox, true);

    for (let i = 1; i < DEFAULT_MAX_SPAWNED_SESSIONS_PER_TURN; i++) {
      expect((await spawn(sandbox, { repoUrl: i % 2 ? "acme/web" : "acme/api", spawnedByTurn: "t1" })).statusCode).toBe(200);
    }
    expect((await spawn(sandbox, { repoUrl: "acme/web", spawnedByTurn: "t1" })).statusCode).toBe(429);
  });

  it("a message down, then a restart, then a report and a merge notice each start the sandbox's turn", { timeout: 40_000 }, async () => {
    const sandbox = await createSandbox({ sessions: true });
    const start = async (repoUrl: string, prompt: string): Promise<SessionInfo> =>
      sessionManager.get((await spawn(sandbox, { repoUrl, prompt })).json<{ sessionId: string }>().sessionId)!;
    const api = await start("acme/api", "Build the endpoint");
    const web = await start("acme/web", "Build the page");
    for (const [child, prompt] of [[api, "Build the endpoint"], [web, "Build the page"]] as const) {
      await waitFor(() => agents.some((a) => a.runCalled && a.lastPrompt.includes(prompt)), 10_000, prompt);
      agents.find((a) => a.lastPrompt.includes(prompt))!.finish(`${child.id}-turn`);
      await waitFor(() => app.runnerRegistry.get(child.id)?.running === false, 10_000, "child idle");
    }

    const message = await app.inject({
      method: "POST", url: `/api/sessions/${sandbox}/children/${web.id}/message`, payload: { text: "Use the new field." },
    });
    expect(message.statusCode).toBe(200);
    const webTurn = await inboxTurn();
    expect(await inbox(web.id)).toEqual([expect.stringContaining("Use the new field.")]);
    webTurn.finish("web-inbox-turn");

    const armed = await app.inject({
      method: "POST", url: `/api/sessions/${sandbox}/children/${api.id}/notify-on-merge`,
    });
    expect(armed.json()).toMatchObject({ armed: true });

    await app.close();
    dbManager.close();
    dbManager = openDatabase();
    await boot();
    expect(sessionManager.get(sandbox)?.capabilities?.sessions).toBe(true);
    expect(childrenOf(sandbox).map((c) => c.id).sort()).toEqual([api.id, web.id].sort());

    const report = await app.inject({
      method: "POST", url: `/api/sessions/${web.id}/report`, payload: { body: "The page needs a flag.", severity: "warn" },
    });
    expect(report.json().recipients).toEqual([expect.objectContaining({ sessionId: sandbox, told: "started" })]);
    const told = await inboxTurn();
    expect(await inbox(sandbox)).toEqual([expect.stringContaining("The page needs a flag.")]);
    told.finish("sandbox-report-turn");
    await waitFor(() => app.runnerRegistry.get(sandbox)?.running === false, 10_000, "sandbox idle");
    agents.length = 0;

    githubAuth.setPrData(null);
    githubAuth.setFindPrAnyStateResult({
      url: "https://github.com/acme/api/pull/7", number: 7, base: "main", title: "Endpoint", body: "",
      state: "closed", merged_at: "2026-12-29T02:53:43Z", additions: 3, deletions: 1,
    });
    await app.prStatusPoller!.forceVerifySessionPrState(api.id);
    const merged = await inboxTurn();
    expect(await inbox(sandbox)).toEqual([expect.stringContaining("Child PR #7 merged")]);
    merged.finish("sandbox-merge-turn");
    expect((await spawn(sandbox, { repoUrl: "acme/api" })).statusCode).toBe(200);
  });
});
