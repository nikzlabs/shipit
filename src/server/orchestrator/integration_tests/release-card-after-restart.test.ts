import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { ReleasePhase, ReleaseStatusSummary } from "../../shared/types/release-types.js";
import { ChatHistoryManager } from "../chat-history.js";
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

describe("Integration: a release card after an orchestrator restart", () => {
  let app: FastifyInstance | undefined;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessions: SessionManager;
  let history: ChatHistoryManager;
  let viewPullRequest: ReturnType<typeof vi.fn>;
  let getReleaseByTag: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "release-restart-"));
    sessions = new SessionManager(dbManager);
    history = new ChatHistoryManager(dbManager);
    viewPullRequest = vi.fn(async () => ({ state: "open", merged: false }));
    getReleaseByTag = vi.fn(async () => null);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  });

  afterEach(async () => {
    app?.releaseStatusPoller?.destroy();
    vi.useRealTimers();
    await app?.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  async function start(): Promise<FastifyInstance> {
    const github = new StubGitHubAuthManager();
    await github.setToken("test-token");
    Object.assign(github, {
      viewPullRequest,
      getReleaseByTag,
      getCheckStatus: vi.fn(async () => ({ state: "none", total: 0, passed: 0, failed: 0, pending: 0 })),
    });
    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager: sessions,
      chatHistoryManager: history,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: github as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as never,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    return app;
  }

  function savedCard(sessionId: string, phase: ReleasePhase, version = "0.3.0"): ReleaseStatusSummary {
    const tag = `v${version}`;
    return {
      sessionId, cardId: `release:${sessionId}:${tag}`, phase, version, tag, prerelease: false,
      prNumber: 42, prUrl: `${REPO_URL}/pull/42`, releaseBranch: "stable",
    };
  }

  function session(id: string, ...cards: ReleaseStatusSummary[]): void {
    sessions.track(id, id, path.join(tmpDir, id));
    sessions.setRemoteUrl(id, REPO_URL);
    for (const card of cards) history.upsertReleaseCard(id, card);
  }

  const cardsOf = (id: string) => history.load(id).flatMap((m) => (m.releaseCard ? [m.releaseCard] : []));

  it("follows an open release PR to the published release, in the same card", async () => {
    session("s1", savedCard("s1", "pr_open"));
    await start();
    viewPullRequest.mockResolvedValue({ state: "closed", merged: true, mergeCommitSha: "abc" });
    getReleaseByTag.mockResolvedValue({
      name: "v0.3.0", body: "notes", htmlUrl: `${REPO_URL}/releases/tag/v0.3.0`,
      prerelease: false, publishedAt: null, tagName: "v0.3.0",
    });
    await vi.advanceTimersByTimeAsync(2 * RELEASE_POLL_INTERVAL_MS);

    expect(cardsOf("s1")).toEqual([expect.objectContaining({ cardId: "release:s1:v0.3.0", phase: "released" })]);
  });

  it.each(["pr_merged", "gating", "deploying"] as const)("follows a card saved as %s", async (phase) => {
    session("s1", savedCard("s1", phase));
    await start();
    await vi.advanceTimersByTimeAsync(RELEASE_POLL_INTERVAL_MS);

    expect(getReleaseByTag).toHaveBeenCalledWith("owner", "repo", "v0.3.0");
  });

  it("polls no archived session, and follows its card once it is unarchived", async () => {
    session("s1", savedCard("s1", "pr_open"));
    sessions.archive("s1");
    const running = await start();
    await vi.advanceTimersByTimeAsync(3 * RELEASE_POLL_INTERVAL_MS);
    expect(viewPullRequest).not.toHaveBeenCalled();

    sessions.unarchive("s1");
    running.releaseStatusPoller!.notifySessionRestored();
    await vi.advanceTimersByTimeAsync(RELEASE_POLL_INTERVAL_MS);
    expect(viewPullRequest).toHaveBeenCalled();
  });

  it("does not poll a card that a fork copied from its source session", async () => {
    session("s1", savedCard("s1", "released"));
    session("fork", savedCard("s1", "pr_open"));
    await start();
    await vi.advanceTimersByTimeAsync(2 * RELEASE_POLL_INTERVAL_MS);

    expect(viewPullRequest).not.toHaveBeenCalled();
  });

  it("can still cancel a proposal", async () => {
    session("s1", savedCard("s1", "proposed"));
    const running = await start();
    running.releaseStatusPoller!.cancel("s1");

    expect(cardsOf("s1")).toEqual([expect.objectContaining({ phase: "cancelled" })]);
  });

  it("cancels the newest proposal, not an older release that is still running", async () => {
    session("s1", savedCard("s1", "gating"), savedCard("s1", "proposed", "0.4.0"));
    const running = await start();
    running.releaseStatusPoller!.cancel("s1");

    expect(cardsOf("s1").map((card) => card.phase)).toEqual(["gating", "cancelled"]);
  });

  it("does not restore a finished release, and polls nothing for it", async () => {
    session("s1", savedCard("s1", "released"), savedCard("s1", "failed", "0.4.0"));
    const running = await start();
    await vi.advanceTimersByTimeAsync(2 * RELEASE_POLL_INTERVAL_MS);

    expect(running.releaseStatusPoller!.getStatus("s1")).toBeUndefined();
    expect(getReleaseByTag).not.toHaveBeenCalled();
  });
});
