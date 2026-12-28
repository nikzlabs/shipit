import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { PrStatusPoller } from "../pr-status-poller.js";
import { toQueuedMessage } from "../session-runner.js";
import { autoFixDispatch } from "../services/github-ci-fix.js";
import {
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  recordSse,
  waitFor,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { UsageManager } from "../usage.js";
import type { FastifyInstance } from "fastify";

let tmpDir: string;
let app: FastifyInstance;
let githubAuth: StubGitHubAuthManager;
let sessionId: string;
let sessionDir: string;
let sessionManager: SessionManager;
let prStatusPoller: PrStatusPoller;
let dbManager: DatabaseManager;
let credentialStore: ReturnType<typeof createTestCredentialStore>;
const sseBroadcast = vi.fn();

beforeEach(async () => {
  dbManager = createTestDatabaseManager();
  tmpDir = fs.mkdtempSync("/tmp/shipit-pr-ci-fix-test-");

  githubAuth = new StubGitHubAuthManager();

  sessionId = crypto.randomUUID();
  sessionDir = path.join(tmpDir, "sessions", sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });

  credentialStore = createTestCredentialStore(tmpDir);
  const git = new GitManager(sessionDir);
  await git.init();

  fs.writeFileSync(path.join(sessionDir, "README.md"), "# Test\n");
  execSync("git add README.md && git commit -m 'initial'", {
    cwd: sessionDir,
    env: { ...process.env, HOME: tmpDir },
  });

  await git.addRemote("origin", "https://github.com/test-user/test-repo.git");
  execSync("git checkout -b shipit/test-feature", {
    cwd: sessionDir,
    env: { ...process.env, HOME: tmpDir },
  });

  sessionManager = new SessionManager(dbManager);
  sessionManager.track(sessionId, "Test session", sessionDir);

  prStatusPoller = new PrStatusPoller({
    githubAuth: githubAuth as any,
    sessionManager,
    sseBroadcast,
  });

  app = await buildApp({
    credentialStore,
    workspaceDir: tmpDir,
    createGitManager: (dir: string) => new GitManager(dir),
    agentFactory: () => new FakeClaudeProcess() as any,
    authManager: new StubAuthManager() as any,
    githubAuthManager: githubAuth as any,
    sessionManager,
    chatHistoryManager: new ChatHistoryManager(dbManager),
    usageManager: new UsageManager(dbManager),
    serveStatic: false,
    generateText: async () => "Fix applied",
    prStatusPoller,
  });
});

