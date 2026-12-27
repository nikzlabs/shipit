/**
 * docs/298-broken-workspace-visibility — opening a session is the moment the marker
 * is most useful and was the moment nothing set it: the disk janitor never evaluates
 * a session with an attached viewer, and the per-repo sidebar cap can hide a resolved
 * session that only a `/session/<id>` URL reaches.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../index.js";

import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { FastifyInstance } from "fastify";
import type { SessionInfo } from "../../shared/types.js";
import {
  TestClient,
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
  recordSse,
  waitFor,
  type SseEvent,
} from "./test-helpers.js";
import type { DatabaseManager } from "../../shared/database.js";

/** The session's row in the last published `session_list` that has one. */
function latestRow(events: SseEvent[], sessionId: string): SessionInfo | undefined {
  return events
    .filter((e) => e.event === "session_list")
    .flatMap((e) => (e.data as { sessions: SessionInfo[] }).sessions.filter((s) => s.id === sessionId))
    .at(-1);
}

/** Needs a published row, so an expected `undefined` cannot pass before any list arrives. */
async function waitForPublishedBlock(
  events: SseEvent[],
  sessionId: string,
  expected: string | undefined,
): Promise<void> {
  await waitFor(() => {
    const row = latestRow(events, sessionId);
    return row !== undefined && row.workspaceBlock === expected;
  }, `published marker ${expected}`);
}

describe("Integration: activation evaluates the workspace (docs/298)", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let sessionManager: SessionManager;
  let dbManager: DatabaseManager;
  let sse: Awaited<ReturnType<typeof recordSse>> | null = null;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-ws-block-"));
    sessionManager = new SessionManager(dbManager);

    const credentialStore = createTestCredentialStore(tmpDir);
    // The fixture above turned optional locks off. buildApp must do it by itself, because
    // a deployment with its own GIT_CONFIG_GLOBAL never runs initGlobalGitConfig.
    process.env.GIT_OPTIONAL_LOCKS = "1";

    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: new StubGitHubAuthManager() as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as never,
      workspaceDir: tmpDir,
      serveStatic: false,
    });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
  });

  afterEach(async () => {
    sse?.close();
    sse = null;
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* ignore cleanup errors */ }
  });

  async function createSession(): Promise<{ sessionId: string; workspaceDir: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/_test/sessions",
      payload: { title: "Broken checkout" },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as { sessionId: string; workspaceDir: string };
  }

  async function waitForBlock(
    sessionId: string,
    expected: string | undefined,
  ): Promise<string | undefined> {
    for (let i = 0; i < 100; i++) {
      const current = sessionManager.get(sessionId)?.workspaceBlock;
      if (current === expected) return current;
      await new Promise((r) => setTimeout(r, 20));
    }
    return sessionManager.get(sessionId)?.workspaceBlock;
  }

  it("marks a checkout stuck mid-rebase and publishes it to the sidebar", async () => {
    const { sessionId, workspaceDir } = await createSession();
    // The incident's shape: git stopped part-way through a rebase and stayed there.
    fs.mkdirSync(path.join(workspaceDir, ".git", "rebase-merge"), { recursive: true });
    sse = await recordSse(port);

    const client = await TestClient.connect(port, sessionId);
    try {
      expect(await waitForBlock(sessionId, "conflict")).toBe("conflict");
      // Without the broadcast the sidebar would not learn of it until something
      // unrelated pushed a list.
      await waitForPublishedBlock(sse.events, sessionId, "conflict");
    } finally {
      client.close();
    }
  });

  // planning#635 — this read once held `.git/index.lock`, so a rewind sent just after
  // connect failed. With a stale index, a read that takes the lock rewrites it.
  it("reads the checkout without rewriting the index", async () => {
    const { sessionId, workspaceDir } = await createSession();
    fs.writeFileSync(path.join(workspaceDir, "a.txt"), "one\n");
    await new GitManager(workspaceDir).autoCommit("add a");
    // A new mtime over unchanged content makes a locking read rewrite the index.
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(workspaceDir, "a.txt"), later, later);
    const indexPath = path.join(workspaceDir, ".git", "index");
    const before = fs.readFileSync(indexPath);
    fs.mkdirSync(path.join(workspaceDir, ".git", "rebase-merge"), { recursive: true });

    const client = await TestClient.connect(port, sessionId);
    try {
      // The marker is the signal that the read has finished.
      expect(await waitForBlock(sessionId, "conflict")).toBe("conflict");
      expect(fs.readFileSync(indexPath).equals(before)).toBe(true);
    } finally {
      client.close();
    }
  });

  it("withdraws the marker when the repaired session is opened again", async () => {
    const { sessionId, workspaceDir } = await createSession();
    fs.mkdirSync(path.join(workspaceDir, ".git", "rebase-merge"), { recursive: true });

    const first = await TestClient.connect(port, sessionId);
    expect(await waitForBlock(sessionId, "conflict")).toBe("conflict");
    first.close();

    fs.rmSync(path.join(workspaceDir, ".git", "rebase-merge"), { recursive: true, force: true });
    sse = await recordSse(port);

    const second = await TestClient.connect(port, sessionId);
    try {
      expect(await waitForBlock(sessionId, undefined)).toBeUndefined();
      await waitForPublishedBlock(sse.events, sessionId, undefined);
    } finally {
      second.close();
    }
  });
});
