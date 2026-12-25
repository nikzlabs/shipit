import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { buildApp } from "../index.js";
import {
  TestClient,
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  waitForClaude,
  waitFor,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { UsageManager } from "../usage.js";
import { CredentialStore } from "../credential-store.js";
import { AUTO_RESOLVE_SETTLE_MS, MAX_AUTO_RESOLVE_ATTEMPTS } from "../auto-conflict-resolve-manager.js";
import type { PrStatusSummary } from "../../shared/types/github-types.js";
import type { WsServerMessage } from "../../shared/types.js";

let tmpDir: string;
let app: Awaited<ReturnType<typeof buildApp>>;
let client: TestClient;
let githubAuth: StubGitHubAuthManager;
let credentialStore: CredentialStore;
let latestClaude: FakeClaudeProcess | null = null;
let dbManager: DatabaseManager;
let port: number;

beforeEach(async () => {
  dbManager = createTestDatabaseManager();
  tmpDir = fs.mkdtempSync("/tmp/shipit-auto-resolve-test-");
  latestClaude = null;
  process.env.GIT_EDITOR = "true";

  githubAuth = new StubGitHubAuthManager();
  credentialStore = createTestCredentialStore(tmpDir);

  app = await buildApp({
    credentialStore,
    workspaceDir: tmpDir,
    agentFactory: () => {
      const c = new FakeClaudeProcess();
      latestClaude = c;
      return c as unknown as never;
    },
    authManager: new StubAuthManager() as unknown as never,
    githubAuthManager: githubAuth as unknown as never,
    sessionManager: new SessionManager(dbManager),
    chatHistoryManager: new ChatHistoryManager(dbManager),
    usageManager: new UsageManager(dbManager),
    serveStatic: false,
    autoPushDebounceMs: 100,
  });

  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  port = typeof addr === "object" && addr ? addr.port : 0;
  client = await TestClient.connect(port);
  await client.receive();
});

afterEach(async () => {
  dbManager.close();
  client.close();
  await app.close();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function createSession(): Promise<{ sessionId: string; sessionDir: string }> {
  client.send({ type: "send_message", text: "hello" });
  const claude = await waitForClaude(() => latestClaude);
  claude.emit("event", { type: "system", subtype: "init", session_id: "test-session-1" });
  claude.finish("test-session-1");
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try { await client.receive(500); } catch { break; }
  }
  const sessionsDir = path.join(tmpDir, "sessions");
  const sessionId = fs.readdirSync(sessionsDir)[0];
  const sessionDir = path.join(sessionsDir, sessionId, "workspace");
  return { sessionId, sessionDir };
}

function setupConflictingDivergence(sessionDir: string): string {
  const env = { ...process.env, HOME: tmpDir };
  const bareDir = path.join(tmpDir, "bare-remote.git");
  fs.mkdirSync(bareDir, { recursive: true });
  execSync("git init --bare -b main", { cwd: bareDir, env });
  execSync(`git remote add origin ${bareDir}`, { cwd: sessionDir, env });
  fs.writeFileSync(path.join(sessionDir, "shared.txt"), "v1\n");
  execSync("git add -A && git commit -m 'Add shared'", { cwd: sessionDir, env });
  execSync("git push -u origin main", { cwd: sessionDir, env });
  execSync("git checkout -b feature", { cwd: sessionDir, env });
  fs.writeFileSync(path.join(sessionDir, "shared.txt"), "feature edit\n");
  execSync("git add -A && git commit -m 'Feature commit'", { cwd: sessionDir, env });
  execSync("git push -u origin feature", { cwd: sessionDir, env });
  const tempClone = path.join(tmpDir, "temp-clone");
  fs.mkdirSync(tempClone, { recursive: true });
  execSync(`git clone ${bareDir} .`, { cwd: tempClone, env });
  execSync("git checkout main", { cwd: tempClone, env });
  fs.writeFileSync(path.join(tempClone, "shared.txt"), "upstream edit\n");
  execSync("git add -A && git commit -m 'Upstream commit'", { cwd: tempClone, env });
  execSync("git push", { cwd: tempClone, env });
  fs.rmSync(tempClone, { recursive: true, force: true });
  return bareDir;
}

function makeConflictingSummary(sessionId: string): PrStatusSummary {
  return {
    sessionId,
    prNumber: 1,
    prUrl: "https://github.com/test-user/test-repo/pull/1",
    prTitle: "Test PR",
    prBody: "",
    prState: "open",
    baseBranch: "main",
    headBranch: "feature",
    insertions: 0,
    deletions: 0,
    checks: { state: "success", total: 0, passed: 0, failed: 0, pending: 0 },
    mergeable: "conflicting",
    reviewDecision: "none",
    autoMergeEnabled: false,
  };
}

async function collectMessages(timeoutMs = 3000): Promise<WsServerMessage[]> {
  const messages: WsServerMessage[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      messages.push(await client.receive(Math.max(50, deadline - Date.now())));
    } catch { break; }
  }
  return messages;
}

async function waitForMessage(type: string, timeoutMs = 5000): Promise<WsServerMessage> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const msg = await client.receive(Math.max(100, deadline - Date.now()));
    if (msg.type === type) return msg;
  }
  throw new Error(`Timed out waiting for "${type}" message`);
}

