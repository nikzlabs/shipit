import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import { SessionManager } from "../sessions.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "../github-auth.js";
import { RELEASE_POLL_INTERVAL_MS } from "../release-status-poller.js";
import {
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";

const REPO_URL = "https://github.com/owner/repo";

describe("Integration: the release card of an archived session", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let viewPullRequest: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "release-archived-"));
    sessionManager = new SessionManager(dbManager);
    const github = new StubGitHubAuthManager();
    await github.setToken("test-token");
    viewPullRequest = vi.fn(async () => ({ state: "open", merged: false }));
    (github as unknown as { viewPullRequest: unknown }).viewPullRequest = viewPullRequest;

    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: github as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as never,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
  });

  afterEach(async () => {
    app.releaseStatusPoller?.destroy();
    vi.useRealTimers();
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  async function createSessionWithOpenReleasePr(prNumber: number): Promise<string> {
    const created = await app.inject({ method: "POST", url: "/api/_test/sessions", payload: { title: "Release" } });
    const { sessionId } = created.json() as { sessionId: string };
    app.releaseStatusPoller!.markPrOpened(sessionId, REPO_URL, {
      version: "0.3.0", tag: "v0.3.0", prerelease: false,
      prNumber, prUrl: `${REPO_URL}/pull/${prNumber}`, releaseBranch: "stable",
    });
    return sessionId;
  }

  async function archive(sessionId: string): Promise<void> {
    const res = await app.inject({ method: "DELETE", url: `/api/sessions/${sessionId}` });
    expect(res.statusCode).toBe(200);
    expect(sessionManager.get(sessionId)?.userArchived).toBe(true);
  }

  const pollsOf = (prNumber: number): number =>
    viewPullRequest.mock.calls.filter((call) => call[2] === prNumber).length;

  it("is not polled while the session is archived, although another release is", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const sessionId = await createSessionWithOpenReleasePr(42);
    await createSessionWithOpenReleasePr(43);
    await vi.advanceTimersByTimeAsync(RELEASE_POLL_INTERVAL_MS);
    expect(pollsOf(42)).toBeGreaterThan(1);

    await archive(sessionId);
    const [archivedBefore, liveBefore] = [pollsOf(42), pollsOf(43)];
    await vi.advanceTimersByTimeAsync(4 * RELEASE_POLL_INTERVAL_MS);

    expect(pollsOf(42)).toBe(archivedBefore);
    expect(pollsOf(43)).toBeGreaterThan(liveBefore);
  });

  it("is not polled after the session row is deleted", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const sessionId = await createSessionWithOpenReleasePr(42);
    await createSessionWithOpenReleasePr(43);
    sessionManager.delete(sessionId);
    const [deletedBefore, liveBefore] = [pollsOf(42), pollsOf(43)];
    await vi.advanceTimersByTimeAsync(4 * RELEASE_POLL_INTERVAL_MS);

    expect(pollsOf(42)).toBe(deletedBefore);
    expect(pollsOf(43)).toBeGreaterThan(liveBefore);
  });

  it("is polled again after a restore, with no viewer connected", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const sessionId = await createSessionWithOpenReleasePr(42);
    await archive(sessionId);
    await vi.advanceTimersByTimeAsync(2 * RELEASE_POLL_INTERVAL_MS);

    const res = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/unarchive` });
    expect(res.statusCode).toBe(200);
    viewPullRequest.mockResolvedValue({ state: "closed", merged: false });
    await vi.advanceTimersByTimeAsync(2 * RELEASE_POLL_INTERVAL_MS);

    expect(app.releaseStatusPoller!.getStatus(sessionId)?.phase).toBe("failed");
  });
});