afterEach(async () => {
  dbManager.close();
  prStatusPoller.destroy();
  await app.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("POST /api/sessions/:id/pr/fix-ci", () => {
  it("returns 401 when not authenticated with GitHub", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/pr/fix-ci`,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: "Not authenticated with GitHub" });
  });

  it("returns 404 when no PR status found for session", async () => {
    await githubAuth.setToken("test-token");

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/pr/fix-ci`,
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("POST /api/sessions/:id/pr/auto-fix-pause (docs/186)", () => {
  it("persists the per-session pause flag and re-broadcasts the session list", async () => {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const sse = await recordSse(Number(new URL(address).port));
    try {
      const res = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/pr/auto-fix-pause`,
        payload: { paused: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ paused: true });
      expect(sessionManager.get(sessionId)!.autoFixCiPaused).toBe(true);
      expect(sessionManager.list().find((s) => s.id === sessionId)?.autoFixCiPaused).toBe(true);
      await waitFor(
        () => sse.events.some((e) => e.event === "session_list"
          && (e.data as { sessions: { id: string; autoFixCiPaused?: boolean }[] }).sessions
            .some((s) => s.id === sessionId && s.autoFixCiPaused === true)),
        "session_list with the pause flag",
      );
    } finally {
      sse.close();
    }
  });

  it("removes a saved automatic fix turn on pause, and keeps a manual Fix CI and other held work", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    sessionManager.holdTurn(sessionId, toQueuedMessage(autoFixDispatch("CI failed: lint")));
    sessionManager.holdTurn(sessionId, { text: "CI failed: lint", execution: "dispatched", activity: "Fixing CI…" });
    sessionManager.holdTurn(sessionId, { text: "Child PR #42 merged", execution: "dispatched", automatic: true });

    await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/pr/auto-fix-pause`, payload: { paused: false } });
    expect(sessionManager.heldTurns(sessionId)).toHaveLength(3);

    await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/pr/auto-fix-pause`, payload: { paused: true } });
    expect(sessionManager.heldTurns(sessionId).map((m) => m.activity ?? m.text)).toEqual(["Fixing CI…", "Child PR #42 merged"]);
  });

  it("removes the saved automatic fix turns of every session, archived ones too, when the workspace setting goes off", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    credentialStore.setAutoFixCi(true);
    const otherId = crypto.randomUUID();
    sessionManager.track(otherId, "Other session", path.join(tmpDir, "sessions", otherId));
    sessionManager.archive(otherId);
    sessionManager.holdTurn(sessionId, toQueuedMessage(autoFixDispatch("CI failed: lint")));
    sessionManager.holdTurn(otherId, toQueuedMessage(autoFixDispatch("CI failed: test")));
    sessionManager.holdTurn(otherId, { text: "CI failed: test", execution: "dispatched", activity: "Fixing CI…" });

    const res = await app.inject({ method: "PUT", url: "/api/settings", payload: { autoFixCi: false } });

    expect(res.statusCode).toBe(200);
    expect(sessionManager.heldTurns(sessionId)).toEqual([]);
    expect(sessionManager.heldTurns(otherId).map((m) => m.activity)).toEqual(["Fixing CI…"]);
  });

  it("resumes by clearing the flag", async () => {
    sessionManager.setAutoFixCiPaused(sessionId, true);
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/pr/auto-fix-pause`,
      payload: { paused: false },
    });
    expect(res.statusCode).toBe(200);
    expect(sessionManager.get(sessionId)!.autoFixCiPaused).toBeUndefined();
  });

  it("returns 404 for an unknown session", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/does-not-exist/pr/auto-fix-pause`,
      payload: { paused: true },
    });
    expect(res.statusCode).toBe(404);
  });

  it("returns 400 when the paused field is missing or non-boolean", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/pr/auto-fix-pause`,
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /api/sessions/:id/pr/auto-resolve-pause (docs/338)", () => {
  it("persists the per-session pause flag, leaves the CI pause alone, and clears it on resume", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/pr/auto-resolve-pause`,
      payload: { paused: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ paused: true });
    expect(sessionManager.list().find((s) => s.id === sessionId)?.autoResolveConflictsPaused).toBe(true);
    expect(sessionManager.get(sessionId)!.autoFixCiPaused).toBeUndefined();

    await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/pr/auto-resolve-pause`,
      payload: { paused: false },
    });
    expect(sessionManager.get(sessionId)!.autoResolveConflictsPaused).toBeUndefined();
  });

  it("returns 404 for an unknown session and 400 without a boolean", async () => {
    const missing = await app.inject({
      method: "POST",
      url: `/api/sessions/does-not-exist/pr/auto-resolve-pause`,
      payload: { paused: true },
    });
    expect(missing.statusCode).toBe(404);

    const invalid = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/pr/auto-resolve-pause`,
      payload: { paused: "yes" },
    });
    expect(invalid.statusCode).toBe(400);
  });
});

describe("POST /api/sessions/:id/pr/compact-after-merge (docs/295 reqs 5, 16)", () => {
  it("keeps the session's choice on the session row", async () => {
    const off = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/pr/compact-after-merge`,
      payload: { enabled: false },
    });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toEqual({ enabled: false });
    expect(sessionManager.get(sessionId)!.compactAfterMergeOff).toBe(true);

    await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/pr/compact-after-merge`,
      payload: { enabled: true },
    });
    expect(sessionManager.get(sessionId)!.compactAfterMergeOff).toBeUndefined();
  });

  it("returns 404 for an unknown session and 400 for a missing field", async () => {
    const unknown = await app.inject({
      method: "POST",
      url: "/api/sessions/does-not-exist/pr/compact-after-merge",
      payload: { enabled: false },
    });
    expect(unknown.statusCode).toBe(404);
    const missing = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/pr/compact-after-merge`,
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
  });
});