describe("auto-resolve-conflicts integration", () => {
  it("1. happy path: conflicting transition with idle agent → fires the rebase + emits success", { timeout: 20_000 }, async () => {
    await githubAuth.setToken("test-token");
    credentialStore.setAutoResolveConflicts(true);
    const { sessionId, sessionDir } = await createSession();
    setupConflictingDivergence(sessionDir);

    const claudeBefore = latestClaude;
    const manager = app.prStatusPoller?.autoConflictResolveManager;
    expect(manager).toBeDefined();
    await manager!.handleTransition(sessionId, makeConflictingSummary(sessionId), "main", "sha-1");

    await waitForMessage("auto_resolve_started");
    await waitForMessage("rebase_started");
    await waitForMessage("rebase_conflicts");

    const conflictAgent = await waitForClaude(() => latestClaude, claudeBefore);
    fs.writeFileSync(path.join(sessionDir, "shared.txt"), "merged\n");
    conflictAgent.finish("test-session-1");

    await waitForMessage("rebase_complete", 10_000);
    const result = await waitForMessage("auto_resolve_result", 5_000);
    expect(result).toMatchObject({ type: "auto_resolve_result", outcome: "success", attempt: 1 });
  });

  it("1b. user message queued during auto-resolve drains only after rebase completes", { timeout: 20_000 }, async () => {
    await githubAuth.setToken("test-token");
    credentialStore.setAutoResolveConflicts(true);
    const { sessionId, sessionDir } = await createSession();
    setupConflictingDivergence(sessionDir);

    const manager = app.prStatusPoller?.autoConflictResolveManager;
    await manager!.handleTransition(sessionId, makeConflictingSummary(sessionId), "main", "sha-1");

    await waitForMessage("auto_resolve_started");
    await waitForMessage("rebase_started");
    await waitForMessage("rebase_conflicts");

    const conflictAgent = await waitForClaude(() => latestClaude);
    client.send({ type: "send_message", text: "queued during auto-resolve", sessionId });
    await waitForMessage("message_queued");

    fs.writeFileSync(path.join(sessionDir, "shared.txt"), "merged\n");
    conflictAgent.finish("test-session-1");

    await waitForMessage("rebase_complete", 10_000);
    await waitForMessage("auto_resolve_result", 5_000);

    const queuedAgent = await waitForClaude(() => latestClaude, conflictAgent);
    expect(queuedAgent.lastPrompt).toContain("queued during auto-resolve");
    queuedAgent.finish("test-session-2");
    const status = await waitForMessage("session_status", 5_000);
    expect(status).toMatchObject({ type: "session_status", running: false, queueLength: 0 });
  });

  it("2. setting off → no rebase invocation", { timeout: 10_000 }, async () => {
    await githubAuth.setToken("test-token");
    credentialStore.setAutoResolveConflicts(false);
    const { sessionId, sessionDir } = await createSession();
    setupConflictingDivergence(sessionDir);

    const claudeBefore = latestClaude;
    const manager = app.prStatusPoller?.autoConflictResolveManager;
    await manager!.handleTransition(sessionId, makeConflictingSummary(sessionId), "main", "sha-1");

    const messages = await collectMessages(1500);
    expect(messages.find((m) => m.type === "auto_resolve_started")).toBeUndefined();
    expect(messages.find((m) => m.type === "rebase_started")).toBeUndefined();
    expect(latestClaude).toBe(claudeBefore);
  });

  it("3. no GitHub auth → wrapper short-circuits deferred; agent NOT spawned, no budget burn", { timeout: 10_000 }, async () => {
    credentialStore.setAutoResolveConflicts(true);
    const { sessionId, sessionDir } = await createSession();
    setupConflictingDivergence(sessionDir);

    const claudeBefore = latestClaude;
    const manager = app.prStatusPoller?.autoConflictResolveManager;
    await manager!.handleTransition(sessionId, makeConflictingSummary(sessionId), "main", "sha-1");

    await new Promise((r) => setTimeout(r, 200));
    expect(latestClaude).toBe(claudeBefore);
    expect(manager!.get(sessionId)?.attemptCount).toBe(0);
    expect(manager!.get(sessionId)?.status).toBe("deferred");
    expect(manager!.get(sessionId)?.lastError).toBe("no_github_auth");
  });

  it("4. three failed attempts in a row → exhausted; envelope carries lastError", { timeout: 15_000 }, async () => {
    await githubAuth.setToken("test-token");
    credentialStore.setAutoResolveConflicts(true);
    const { sessionId, sessionDir } = await createSession();
    setupConflictingDivergence(sessionDir);

    const manager = app.prStatusPoller?.autoConflictResolveManager;
    for (let i = 0; i < MAX_AUTO_RESOLVE_ATTEMPTS; i++) {
      const claudeBefore = latestClaude;
      const state = manager!.get(sessionId);
      if (state) delete state.nextEligibleAt;
      await manager!.handleTransition(sessionId, makeConflictingSummary(sessionId), "main", "sha-1");

      const agent = await waitForClaude(() => latestClaude, claudeBefore);
      agent.emit("error", new Error("boom"));
      // Wait for accounting before starting another attempt.
      await waitFor(
        () => manager!.get(sessionId)?.attemptCount === i + 1,
        `attempt ${i + 1} written back`,
      );
    }

    expect(manager!.get(sessionId)?.status).toBe("exhausted");
    expect(manager!.get(sessionId)?.attemptCount).toBe(MAX_AUTO_RESOLVE_ATTEMPTS);
    const summary = app.prStatusPoller!.getStatusesFor([sessionId]).at(0);
    if (summary?.autoResolve) {
      expect(summary.autoResolve.status).toBe("exhausted");
      expect(summary.autoResolve.attemptCount).toBe(MAX_AUTO_RESOLVE_ATTEMPTS);
    }
  });

  it("5. timeout: agent never finishes → wrapper tears down + records error", { timeout: 10_000 }, async () => {
    await githubAuth.setToken("test-token");
    credentialStore.setAutoResolveConflicts(true);
    const { sessionId, sessionDir } = await createSession();
    setupConflictingDivergence(sessionDir);

    const manager = app.prStatusPoller?.autoConflictResolveManager;
    const { runAutoResolveAttempt } = await import("../services/rebase-driver.js");
    const claudeBefore = latestClaude;

    manager!.setRebaseAndResolveCb(async (sid, base) => {
      const runner = app.runnerRegistry.get(sid)!;
      const { GitManager } = await import("../../shared/git.js");
      const git = new GitManager(runner.sessionDir);
      return await runAutoResolveAttempt(
        {
          git,
          githubAuthManager: githubAuth as unknown as never,
          runner,
          sessionManager: app.sessionManager,
          chatHistoryManager: app.chatHistoryManager,
          timeoutMs: 800,
        },
        base,
      );
    });

    await manager!.handleTransition(sessionId, makeConflictingSummary(sessionId), "main", "sha-1");

    await waitForClaude(() => latestClaude, claudeBefore);
    await waitFor(() => manager!.get(sessionId)?.lastError !== undefined, "timeout written back");

    const state = manager!.get(sessionId);
    expect(state?.lastError).toBe("timeout");
    const runner = app.runnerRegistry.get(sessionId);
    expect(runner?.running).toBe(false);
    expect(runner?.sessionHold).toBeNull();
    expect(runner?.getAgent()).toBeNull();
  });

  it("6. dirty tree pre-flight → deferred with no agent spawn, no budget burn", { timeout: 10_000 }, async () => {
    await githubAuth.setToken("test-token");
    credentialStore.setAutoResolveConflicts(true);
    const { sessionId, sessionDir } = await createSession();
    setupConflictingDivergence(sessionDir);
    fs.writeFileSync(path.join(sessionDir, "uncommitted.txt"), "uncommitted\n");

    const claudeBefore = latestClaude;
    const manager = app.prStatusPoller?.autoConflictResolveManager;
    await manager!.handleTransition(sessionId, makeConflictingSummary(sessionId), "main", "sha-1");

    await new Promise((r) => setTimeout(r, 500));
    expect(latestClaude).toBe(claudeBefore);
    expect(manager!.get(sessionId)?.attemptCount).toBe(0);
    expect(manager!.get(sessionId)?.lastError).toBe("dirty_tree");
  });

  it("7. agent busy when conflict detected → deferred; idle event triggers attempt", { timeout: 20_000 }, async () => {
    await githubAuth.setToken("test-token");
    credentialStore.setAutoResolveConflicts(true);
    const { sessionId, sessionDir } = await createSession();
    setupConflictingDivergence(sessionDir);
    const manager = app.prStatusPoller?.autoConflictResolveManager;

    const runner = app.runnerRegistry.get(sessionId)!;
    runner.running = true;

    await manager!.handleTransition(sessionId, makeConflictingSummary(sessionId), "main", "sha-1");
    expect(manager!.get(sessionId)?.status).toBe("deferred");

    // Capture before idle can trigger a synchronous spawn.
    const claudeBefore = latestClaude;

    runner.running = false;
    runner.onAgentFinished();

    const resolveAgent = await waitForClaude(() => latestClaude, claudeBefore);
    expect(resolveAgent).not.toBe(claudeBefore);
  });

  describe("8. a Retry that pushed is not repeated on GitHub's stale conflict verdict", () => {
    afterEach(() => { vi.useRealTimers(); });

    async function retryThatPushes(): Promise<{
      poll: (headSha: string) => Promise<void>;
      idle: () => Promise<void>;
      attempts: () => number;
    }> {
      credentialStore.setAutoResolveConflicts(true);
      const { sessionId } = await createSession();
      const manager = app.prStatusPoller!.autoConflictResolveManager!;
      let attempts = 0;
      manager.setRebaseAndResolveCb(async () => {
        attempts++;
        return attempts === 1
          ? { outcome: "error", lastError: "boom", didWork: true }
          : { outcome: "success", forcePushed: true, pushedHeadSha: "sha-2", pushedBaseSha: "base-1", didWork: true };
      });
      const poll = (headSha: string) =>
        manager.handleTransition(sessionId, makeConflictingSummary(sessionId), "main", headSha, "base-1");

      await poll("sha-1");
      await waitFor(() => manager.get(sessionId)?.lastError === "boom", "first attempt written back");

      const res = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/auto-resolve/retry` });
      expect(res.statusCode).toBe(200);
      await waitFor(() => manager.get(sessionId)?.settleUntil !== undefined, "retry written back");
      expect(attempts).toBe(2);
      return { poll, idle: () => manager.onRunnerIdle(sessionId), attempts: () => attempts };
    }

    function passSettleWindow(): void {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + AUTO_RESOLVE_SETTLE_MS + 1 });
    }

    it("when the poll still reports the head from before the push", { timeout: 10_000 }, async () => {
      const { poll, attempts } = await retryThatPushes();
      passSettleWindow();
      await poll("sha-1");
      expect(attempts()).toBe(2);
    });

    it("when the poll reports the pushed head with the old verdict", { timeout: 10_000 }, async () => {
      const { poll, attempts } = await retryThatPushes();
      await poll("sha-2");
      passSettleWindow();
      await poll("sha-2");
      expect(attempts()).toBe(2);
    });

    it("when a turn ends after polls of both heads", { timeout: 10_000 }, async () => {
      const { poll, idle, attempts } = await retryThatPushes();
      await poll("sha-1");
      await poll("sha-2");
      passSettleWindow();
      await idle();
      expect(attempts()).toBe(2);
    });

    it.each([
      ["both heads", ["sha-1", "sha-2"]],
      ["only the pushed head", ["sha-2"]],
    ])("but a Retry that waited for a running attempt still fires after polls of %s", { timeout: 10_000 }, async (_name, heads) => {
      credentialStore.setAutoResolveConflicts(true);
      const { sessionId } = await createSession();
      const manager = app.prStatusPoller!.autoConflictResolveManager!;
      const received: { byUser?: boolean }[] = [];
      let finishFirst: () => void = () => { /* set below */ };
      const firstDone = new Promise<void>((resolve) => { finishFirst = resolve; });
      manager.setRebaseAndResolveCb(async (_sid, _base, opts) => {
        received.push(opts ?? {});
        if (received.length > 1) return { outcome: "error", lastError: "boom", didWork: true };
        await firstDone;
        return { outcome: "success", forcePushed: true, pushedHeadSha: "sha-2", pushedBaseSha: "base-1", didWork: true };
      });
      const conflicting = makeConflictingSummary(sessionId);
      const poll = (headSha: string, summary = conflicting, baseSha = "base-1") =>
        manager.handleTransition(sessionId, summary, "main", headSha, baseSha);

      await poll("sha-1");
      // A resolved verdict drops the state, so the Retry meets the arbiter claim, not the 409.
      await poll("sha-1", { ...conflicting, mergeable: "mergeable" });
      await poll("sha-1");
      const res = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/auto-resolve/retry` });
      expect(res.statusCode).toBe(200);
      await waitFor(() => manager.get(sessionId)?.byUser === true, "retry deferred");
      finishFirst();
      await waitFor(() => manager.get(sessionId)?.settleUntil !== undefined, "first attempt written back");

      for (const head of heads) await poll(head);
      passSettleWindow();
      await manager.onRunnerIdle(sessionId);
      await poll("sha-2");
      await waitFor(() => manager.get(sessionId)?.lastError === "boom", "retry written back");
      expect(received).toEqual([{ byUser: false }, { byUser: true }]);

      // The settled pair must not outlive the Retry: a moved base would clear its error cooldown.
      await poll("sha-2", conflicting, "base-2");
      expect(received).toHaveLength(2);
    });
  });
});
