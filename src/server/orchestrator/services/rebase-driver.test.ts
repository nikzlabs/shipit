import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { GitManager } from "../../shared/git.js";
import { initGlobalGitConfig, setGitIdentity } from "../git-config.js";
import { SessionRunner, SessionRunnerRegistry, resetRunnerTurnState } from "../session-runner.js";
import { createIdleEnforcer } from "../idle-enforcer.js";
import { POST_TURN_HOLD_MAX_MS } from "../post-turn-hold.js";
import type { SessionRunnerInterface, SystemTurnDeps } from "../session-runner.js";
import type { SessionContainerManager } from "../session-container.js";
import type { DockerMemoryStats } from "../../shared/types.js";
import {
  runRebaseFlow,
  runAutoResolveAttempt,
  buildRebaseConflictPrompt,
  buildBranchSyncAgentNotice,
  buildSyncFailureNotice,
  MAX_REBASE_ITERATIONS,
  syncFailureAlreadyExplained,
} from "./rebase-driver.js";
import { PLUGIN_SKILL_RESTORE_WAIT_MS } from "./plugin-skill-clearing.js";
import {
  indexLockStateOf,
  isStaleIndexLockKept,
  retryRemovingStaleIndexLock,
  STALE_INDEX_LOCK_MS,
} from "./stale-index-lock.js";
import { armFollowupNote, followupWindowOpen } from "./rebase-followup.js";
import { withWorkspaceLock } from "./marketplace.js";
import { reportSyncFailure } from "../api-routes-git.js";
import { handWorkspaceBackToWorker } from "../session-worker-uid.js";
import { releaseQueuedTurn } from "../queue-drain.js";
import { testDispatch } from "../integration_tests/dispatch-test-helpers.js";
import type { AgentProcess, AgentEvent, AgentRunParams, WsServerMessage } from "../../shared/types.js";
import { PLUGIN_SKILL_MARKER, PLUGIN_SKILL_MARKER_ID } from "../../shared/plugin-skill-marker.js";
import {
  AUTO_RESOLVE_COOLDOWN_MS,
  AUTO_RESOLVE_DEFERRED_COOLDOWN_MS,
  AutoConflictResolveManager,
  MAX_AUTO_RESOLVE_ATTEMPTS,
} from "../auto-conflict-resolve-manager.js";
import { takeSessionHold, type SessionHold } from "../session-hold.js";
import { DatabaseManager } from "../../shared/database.js";
import { SessionManager as RealSessionManager } from "../sessions.js";
import { AgentMergeClaimStore } from "../agent-merge-claims.js";

vi.mock("../session-worker-uid.js", async (importOriginal) => {
  // eslint-disable-next-line no-restricted-syntax -- vitest's importOriginal generic requires an inline import() type
  const actual = await importOriginal<typeof import("../session-worker-uid.js")>();
  return { ...actual, handWorkspaceBackToWorker: vi.fn() };
});
vi.mock("../git-lfs.js", async (importOriginal) => {
  // eslint-disable-next-line no-restricted-syntax -- vitest's importOriginal generic requires an inline import() type
  const actual = await importOriginal<typeof import("../git-lfs.js")>();
  return {
    ...actual,
    restoreLfsAfterTreeRewrite: vi.fn(() =>
      Promise.resolve({ status: "not-an-lfs-repo" as const, usesLfs: false }),
    ),
  };
});
import { restoreLfsAfterTreeRewrite } from "../git-lfs.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { ChatHistoryManager } from "../chat-history.js";
import type { SessionManager } from "../sessions.js";
import type { UsageManager } from "../usage.js";

class FakeRebaseAgent extends EventEmitter {
  readonly agentId = "claude" as const;

  constructor(private resolve: (cwd: string) => string) {
    super();
  }

  run(params: AgentRunParams): void {
    setImmediate(() => {
      try {
        const summary = this.resolve(params.cwd);
        this.emit("event", {
          type: "agent_assistant",
          content: [{ type: "text", text: summary }],
        } as AgentEvent);
        this.emit("event", {
          type: "agent_result",
          status: "success",
          sessionId: params.sessionId,
        } as AgentEvent);
        this.emit("done", 0);
      } catch (err) {
        this.emit("error", err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  writeStdin(): void { /* no-op */ }
  interrupt(): void { /* no-op */ }
  kill(): void { /* no-op */ }
}

/** A resolution turn that ends on a question card instead of resolving anything. */
class AskingRebaseAgent extends FakeRebaseAgent {
  override run(params: AgentRunParams): void {
    setImmediate(() => {
      this.emit("event", {
        type: "agent_assistant",
        content: [{
          type: "tool_use",
          id: "ask-1",
          name: "AskUserQuestion",
          input: {
            questions: [{
              question: "Keep which edit?",
              header: "Conflict",
              options: [{ label: "Ours", description: "The feature edit" }],
              multiSelect: false,
            }],
          },
        }],
      } as AgentEvent);
      this.emit("event", { type: "agent_result", status: "success", sessionId: params.sessionId } as AgentEvent);
      this.emit("done", 0);
    });
  }
}

function setupRepoWithRemote(tmpDir: string) {
  const bareDir = path.join(tmpDir, "bare.git");
  const workDir = path.join(tmpDir, "work");
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  execSync("git init --bare -b main", { cwd: bareDir, stdio: "pipe" });
  execSync(`git clone ${bareDir} .`, { cwd: workDir, stdio: "pipe" });

  fs.writeFileSync(path.join(workDir, "shared.txt"), "v1\n");
  execSync("git add -A && git commit -m 'Initial'", { cwd: workDir, stdio: "pipe" });
  execSync("git push", { cwd: workDir, stdio: "pipe" });

  return { bareDir, workDir, git: new GitManager(workDir) };
}

function createConflictingDivergence(bareDir: string, workDir: string) {
  execSync("git checkout -b feature", { cwd: workDir, stdio: "pipe" });
  fs.writeFileSync(path.join(workDir, "shared.txt"), "feature edit\n");
  execSync("git add -A && git commit -m 'Feature change'", { cwd: workDir, stdio: "pipe" });

  const tempClone = path.join(path.dirname(workDir), "temp-clone");
  fs.mkdirSync(tempClone, { recursive: true });
  execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
  execSync("git checkout main", { cwd: tempClone, stdio: "pipe" });
  fs.writeFileSync(path.join(tempClone, "shared.txt"), "upstream edit\n");
  execSync("git add -A && git commit -m 'Upstream change'", { cwd: tempClone, stdio: "pipe" });
  execSync("git push", { cwd: tempClone, stdio: "pipe" });
  fs.rmSync(tempClone, { recursive: true, force: true });
}

function createCleanDivergence(bareDir: string, workDir: string) {
  execSync("git checkout -b feature", { cwd: workDir, stdio: "pipe" });
  fs.writeFileSync(path.join(workDir, "feature.txt"), "feature\n");
  execSync("git add -A && git commit -m 'Feature change'", { cwd: workDir, stdio: "pipe" });

  const tempClone = path.join(path.dirname(workDir), "temp-clone");
  fs.mkdirSync(tempClone, { recursive: true });
  execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
  execSync("git checkout main", { cwd: tempClone, stdio: "pipe" });
  fs.writeFileSync(path.join(tempClone, "main-only.txt"), "main\n");
  execSync("git add -A && git commit -m 'Upstream change'", { cwd: tempClone, stdio: "pipe" });
  execSync("git push", { cwd: tempClone, stdio: "pipe" });
  fs.rmSync(tempClone, { recursive: true, force: true });
}

// The branch committed a build cache, then ignored it; the files stay on disk,
// untracked, and replaying the first commit onto main must write over them.
function commitThenIgnoreCache(bareDir: string, workDir: string): void {
  createCleanDivergence(bareDir, workDir);
  const cache = path.join(workDir, "cache");
  fs.mkdirSync(cache);
  for (const name of ["a.js", "b.js", "c.js", "d.js", "e.js"]) fs.writeFileSync(path.join(cache, name), "x\n");
  execSync("git add -A && git commit -m 'Add build cache'", { cwd: workDir, stdio: "pipe" });
  fs.writeFileSync(path.join(workDir, ".gitignore"), "cache/\n");
  execSync("git rm -r -q --cached cache && git add .gitignore && git commit -m 'Ignore build cache'", {
    cwd: workDir,
    stdio: "pipe",
  });
}

function makeStubAuth(authenticated: boolean): GitHubAuthManager {
  return { authenticated } as GitHubAuthManager;
}

function makeStubHistory(captured: { role: string; text: string }[]): ChatHistoryManager {
  let inProgress: { role: string; text: string }[] = [];
  return {
    append: (_sessionId: string, msg: { role: string; text: string }) => {
      captured.push(msg);
    },
    replaceInProgress: (_sessionId: string, messages: { role: string; text: string }[]) => {
      inProgress = messages;
    },
    finalizeInProgress: (_sessionId: string) => {
      captured.push(...inProgress);
      inProgress = [];
    },
  } as unknown as ChatHistoryManager;
}

function makeStubSessionManager(notices: string[] = []): SessionManager {
  return {
    get: (sessionId: string) => ({ sessionId, agentSessionId: undefined }),
    setAgentSessionId: () => {},
    setLastTurnErrored: () => {},
    setPendingAgentNotice: (_id: string, notice: string) => { notices.push(notice); },
    track: () => {},
    touchUnlessResolved: () => {},
    setMuted: () => null,
    list: () => [],
  } as unknown as SessionManager;
}

function makeStubUsageManager(): UsageManager {
  return {
    record: () => {},
    getSessionUsage: () => undefined,
    getSessionTokenTotals: () => undefined,
  } as unknown as UsageManager;
}


type FlowDeps = Parameters<typeof runRebaseFlow>[0] & {
  agentFactory?: SystemTurnDeps["agentFactory"];
  usageManager: UsageManager;
};

// Without this the runner has no system-turn deps, and a dispatch never starts a turn.
function wireSystemTurnDeps(
  deps: FlowDeps,
  extra: Pick<SystemTurnDeps, "answerHold" | "steerInputs"> = {},
): void {
  deps.runner.setSystemTurnDeps({
    ...extra,
    agentFactory: deps.agentFactory!,
    autoCommit: async () => ({ commitHash: null, parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [], unreadable: null, hookFailure: null }),
    scheduleAutoPush: () => { /* postTurn: "none" skips this for rebase turns */ },
    listenerDeps: {
      sessionManager: deps.sessionManager,
      chatHistoryManager: deps.chatHistoryManager,
      usageManager: deps.usageManager,
      sseBroadcast: () => { /* unused */ },
      broadcastLog: () => { /* rebase flow doesn't surface CLI log lines */ },
      getSelectedModel: () => deps.sessionManager.get(deps.runner.sessionId)?.model,
    },
    buildRunParams: async (sessionId, _agentId, prompt) => {
      const session = deps.sessionManager.get(sessionId) as { agentSessionId?: string } | undefined;
      const agentSessionId = session?.agentSessionId ?? sessionId;
      return { prompt, sessionId: agentSessionId, cwd: deps.runner.sessionDir } as AgentRunParams;
    },
  });
}

async function runFlow(
  deps: FlowDeps,
  baseBranch: string,
): ReturnType<typeof runRebaseFlow> {
  wireSystemTurnDeps(deps);
  return runRebaseFlow(deps, baseBranch);
}

describe("rebase-driver: runRebaseFlow", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    vi.mocked(restoreLfsAfterTreeRewrite).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-driver-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("up-to-date branch — emits rebase_complete and skips agent", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    const captured: { role: string; text: string }[] = [];
    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("up_to_date");
    expect(messages.find((m) => m.type === "rebase_complete")).toBeDefined();
    expect(messages.find((m) => m.type === "rebase_started")).toBeUndefined();
    expect(captured).toHaveLength(0);
  });

  it("clean rebase — force-pushes and emits rebase_complete with forcePushed=true", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);

    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("rebased");
    expect(result).toHaveProperty("forcePushed", true);

    const startedIdx = messages.findIndex((m) => m.type === "rebase_started");
    const completeIdx = messages.findIndex((m) => m.type === "rebase_complete");
    expect(startedIdx).toBeGreaterThanOrEqual(0);
    expect(completeIdx).toBeGreaterThan(startedIdx);

    const completeMsg = messages[completeIdx];
    if (completeMsg.type === "rebase_complete") {
      expect(completeMsg.forcePushed).toBe(true);
    }

    const pushResult = messages.find((m) => m.type === "github_push_result");
    expect(pushResult).toBeDefined();
    if (pushResult?.type === "github_push_result") {
      expect(pushResult.success).toBe(true);
      expect(pushResult.branch).toBe("feature");
    }
  });

  it("clean rebase — re-evaluates the session's shipit.yaml/compose config", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);

    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });
    const reevaluate = vi.fn();
    (runner as unknown as { reevaluateWorkspaceConfig: () => void }).reevaluateWorkspaceConfig = reevaluate;

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("rebased");
    expect(reevaluate).toHaveBeenCalledTimes(1);
  });

  it("clean rebase — re-checks the session's dependencies", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);

    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });
    const rewritten = vi.fn();
    (runner as unknown as { notifyWorkspaceRewritten: () => void }).notifyWorkspaceRewritten = rewritten;

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("rebased");
    expect(rewritten).toHaveBeenCalledTimes(1);
  });

  it("up-to-date branch — does NOT re-evaluate config or dependencies (the tree never changed)", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);

    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });
    const reevaluate = vi.fn();
    (runner as unknown as { reevaluateWorkspaceConfig: () => void }).reevaluateWorkspaceConfig = reevaluate;
    const rewritten = vi.fn();
    (runner as unknown as { notifyWorkspaceRewritten: () => void }).notifyWorkspaceRewritten = rewritten;

    await runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(reevaluate).not.toHaveBeenCalled();
    expect(rewritten).not.toHaveBeenCalled();
  });

  it("force push failure — surfaces github_push_result(success=false) + log_entry", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    const forcePushSpy = vi
      .spyOn(git, "forcePushWithLease")
      .mockRejectedValue(new Error("simulated push failure: connection refused"));

    try {
      const result = await runFlow({
        git,
        githubAuthManager: makeStubAuth(true),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory([]),
        agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      }, "main");

      expect(result.status).toBe("rebased");
      expect(result).toHaveProperty("forcePushed", false);
      expect(forcePushSpy).toHaveBeenCalled();

      const pushResult = messages.find((m) => m.type === "github_push_result");
      expect(pushResult).toBeDefined();
      if (pushResult?.type === "github_push_result") {
        expect(pushResult.success).toBe(false);
        expect(pushResult.message).toMatch(/Force push failed/);
      }
      const logAppend = messages.find((m) => m.type === "log_append");
      expect(logAppend).toBeDefined();
    } finally {
      forcePushSpy.mockRestore();
    }
  });

  it("clean rebase without auth — completes with forcePushed=false", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);

    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("rebased");
    expect(result).toHaveProperty("forcePushed", false);
    const completeMsg = messages.find((m) => m.type === "rebase_complete");
    if (completeMsg?.type === "rebase_complete") {
      expect(completeMsg.forcePushed).toBe(false);
    }
  });

  it("conflicts — agent resolves and rebase completes", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    const captured: { role: string; text: string }[] = [];
    let agentInvocations = 0;

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        agentInvocations++;
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged result\n");
        return "Resolved shared.txt by merging both edits.";
      }) as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(agentInvocations).toBe(1);

    const final = fs.readFileSync(path.join(workDir, "shared.txt"), "utf-8");
    expect(final).not.toContain("<<<<<<<");
    expect(final).not.toContain(">>>>>>>");

    const types = messages.map((m) => m.type);
    expect(types).toContain("rebase_started");
    expect(types).toContain("rebase_conflicts");
    expect(types).toContain("system_user_message");
    expect(types).toContain("rebase_complete");

    const userMsg = captured.find((m) => m.role === "user");
    const assistantMsg = captured.find((m) => m.role === "assistant");
    expect(userMsg?.text).toContain("Rebasing onto");
    expect(assistantMsg?.text).toContain("Resolved shared.txt");
  });

  it("docs/322: a resolution turn that asks the user stops the flow instead of prompting again", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    let awaiting = false;
    let agentInvocations = 0;
    const deps: FlowDeps = {
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => {
        agentInvocations++;
        return new AskingRebaseAgent(() => "") as unknown as AgentProcess;
      },
      usageManager: makeStubUsageManager(),
    };
    wireSystemTurnDeps(deps, {
      answerHold: {
        automaticTurnsHeld: () => awaiting,
        setAwaitingAnswer: (_id, v) => {
          const changed = awaiting !== v;
          awaiting = v;
          return changed;
        },
        holdTurn: () => 0,
        heldTurns: () => [],
        forgetHeldTurn: () => {},
        hasHeldDelivery: () => false,
      },
    });

    await expect(runRebaseFlow(deps, "main")).rejects.toMatchObject({ statusCode: 409 });

    expect(agentInvocations).toBe(1);
    expect(awaiting).toBe(true);
    expect(await git.isRebaseInProgress()).toBe(false);
    expect(fs.readFileSync(path.join(workDir, "shared.txt"), "utf-8")).toBe("feature edit\n");
    expect(runner.sessionHold).toBeNull();
  });

  it("conflicts — preserves tool calls and splits assistant messages at tool-result boundary", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });
    const captured: { role: string; text: string; toolUse?: { id: string; name: string }[]; toolResults?: { toolUseId: string }[]; branchSynced?: unknown }[] = [];

    class FakeToolUsingAgent extends FakeRebaseAgent {
      constructor(private fileEditPath: string, private fileEditContent: string) {
        super(() => "unused");
      }
      override run(params: AgentRunParams): void {
        setImmediate(() => {
          this.emit("event", {
            type: "agent_assistant",
            content: [
              { type: "text", text: "I'll examine the conflict in shared.txt and resolve it." },
              {
                type: "tool_use",
                id: "tool_1",
                name: "Edit",
                input: { file_path: this.fileEditPath, content: this.fileEditContent },
              },
            ],
          } as AgentEvent);
          fs.writeFileSync(this.fileEditPath, this.fileEditContent);
          this.emit("event", {
            type: "agent_tool_result",
            content: [{ type: "tool_result", tool_use_id: "tool_1", content: "File updated." }],
          } as AgentEvent);
          this.emit("event", {
            type: "agent_assistant",
            content: [{ type: "text", text: "Conflict resolved." }],
          } as AgentEvent);
          this.emit("event", {
            type: "agent_result",
            status: "success",
            sessionId: params.sessionId,
          } as AgentEvent);
          this.emit("done", 0);
        });
      }
    }

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () =>
        new FakeToolUsingAgent(path.join(workDir, "shared.txt"), "merged result\n") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("conflicts_resolved");

    const userRow = captured.find((m) => m.role === "user");
    expect(userRow?.text).toContain("Rebasing onto");

    const assistantRows = captured.filter((m) => m.role === "assistant" && !m.branchSynced);
    expect(assistantRows).toHaveLength(2);

    expect(assistantRows[0].text).toBe("I'll examine the conflict in shared.txt and resolve it.");
    expect(assistantRows[0].toolUse).toHaveLength(1);
    expect(assistantRows[0].toolUse?.[0].name).toBe("Edit");
    expect(assistantRows[0].toolResults).toHaveLength(1);
    expect(assistantRows[0].toolResults?.[0].toolUseId).toBe("tool_1");

    expect(assistantRows[1].text).toBe("Conflict resolved.");
    expect(assistantRows[1].toolUse).toBeUndefined();
  });

  it("throws if agent is already running on the runner", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });
    runner.running = true;

    await expect(
      runFlow({
        git,
        githubAuthManager: makeStubAuth(false),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory([]),
        agentFactory: () => new FakeRebaseAgent(() => "ok") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      }, "main"),
    ).rejects.toThrow(/Cannot rebase while an agent turn is in progress/);
  });

  it("throws if base branch cannot be resolved", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: workDir,
      defaultAgentId: "claude",
    });

    await expect(
      runFlow({
        git,
        githubAuthManager: makeStubAuth(false),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory([]),
        agentFactory: () => new FakeRebaseAgent(() => "ok") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      }, "nonexistent-branch-xyz"),
    ).rejects.toThrow(/Cannot resolve base branch/);
  });

  it("planning#146: hands .git AND worktree back to the worker uid on the up-to-date path", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("up_to_date");
    expect(handWorkspaceBackToWorker).toHaveBeenCalledWith(workDir);
  });

  it("planning#146: hands .git AND worktree back to the worker uid after a clean rebase", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("rebased");
    expect(handWorkspaceBackToWorker).toHaveBeenCalledWith(workDir);
  });

  it("planning#146: hands the worktree back BEFORE each resolution turn so the agent can edit conflicted files", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    let worktreeHandedBackBeforeEdit = false;
    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        worktreeHandedBackBeforeEdit = vi.mocked(handWorkspaceBackToWorker).mock.calls.some(
          ([dir]) => dir === workDir,
        );
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged result\n");
        return "Resolved.";
      }) as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(worktreeHandedBackBeforeEdit).toBe(true);
    expect(vi.mocked(handWorkspaceBackToWorker).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("planning#146: hands .git AND worktree back even when the flow throws (unresolvable base)", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    await expect(
      runFlow({
        git,
        githubAuthManager: makeStubAuth(false),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory([]),
        agentFactory: () => new FakeRebaseAgent(() => "ok") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      }, "nonexistent-branch-xyz"),
    ).rejects.toThrow(/Cannot resolve base branch/);

    expect(handWorkspaceBackToWorker).toHaveBeenCalledWith(workDir);
  });

  it("nikzlabs/shipit#2349: restores LFS content after a clean rebase rewrote the worktree", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("rebased");
    expect(restoreLfsAfterTreeRewrite).toHaveBeenCalledWith(
      workDir,
      expect.stringContaining("main"),
      expect.any(Function),
    );
  });

  it("nikzlabs/shipit#2349: does NOT restore on the up-to-date path — nothing was rewritten", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("up_to_date");
    expect(restoreLfsAfterTreeRewrite).not.toHaveBeenCalled();
  });

  it("nikzlabs/shipit#2349: restores only AFTER the conflicts settle, never between iterations", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    let restoredBeforeResolution = false;
    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        restoredBeforeResolution = vi.mocked(restoreLfsAfterTreeRewrite).mock.calls.length > 0;
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged result\n");
        return "Resolved.";
      }) as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(restoredBeforeResolution).toBe(false);
    expect(restoreLfsAfterTreeRewrite).toHaveBeenCalledTimes(1);
    expect(vi.mocked(restoreLfsAfterTreeRewrite).mock.calls[0]![0]).toBe(workDir);
  });

  it("nikzlabs/shipit#2349: restores after an aborted rebase — the abort rewrites the tree too", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    await expect(
      runFlow({
        git,
        githubAuthManager: makeStubAuth(true),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory([]),
        agentFactory: () => new FakeRebaseAgent(() => {
          throw new Error("agent died mid-resolution");
        }) as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      }, "main"),
    ).rejects.toThrow();

    expect(restoreLfsAfterTreeRewrite).toHaveBeenCalledWith(
      workDir,
      expect.any(String),
      expect.any(Function),
    );
  });

  it("nikzlabs/shipit#2349: restores BEFORE the handback and BEFORE the queue release", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    let handbacksBefore = -1;
    let holdStillHeld = false;
    vi.mocked(restoreLfsAfterTreeRewrite).mockImplementation(() => {
      handbacksBefore = vi.mocked(handWorkspaceBackToWorker).mock.calls.length;
      holdStillHeld = runner.sessionHold !== null;
      return Promise.resolve({ status: "not-an-lfs-repo" as const, usesLfs: false });
    });

    await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(handbacksBefore).toBe(0);
    expect(holdStillHeld).toBe(true);
    expect(handWorkspaceBackToWorker).toHaveBeenCalledWith(workDir);
  });

  it("nikzlabs/shipit#2349: holds the runner while restoring, so the idle enforcer can't cut it short", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    let heldDuringRestore = false;
    vi.mocked(restoreLfsAfterTreeRewrite).mockImplementation(() => {
      heldDuringRestore = runner.postTurnWorkInFlight && runner.agentBusy;
      return Promise.resolve({ status: "not-an-lfs-repo" as const, usesLfs: false });
    });

    await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(heldDuringRestore).toBe(true);
    expect(runner.postTurnWorkInFlight).toBe(false);
  });

  it.each([
    { path: "each manual sync", automatic: false, recovers: false, rows: 2 },
    { path: "an automatic rebase, once while it repeats", automatic: true, recovers: false, rows: 1 },
    { path: "an automatic rebase, but not when its second restore succeeds", automatic: true, recovers: true, rows: 0 },
  ])("says in the chat that LFS files stayed stubs after $path", async ({ automatic, recovers, rows }) => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    let restores = 0;
    vi.mocked(restoreLfsAfterTreeRewrite).mockImplementation((_dir, operation, warn) => {
      restores += 1;
      if (recovers && restores % 2 === 0) return Promise.resolve({ status: "materialized" as const, usesLfs: true });
      warn?.(`${operation}: LFS files are still stubs`);
      return Promise.resolve({ status: "failed" as const, usesLfs: true });
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const captured: Parameters<typeof makeStubHistory>[0] = [];

    for (const file of ["one.txt", "two.txt"]) {
      advanceOriginMain(bareDir, workDir, file, "new\n");
      const deps = {
        git,
        githubAuthManager: makeStubAuth(true),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory(captured),
        agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      };
      if (automatic) await runAutoResolveAttempt(deps, "main");
      else await runFlow({ ...deps, recordSyncCard: true }, "main");
    }
    expect(restores).toBe(automatic ? 4 : 2);

    const notices = captured.filter((m) => m.text === "Sync with main: LFS files are still stubs");
    expect(notices).toHaveLength(rows);
  });

  it("saves the LFS warning as a final row when the released queue has a turn running, whose setup would drop a card", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    let restores = 0;
    vi.mocked(restoreLfsAfterTreeRewrite).mockImplementation((_dir, operation, warn) => {
      restores += 1;
      if (restores === 2) runner.running = true;
      warn?.(`${operation}: LFS files are still stubs`);
      return Promise.resolve({ status: "failed" as const, usesLfs: true });
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const captured: Parameters<typeof makeStubHistory>[0] = [];

    await runAutoResolveAttempt({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
    }, "main");

    expect(captured.map((m) => m.text)).toContain("Sync with main: LFS files are still stubs");
    expect(runner.recordedCards).toEqual([]);
    runner.running = false;
  });

  it("nikzlabs/shipit#2349: does NOT restore when the flow throws before touching the worktree", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    await expect(
      runFlow({
        git,
        githubAuthManager: makeStubAuth(false),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory([]),
        agentFactory: () => new FakeRebaseAgent(() => "ok") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      }, "nonexistent-branch-xyz"),
    ).rejects.toThrow(/Cannot resolve base branch/);

    expect(restoreLfsAfterTreeRewrite).not.toHaveBeenCalled();
  });
});

function advanceOriginMain(bareDir: string, workDir: string, file: string, content: string) {
  const tempClone = path.join(path.dirname(workDir), `temp-adv-${file}`);
  fs.mkdirSync(tempClone, { recursive: true });
  execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
  execSync("git checkout main", { cwd: tempClone, stdio: "pipe" });
  fs.writeFileSync(path.join(tempClone, file), content);
  execSync("git add -A && git commit -m 'Origin main advance'", { cwd: tempClone, stdio: "pipe" });
  execSync("git push", { cwd: tempClone, stdio: "pipe" });
  fs.rmSync(tempClone, { recursive: true, force: true });
}

interface StubPoller {
  notifyAutoPush: ReturnType<typeof vi.fn<(sessionId: string) => void>>;
  forceRefreshSession: ReturnType<typeof vi.fn<(sessionId: string) => Promise<void>>>;
}

function makeStubPoller(): StubPoller {
  return {
    notifyAutoPush: vi.fn<(sessionId: string) => void>(),
    forceRefreshSession: vi.fn<(sessionId: string) => Promise<void>>(async () => {}),
  };
}

describe("rebase-driver: planning#369 PR status refresh after a push", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-refresh-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const depsWithPoller = (
    git: GitManager,
    runner: SessionRunner,
    authed: boolean,
    prStatusPoller: StubPoller | null,
  ) => ({
    git,
    githubAuthManager: makeStubAuth(authed),
    runner,
    sessionManager: makeStubSessionManager(),
    chatHistoryManager: makeStubHistory([]),
    agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
    usageManager: makeStubUsageManager(),
    prStatusPoller,
  });

  it("clean rebase — bumps the session to fast cadence AND forces a refresh", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const poller = makeStubPoller();

    const result = await runFlow(depsWithPoller(git, runner, true, poller), "main");

    expect(result).toHaveProperty("forcePushed", true);
    expect(poller.notifyAutoPush).toHaveBeenCalledWith("s1");
    expect(poller.forceRefreshSession).toHaveBeenCalledWith("s1");
  });

  it("conflict resolution — notifies the poller after the resolved rebase is pushed", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const poller = makeStubPoller();

    const result = await runFlow({
      ...depsWithPoller(git, runner, true, poller),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged\n");
        return "Resolved";
      }) as unknown as AgentProcess,
    }, "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(poller.notifyAutoPush).toHaveBeenCalledWith("s1");
    expect(poller.forceRefreshSession).toHaveBeenCalledWith("s1");
  });

  it("no GitHub auth — nothing was pushed, so the poller is left alone", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const poller = makeStubPoller();

    const result = await runFlow(depsWithPoller(git, runner, false, poller), "main");

    expect(result).toHaveProperty("forcePushed", false);
    expect(poller.notifyAutoPush).not.toHaveBeenCalled();
    expect(poller.forceRefreshSession).not.toHaveBeenCalled();
  });

  it("no poller wired — a clean rebase still completes", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runFlow(depsWithPoller(git, runner, true, null), "main");

    expect(result).toHaveProperty("forcePushed", true);
  });

  it("a refusing poller does not fail the rebase", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const poller = makeStubPoller();
    poller.forceRefreshSession.mockRejectedValue(new Error("GitHub 502"));

    const result = await runFlow(depsWithPoller(git, runner, true, poller), "main");

    expect(result).toHaveProperty("forcePushed", true);
  });
});

describe("rebase-driver: planning#369 up-to-date branch with unpushed commits", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-unpushed-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const deps = (
    git: GitManager,
    runner: SessionRunner,
    authed: boolean,
    prStatusPoller: StubPoller | null = null,
  ) => ({
    git,
    githubAuthManager: makeStubAuth(authed),
    runner,
    sessionManager: makeStubSessionManager(),
    chatHistoryManager: makeStubHistory([]),
    agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
    usageManager: makeStubUsageManager(),
    prStatusPoller,
  });

  function setupUnpushedCommit(tmpDirPath: string) {
    const repo = setupRepoWithRemote(tmpDirPath);
    execSync("git checkout -b feature", { cwd: repo.workDir, stdio: "pipe" });
    execSync("git push -u origin feature", { cwd: repo.workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(repo.workDir, "local-only.txt"), "never pushed\n");
    execSync("git add -A && git commit -m 'Local only'", { cwd: repo.workDir, stdio: "pipe" });
    return repo;
  }

  it("pushes the unpushed commit, reports forcePushed, and refreshes the PR status", async () => {
    const { workDir, git } = setupUnpushedCommit(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));
    const poller = makeStubPoller();

    const localHead = await git.getHeadHash();
    expect(await git.getRefHash("origin/feature")).not.toBe(localHead);

    const result = await runFlow({ ...deps(git, runner, true, poller), recordSyncCard: true }, "main");

    expect(result.status).toBe("up_to_date");
    expect(await git.getRefHash("origin/feature")).toBe(localHead);

    const complete = messages.find((m) => m.type === "rebase_complete");
    if (complete?.type === "rebase_complete") {
      expect(complete.upToDate).toBe(true);
      expect(complete.forcePushed).toBe(true);
    }
    const card = messages.find((m) => m.type === "branch_synced_card");
    if (card?.type === "branch_synced_card") {
      expect(card.card.forcePushed).toBe(true);
      expect(card.card.headFromSha).toBe(card.card.headToSha);
    }
    expect(poller.notifyAutoPush).toHaveBeenCalledWith("s1");
    expect(poller.forceRefreshSession).toHaveBeenCalledWith("s1");
  });

  it("remote already matches HEAD — pushes nothing and leaves the poller alone", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    execSync("git checkout -b feature", { cwd: workDir, stdio: "pipe" });
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));
    const poller = makeStubPoller();

    const result = await runFlow(deps(git, runner, true, poller), "main");

    expect(result.status).toBe("up_to_date");
    expect(messages.find((m) => m.type === "github_push_result")).toBeUndefined();
    expect(poller.notifyAutoPush).not.toHaveBeenCalled();
  });

  it("branch never pushed — publishing it is the auto-push path's job, not this one", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    execSync("git checkout -b feature", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workDir, "local-only.txt"), "never pushed\n");
    execSync("git add -A && git commit -m 'Local only'", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    const result = await runFlow(deps(git, runner, true), "main");

    expect(result.status).toBe("up_to_date");
    expect(await git.getRefHash("origin/feature")).toBeNull();
    expect(messages.find((m) => m.type === "github_push_result")).toBeUndefined();
  });

  it("session is ON the base branch — refuses to publish to it", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    fs.writeFileSync(path.join(workDir, "local-only.txt"), "never pushed\n");
    execSync("git add -A && git commit -m 'Local only'", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));
    const originMainBefore = await git.getRefHash("origin/main");

    const result = await runFlow(deps(git, runner, true), "main");

    expect(result.status).toBe("up_to_date");
    expect(await git.getRefHash("origin/main")).toBe(originMainBefore);
    expect(messages.find((m) => m.type === "github_push_result")).toBeUndefined();
  });

  it("HEAD is detached ahead of the branch ref — declines rather than reporting a phantom push", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    execSync("git checkout -b feature", { cwd: workDir, stdio: "pipe" });
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    execSync("git checkout --detach HEAD", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workDir, "detached.txt"), "off-branch\n");
    execSync("git add -A && git commit -m 'Detached commit'", { cwd: workDir, stdio: "pipe" });
    vi.spyOn(git, "getCurrentBranch").mockResolvedValue("feature");

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const originFeatureBefore = await git.getRefHash("origin/feature");

    const result = await runFlow(deps(git, runner, true), "main");
    vi.mocked(git.getCurrentBranch).mockRestore();

    expect(result).toHaveProperty("forcePushed", false);
    expect(await git.getRefHash("origin/feature")).toBe(originFeatureBefore);
  });

  function raceCommitOntoOriginFeature(bareDir: string): string {
    const tempClone = path.join(tmpDir, `racer-${Math.abs(bareDir.length)}`);
    fs.mkdirSync(tempClone, { recursive: true });
    execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
    execSync("git checkout feature", { cwd: tempClone, stdio: "pipe" });
    fs.writeFileSync(path.join(tempClone, "racer.txt"), "someone else\n");
    execSync("git add -A && git commit -m 'Racer'", { cwd: tempClone, stdio: "pipe" });
    execSync("git push", { cwd: tempClone, stdio: "pipe" });
    return execSync("git rev-parse HEAD", { cwd: tempClone, encoding: "utf8" }).trim();
  }

  it("remote has diverged — leaves it alone rather than rewriting it", async () => {
    const { workDir, bareDir, git } = setupUnpushedCommit(tmpDir);
    const racerSha = raceCommitOntoOriginFeature(bareDir);

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const result = await runFlow(deps(git, runner, true), "main");

    expect(result).toHaveProperty("forcePushed", false);
    expect(await git.getRefHash("origin/feature")).toBe(racerSha);
  });

  describe("when the session amended a commit that it already pushed", () => {
    function setupAmendedCommit() {
      const repo = setupUnpushedCommit(tmpDir);
      execSync("git push origin feature && git commit --amend -m 'Reworded'", { cwd: repo.workDir, stdio: "pipe" });
      const runner = new SessionRunner({ sessionId: "s1", sessionDir: repo.workDir, defaultAgentId: "claude" });
      const manual = { ...deps(repo.git, runner, true), recordSyncCard: true, userStarted: true };
      const remoteHead = () => execSync("git rev-parse refs/heads/feature", { cwd: repo.bareDir }).toString().trim();
      return { ...repo, runner, manual, remoteHead };
    }

    it("a manual sync publishes the amended commit", async () => {
      const { git, manual, remoteHead } = setupAmendedCommit();

      const result = await runFlow(manual, "main");

      expect(remoteHead()).toBe(await git.getHeadHash());
      expect(result).toMatchObject({ status: "up_to_date", forcePushed: true });
    });

    it("a manual sync keeps a commit that somebody else pushed on top of the old one", async () => {
      const { bareDir, manual, remoteHead } = setupAmendedCommit();
      const racerSha = raceCommitOntoOriginFeature(bareDir);
      const captured: { role: string; text: string }[] = [];

      await expect(runFlow({ ...manual, chatHistoryManager: makeStubHistory(captured) }, "main")).rejects.toThrow("does not have");

      expect(remoteHead()).toBe(racerSha);
      expect(captured.map((m) => m.text)).toEqual([expect.stringContaining("Sync with `main` did not start")]);
    });

    it("a manual sync publishes it also when the clone does not track the branch", async () => {
      const { git, workDir, manual, remoteHead } = setupAmendedCommit();
      execSync(
        "git config remote.origin.fetch +refs/heads/main:refs/remotes/origin/main && git update-ref -d refs/remotes/origin/feature",
        { cwd: workDir, stdio: "pipe" },
      );

      const result = await runFlow(manual, "main");

      expect(remoteHead()).toBe(await git.getHeadHash());
      expect(result).toMatchObject({ forcePushed: true });
    });

    it("a manual sync keeps somebody else's commit also when the base gains it during the sync", async () => {
      const { git, workDir, bareDir, manual, remoteHead } = setupAmendedCommit();
      const racerSha = raceCommitOntoOriginFeature(bareDir);
      const read = git.remoteBranchSha.bind(git);
      vi.spyOn(git, "remoteBranchSha").mockImplementation(async (...args) => {
        execSync("git update-ref refs/remotes/origin/main refs/remotes/origin/feature", { cwd: workDir, stdio: "pipe" });
        return read(...args);
      });

      await expect(runFlow(manual, "main")).rejects.toThrow("does not have");

      expect(remoteHead()).toBe(racerSha);
    });

    it("a manual sync says that nothing was pushed when the remote head cannot be read", async () => {
      const { git, manual, remoteHead } = setupAmendedCommit();
      const pushed = remoteHead();
      const captured: { role: string; text: string }[] = [];
      vi.spyOn(git, "remoteBranchSha").mockResolvedValue(null);

      const result = await runFlow({ ...manual, chatHistoryManager: makeStubHistory(captured) }, "main");

      expect(remoteHead()).toBe(pushed);
      expect(result).toMatchObject({ forcePushed: false });
      expect(captured.map((m) => m.text)).toContainEqual(expect.stringContaining("was not pushed"));
    });

    it("a manual sync says that nothing was pushed when GitHub refuses the push", async () => {
      const { git, manual } = setupAmendedCommit();
      const captured: { role: string; text: string }[] = [];
      vi.spyOn(git, "forcePushWithLease").mockRejectedValue(new Error("remote: error: GH006: Protected branch update failed"));

      const result = await runFlow({ ...manual, chatHistoryManager: makeStubHistory(captured) }, "main");

      expect(result).toMatchObject({ forcePushed: false });
      expect(captured.map((m) => m.text)).toContainEqual(expect.stringMatching(/was not pushed.*GH006/));
    });

    it("a manual sync publishes a branch that was deleted on the remote", async () => {
      const { git, bareDir, manual, remoteHead } = setupAmendedCommit();
      execSync("git update-ref -d refs/heads/feature", { cwd: bareDir, stdio: "pipe" });

      const result = await runFlow(manual, "main");

      expect(remoteHead()).toBe(await git.getHeadHash());
      expect(result).toMatchObject({ forcePushed: true });
    });

    it("a manual sync keeps a commit that arrives after the check", async () => {
      const { git, bareDir, manual, remoteHead } = setupAmendedCommit();
      let racerSha = "";
      const push = git.forcePushWithLease.bind(git);
      vi.spyOn(git, "forcePushWithLease").mockImplementation(async (...args) => {
        racerSha = raceCommitOntoOriginFeature(bareDir);
        return push(...args);
      });

      const result = await runFlow(manual, "main");

      expect(racerSha).not.toBe("");
      expect(remoteHead()).toBe(racerSha);
      expect(result).toMatchObject({ forcePushed: false });
    });

    it("a manual sync does not remove pushed commits from a session that only moved back", async () => {
      const { git, workDir, manual, remoteHead } = setupAmendedCommit();
      const pushed = remoteHead();
      execSync("git reset --hard HEAD~1", { cwd: workDir, stdio: "pipe" });
      const push = vi.spyOn(git, "forcePushWithLease");

      const result = await runFlow(manual, "main");

      expect(remoteHead()).toBe(pushed);
      expect(result).toMatchObject({ forcePushed: false });
      expect(push).not.toHaveBeenCalled();
    });

    it("an automatic attempt reports it and pushes nothing", async () => {
      const { git, runner, remoteHead } = setupAmendedCommit();
      const pushed = remoteHead();

      const result = await runAutoResolveAttempt(deps(git, runner, true), "main");

      expect(result).toMatchObject({ outcome: "error", lastError: expect.stringContaining("never pushed") });
      expect(remoteHead()).toBe(pushed);
    });
  });

  it("remote moves between the ancestor check and the push — the lease rejects it", async () => {
    const { workDir, bareDir, git } = setupUnpushedCommit(tmpDir);
    const preRacer = await git.getRefHash("origin/feature");
    const racerSha = raceCommitOntoOriginFeature(bareDir);

    const realGetRefHash = git.getRefHash.bind(git);
    vi.spyOn(git, "getRefHash").mockImplementation(async (ref: string) =>
      (ref === "origin/feature" ? preRacer : realGetRefHash(ref)));

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    const result = await runFlow(deps(git, runner, true), "main");
    vi.mocked(git.getRefHash).mockRestore();

    expect(result).toHaveProperty("forcePushed", false);
    execSync("git fetch origin", { cwd: workDir, stdio: "pipe" });
    expect(await git.getRefHash("origin/feature")).toBe(racerSha);
    expect(messages.find((m) => m.type === "git_push_rejected")).toBeDefined();
  });

  it("auto-resolve: an up-to-date flow that pushed is reported as success, not deferred", async () => {
    const { workDir, git } = setupUnpushedCommit(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runAutoResolveAttempt(deps(git, runner, true), "main");

    expect(result).toEqual({
      outcome: "success",
      forcePushed: true,
      pushedHeadSha: await git.getRefHash("origin/feature"),
      pushedBaseSha: await git.getRefHash("origin/main"),
      didWork: true,
    });
  });

  it("nikzlabs/shipit#2349: on the auto-resolve TIMEOUT, restores before draining the queue", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    const order: string[] = [];
    vi.mocked(restoreLfsAfterTreeRewrite).mockImplementation(() => {
      order.push("restore");
      return Promise.resolve({ status: "not-an-lfs-repo" as const, usesLfs: false });
    });

    // Counted: the deadline must expire after the agent ran.
    const runs = vi.fn();
    const hangingAgent = () => Object.assign(new EventEmitter(), {
      agentId: "claude" as const,
      capabilities: {
        supportsImages: false, supportedPermissionModes: [], toolNames: [],
        models: [], supportsReview: true,
      },
      run: runs,
      kill: () => {},
    }) as unknown as AgentProcess;

    const attemptDeps = {
      ...deps(git, runner, true),
      agentFactory: hangingAgent,
      // Long enough for a loaded machine to reach the dispatch.
      timeoutMs: 3_000,
      drainQueue: () => { order.push("drain"); },
    };
    // Wire the deps: without them the resolution turn is refused rather than started,
    // and the deadline this test is about would never be the thing that fires.
    wireSystemTurnDeps(attemptDeps);
    const result = await runAutoResolveAttempt(attemptDeps, "main");

    expect(result).toMatchObject({ outcome: "error", lastError: "timeout" });
    expect(runs).toHaveBeenCalledTimes(1);
    expect(order.indexOf("restore")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("restore")).toBeLessThan(order.indexOf("drain"));
  });

  it("reports the TIMEOUT even when the interrupted flow settles first", async () => {
    // The deadline's `rebaseAbort` runs against a tree the flow is still rebasing, so
    // the flow falls over with git's complaint about the wreckage. It settles while the
    // abort is still running, so it can win the race — and, being pre-spawn, it answers
    // `deferred`, which costs no attempt and retries straight back into the timeout.
    // Stubbed rather than timed: real git under CI load is what made this intermittent.
    const workDir = fs.mkdtempSync(path.join(tmpDir, "timeout-race-"));
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let abortCalls = 0;
    const git = {
      isClean: () => Promise.resolve(true),
      isRebaseInProgress: () => Promise.resolve(false),
      inspectWorkingTree: () => Promise.resolve({ clean: true, conflictedFiles: [], unreadable: null }),
      // Outlives the deadline, then fails the way an aborted-from-under-it rebase does.
      fetch: async () => {
        await sleep(40);
        throw new Error("error: Your local changes to the following files would be overwritten by merge:\n\tshared.txt");
      },
      // The abort is the slow half: it is doing real work on the tree.
      rebaseAbort: async () => { abortCalls++; await sleep(150); },
    } as unknown as GitManager;
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runAutoResolveAttempt(
      { ...deps(git, runner, true), timeoutMs: 20 },
      "main",
    );

    expect(result).toMatchObject({ outcome: "error", lastError: "timeout", didWork: true });
    // Proves the flow really did lose its rebase to the abort, i.e. the race happened.
    expect(abortCalls).toBeGreaterThan(0);
  });

  it("auto-resolve: a genuine no-op stays a suppressed deferral", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    execSync("git checkout -b feature", { cwd: workDir, stdio: "pipe" });
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runAutoResolveAttempt(deps(git, runner, true), "main");

    expect(result).toMatchObject({ outcome: "deferred", didWork: false, suppressEmit: true });
  });

  it("no GitHub auth — reports up-to-date without pretending it pushed", async () => {
    const { workDir, git } = setupUnpushedCommit(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    const result = await runFlow(deps(git, runner, false), "main");

    expect(result.status).toBe("up_to_date");
    const complete = messages.find((m) => m.type === "rebase_complete");
    if (complete?.type === "rebase_complete") expect(complete.forcePushed).toBe(false);
  });
});

describe("rebase-driver: docs/221 sync card + local base move", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-sync-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const baseDeps = (git: GitManager, runner: SessionRunner, captured: { role: string; text: string }[], authed: boolean) => ({
    git,
    githubAuthManager: makeStubAuth(authed),
    runner,
    sessionManager: makeStubSessionManager(),
    chatHistoryManager: makeStubHistory(captured),
    agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
    usageManager: makeStubUsageManager(),
  });

  it("clean rebase with recordSyncCard — emits a branch_synced_card, persists it, and advances local main", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));
    const captured: { role: string; text: string; branchSynced?: { cardId: string } }[] = [];

    const result = await runFlow({ ...baseDeps(git, runner, captured, true), recordSyncCard: true }, "main");

    expect(result.status).toBe("rebased");

    expect(await git.getRefHash("main")).toBe(await git.getRefHash("origin/main"));

    const card = messages.find((m) => m.type === "branch_synced_card");
    expect(card).toBeDefined();
    if (card?.type === "branch_synced_card") {
      expect(card.card.base).toBe("main");
      expect(card.card.forcePushed).toBe(true);
      expect(card.card.headFromSha).not.toBe(card.card.headToSha);
    }
    expect(captured.some((m) => m.branchSynced)).toBe(true);
  });

  it("emits the sync card on the automatic path too (recordSyncCard unset) — and still moves local main", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));
    const captured: { role: string; text: string; branchSynced?: { cardId: string } }[] = [];

    const result = await runFlow(baseDeps(git, runner, captured, true), "main");

    expect(result.status).toBe("rebased");
    const card = messages.find((m) => m.type === "branch_synced_card");
    expect(card).toBeDefined();
    if (card?.type === "branch_synced_card") {
      expect(card.card.forcePushed).toBe(true);
      expect(card.card.headFromSha).not.toBe(card.card.headToSha);
    }
    expect(captured.some((m) => m.branchSynced)).toBe(true);
    expect(await git.getRefHash("main")).toBe(await git.getRefHash("origin/main"));
  });

  it("emits the card LAST on an automatic conflict resolution, after everything the flow said", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const captured: { role: string; text: string; branchSynced?: { cardId: string } }[] = [];

    const result = await runFlow({
      ...baseDeps(git, runner, captured, true),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged\n");
        return "Resolved the conflict.";
      }) as unknown as AgentProcess,
    }, "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(captured.length).toBeGreaterThan(1);
    expect(captured[captured.length - 1].branchSynced).toBeDefined();
  });

  it("a failed card write does not fail the rebase", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const deps = baseDeps(git, runner, [], true);
    const history = deps.chatHistoryManager as unknown as { append: () => void };
    history.append = () => { throw new Error("history is wedged"); };

    const result = await runFlow(deps, "main");
    expect(result.status).toBe("rebased");
  });

  it("up-to-date branch but local main behind — moves main, emits card, and flags baseMoved on rebase_complete", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    execSync("git checkout -b feature", { cwd: workDir, stdio: "pipe" });
    advanceOriginMain(bareDir, workDir, "up.txt", "up\n");
    execSync("git fetch origin", { cwd: workDir, stdio: "pipe" });
    execSync("git rebase origin/main", { cwd: workDir, stdio: "pipe" });
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const originMain = await git.getRefHash("origin/main");
    expect(await git.getRefHash("main")).not.toBe(originMain);

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    const result = await runFlow({ ...baseDeps(git, runner, [], true), recordSyncCard: true }, "main");

    expect(result.status).toBe("up_to_date");
    expect(await git.getRefHash("main")).toBe(originMain);

    const card = messages.find((m) => m.type === "branch_synced_card");
    expect(card).toBeDefined();

    const complete = messages.find((m) => m.type === "rebase_complete");
    expect(complete).toBeDefined();
    if (complete?.type === "rebase_complete") {
      expect(complete.upToDate).toBe(true);
      expect(complete.baseMoved).toBe(true);
    }
  });

  it("nothing to do (local main already current) — still records the manual sync", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    const result = await runFlow({ ...baseDeps(git, runner, [], false), recordSyncCard: true }, "main");

    expect(result.status).toBe("up_to_date");
    const card = messages.find((m) => m.type === "branch_synced_card");
    expect(card).toBeDefined();
    if (card?.type === "branch_synced_card") {
      expect(card.card.headFromSha).toBe(card.card.headToSha);
      expect(card.card.baseFromSha).toBe(card.card.baseToSha);
    }
    const complete = messages.find((m) => m.type === "rebase_complete");
    if (complete?.type === "rebase_complete") {
      expect(complete.baseMoved).toBe(true);
    }
  });
});

describe("rebase-driver: docs/221 pending agent notice", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-notice-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const depsWithNotices = (
    git: GitManager,
    runner: SessionRunner,
    notices: string[],
    authed: boolean,
  ) => ({
    git,
    githubAuthManager: makeStubAuth(authed),
    runner,
    sessionManager: makeStubSessionManager(notices),
    chatHistoryManager: makeStubHistory([]),
    agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
    usageManager: makeStubUsageManager(),
  });

  it("clean manual sync that moved the branch records a notice for the next turn", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const notices: string[] = [];

    const result = await runFlow(
      { ...depsWithNotices(git, runner, notices, true), recordSyncCard: true },
      "main",
    );

    expect(result.status).toBe("rebased");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("[System]");
    expect(notices[0]).toContain("origin/main");
    expect(notices[0]).toContain("force-pushed");
  });

  it("does NOT record a notice on the auto-resolve path (recordSyncCard unset)", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const notices: string[] = [];

    const result = await runFlow(depsWithNotices(git, runner, notices, true), "main");

    expect(result.status).toBe("rebased");
    expect(notices).toEqual([]);
  });

  it("records no notice when the branch did not move (nothing the agent's context can be stale about)", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const notices: string[] = [];

    const result = await runFlow(
      { ...depsWithNotices(git, runner, notices, false), recordSyncCard: true },
      "main",
    );

    expect(result.status).toBe("up_to_date");
    expect(notices).toEqual([]);
  });

  it("buildBranchSyncAgentNotice reports the SHA move and omits force-push when it did not happen", () => {
    const notice = buildBranchSyncAgentNotice({
      baseBranch: "master",
      headFrom: "a1f3c9d1111",
      headTo: "7e02b482222",
      forcePushed: false,
      resolvedConflicts: true,
    });
    expect(notice).toContain("origin/master");
    expect(notice).toContain("a1f3c9d");
    expect(notice).toContain("7e02b48");
    expect(notice).toContain("conflicts");
    expect(notice).not.toContain("force-pushed");
  });
});

describe("rebase-driver: buildRebaseConflictPrompt", () => {
  it("says what to do with files without markers, only when there is one", () => {
    const marked = { path: "a.ts", content: "<<<<<<< HEAD\n" };
    const text = "is missing or has no markers";
    expect(buildRebaseConflictPrompt("main", [marked])).not.toContain(text);
    expect(buildRebaseConflictPrompt("main", [marked, { path: "old.ts", content: "" }])).toContain(text);
  });

  it("includes base branch and file list", () => {
    const prompt = buildRebaseConflictPrompt("main", [
      { path: "src/foo.ts", content: "" },
      { path: "src/bar.ts", content: "" },
    ]);
    expect(prompt).toContain("`main`");
    expect(prompt).toContain("2 conflicts");
    expect(prompt).toContain("src/foo.ts");
    expect(prompt).toContain("src/bar.ts");
    expect(prompt).toContain("conflict markers");
  });

  it("uses singular for one conflict", () => {
    const prompt = buildRebaseConflictPrompt("develop", [
      { path: "single.ts", content: "" },
    ]);
    expect(prompt).toContain("1 conflict to resolve");
  });

  it("discloses continue-after-rebase — an armable command the agent never hears about is never used", () => {
    const prompt = buildRebaseConflictPrompt("main", [{ path: "single.ts", content: "" }]);
    expect(prompt).toContain("shipit session continue-after-rebase --note");
    expect(prompt).toContain("This turn ends BEFORE the rebase does");
  });
});

describe("rebase-driver: constants", () => {
  it("MAX_REBASE_ITERATIONS is exported and > 0", () => {
    expect(MAX_REBASE_ITERATIONS).toBeGreaterThan(0);
  });
});

describe("rebase-driver: planning#338 displacement + queue hold", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-displace-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  class FakeSupersededAgent extends EventEmitter {
    readonly agentId = "claude" as const;
    run(): void {
      setImmediate(() => this.emit("superseded"));
    }
    writeStdin(): void { /* no-op */ }
    interrupt(): void { /* no-op */ }
    kill(): void { setImmediate(() => this.emit("done", 143)); }
  }

  it("displacement mid-resolution — aborts the rebase, persists a notice, and never strands the workspace", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const captured: { role: string; text: string }[] = [];

    await expect(
      runFlow({
        git,
        githubAuthManager: makeStubAuth(true),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory(captured),
        agentFactory: () => new FakeSupersededAgent() as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      }, "main"),
    ).rejects.toThrow(/interrupted/);

    expect(await git.isRebaseInProgress()).toBe(false);
    const notice = captured.find((m) => m.text.includes("aborted"));
    expect(notice).toBeDefined();
    expect(notice?.text).toContain("interrupted");
    expect(runner.sessionHold).toBeNull();
  });

  it("agent error mid-resolution — aborts the rebase instead of leaving it in progress", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const captured: { role: string; text: string }[] = [];

    await expect(
      runFlow({
        git,
        githubAuthManager: makeStubAuth(true),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory(captured),
        agentFactory: () => new FakeRebaseAgent(() => {
          throw new Error("resolution agent crashed");
        }) as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      }, "main"),
    ).rejects.toThrow(/Agent error during rebase conflict resolution/);

    expect(await git.isRebaseInProgress()).toBe(false);
    expect(runner.sessionHold).toBeNull();
    expect(captured.some((m) => m.text.includes("aborted"))).toBe(true);
  });

  it("a user message dispatched during the flow is queued, and drains only after the flow settles", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    let agentInvocations = 0;
    let queuedHandle: { settled: Promise<{ status: string }> } | null = null;
    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        agentInvocations++;
        if (agentInvocations === 1) {
          queuedHandle = runner.dispatch(testDispatch({ text: "Build it from the reverse-engineered API" }));
          fs.writeFileSync(path.join(cwd, "shared.txt"), "merged result\n");
          return "Resolved.";
        }
        return "Ran the queued user turn.";
      }) as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(await git.isRebaseInProgress()).toBe(false);
    expect(messages.some((m) => m.type === "message_queued")).toBe(true);

    expect(queuedHandle).not.toBeNull();
    const outcome = await queuedHandle!.settled;
    expect(outcome.status).toBe("completed");
    expect(agentInvocations).toBe(2);
    expect(runner.queueLength).toBe(0);
    expect(runner.sessionHold).toBeNull();
  });

  it("the hold is exclusive — a second flow entering while one holds the session is refused with 409", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const other = takeSessionHold(runner);

    await expect(
      runFlow({
        git,
        githubAuthManager: makeStubAuth(true),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory([]),
        agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      }, "main"),
    ).rejects.toThrow(/ShipIt is working on this session's branch/);
    expect(runner.sessionHold).toBe(other);
  });

  it("a failed rebase abort is reported as a failure, not narrated as a clean abort", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const captured: { role: string; text: string }[] = [];

    const abortSpy = vi.spyOn(git, "rebaseAbort").mockRejectedValue(new Error("cannot lock ref"));

    await expect(
      runFlow({
        git,
        githubAuthManager: makeStubAuth(true),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory(captured),
        agentFactory: () => new FakeSupersededAgent() as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      }, "main"),
    ).rejects.toThrow(/interrupted/);
    abortSpy.mockRestore();

    expect(await git.isRebaseInProgress()).toBe(true);
    const notice = captured.find((m) => m.text.includes("FAILED"));
    expect(notice).toBeDefined();
    expect(notice?.text).toContain("still mid-rebase");

    await git.rebaseAbort().catch(() => {});
  });

  it("dispatchOnRunner enqueues every dispatch but the flow's own step while the flow holds the session", async () => {
    const { workDir } = setupRepoWithRemote(tmpDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    runner.setSystemTurnDeps({
      agentFactory: () => new FakeRebaseAgent(() => "ok") as unknown as AgentProcess,
      autoCommit: async () => ({ commitHash: null, parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [], unreadable: null, hookFailure: null }),
      scheduleAutoPush: () => {},
      listenerDeps: {
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory([]),
        usageManager: makeStubUsageManager(),
        sseBroadcast: () => {},
        broadcastLog: () => {},
        getSelectedModel: () => undefined,
      },
      buildRunParams: async (sessionId, _agentId, prompt) =>
        ({ prompt, sessionId, cwd: workDir }) as AgentRunParams,
    });

    const hold = takeSessionHold(runner);

    const handle = runner.dispatch(testDispatch({ text: "user msg mid-flow" }));
    expect(runner.running).toBe(false);
    expect(runner.queueLength).toBe(1);

    const ciHandle = runner.dispatch(testDispatch({ text: "fix CI", automatic: true }));
    expect(runner.running).toBe(false);
    expect(runner.queueLength).toBe(2);

    // `postTurn: "none"` alone is no proof of the holder.
    const impostor = runner.dispatch(testDispatch({ text: "resolve conflicts", postTurn: "none" }), { whenBusy: "refuse" });
    expect(impostor.admitted).toBe("refused");

    const step = runner.dispatch(
      testDispatch({ text: "resolve conflicts", postTurn: "none" }),
      { whenBusy: "refuse", underHold: hold },
    );
    expect(runner.running).toBe(true);
    await step.settled;
    expect(runner.sessionHold).toBe(hold);

    hold.release();
    expect(releaseQueuedTurn(runner)).toBe(true);
    await handle.settled;
    await ciHandle.settled;
    expect(runner.queueLength).toBe(0);
  });

  // The flow holds the session for the whole flow, so a queued step of its own could only
  // drain after the hold it is itself waiting to release.
  // Every gate in dispatchOnRunner that does not start a turn NOW must therefore
  // refuse it rather than enqueue it (planning#297).
  describe("a resolution turn that cannot start now fails fast instead of stranding the driver", () => {
    // Must hold on any gate, including ones added after this test was written.
    async function expectStrandFreeFailure(
      run: () => Promise<unknown>,
      opts: { runner: SessionRunner; git: GitManager; captured: { role: string; text: string }[] },
    ): Promise<void> {
      await expect(run()).rejects.toMatchObject({ statusCode: 409 });
      expect(opts.runner.sessionHold).toBeNull();
      // A stranded prompt would drain later and ask the agent to resolve conflicts that are gone.
      expect(opts.runner.queueLength).toBe(0);
      expect(await opts.git.isRebaseInProgress()).toBe(false);
      const notice = opts.captured.find((m) => m.text.includes("was interrupted before the conflicts"));
      expect(notice?.text).toContain("the branch is unchanged");
    }

    it("refuses when the runner has no system-turn dependencies wired", async () => {
      const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
      createConflictingDivergence(bareDir, workDir);
      const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
      const captured: { role: string; text: string }[] = [];
      const headBefore = execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim();

      // runRebaseFlow directly: runFlow() would wire the deps this case is about.
      await expectStrandFreeFailure(() => runRebaseFlow({
        git,
        githubAuthManager: makeStubAuth(false),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory(captured),
        recordSyncCard: true,
      }, "main"), { runner, git, captured });

      expect(execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim()).toBe(headBefore);
    });

    it("refuses while a merge is held for the session", async () => {
      const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
      createConflictingDivergence(bareDir, workDir);
      const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
      const captured: { role: string; text: string }[] = [];
      runner.mergeHold = true;

      await expectStrandFreeFailure(() => runFlow({
        git,
        githubAuthManager: makeStubAuth(false),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory(captured),
        agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
        recordSyncCard: true,
      }, "main"), { runner, git, captured });

      expect(runner.mergeHold).toBe(true);
    });

    it("refuses while the resident agent has background work that replacing it would end", async () => {
      const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
      createConflictingDivergence(bareDir, workDir);
      const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
      const captured: { role: string; text: string }[] = [];

      // The observed trigger: the session opened its PR "while the suite and review finish".
      const resident = new FakeRebaseAgent(() => "resident") as unknown as AgentProcess;
      runner.setAgent(resident);
      runner.isStreamingActive = true;
      runner.setBackgroundTasks([{ id: "bg-1", description: "npm test" }]);
      expect(runner.backgroundWorkDescriptions).toEqual(["npm test"]);

      await expectStrandFreeFailure(() => runFlow({
        git,
        githubAuthManager: makeStubAuth(false),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory(captured),
        agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
        recordSyncCard: true,
      }, "main"), { runner, git, captured });

      // Refusing is the point: the work the gate protects must still be there.
      expect(runner.getAgent()).toBe(resident);
      expect(runner.backgroundWorkDescriptions).toEqual(["npm test"]);
    });

    it("is never steered into another turn, and never enters the queue", async () => {
      const { workDir } = setupRepoWithRemote(tmpDir);
      const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
      runner.setSystemTurnDeps({
        agentFactory: () => new FakeRebaseAgent(() => "ok") as unknown as AgentProcess,
        autoCommit: async () => ({ commitHash: null, parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [], unreadable: null, hookFailure: null }),
        scheduleAutoPush: () => {},
        listenerDeps: {
          sessionManager: makeStubSessionManager(),
          chatHistoryManager: makeStubHistory([]),
          usageManager: makeStubUsageManager(),
          sseBroadcast: () => {},
          broadcastLog: () => {},
          getSelectedModel: () => undefined,
        },
        buildRunParams: async (sessionId, _agentId, prompt) =>
          ({ prompt, sessionId, cwd: workDir }) as AgentRunParams,
        steerInputs: () => ({ liveSteering: true, steeringCapable: true }),
      });

      runner.running = true;
      runner.setAgent(new FakeRebaseAgent(() => "resident") as unknown as AgentProcess);
      runner.isStreamingActive = true;

      const handle = runner.dispatch(testDispatch({ text: "resolve conflicts" }), { whenBusy: "refuse" });

      expect(runner.queueLength).toBe(0);
      expect(runner.steeredMessages).toHaveLength(0);
      await expect(handle.settled).resolves.toMatchObject({ status: "refused", errored: true });
    });
  });
});

// The auto-resolve loop ran 55 times in 68 minutes against a session whose resident agent
// held an open background poll. Every cycle fetched, rebased and aborted under that agent,
// and wrote the same warning into the chat.
describe("rebase-driver: nikzlabs/shipit#2751 auto-resolve against a busy resident agent", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    vi.mocked(restoreLfsAfterTreeRewrite).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-busy-agent-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function conflictedSession(): {
    git: GitManager;
    workDir: string;
    runner: SessionRunner;
    captured: { role: string; text: string }[];
  } {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    return { git, workDir, runner, captured: [] };
  }

  function attemptDeps(
    git: GitManager,
    runner: SessionRunner,
    captured: { role: string; text: string }[],
  ) {
    return {
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    };
  }

  it("defers on the pre-flight without fetching, rebasing or warning", async () => {
    const { git, workDir, runner, captured } = conflictedSession();
    runner.setAgent(new FakeRebaseAgent(() => "resident") as unknown as AgentProcess);
    runner.isStreamingActive = true;
    runner.setBackgroundTasks([{ id: "bg-1", description: "npm test" }]);

    const headBefore = execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim();
    // Un-fetched: the upstream commit is in the bare repo but not in this remote-tracking ref.
    const originMainBefore = await git.getRefHash("origin/main");

    const deps = attemptDeps(git, runner, captured);
    wireSystemTurnDeps(deps);
    const result = await runAutoResolveAttempt(deps, "main");

    expect(result).toEqual({
      outcome: "deferred",
      lastError: "agent_background_work",
      didWork: false,
    });
    expect(await git.getRefHash("origin/main")).toBe(originMainBefore);
    expect(execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim()).toBe(headBefore);
    expect(await git.isRebaseInProgress()).toBe(false);
    expect(captured).toEqual([]);
    expect(runner.backgroundWorkDescriptions).toEqual(["npm test"]);
  });

  function pushFromElsewhere(bareDir: string, name: string, branch: string, file: string): string {
    const clone = path.join(tmpDir, name);
    execSync(`git clone --branch ${branch} ${bareDir} ${clone}`, { stdio: "pipe" });
    fs.writeFileSync(path.join(clone, file), "theirs\n");
    execSync("git add -A && git commit -m theirs && git push", { cwd: clone, stdio: "pipe" });
    return execSync("git rev-parse HEAD", { cwd: clone }).toString().trim();
  }

  const remoteHead = (workDir: string, branch: string) =>
    execSync(`git ls-remote origin refs/heads/${branch}`, { cwd: workDir }).toString().split("\t")[0];

  it("does not overwrite commits that somebody else pushed to the branch", async () => {
    const { git, workDir, runner, captured } = conflictedSession();
    const bareDir = execSync("git remote get-url origin", { cwd: workDir }).toString().trim();
    const theirs = pushFromElsewhere(bareDir, "other", "feature", "theirs.txt");
    const headBefore = await git.getHeadHash();
    const deps = attemptDeps(git, runner, captured);
    wireSystemTurnDeps(deps);

    const result = await runAutoResolveAttempt(deps, "main");

    expect(remoteHead(workDir, "feature")).toBe(theirs);
    expect(result).toMatchObject({ outcome: "error", lastError: expect.stringContaining("does not have") });
    expect(await git.getHeadHash()).toBe(headBefore);
    expect(captured).toEqual([]);
  });

  it("does not overwrite them when the clone does not track the branch either", async () => {
    const { git, workDir, runner, captured } = conflictedSession();
    const bareDir = execSync("git remote get-url origin", { cwd: workDir }).toString().trim();
    const theirs = pushFromElsewhere(bareDir, "other", "feature", "theirs.txt");
    execSync(
      "git config remote.origin.fetch +refs/heads/main:refs/remotes/origin/main && git update-ref -d refs/remotes/origin/feature",
      { cwd: workDir, stdio: "pipe" },
    );
    const deps = attemptDeps(git, runner, captured);
    wireSystemTurnDeps(deps);

    const result = await runAutoResolveAttempt(deps, "main");

    expect(remoteHead(workDir, "feature")).toBe(theirs);
    expect(result).toMatchObject({ outcome: "error", lastError: expect.stringContaining("does not have") });
  });

  it("does not overwrite them when the remote head cannot be read before the rebase", async () => {
    const { git, workDir, runner, captured } = conflictedSession();
    execSync(
      "git config remote.origin.fetch +refs/heads/main:refs/remotes/origin/main && git update-ref -d refs/remotes/origin/feature",
      { cwd: workDir, stdio: "pipe" },
    );
    const bareDir = execSync("git remote get-url origin", { cwd: workDir }).toString().trim();
    const theirs = pushFromElsewhere(bareDir, "other", "feature", "theirs.txt");
    vi.spyOn(git, "remoteBranchSha").mockResolvedValueOnce(null);
    const deps = {
      ...attemptDeps(git, runner, captured),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged\n");
        return "resolved";
      }) as unknown as AgentProcess,
    };
    wireSystemTurnDeps(deps);

    const result = await runAutoResolveAttempt(deps, "main");

    expect(result).toEqual({ outcome: "success", forcePushed: false, didWork: true });
    expect(remoteHead(workDir, "feature")).toBe(theirs);
  });

  it("reports a remote branch that was moved back, instead of deferring without an end", async () => {
    const { git, workDir, runner, captured } = conflictedSession();
    const original = await git.getHeadHash();
    const deps = {
      ...attemptDeps(git, runner, captured),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged\n");
        return "resolved";
      }) as unknown as AgentProcess,
    };
    wireSystemTurnDeps(deps);
    expect(await runAutoResolveAttempt(deps, "main")).toMatchObject({ outcome: "success", forcePushed: true });
    execSync(`git push --force origin ${original}:refs/heads/feature`, { cwd: workDir, stdio: "pipe" });

    const result = await runAutoResolveAttempt(deps, "main");

    expect(result).toMatchObject({ outcome: "error", lastError: expect.stringContaining("moved back") });
    expect(remoteHead(workDir, "feature")).toBe(original);
  });

  it("reports a detached checkout, instead of deferring without an end", async () => {
    const { git, workDir, runner, captured } = conflictedSession();
    execSync("git checkout --detach", { cwd: workDir, stdio: "pipe" });
    const deps = attemptDeps(git, runner, captured);
    wireSystemTurnDeps(deps);

    const result = await runAutoResolveAttempt(deps, "main");

    expect(result).toMatchObject({ outcome: "error", lastError: expect.stringContaining("not on a branch") });
  });

  it("does not overwrite commits that arrive while the agent resolves", async () => {
    const { git, workDir, runner, captured } = conflictedSession();
    const bareDir = execSync("git remote get-url origin", { cwd: workDir }).toString().trim();
    let theirs = "";
    const deps = {
      ...attemptDeps(git, runner, captured),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        theirs = pushFromElsewhere(bareDir, "other", "feature", "theirs.txt");
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged\n");
        return "resolved";
      }) as unknown as AgentProcess,
    };
    wireSystemTurnDeps(deps);

    const result = await runAutoResolveAttempt(deps, "main");

    expect(theirs).not.toBe("");
    expect(remoteHead(workDir, "feature")).toBe(theirs);
    expect(result).toEqual({ outcome: "success", forcePushed: false, didWork: true });
  });

  it("still replaces its own earlier commits after the session rewrote them", async () => {
    const { git, workDir, runner, captured } = conflictedSession();
    execSync("git commit --amend -m 'Feature change, reworded'", { cwd: workDir, stdio: "pipe" });
    const deps = {
      ...attemptDeps(git, runner, captured),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged\n");
        return "resolved";
      }) as unknown as AgentProcess,
    };
    wireSystemTurnDeps(deps);

    const result = await runAutoResolveAttempt(deps, "main");

    expect(result).toMatchObject({ outcome: "success", forcePushed: true });
    expect(remoteHead(workDir, "feature")).toBe(await git.getHeadHash());
  });

  describe("a manual sync", () => {
    const resolves = (during?: () => void) => () => new FakeRebaseAgent((cwd) => {
      during?.();
      fs.writeFileSync(path.join(cwd, "shared.txt"), "merged\n");
      return "resolved";
    }) as unknown as AgentProcess;

    function manualSync() {
      const session = conflictedSession();
      const { git, workDir, runner, captured } = session;
      const bareDir = execSync("git remote get-url origin", { cwd: workDir }).toString().trim();
      const deps = { ...attemptDeps(git, runner, captured), recordSyncCard: true, userStarted: true };
      return { ...session, bareDir, deps };
    }

    it("does not overwrite commits that somebody else pushed to the branch, and says so", async () => {
      const { git, workDir, bareDir, captured, deps } = manualSync();
      const theirs = pushFromElsewhere(bareDir, "other", "feature", "theirs.txt");
      const headBefore = await git.getHeadHash();

      await expect(runFlow({ ...deps, agentFactory: resolves() }, "main")).rejects.toThrow("does not have");

      expect(remoteHead(workDir, "feature")).toBe(theirs);
      expect(await git.getHeadHash()).toBe(headBefore);
      expect(captured.map((m) => m.text)).toEqual([expect.stringContaining("Sync with `main` did not start")]);
    });

    it("syncs once those commits are pulled in", async () => {
      const { git, workDir, bareDir, deps } = manualSync();
      const theirs = pushFromElsewhere(bareDir, "other", "feature", "theirs.txt");
      execSync("git pull --rebase origin feature", { cwd: workDir, stdio: "pipe" });

      const result = await runFlow({ ...deps, agentFactory: resolves() }, "main");

      expect(result).toMatchObject({ status: "conflicts_resolved", forcePushed: true });
      expect(remoteHead(workDir, "feature")).toBe(await git.getHeadHash());
      expect(remoteHead(workDir, "feature")).not.toBe(theirs);
      expect(fs.existsSync(path.join(workDir, "theirs.txt"))).toBe(true);
    });

    it("does not overwrite commits that arrive while the agent resolves", async () => {
      const { workDir, bareDir, captured, deps } = manualSync();
      let theirs = "";
      const agentFactory = resolves(() => { theirs = pushFromElsewhere(bareDir, "other", "feature", "theirs.txt"); });

      const result = await runFlow({ ...deps, agentFactory }, "main");

      expect(theirs).not.toBe("");
      expect(remoteHead(workDir, "feature")).toBe(theirs);
      expect(result).toMatchObject({ forcePushed: false });
      expect(captured.map((m) => m.text)).toContainEqual(expect.stringContaining("was not pushed"));
    });

    it("still replaces commits that the session itself rewrote", async () => {
      const { git, workDir, deps } = manualSync();
      execSync("git commit --amend -m 'Feature change, reworded'", { cwd: workDir, stdio: "pipe" });

      const result = await runFlow({ ...deps, agentFactory: resolves() }, "main");

      expect(result).toMatchObject({ forcePushed: true });
      expect(remoteHead(workDir, "feature")).toBe(await git.getHeadHash());
    });

    it("still publishes a branch that was deleted on the remote", async () => {
      const { git, workDir, bareDir, deps } = manualSync();
      execSync("git update-ref -d refs/heads/feature", { cwd: bareDir, stdio: "pipe" });

      const result = await runFlow({ ...deps, agentFactory: resolves() }, "main");

      expect(result).toMatchObject({ forcePushed: true });
      expect(remoteHead(workDir, "feature")).toBe(await git.getHeadHash());
    });

    it("still brings in new base commits when the session is on the base branch itself", async () => {
      const { git, workDir, deps } = manualSync();
      execSync("git checkout main", { cwd: workDir, stdio: "pipe" });

      const result = await runFlow(deps, "main");

      expect(result).toMatchObject({ status: "rebased", forcePushed: false });
      expect(await git.getHeadHash()).toBe(remoteHead(workDir, "main"));
    });
  });

  it("an idle agent with no background work still resolves the conflict", async () => {
    const { git, workDir, runner, captured } = conflictedSession();
    const deps = {
      ...attemptDeps(git, runner, captured),
      // The gate's absence has to be observable as work, not as the absence of a reason.
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged\n");
        return "resolved";
      }) as unknown as AgentProcess,
    };
    wireSystemTurnDeps(deps);
    const headBefore = execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim();
    const originMainBefore = await git.getRefHash("origin/main");

    const result = await runAutoResolveAttempt(deps, "main");

    expect(result).toEqual({
      outcome: "success",
      forcePushed: true,
      pushedHeadSha: remoteHead(workDir, "feature"),
      pushedBaseSha: remoteHead(workDir, "main"),
      didWork: true,
    });
    expect(await git.getRefHash("origin/main")).not.toBe(originMainBefore);
    expect(execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim()).not.toBe(headBefore);
    expect(fs.readFileSync(path.join(workDir, "shared.txt"), "utf8")).toBe("merged\n");
  });

  it("work that starts inside the pre-flight window is classified the same way", async () => {
    const { git, runner, captured } = conflictedSession();
    const deps = attemptDeps(git, runner, captured);
    wireSystemTurnDeps(deps);
    // The gate is clear at pre-flight and closed by the time the resolution turn dispatches.
    const realFetch = git.fetch.bind(git);
    git.fetch = async (remote: string) => {
      runner.setAgent(new FakeRebaseAgent(() => "resident") as unknown as AgentProcess);
      runner.isStreamingActive = true;
      runner.setBackgroundTasks([{ id: "bg-1", description: "npm test" }]);
      return realFetch(remote);
    };

    const result = await runAutoResolveAttempt(deps, "main");

    expect(result).toEqual({
      outcome: "deferred",
      lastError: "agent_background_work",
      didWork: false,
    });
  });

  describe("the interruption notice", () => {
    // No system-turn deps: the resolution turn is refused, which is the abort-notice path.
    const failingDeps = (
      git: GitManager,
      runner: SessionRunner,
      captured: { role: string; text: string }[],
      recordSyncCard?: boolean,
    ) => ({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      usageManager: makeStubUsageManager(),
      ...(recordSyncCard ? { recordSyncCard } : {}),
    });

    const interruptions = (captured: { text: string }[]) =>
      captured.filter((m) => m.text.includes("was interrupted before the conflicts"));

    it("is written once when the automatic path retries the same refusal", async () => {
      const { git, runner, captured } = conflictedSession();

      for (let i = 0; i < 5; i++) {
        await expect(runRebaseFlow(failingDeps(git, runner, captured), "main"))
          .rejects.toMatchObject({ statusCode: 409 });
      }

      expect(interruptions(captured)).toHaveLength(1);
    });

    it("is re-armed by any other ending, so a later recurrence is still reported", async () => {
      const { git, runner, captured } = conflictedSession();

      await expect(runRebaseFlow(failingDeps(git, runner, captured), "main"))
        .rejects.toMatchObject({ statusCode: 409 });
      // Fails before the conflict loop, so it says nothing about the interruption.
      await expect(runRebaseFlow(failingDeps(git, runner, captured), "no-such-base"))
        .rejects.toMatchObject({ statusCode: 400 });
      await expect(runRebaseFlow(failingDeps(git, runner, captured), "main"))
        .rejects.toMatchObject({ statusCode: 409 });

      expect(interruptions(captured)).toHaveLength(2);
    });

    it("answers every manual sync, which is one deliberate click each time", async () => {
      const { git, runner, captured } = conflictedSession();

      for (let i = 0; i < 3; i++) {
        await expect(runRebaseFlow(failingDeps(git, runner, captured, true), "main"))
          .rejects.toMatchObject({ statusCode: 409 });
      }

      expect(interruptions(captured)).toHaveLength(3);
    });
  });
});

describe("rebase-driver: pre-rebase workspace preparation", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    vi.mocked(restoreLfsAfterTreeRewrite).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-prepare-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeRunner = (workDir: string): SessionRunner =>
    new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

  it("waits out an in-flight post-turn commit instead of rebasing into its index", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const runner = makeRunner(workDir);

    fs.writeFileSync(path.join(workDir, "from-last-turn.txt"), "work\n");

    const order: string[] = [];
    const realRebase = git.rebase.bind(git);
    vi.spyOn(git, "rebase").mockImplementation(async (ref: string) => {
      order.push("rebase");
      return realRebase(ref);
    });

    const commitInFlight = withWorkspaceLock(workDir, async () => {
      execSync("git add -A", { cwd: workDir, stdio: "pipe" });
      await new Promise((resolve) => setTimeout(resolve, 250));
      execSync("git commit -m 'Previous turn'", { cwd: workDir, stdio: "pipe" });
      order.push("commit");
    });

    const flow = runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      recordSyncCard: true,
    }, "main");

    const [result] = await Promise.all([flow, commitInFlight]);

    expect(order).toEqual(["commit", "rebase"]);
    expect(result.status).toBe("rebased");
    expect(fs.readFileSync(path.join(workDir, "from-last-turn.txt"), "utf8")).toBe("work\n");
    expect(execSync("git log --oneline -3", { cwd: workDir }).toString()).toContain("Previous turn");
  });

  it("saves an otherwise-orphaned dirty tree through the commit pipeline, then rebases", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = makeRunner(workDir);

    fs.writeFileSync(path.join(workDir, "unsaved.txt"), "precious\n");
    const armPush = vi.fn();
    const commitPendingWork = vi.fn(async (deferPushArm: (arm: () => void) => void) => {
      execSync("git add -A && git commit -m 'Save work before syncing with main'", {
        cwd: workDir,
        stdio: "pipe",
      });
      deferPushArm(armPush);
      return { commitHash: execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim() };
    });

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      recordSyncCard: true,
      commitPendingWork,
    }, "main");

    expect(commitPendingWork).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("rebased");
    expect(result).toHaveProperty("forcePushed", true);
    expect(fs.readFileSync(path.join(workDir, "unsaved.txt"), "utf8")).toBe("precious\n");
    expect(armPush).not.toHaveBeenCalled();
  });

  it("refuses the sync when the pipeline cannot clean the tree, and says so durably", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const runner = makeRunner(workDir);
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));

    fs.writeFileSync(path.join(workDir, "has-a-secret.txt"), "sk-live-xxx\n");
    const headBefore = execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim();

    const armPush = vi.fn();
    const captured: { role: string; text: string }[] = [];
    await expect(runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      recordSyncCard: true,
      commitPendingWork: async (deferPushArm: (arm: () => void) => void) => {
        deferPushArm(armPush);
        return { commitHash: null };
      },
    }, "main")).rejects.toMatchObject({ statusCode: 409 });

    expect(execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim()).toBe(headBefore);
    expect(fs.readFileSync(path.join(workDir, "has-a-secret.txt"), "utf8")).toBe("sk-live-xxx\n");
    expect(messages.find((m) => m.type === "rebase_started")).toBeUndefined();

    const notice = captured.find((m) => m.text.includes("did not start"));
    expect(notice).toBeDefined();
    expect(notice?.text).toContain("could not save this session's uncommitted changes");
    expect(notice?.text).toContain("your work is untouched");
    expect(armPush).toHaveBeenCalledTimes(1);
  });

  it("refuses a dirty tree with no save pipeline, and leaves no notice on the automatic path", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const runner = makeRunner(workDir);

    fs.writeFileSync(path.join(workDir, "dirty.txt"), "mine\n");
    const headBefore = execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim();

    const captured: { role: string; text: string }[] = [];
    await expect(runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main")).rejects.toMatchObject({ statusCode: 409 });

    expect(execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim()).toBe(headBefore);
    expect(fs.existsSync(path.join(workDir, "dirty.txt"))).toBe(true);
    expect(captured).toHaveLength(0);
  });

  it("names an already-in-progress rebase instead of blaming the working tree", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    const runner = makeRunner(workDir);

    execSync("git fetch origin", { cwd: workDir, stdio: "pipe" });
    try {
      execSync("git rebase origin/main", { cwd: workDir, stdio: "pipe" });
    } catch { /* expected: conflicts */ }
    expect(await git.isRebaseInProgress()).toBe(true);

    const captured: { role: string; text: string }[] = [];
    await expect(runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      recordSyncCard: true,
    }, "main")).rejects.toMatchObject({ statusCode: 409 });

    const notice = captured.find((m) => m.text.includes("did not start"));
    expect(notice?.text).toContain("rebase is already in progress");
    expect(notice?.text).toContain("git rebase --abort");
  });

  it("releases the session hold when preparation refuses", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const runner = makeRunner(workDir);
    fs.writeFileSync(path.join(workDir, "dirty.txt"), "mine\n");

    await expect(runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main")).rejects.toBeDefined();

    expect(runner.sessionHold).toBeNull();
    expect(runner.running).toBe(false);
  });
});

describe("rebase-driver: pre-sync save — publication and handoff", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    vi.mocked(restoreLfsAfterTreeRewrite).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-save-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeRunner = (workDir: string): SessionRunner =>
    new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

  it("never publishes the pre-sync commit when the session is on the base branch", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = makeRunner(workDir);
    const captured: { role: string; text: string }[] = [];
    fs.writeFileSync(path.join(workDir, "dirty-on-main.txt"), "local\n");

    const armPush = vi.fn();
    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      recordSyncCard: true,
      commitPendingWork: async (deferPushArm: (arm: () => void) => void) => {
        execSync("git add -A && git commit -m 'Save work before syncing with main'", {
          cwd: workDir,
          stdio: "pipe",
        });
        deferPushArm(armPush);
        return { commitHash: execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim() };
      },
    }, "main");

    expect(result.status).toBe("up_to_date");
    expect(result).toHaveProperty("forcePushed", false);
    expect(execSync("git log --oneline -1", { cwd: workDir }).toString()).toContain("Save work");
    expect(armPush).not.toHaveBeenCalled();
    const notice = captured.find((m) => m.text.includes("NOT pushed"));
    expect(notice?.text).toContain("checked out on `main`");
  });

  // The up-to-date path refuses via `pushIfAheadOfRemote`; this is the REBASED
  // path beside it, which refuses inside `tryForcePush`. Both must consume the
  // pending push: falling through to the ordinary auto-push would fast-forward
  // the base branch with the saved commit, under no pull request at all.
  it("never publishes the pre-sync commit when a rebase ON the base branch succeeds", async () => {
    const { bareDir, workDir, git } = setupRepoWithRemote(tmpDir);
    const runner = makeRunner(workDir);
    const captured: { role: string; text: string }[] = [];

    // Advance remote `main` so the local `main` is genuinely behind and the
    // flow rebases rather than reporting up-to-date.
    const tempClone = path.join(path.dirname(workDir), "temp-clone-base");
    fs.mkdirSync(tempClone, { recursive: true });
    execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
    fs.writeFileSync(path.join(tempClone, "upstream.txt"), "upstream\n");
    execSync("git add -A && git commit -m 'Upstream change'", { cwd: tempClone, stdio: "pipe" });
    execSync("git push", { cwd: tempClone, stdio: "pipe" });
    fs.rmSync(tempClone, { recursive: true, force: true });

    const remoteTipBefore = execSync("git rev-parse refs/heads/main", { cwd: bareDir })
      .toString().trim();

    fs.writeFileSync(path.join(workDir, "dirty-on-main.txt"), "local\n");
    const armPush = vi.fn();

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      recordSyncCard: true,
      commitPendingWork: async (deferPushArm: (arm: () => void) => void) => {
        execSync("git add -A && git commit -m 'Save work before syncing with main'", {
          cwd: workDir,
          stdio: "pipe",
        });
        deferPushArm(armPush);
        return { commitHash: execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim() };
      },
    }, "main");

    expect(result.status).toBe("rebased");
    expect(result).toHaveProperty("forcePushed", false);
    expect(armPush).not.toHaveBeenCalled();
    expect(execSync("git rev-parse refs/heads/main", { cwd: bareDir }).toString().trim())
      .toBe(remoteTipBefore);
    expect(captured.find((m) => m.text.includes("NOT pushed"))?.text).toContain("`main`");
  });

  it("still arms the pre-sync commit's push when preparation throws after the save", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const runner = makeRunner(workDir);

    fs.writeFileSync(path.join(workDir, "unsaved.txt"), "precious\n");
    const armPush = vi.fn();

    const realInspect = git.inspectWorkingTree.bind(git);
    let inspections = 0;
    vi.spyOn(git, "inspectWorkingTree").mockImplementation(async () => {
      inspections++;
      if (inspections >= 2) throw new Error("status failed");
      return realInspect();
    });

    await expect(runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      recordSyncCard: true,
      commitPendingWork: async (deferPushArm: (arm: () => void) => void) => {
        execSync("git add -A && git commit -m 'Save work before syncing with main'", {
          cwd: workDir,
          stdio: "pipe",
        });
        deferPushArm(armPush);
        return { commitHash: execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim() };
      },
    }, "main")).rejects.toBeDefined();

    expect(armPush).toHaveBeenCalledTimes(1);
  });

  it("refuses a tree dirtied after preparation, rather than letting git report it", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const runner = makeRunner(workDir);
    const captured: { role: string; text: string }[] = [];

    const realFetch = git.fetch.bind(git);
    vi.spyOn(git, "fetch").mockImplementation(async (remote?: string) => {
      await realFetch(remote);
      fs.writeFileSync(path.join(workDir, "late-edit.txt"), "typed while syncing\n");
      execSync("git add -A", { cwd: workDir, stdio: "pipe" });
    });

    await expect(runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      recordSyncCard: true,
    }, "main")).rejects.toMatchObject({ statusCode: 409 });

    const notice = captured.find((m) => m.text.includes("did not start"));
    expect(notice?.text).toContain("changed while the sync was preparing");
    expect(fs.readFileSync(path.join(workDir, "late-edit.txt"), "utf8")).toBe("typed while syncing\n");
    expect(vi.mocked(restoreLfsAfterTreeRewrite)).not.toHaveBeenCalled();
  });

  it("tags the failures it already explained, and only those", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const runner = makeRunner(workDir);
    fs.writeFileSync(path.join(workDir, "dirty.txt"), "mine\n");

    const explained = await runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "x") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      recordSyncCard: true,
    }, "main").catch((err: unknown) => err);
    expect(syncFailureAlreadyExplained(explained)).toBe(true);

    expect(syncFailureAlreadyExplained(new Error("fetch died"))).toBe(false);
    expect(syncFailureAlreadyExplained(null)).toBe(false);
  });
});

describe("rebase-driver: docs/303 post-rebase follow-up", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    vi.mocked(restoreLfsAfterTreeRewrite).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-followup-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Two feature commits over one upstream commit on the same file: the rebase replays them
  // one at a time, so each conflicts in its own round.
  function createTwoRoundConflict(bareDir: string, workDir: string) {
    execSync("git checkout -b feature", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workDir, "shared.txt"), "feature edit one\n");
    execSync("git add -A && git commit -m 'Feature one'", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workDir, "shared.txt"), "feature edit two\n");
    execSync("git add -A && git commit -m 'Feature two'", { cwd: workDir, stdio: "pipe" });

    const tempClone = path.join(path.dirname(workDir), "temp-clone-2");
    fs.mkdirSync(tempClone, { recursive: true });
    execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
    execSync("git checkout main", { cwd: tempClone, stdio: "pipe" });
    fs.writeFileSync(path.join(tempClone, "shared.txt"), "upstream edit\n");
    execSync("git add -A && git commit -m 'Upstream change'", { cwd: tempClone, stdio: "pipe" });
    execSync("git push", { cwd: tempClone, stdio: "pipe" });
    fs.rmSync(tempClone, { recursive: true, force: true });
  }

  function baseDeps(git: GitManager, runner: SessionRunner, resolve: (cwd: string) => string) {
    return {
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(resolve) as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    };
  }

  it("an arm made while resolving conflicts rides the concluded rebase", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runFlow(baseDeps(git, runner, (cwd) => {
      armFollowupNote("s1", "re-run codegen over the merged result");
      fs.writeFileSync(path.join(cwd, "shared.txt"), "merged result\n");
      return "Resolved.";
    }), "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(result).toHaveProperty("followup");
    if (result.status === "conflicts_resolved") {
      expect(result.followup?.notes).toEqual(["re-run codegen over the merged result"]);
      expect(result.followup?.baseBranch).toBe("main");
      expect(result.followup?.forcePushed).toBe(true);
      expect(result.followup?.headFrom).not.toBe(result.followup?.headTo);
    }
    // Consumed at the conclusion, so a later rebase cannot inherit it.
    expect(followupWindowOpen("s1")).toBe(false);
  });

  it("notes armed in different conflict rounds all arrive", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createTwoRoundConflict(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s2", sessionDir: workDir, defaultAgentId: "claude" });

    let round = 0;
    const result = await runFlow(baseDeps(git, runner, (cwd) => {
      round++;
      armFollowupNote("s2", `note from round ${round}`);
      fs.writeFileSync(path.join(cwd, "shared.txt"), `resolved round ${round}\n`);
      return "Resolved.";
    }), "main");

    expect(round).toBeGreaterThan(1);
    expect(result.status).toBe("conflicts_resolved");
    if (result.status === "conflicts_resolved") {
      expect(result.followup?.notes).toEqual(
        Array.from({ length: round }, (_, i) => `note from round ${i + 1}`),
      );
    }
  });

  it("a clean rebase carries no notes and opens no window — its turn never runs", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s3", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runFlow(baseDeps(git, runner, () => "should not run"), "main");

    expect(result.status).toBe("rebased");
    expect(result).not.toHaveProperty("followup");
    expect(followupWindowOpen("s3")).toBe(false);
  });

  it("an up-to-date branch carries no notes", async () => {
    const { workDir, git } = setupRepoWithRemote(tmpDir);
    execSync("git checkout -b feature", { cwd: workDir, stdio: "pipe" });
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s4", sessionDir: workDir, defaultAgentId: "claude" });

    const result = await runFlow(baseDeps(git, runner, () => "should not run"), "main");

    expect(result.status).toBe("up_to_date");
    expect(result).not.toHaveProperty("followup");
    expect(followupWindowOpen("s4")).toBe(false);
  });

  it("an aborted rebase discards the arm — the branch is unchanged, so nothing follows", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s5", sessionDir: workDir, defaultAgentId: "claude" });

    await expect(runFlow(baseDeps(git, runner, () => {
      armFollowupNote("s5", "never delivered");
      throw new Error("agent blew up mid-resolution");
    }), "main")).rejects.toThrow();

    expect(followupWindowOpen("s5")).toBe(false);
  });

  it("req 3: an attempt that times out with a hanging agent leaves no window", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s6", sessionDir: workDir, defaultAgentId: "claude" });

    // Arms, then hangs: the resolution turn settles only through its completion callback, so
    // the flow's `finally` never runs and cannot be what closes the window.
    let armed = false;
    const hangingAgent = () => Object.assign(new EventEmitter(), {
      agentId: "claude" as const,
      capabilities: {
        supportsImages: false, supportedPermissionModes: [], toolNames: [],
        models: [], supportsReview: true,
      },
      run: () => {
        armFollowupNote("s6", "would wake on someone else's rebase");
        armed = true;
      },
      kill: () => {},
    }) as unknown as AgentProcess;

    const attemptDeps = {
      ...baseDeps(git, runner, () => "unused"),
      agentFactory: hangingAgent,
      // Long enough for a loaded machine to reach the dispatch.
      timeoutMs: 3_000,
    };
    wireSystemTurnDeps(attemptDeps);
    const result = await runAutoResolveAttempt(attemptDeps, "main");

    expect(result).toMatchObject({ outcome: "error", lastError: "timeout" });
    // Without this the deadline could have expired before a window ever opened, and the
    // assertion below would hold for the wrong reason.
    expect(armed).toBe(true);
    expect(followupWindowOpen("s6")).toBe(false);
  });

  it("req 3: a window the flow opens AFTER the deadline fired is closed at once", async () => {
    // The flow is raced, not cancelled, so it can reach its first conflict after the attempt
    // already returned "timeout" — with no deadline left to close what it opens.
    const workDir = fs.mkdtempSync(path.join(tmpDir, "late-window-"));
    const runner = new SessionRunner({ sessionId: "s8", sessionDir: workDir, defaultAgentId: "claude" });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    let reachedConflict = false;
    let aborts = 0;
    let stepRan = false;
    const attemptDeps = {
      ...baseDeps(new GitManager(workDir), runner, () => "unused"),
      git: {
        isClean: () => Promise.resolve(true),
        isRebaseInProgress: () => Promise.resolve(false),
        inspectWorkingTree: () => Promise.resolve({ clean: true, conflictedFiles: [], unreadable: null }),
        currentBranchOrNull: () => Promise.resolve("feature"),
        remoteBranchSha: () => Promise.resolve("head-sha"),
        branchHasContained: () => Promise.resolve(true),
        // Outlives the deadline, so everything after it runs on a timed-out attempt.
        fetch: async () => { await sleep(60); },
        resolveBaseBranchRef: () => Promise.resolve("base-sha"),
        getHeadHash: () => Promise.resolve("head-sha"),
        getRefHash: () => Promise.resolve(null),
        isAncestor: () => Promise.resolve(false),
        rebase: () => {
          reachedConflict = true;
          return Promise.resolve({ status: "conflicts", conflicts: [{ path: "shared.txt", content: "" }] });
        },
        rebaseAbort: () => { aborts += 1; return Promise.resolve(); },
      } as unknown as GitManager,
      agentFactory: () => Object.assign(new EventEmitter(), {
        agentId: "claude" as const,
        capabilities: {
          supportsImages: false, supportedPermissionModes: [], toolNames: [],
          models: [], supportsReview: true,
        },
        run: () => { stepRan = true; },
        kill: () => {},
      }) as unknown as AgentProcess,
      timeoutMs: 20,
    };
    wireSystemTurnDeps(attemptDeps);
    const result = await runAutoResolveAttempt(attemptDeps, "main");

    expect(result).toMatchObject({ outcome: "error", lastError: "timeout" });
    expect(runner.sessionHold).toBeNull();
    // The deadline's abort, then the late flow's own, once its step was refused.
    await vi.waitFor(() => expect(reachedConflict && aborts >= 2).toBe(true));
    await sleep(30);
    expect(followupWindowOpen("s8")).toBe(false);
    // docs/329-user-steers-every-turn — a flow whose hold was released starts no step.
    expect(stepRan).toBe(false);
  });

  it("the automatic path delivers only after its own LFS restore and queue drain", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s7", sessionDir: workDir, defaultAgentId: "claude" });

    const order: string[] = [];
    vi.mocked(restoreLfsAfterTreeRewrite).mockImplementation(() => {
      order.push("restore");
      return Promise.resolve({ status: "not-an-lfs-repo" as const, usesLfs: false });
    });

    // Recorded at dispatch, not when the agent process starts: turn setup is async, so an
    // agent-side marker lands after this path's cleanup however the delivery is ordered.
    const realDispatch = runner.dispatch.bind(runner);
    (runner as unknown as { dispatch: typeof runner.dispatch }).dispatch = (opts, admission) => {
      if (opts.text.includes("you resolved conflicts for")) order.push("followup");
      return realDispatch(opts, admission);
    };

    const attemptDeps = {
      ...baseDeps(git, runner, (cwd) => {
        order.push("resolve");
        armFollowupNote("s7", "re-run the tests");
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged result\n");
        return "Resolved.";
      }),
      drainQueue: () => { order.push("drain"); },
    };
    wireSystemTurnDeps(attemptDeps);
    const result = await runAutoResolveAttempt(attemptDeps, "main");

    expect(result).toMatchObject({ outcome: "success" });
    await vi.waitFor(() => expect(order).toContain("followup"));
    expect(order.lastIndexOf("restore")).toBeLessThan(order.indexOf("followup"));
    expect(order.indexOf("drain")).toBeLessThan(order.indexOf("followup"));
  });
});

describe("rebase-driver: planning#556 the runner is held across the rebase's publication segment", () => {
  const SESSION_ID = "22222222-2222-4222-8222-222222222222";

  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    vi.mocked(restoreLfsAfterTreeRewrite).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-hold-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeRunner(workDir: string): SessionRunner {
    return new SessionRunner({ sessionId: SESSION_ID, sessionDir: workDir, defaultAgentId: "claude" });
  }

  function resolvingAgentFactory(): () => AgentProcess {
    return () => new FakeRebaseAgent((cwd) => {
      fs.writeFileSync(path.join(cwd, "shared.txt"), "merged result\n");
      return "Resolved shared.txt.";
    }) as unknown as AgentProcess;
  }

  /**
   * Every step here runs with `running` already false, so the lease is the only thing
   * standing between the rebase and an idle reclaim. `at` names the step so a failure
   * says which part of the segment lost its cover.
   */
  function instrumentSegment(
    git: GitManager,
    runner: SessionRunner,
    onStep: (at: string) => void,
  ): void {
    const wrap = (name: "rebase" | "stageAll" | "rebaseContinue" | "forcePushWithLease"): void => {
      const orig = git[name].bind(git) as (...args: unknown[]) => Promise<unknown>;
      (git as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
        expect(runner.running, `runner.running at ${name}`).toBe(false);
        onStep(name);
        return orig(...args);
      };
    };
    wrap("rebase");
    wrap("stageAll");
    wrap("rebaseContinue");
    wrap("forcePushWithLease");
  }

  it("agentBusy stays true at every step of the segment, and only drops while a turn runs", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = makeRunner(workDir);
    const busyAt: Record<string, boolean> = {};
    instrumentSegment(git, runner, (at) => { busyAt[at] = runner.agentBusy; });

    // The branch-synced card is appended after the push, at the very end of the
    // segment. Match on the card itself: the resolution turn appends rows too.
    let busyAtCard: boolean | null = null;
    const history = makeStubHistory([]);
    const origAppend = history.append.bind(history);
    history.append = (sessionId, msg) => {
      if ((msg as { branchSynced?: unknown }).branchSynced) busyAtCard = runner.agentBusy;
      return origAppend(sessionId, msg);
    };

    // Only a running resolution turn may see the lease dropped; `running` covers it there.
    let busyDuringTurn: boolean | null = null;
    let runningDuringTurn: boolean | null = null;
    let leasedDuringTurn: boolean | null = null;

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: history,
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        busyDuringTurn = runner.agentBusy;
        runningDuringTurn = runner.running;
        leasedDuringTurn = runner.postTurnWorkInFlight;
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged result\n");
        return "Resolved shared.txt.";
      }) as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(Object.keys(busyAt).sort()).toEqual(["forcePushWithLease", "rebase", "rebaseContinue", "stageAll"]);
    for (const [at, busy] of Object.entries(busyAt)) {
      expect(busy, `agentBusy at ${at}`).toBe(true);
    }
    expect(busyAtCard).toBe(true);
    expect(runningDuringTurn).toBe(true);
    expect(busyDuringTurn).toBe(true);
    // Dropped, not held across the whole flow: POST_TURN_HOLD_MAX_MS is 120s and a
    // multi-round rebase outlives it, so a flow-wide lease would expire mid-flow.
    expect(leasedDuringTurn).toBe(false);
    // The flow must not leave the lease behind once it returns.
    expect(runner.agentBusy).toBe(false);
    expect(runner.postTurnWorkInFlight).toBe(false);
  });

  it("a non-forced dispose() is declined throughout the segment", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = makeRunner(workDir);
    const declinedAt: string[] = [];
    instrumentSegment(git, runner, (at) => {
      runner.dispose();
      if (!runner.disposed) declinedAt.push(at);
    });

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: resolvingAgentFactory(),
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(runner.disposed).toBe(false);
    expect(declinedAt.sort()).toEqual(["forcePushWithLease", "rebase", "rebaseContinue", "stageAll"]);
  });

  it("an over-budget idle-enforcer pass mid-publication leaves the container alone", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = makeRunner(workDir);
    const registry = new SessionRunnerRegistry({
      runnerFactory: () => runner as unknown as SessionRunnerInterface,
    });
    registry.getOrCreate(SESSION_ID, workDir, "claude");

    const destroyAgentContainer = vi.fn().mockResolvedValue(undefined);
    const containerManager = {
      getAll: () => [{ sessionId: SESSION_ID }],
      isStandby: () => false,
      destroy: vi.fn().mockResolvedValue(undefined),
      destroyAgentContainer,
    } as unknown as SessionContainerManager;

    // A fresh snapshot per pass: the enforcer refuses to act twice on the same object.
    const enforce = createIdleEnforcer({
      containerManager,
      runnerRegistry: registry,
      getMemoryStats: (): DockerMemoryStats => ({
        usedBytes: 200,
        totalBytes: 100,
        budgetBytes: 100,
        bySession: { [SESSION_ID]: { agentBytes: 100, serviceBytes: 0 } },
      }),
    });

    // No viewer is attached, which is exactly the idle auto-resolve shape (docs/146).
    expect(runner.viewerCount).toBe(0);
    const passes: string[] = [];
    instrumentSegment(git, runner, (at) => { passes.push(at); enforce(); });

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: resolvingAgentFactory(),
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(passes).toHaveLength(4);
    expect(destroyAgentContainer).not.toHaveBeenCalled();
    expect(runner.disposed).toBe(false);

    // The same pass reclaims it once the flow has released the lease — the fixture
    // is over budget for a reason, so this is not a test that can never reclaim.
    enforce();
    expect(destroyAgentContainer).toHaveBeenCalledWith(SESSION_ID);
  });
});

describe("rebase-driver: planning#556 leases that a neighbour can invalidate", () => {
  const SESSION_ID = "33333333-3333-4333-8333-333333333333";

  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    vi.mocked(restoreLfsAfterTreeRewrite).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-lease-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    vi.useRealTimers();
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("a resolution turn whose own lease expired does not take the flow's with it", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    // Only Date is faked: the flow needs real timers for its git work to settle.
    vi.useFakeTimers({ toFake: ["Date"] });

    const runner = new SessionRunner({
      sessionId: SESSION_ID, sessionDir: workDir, defaultAgentId: "claude",
    });

    // PostTurnHold.begin() zeroes an expired depth, so the driver must take its lease again. Age the turn executor's lease past the
    // deadline while its turn still runs, which is the only way to produce that order.
    const origBegin = runner.beginPostTurnWork.bind(runner);
    let aged = false;
    runner.beginPostTurnWork = () => {
      const lease = origBegin();
      // The turn executor is the only holder that takes its lease with the agent still
      // attached; the driver's own takes all happen after the agent is detached.
      if (aged || runner.getAgent() === null) return lease;
      aged = true;
      vi.setSystemTime(Date.now() + POST_TURN_HOLD_MAX_MS + 1_000);
      return lease;
    };

    const busyAt: Record<string, boolean> = {};
    for (const name of ["stageAll", "rebaseContinue", "forcePushWithLease"] as const) {
      const orig = git[name].bind(git) as (...args: unknown[]) => Promise<unknown>;
      (git as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
        busyAt[name] = runner.agentBusy;
        return orig(...args);
      };
    }

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged result\n");
        return "Resolved shared.txt.";
      }) as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("conflicts_resolved");
    expect(aged).toBe(true);
    expect(busyAt).toEqual({ stageAll: true, rebaseContinue: true, forcePushWithLease: true });
  });

  it("the auto-resolve timeout holds the runner across its own teardown", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const runner = new SessionRunner({
      sessionId: SESSION_ID, sessionDir: workDir, defaultAgentId: "claude",
    });

    // onAgentFinished() emits `idle`, which the runner registry wires straight to the
    // idle enforcer — so this is the exact moment a reclaim would be decided.
    const busyAtIdle: boolean[] = [];
    runner.on("idle", () => busyAtIdle.push(runner.agentBusy));

    const busyAtAbort: boolean[] = [];
    const origAbort = git.rebaseAbort.bind(git);
    git.rebaseAbort = async () => {
      busyAtAbort.push(runner.agentBusy);
      return origAbort();
    };

    // Counted below: a deadline that expires before the agent ever runs would measure
    // the wrong thing, so the headroom over real git setup is deliberate.
    const runs = vi.fn();
    const hangingAgent = () => Object.assign(new EventEmitter(), {
      agentId: "claude" as const,
      capabilities: {
        supportsImages: false, supportedPermissionModes: [], toolNames: [],
        models: [], supportsReview: true,
      },
      run: runs,
      kill: () => {},
    }) as unknown as AgentProcess;

    const attemptDeps = {
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: hangingAgent,
      usageManager: makeStubUsageManager(),
      timeoutMs: 3_000,
    };
    wireSystemTurnDeps(attemptDeps);

    const result = await runAutoResolveAttempt(attemptDeps, "main");

    expect(result).toMatchObject({ outcome: "error", lastError: "timeout" });
    expect(runs).toHaveBeenCalledTimes(1);
    // The first idle is the deadline's own onAgentFinished(), mid-teardown.
    expect(busyAtIdle[0]).toBe(true);
    expect(busyAtAbort.length).toBeGreaterThan(0);
    for (const busy of busyAtAbort) expect(busy).toBe(true);
    // Taken, not leaked: a teardown lease that is never released would keep the
    // session unreclaimable until the deadline expires it.
    expect(runner.postTurnWorkInFlight).toBe(false);
  });

  it("a clean rebase that outruns the deadline re-arms before publishing", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    vi.useFakeTimers({ toFake: ["Date"] });

    const runner = new SessionRunner({
      sessionId: SESSION_ID, sessionDir: workDir, defaultAgentId: "claude",
    });

    // No resolution turn on this path, so nothing else refreshes the lease taken at
    // the top of the flow. Age the clock across the rebase itself.
    const origRebase = git.rebase.bind(git);
    git.rebase = async (ref: string) => {
      const result = await origRebase(ref);
      vi.setSystemTime(Date.now() + POST_TURN_HOLD_MAX_MS + 1_000);
      return result;
    };

    let busyAtPush: boolean | null = null;
    const origPush = git.forcePushWithLease.bind(git);
    git.forcePushWithLease = async (...args) => {
      busyAtPush = runner.agentBusy;
      const message = await origPush(...args);
      // Age it again so the teardown below starts on an expired lease too.
      vi.setSystemTime(Date.now() + POST_TURN_HOLD_MAX_MS + 1_000);
      return message;
    };

    // The handback is the last step of the flow's teardown, after LFS restoration has
    // run its own begin/end over the same counter — which zeroes an expired depth and
    // then drops it, so the teardown needs a lease of its own.
    const busyAtHandback: boolean[] = [];
    vi.mocked(handWorkspaceBackToWorker).mockImplementation(() => {
      busyAtHandback.push(runner.agentBusy);
    });

    const result = await runFlow({
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(result.status).toBe("rebased");
    expect(busyAtPush).toBe(true);
    expect(busyAtHandback.length).toBeGreaterThan(0);
    for (const busy of busyAtHandback) expect(busy).toBe(true);
    expect(runner.postTurnWorkInFlight).toBe(false);
  });
});

// planning#554 — `!runner.running` is no ownership check for the hold: a turn can run without
// owning it, and the hold can change hands with no turn running at all.
describe("rebase-driver: the flow releases its own hold, not one that changed hands", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-hold-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setupDivergedSession(): { git: GitManager; runner: SessionRunner; deps: FlowDeps } {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    return {
      git,
      runner,
      deps: {
        git,
        githubAuthManager: makeStubAuth(true),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory([]),
        agentFactory: () => new FakeRebaseAgent(() => "Ran the queued user turn.") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
      },
    };
  }

  /** The push is a non-turn step of the flow — the incident's window. */
  function duringTheFlow(git: GitManager, inject: () => void): void {
    vi.spyOn(git, "forcePushWithLease").mockImplementation(async () => {
      inject();
      return "pushed";
    });
  }

  it("releases the hold when a CLI-started turn was adopted mid-flow", async () => {
    const { git, runner, deps } = setupDivergedSession();
    let queued: { settled: Promise<{ status: string }> } | null = null;

    duringTheFlow(git, () => {
      queued = runner.dispatch(testDispatch({ text: "and now do the other thing" }));
      // What adoptCliStartedTurn (ws-handlers/agent-listeners.ts) does for a self-wake: it starts
      // a turn ShipIt never dispatched, moves the turn epoch, and takes no session hold.
      resetRunnerTurnState(runner);
      runner.running = true;
    });

    expect((await runFlow(deps, "main")).status).toBe("rebased");
    expect(runner.queueLength).toBe(1);
    expect(runner.sessionHold).toBeNull();

    // The stall the incident produced: with the hold stranded, nothing this session does again
    // can start a turn — not even the adopted turn's own teardown drain.
    runner.running = false;
    expect(releaseQueuedTurn(runner)).toBe(true);
    expect((await queued!.settled).status).toBe("completed");
    expect(runner.queueLength).toBe(0);
  });

  it("releases its hold even when its cleanup throws", async () => {
    const { runner, deps } = setupDivergedSession();
    vi.mocked(handWorkspaceBackToWorker).mockImplementationOnce(() => { throw new Error("chown failed"); });

    await expect(runFlow(deps, "main")).rejects.toThrow("chown failed");

    expect(runner.sessionHold).toBeNull();
    expect(runner.postTurnWorkInFlight).toBe(false);
  });

  it("reports a cleanup failure after a completed rebase as one, not as a sync that changed nothing", async () => {
    const { git, runner, deps } = setupDivergedSession();
    const history: { role: string; text: string }[] = [];
    const messages: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => messages.push(m));
    vi.mocked(handWorkspaceBackToWorker).mockImplementationOnce(() => { throw new Error("chown failed"); });
    const syncDeps = { ...deps, chatHistoryManager: makeStubHistory(history), recordSyncCard: true };

    let err: unknown = null;
    try {
      await runFlow(syncDeps, "main");
    } catch (e) {
      err = e;
    }
    await reportSyncFailure({ runner, chatHistoryManager: syncDeps.chatHistoryManager, git, sessionId: "s1", baseBranch: "main", err });

    expect(fs.existsSync(path.join(runner.sessionDir, "main-only.txt"))).toBe(true);
    expect(history.filter((m) => m.text.startsWith("Sync with")).map((m) => m.text)).toEqual([
      "Sync with `main` rebased this branch onto `main` and force-pushed it, but a later step failed: handing "
      + "the workspace files back to the session (chown failed). The rebase is done and was not undone.",
    ]);
    // The banner would otherwise read "Rebase failed".
    expect(messages.filter((m) => m.type === "rebase_aborted")).toEqual([{ type: "rebase_aborted", sessionId: "s1" }]);
  });

  it("leaves a hold taken over mid-flow alone, and drains nothing under it", async () => {
    const { git, runner, deps } = setupDivergedSession();

    let other: SessionHold | null = null;
    duringTheFlow(git, () => {
      runner.dispatch(testDispatch({ text: "and now do the other thing" }));
      // Another owner takes the session between turns (docs/304).
      other = takeSessionHold(runner);
    });

    expect((await runFlow(deps, "main")).status).toBe("rebased");

    // Its owner may be mid-rebase itself; handing it a queued turn is what docs/304 stopped.
    expect(runner.sessionHold).toBe(other);
    expect(runner.queueLength).toBe(1);
  });
});

describe("rebase-driver: a sync blocked by untracked files at paths a replayed commit adds", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-untracked-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("leaves the branch as it was, and the notice explains the cause instead of dumping stderr", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    commitThenIgnoreCache(bareDir, workDir);
    const headBefore = execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim();
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });

    let err: unknown = null;
    try {
      await runFlow({
        git,
        githubAuthManager: makeStubAuth(false),
        runner,
        sessionManager: makeStubSessionManager(),
        chatHistoryManager: makeStubHistory([]),
        agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
        usageManager: makeStubUsageManager(),
        recordSyncCard: true,
      }, "main");
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(Error);
    // Left for the route to report, which is where the notice below is built.
    expect(syncFailureAlreadyExplained(err)).toBe(false);
    expect(await git.isRebaseInProgress()).toBe(false);
    expect(execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim()).toBe(headBefore);

    const notice = buildSyncFailureNotice("main", (err as Error).message, false);
    expect(notice).toMatch(/^Sync with `main` failed: a commit being replayed adds files/);
    expect(notice).toContain("`cache/a.js`, `cache/b.js`, `cache/c.js` and 2 more");
    expect(notice).toContain("The rebase did not change your branch.");
    expect(notice).toContain("squash this branch");
    expect(notice).not.toMatch(/warning:|hint:|Rebasing \(/);
  });

  it("the automatic path counts the refusal, stores git's summary for the PR card, and logs the raw error once", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    commitThenIgnoreCache(bareDir, workDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const deps = {
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    };
    wireSystemTurnDeps(deps);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const first = await runAutoResolveAttempt(deps, "main");
    const second = await runAutoResolveAttempt(deps, "main");

    const logged = consoleError.mock.calls.filter(([line]) => String(line).startsWith("[auto-resolve]"));
    consoleError.mockRestore();
    // Git refuses identically every time, so a free deferral would retry forever.
    expect(first).toEqual({
      outcome: "error",
      lastError: "error: The following untracked working tree files would be overwritten by merge: "
        + "`cache/a.js`, `cache/b.js`, `cache/c.js` and 2 more",
      didWork: true,
    });
    expect(second).toEqual(first);
    expect(logged).toHaveLength(1);
    expect((logged[0]?.[1] as Error).message).toContain("hint:");
    expect(await git.isRebaseInProgress()).toBe(false);
  });
});

describe("rebase-driver: buildSyncFailureNotice", () => {
  const untracked = "error: The following untracked working tree files would be overwritten by merge:\n\ta\n\tb\nAborting\n";

  it("never claims an unchanged branch while the rebase is still in progress", () => {
    for (const message of [untracked, "fatal: could not read HEAD\n"]) {
      const notice = buildSyncFailureNotice("main", message, true);
      expect(notice).toContain("still mid-rebase");
      expect(notice).toContain("git rebase --abort");
      expect(notice).not.toContain("did not change your branch");
    }
  });

  it("claims neither outcome when git could not say whether the rebase is still in progress", () => {
    for (const message of [untracked, "fatal: could not read HEAD\n"]) {
      const notice = buildSyncFailureNotice("main", message, null);
      expect(notice).toContain("could not check whether the rebase was aborted");
      expect(notice).not.toContain("did not change your branch");
      expect(notice).not.toContain("FAILED");
    }
  });

  it("leads an unclassified failure with git's error line, without doubling its full stop", () => {
    expect(buildSyncFailureNotice("main", "warning: noise\nfatal: invalid upstream 'origin/main'.\n", false)).toBe(
      "Sync with `main` failed: fatal: invalid upstream 'origin/main'. The rebase did not change your branch; "
      + "check the workspace state and try again.",
    );
  });

  it("names every path when there are only a few", () => {
    expect(buildSyncFailureNotice("main", untracked, false)).toContain("such as build caches: `a`, `b`.");
  });

  it("explains a directory the rebase replaces, whose untracked files `git status` hides", () => {
    const notice = buildSyncFailureNotice(
      "main",
      "error: Updating the following directories would lose untracked files in them:\n\t.claude/skills\n\n"
        + "Aborting\nerror: could not detach HEAD\n",
      false,
    );
    expect(notice).toBe(
      "Sync with `main` failed: the rebase replaces `.claude/skills` with a file or symlink, and git will not "
      + "delete the untracked files still inside. They are usually ignored files, which `git status` does not "
      + "show. The rebase did not change your branch. To sync, move or delete those files, then sync again.",
    );
  });
});

describe("rebase-driver: a .git/index.lock left by a git process that died (planning#714)", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-index-lock-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeIndexLock(workDir: string, ageMs: number): string {
    const lock = path.join(workDir, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(lock, at, at);
    return lock;
  }

  function flowDeps(git: GitManager, runner: SessionRunner, githubAuthenticated = false) {
    return {
      git,
      githubAuthManager: makeStubAuth(githubAuthenticated),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    };
  }

  it("a manual sync removes a lock older than the threshold, logs it, and rebases on the retry", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const lock = writeIndexLock(workDir, STALE_INDEX_LOCK_MS + 60_000);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const rebase = vi.spyOn(git, "rebase");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await runFlow({ ...flowDeps(git, runner), recordSyncCard: true }, "main");

    expect(result.status).toBe("rebased");
    // Real git refused the first rebase on the lock; the helper did not skip it.
    expect(rebase).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.existsSync(path.join(workDir, "main-only.txt"))).toBe(true);
    expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringMatching(/^\[rebase\] removed a stale \.git\/index\.lock \(11 minutes old\)/),
    );
  });

  it("a younger lock is kept, and the reported sync notice names it and its age", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const lock = writeIndexLock(workDir, 3 * 60_000 + 5_000);
    const headBefore = execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim();
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const rebase = vi.spyOn(git, "rebase");
    const history: { role: string; text: string }[] = [];
    const deps = { ...flowDeps(git, runner), chatHistoryManager: makeStubHistory(history), recordSyncCard: true };

    let err: unknown = null;
    try {
      await runFlow(deps, "main");
    } catch (e) {
      err = e;
    }
    // What the sync route does with the flow's error.
    await reportSyncFailure({ runner, chatHistoryManager: deps.chatHistoryManager, git, sessionId: "s1", baseBranch: "main", err });

    expect(rebase).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(lock)).toBe(true);
    expect(execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim()).toBe(headBefore);
    expect(history.map((m) => m.text)).toEqual([
      "Sync with `main` failed: git found this workspace's index lock, `.git/index.lock` (3 minutes old). "
      + "A git command is still running, or one stopped without removing the lock. The rebase did not change "
      + "your branch. ShipIt removes the lock only once it is 10 minutes old, so that it does not stop a running "
      + "command. Wait for the command to finish, then sync again. If no git command is running in this "
      + "workspace, delete that file, then sync again.",
    ]);
  });

  it("never removes a lock while a turn runs, or when git refused on a different lock", async () => {
    const workDir = path.join(tmpDir, "repo");
    fs.mkdirSync(path.join(workDir, ".git"), { recursive: true });
    const lock = writeIndexLock(workDir, 60 * 60_000);
    const refusal = (lockPath: string) => () => Promise.reject(new Error(
      `fatal: Unable to create '${lockPath}': File exists.\n\nAnother git process seems to be running in this repository.\n`,
    ));
    const ownLock = vi.fn(refusal(lock));
    const otherLock = vi.fn(refusal(path.join(tmpDir, "other", ".git", "index.lock")));

    let duringTurn: unknown = null;
    try {
      await retryRemovingStaleIndexLock(workDir, () => true, ownLock);
    } catch (e) {
      duringTurn = e;
    }
    let elsewhere: unknown = null;
    try {
      await retryRemovingStaleIndexLock(workDir, () => false, otherLock);
    } catch (e) {
      elsewhere = e;
    }

    expect(ownLock).toHaveBeenCalledTimes(1);
    expect(otherLock).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(lock)).toBe(true);
    expect(indexLockStateOf(duringTurn)?.ageMs).toBeGreaterThanOrEqual(60 * 60_000);
    expect(indexLockStateOf(elsewhere)).toBeNull();
  });

  it("retries the git step only once, even when a stale lock is back after the retry", async () => {
    const workDir = path.join(tmpDir, "repo");
    fs.mkdirSync(path.join(workDir, ".git"), { recursive: true });
    const step = vi.fn(() => {
      const lock = writeIndexLock(workDir, STALE_INDEX_LOCK_MS + 60_000);
      return Promise.reject(new Error(`fatal: Unable to create '${lock}': File exists.\n`));
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let err: unknown = null;
    try {
      await retryRemovingStaleIndexLock(workDir, () => false, step);
    } catch (e) {
      err = e;
    }

    expect(step).toHaveBeenCalledTimes(2);
    expect(isStaleIndexLockKept(err)).toBe(true);
  });

  it("the automatic path counts a stale lock it could not remove as an error, and a young lock as a free deferral", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const lock = writeIndexLock(workDir, STALE_INDEX_LOCK_MS + 60_000);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const deps = flowDeps(git, runner, true);
    wireSystemTurnDeps(deps);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const realUnlink = fs.unlinkSync.bind(fs);
    vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
      if (String(target) === lock) throw new Error("EACCES: permission denied, unlink");
      realUnlink(target);
    });

    const stale = await runAutoResolveAttempt(deps, "main");

    // A free deferral would retry this every minute for ever.
    expect(stale).toMatchObject({
      outcome: "error",
      didWork: true,
      lastError: expect.stringContaining(".git/index.lock': File exists.") as unknown,
    });
    expect(fs.existsSync(lock)).toBe(true);

    writeIndexLock(workDir, 60_000);
    const young = await runAutoResolveAttempt(deps, "main");

    expect(young).toMatchObject({ outcome: "deferred", didWork: false });
    expect(fs.existsSync(lock)).toBe(true);
  });
});

describe("rebase-driver: ShipIt's plugin-skill copies across a skills root that becomes a symlink", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-plugin-skills-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const COPY = "plugins--tools--probe-0123456789ab";
  const STAGING = `.${COPY}.staging-1a2b3c4d`;

  // The incident's shape: main moved `.claude/skills` to `.agents/skills` and left a symlink.
  function skillsRootBecomesSymlink(): { workDir: string; git: GitManager } {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    fs.mkdirSync(path.join(workDir, ".claude/skills/real"), { recursive: true });
    fs.writeFileSync(path.join(workDir, ".claude/skills/real/SKILL.md"), "# real\n");
    execSync("git add -A && git commit -m 'Add a skill' && git push", { cwd: workDir, stdio: "pipe" });
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });

    const upstream = path.join(tmpDir, "upstream");
    execSync(`git clone ${bareDir} ${upstream}`, { stdio: "pipe" });
    fs.mkdirSync(path.join(upstream, ".agents"));
    execSync("git mv .claude/skills .agents/skills", { cwd: upstream, stdio: "pipe" });
    fs.symlinkSync("../.agents/skills", path.join(upstream, ".claude/skills"));
    execSync("git add -A && git commit -m 'Symlink the skills root' && git push", { cwd: upstream, stdio: "pipe" });
    return { workDir, git };
  }

  function writeOwnedDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, PLUGIN_SKILL_MARKER),
      JSON.stringify({ marker: PLUGIN_SKILL_MARKER_ID, source: "/checkout/skills/probe", name: path.basename(dir) }),
    );
    fs.writeFileSync(path.join(dir, "SKILL.md"), "# copy\n");
  }

  // What preparePlugins leaves: the copies, a crashed pass's staging dir, and their exclude block.
  function materializeCopies(workDir: string): void {
    writeOwnedDir(path.join(workDir, ".claude/skills", COPY));
    writeOwnedDir(path.join(workDir, ".claude/skills", STAGING));
    fs.appendFileSync(
      path.join(workDir, ".git/info/exclude"),
      `/.claude/skills/.plugins--*.staging-*/\n/.claude/skills/${COPY}/\n`,
    );
  }

  function flowDeps(git: GitManager, runner: SessionRunner, captured: { role: string; text: string }[] = []) {
    return {
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      recordSyncCard: true,
    };
  }

  function runnerWithPrepare(workDir: string): { runner: SessionRunner; prepare: ReturnType<typeof vi.fn> } {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const prepare = vi.fn(() => Promise.resolve());
    Object.assign(runner, { preparePlugins: prepare });
    return { runner, prepare };
  }

  // Verbatim from git 2.39.5, the orchestrator image's git (node:24-slim, bookworm).
  const GIT_239_REFUSAL = "error: Updating the following directories would lose untracked files in them:\n"
    + "\t.claude/skills\n\nAborting\nerror: could not detach HEAD\n";

  /**
   * Newer git deletes ignored files in a directory it replaces, so CI's git would never refuse.
   * This makes any git refuse the way the orchestrator's does: while the real `.claude/skills`
   * still holds anything besides `tracked`.
   */
  function refuseLikeGit239(git: GitManager, workDir: string, tracked: readonly string[] = ["real"]): void {
    const rebase = git.rebase.bind(git);
    git.rebase = (onto: string) => {
      const root = path.join(workDir, ".claude/skills");
      const stat = fs.lstatSync(root, { throwIfNoEntry: false });
      const blocking = stat?.isDirectory()
        ? fs.readdirSync(root).filter((name) => !tracked.includes(name))
        : [];
      return blocking.length > 0 ? Promise.reject(new Error(GIT_239_REFUSAL)) : rebase(onto);
    };
  }

  it("with this machine's own git, whichever way it treats the copies, rebases and prepares them again", async () => {
    const { workDir, git } = skillsRootBecomesSymlink();
    materializeCopies(workDir);
    const { runner, prepare } = runnerWithPrepare(workDir);

    const outcome = await runFlow(flowDeps(git, runner), "main");

    expect(outcome).toMatchObject({ status: "rebased" });
    expect(fs.existsSync(path.join(workDir, ".agents/skills", COPY))).toBe(false);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("prepares the copies again when git deleted them itself, as git newer than 2.39 does", async () => {
    const { workDir, git } = skillsRootBecomesSymlink();
    materializeCopies(workDir);
    const rebase = git.rebase.bind(git);
    git.rebase = (onto: string) => {
      for (const name of [COPY, STAGING]) fs.rmSync(path.join(workDir, ".claude/skills", name), { recursive: true });
      return rebase(onto);
    };
    const { runner, prepare } = runnerWithPrepare(workDir);

    const outcome = await runFlow(flowDeps(git, runner), "main");

    expect(outcome).toMatchObject({ status: "rebased" });
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("clears the copies git 2.39 refuses over, rebases, and prepares them again after the handback", async () => {
    const { workDir, git } = skillsRootBecomesSymlink();
    materializeCopies(workDir);
    refuseLikeGit239(git, workDir);
    const { runner, prepare } = runnerWithPrepare(workDir);

    const outcome = await runFlow(flowDeps(git, runner), "main");

    expect(outcome).toMatchObject({ status: "rebased", forcePushed: true });
    expect(fs.lstatSync(path.join(workDir, ".claude/skills")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(workDir, ".agents/skills/real/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(workDir, ".agents/skills", COPY))).toBe(false);
    expect(fs.existsSync(path.join(workDir, ".agents/skills", STAGING))).toBe(false);
    expect(prepare).toHaveBeenCalledTimes(1);
    const handback = vi.mocked(handWorkspaceBackToWorker).mock.invocationCallOrder;
    expect(Math.max(...handback)).toBeLessThan(prepare.mock.invocationCallOrder[0]);
  });

  it("holds the session until the copies are back, so a queued turn never spawns without them", async () => {
    const { workDir, git } = skillsRootBecomesSymlink();
    materializeCopies(workDir);
    refuseLikeGit239(git, workDir);
    const { runner, prepare } = runnerWithPrepare(workDir);
    let finishPrepare: () => void = () => {};
    prepare.mockImplementation(() => new Promise<void>((resolve) => { finishPrepare = resolve; }));
    let settled = false;

    const flow = runFlow(flowDeps(git, runner), "main").finally(() => { settled = true; });
    // A real rebase and force push come first; on a loaded CI runner they outlast the 1 s default.
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled(), { timeout: 10_000 });
    await new Promise((r) => setImmediate(r));

    expect(settled).toBe(false);
    expect(runner.sessionHold).not.toBeNull();
    finishPrepare();
    await flow;
    expect(runner.sessionHold).toBeNull();
  });

  it("stops waiting for a worker that never answers", async () => {
    const { workDir, git } = skillsRootBecomesSymlink();
    materializeCopies(workDir);
    refuseLikeGit239(git, workDir);
    const { runner, prepare } = runnerWithPrepare(workDir);
    let prepareCalled: () => void = () => {};
    const called = new Promise<void>((resolve) => { prepareCalled = resolve; });
    prepare.mockImplementation(() => {
      // The wait's own timer is armed right after this returns.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      prepareCalled();
      return new Promise<void>(() => {});
    });

    try {
      const flow = runFlow(flowDeps(git, runner), "main");
      await called;
      await vi.advanceTimersByTimeAsync(PLUGIN_SKILL_RESTORE_WAIT_MS);
      await expect(flow).resolves.toMatchObject({ status: "rebased" });
      expect(runner.sessionHold).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the automatic path resolves the same refusal instead of deferring it", async () => {
    const { workDir, git } = skillsRootBecomesSymlink();
    materializeCopies(workDir);
    refuseLikeGit239(git, workDir);
    const { runner, prepare } = runnerWithPrepare(workDir);
    const deps = { ...flowDeps(git, runner), recordSyncCard: undefined };
    wireSystemTurnDeps(deps);

    const result = await runAutoResolveAttempt(deps, "main");

    expect(result).toEqual({
      outcome: "success",
      forcePushed: true,
      pushedHeadSha: await git.getRefHash("origin/feature"),
      pushedBaseSha: await git.getRefHash("origin/main"),
      didWork: true,
    });
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("leaves copies alone, and prepares nothing, on a rebase that keeps them", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    materializeCopies(workDir);
    const { runner, prepare } = runnerWithPrepare(workDir);

    const outcome = await runFlow(flowDeps(git, runner), "main");

    expect(outcome).toMatchObject({ status: "rebased" });
    expect(fs.existsSync(path.join(workDir, ".claude/skills", COPY, "SKILL.md"))).toBe(true);
    expect(prepare).not.toHaveBeenCalled();
  });

  it("never removes a directory ShipIt did not write, or a copy git tracks", async () => {
    const { workDir, git } = skillsRootBecomesSymlink();
    const tracked = `plugins--tracked--probe-ba9876543210`;
    writeOwnedDir(path.join(workDir, ".claude/skills", tracked));
    execSync("git add -A && git commit -m 'Commit a copy by hand'", { cwd: workDir, stdio: "pipe" });
    const notes = path.join(workDir, ".claude/skills/local-notes");
    fs.mkdirSync(notes);
    fs.writeFileSync(path.join(notes, "todo.md"), "mine\n");
    fs.appendFileSync(path.join(workDir, ".git/info/exclude"), "/.claude/skills/local-notes/\n");
    materializeCopies(workDir);
    refuseLikeGit239(git, workDir, ["real", tracked]);
    const headBefore = execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim();
    const { runner, prepare } = runnerWithPrepare(workDir);

    const err = await runFlow(flowDeps(git, runner), "main").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(fs.readFileSync(path.join(notes, "todo.md"), "utf8")).toBe("mine\n");
    expect(fs.existsSync(path.join(workDir, ".claude/skills", tracked, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(workDir, ".claude/skills", COPY))).toBe(false);
    // What it cleared comes back even though the rebase still failed.
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(execSync("git rev-parse HEAD", { cwd: workDir }).toString().trim()).toBe(headBefore);
    expect(await git.isRebaseInProgress()).toBe(false);
    expect(buildSyncFailureNotice("main", (err as Error).message, false))
      .toContain("the rebase replaces `.claude/skills` with a file or symlink");
  });
});

describe("rebase-driver: the hold a reconnect's banner reconcile relies on", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-reconcile-hold-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // route-registry reads "neither running nor a session hold" as "no flow is left".
  it("the runner is running or held at every message of a conflict flow, and in its turn", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const held = () => runner.running || runner.sessionHold !== null;
    const samples: { at: string; held: boolean }[] = [];
    runner.on("message", (msg: WsServerMessage) => samples.push({ at: msg.type, held: held() }));

    await runFlow({
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        samples.push({ at: "resolution turn", held: held() });
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged\n");
        return "resolved";
      }) as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    }, "main");

    expect(samples.map((s) => s.at)).toEqual(expect.arrayContaining([
      "rebase_started", "rebase_conflicts", "resolution turn", "rebase_complete",
    ]));
    expect(samples.filter((s) => !s.held)).toEqual([]);
    expect(held()).toBe(false);
  });
});

describe("rebase-driver: repeated automatic attempts that fail before any agent runs", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-repeat-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const BANNER_OPENERS = new Set(["auto_resolve_started", "rebase_started", "rebase_conflicts"]);
  const BANNER_TERMINATORS = new Set(["auto_resolve_result", "rebase_complete", "rebase_aborted"]);

  function lastBannerMessage(messages: readonly WsServerMessage[]): string | undefined {
    return messages.filter((m) => BANNER_OPENERS.has(m.type) || BANNER_TERMINATORS.has(m.type)).at(-1)?.type;
  }

  function wiredManager(git: GitManager, runner: SessionRunner) {
    let now = 1_000_000;
    const deps = {
      git,
      githubAuthManager: makeStubAuth(true),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => new FakeRebaseAgent(() => "should not run") as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
    };
    wireSystemTurnDeps(deps);
    const attempts = { count: 0 };
    const manager = new AutoConflictResolveManager(
      () => {},
      () => runner,
      () => true,
      (_sessionId, baseBranch) => {
        attempts.count++;
        return runAutoResolveAttempt(deps, baseBranch);
      },
      () => now,
    );
    const poll = async (): Promise<void> => {
      await manager.handleTransition("s1", {
        sessionId: "s1",
        prNumber: 1,
        prUrl: "https://github.com/o/r/pull/1",
        prTitle: "t",
        prBody: "",
        prState: "open",
        baseBranch: "main",
        headBranch: "feature",
        insertions: 0,
        deletions: 0,
        checks: { state: "pending", total: 0, passed: 0, failed: 0, pending: 0 },
        reviewDecision: "none",
        autoMergeEnabled: false,
        mergeable: "conflicting",
      }, "main", "head-sha");
      await vi.waitFor(() => expect(manager.get("s1")?.status).not.toBe("running"));
    };
    return { manager, attempts, poll, advance: (ms: number) => { now += ms; } };
  }

  it("an identical deferral after rebase_started leaves nothing unterminated to replay on reconnect", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    // Transient, so it stays a free deferral with the same reason on every retry. Git appends
    // "could not detach HEAD" to any failed checkout, so that line alone must not count it.
    git.rebase = () => Promise.reject(new Error(
      "fatal: Unable to create '/w/.git/index.lock': File exists.\n\nAnother git process seems to be running "
      + "in this repository.\nerror: could not detach HEAD\n",
    ));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { manager, poll, advance } = wiredManager(git, runner);

    for (let i = 0; i < 3; i++) {
      await poll();
      expect(manager.get("s1")?.status).toBe("deferred");
      // What a viewer connecting now is replayed, and what the open one has already seen.
      expect(lastBannerMessage(runner.getTurnEventBuffer())).toBe("auto_resolve_result");
      advance(AUTO_RESOLVE_DEFERRED_COOLDOWN_MS + 1);
    }
    expect(runner.getTurnEventBuffer().filter((m) => m.type === "rebase_started")).toHaveLength(3);
  });

  it("a refusal git repeats every time is counted, exhausts, and names itself on the PR card", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    commitThenIgnoreCache(bareDir, workDir);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { manager, attempts, poll, advance } = wiredManager(git, runner);

    for (let i = 0; i < MAX_AUTO_RESOLVE_ATTEMPTS + 3; i++) {
      await poll();
      advance(AUTO_RESOLVE_COOLDOWN_MS + 1);
    }

    expect(attempts.count).toBe(MAX_AUTO_RESOLVE_ATTEMPTS);
    expect(manager.get("s1")).toMatchObject({
      status: "exhausted",
      lastError: expect.stringContaining("untracked working tree files would be overwritten") as unknown,
    });
    expect(lastBannerMessage(runner.getTurnEventBuffer())).toBe("auto_resolve_result");
  });
});

// docs/329-user-steers-every-turn — the conflict-resolution turn is an ordinary turn (req 1):
// the user steers it (req 2), and the flow ends its process before git goes on.
describe("rebase-driver: the conflict-resolution turn is an ordinary turn", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-ordinary-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** A streaming CLI: it stays up after its result, and exits only when it is stopped. */
  class StreamingRebaseAgent extends EventEmitter {
    readonly agentId = "claude" as const;
    cwd = "";
    prompt = "";
    steers: string[] = [];
    exits = true;
    /** A proxied start answers apart from the process's events; this one never answers. */
    submissionSettled?: () => Promise<void>;
    constructor(private readonly log: string[]) { super(); }
    run(params: AgentRunParams): void {
      this.cwd = params.cwd;
      this.prompt = params.prompt;
    }
    sendUserMessage(text: string): void {
      this.steers.push(text);
      setImmediate(() => this.emit("event", { type: "agent_user_replay", text } as AgentEvent));
    }
    finish(opts: { resolve: boolean; error?: string }): void {
      if (opts.resolve) fs.writeFileSync(path.join(this.cwd, "shared.txt"), "merged result\n");
      this.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Resolved." }] } as AgentEvent);
      this.emit("event", {
        type: "agent_result",
        status: opts.error ? "error" : "success",
        sessionId: "agent-sid",
        ...(opts.error ? { error: opts.error } : {}),
      } as AgentEvent);
    }
    writeStdin(): void { /* no-op */ }
    interrupt(): void { /* no-op */ }
    kill(): void {
      this.log.push("kill");
      if (!this.exits) return;
      setImmediate(() => {
        this.log.push("exit");
        this.emit("done", 143);
      });
    }
  }

  function setup(opts: { unansweredStart?: boolean } = {}): {
    git: GitManager;
    runner: SessionRunner;
    log: string[];
    agents: StreamingRebaseAgent[];
    deps: FlowDeps;
  } {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" });
    const log: string[] = [];
    const agents: StreamingRebaseAgent[] = [];
    const stage = git.stageAll.bind(git);
    vi.spyOn(git, "stageAll").mockImplementation(async () => {
      log.push("stage");
      await stage();
    });
    const deps: FlowDeps = {
      git,
      githubAuthManager: makeStubAuth(false),
      runner,
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory([]),
      agentFactory: () => {
        const agent = new StreamingRebaseAgent(log);
        if (opts.unansweredStart) agent.submissionSettled = () => new Promise<void>(() => {});
        agents.push(agent);
        return agent as unknown as AgentProcess;
      },
      usageManager: makeStubUsageManager(),
    };
    wireSystemTurnDeps(deps, { steerInputs: () => ({ liveSteering: true, steeringCapable: true }) });
    return { git, runner, log, agents, deps };
  }

  async function stepStarted(agents: StreamingRebaseAgent[], runner: SessionRunner): Promise<StreamingRebaseAgent> {
    await vi.waitFor(() => expect(agents[0]?.cwd ?? "").not.toBe(""));
    await vi.waitFor(() => expect(runner.isStreamingActive && runner.getAgent() === (agents[0] as unknown as AgentProcess)).toBe(true));
    return agents[0]!;
  }

  it("takes the user's message, and runs git only after its process has exited", async () => {
    const { runner, log, agents, deps } = setup();
    const flow = runRebaseFlow(deps, "main");
    const agent = await stepStarted(agents, runner);

    const steer = runner.dispatch(testDispatch({ text: "keep both edits", execution: "interactive" }));
    expect(steer.admitted).toBe("steered");
    expect(agent.steers).toEqual(["keep both edits"]);

    agent.finish({ resolve: true });
    await expect(flow).resolves.toMatchObject({ status: "conflicts_resolved" });

    expect(log).toEqual(["kill", "exit", "stage"]);
    expect(runner.getAgent()).toBeNull();
    expect(runner.isStreamingActive).toBe(false);
    expect(runner.queueLength).toBe(0);
    expect(runner.sessionHold).toBeNull();
  });

  it("aborts the rebase when the user stopped the turn, though it ended with a result", async () => {
    const { git, runner, log, agents, deps } = setup();
    const flow = runRebaseFlow(deps, "main");
    const agent = await stepStarted(agents, runner);

    runner.wasInterrupted = true;
    agent.finish({ resolve: true });

    await expect(flow).rejects.toThrow(/stopped before it finished/);
    expect(await git.isRebaseInProgress()).toBe(false);
    expect(fs.readFileSync(path.join(runner.sessionDir, "shared.txt"), "utf-8")).toBe("feature edit\n");
    expect(log).not.toContain("stage");
  });

  // A stopped process still reports the jobs it ends, and the CLI starts a turn for them.
  it("aborts a stopped step also when the CLI starts a turn of its own before the step settles", async () => {
    const { git, runner, log, agents, deps } = setup();
    const flow = runRebaseFlow(deps, "main");
    const agent = await stepStarted(agents, runner);

    runner.wasInterrupted = true;
    agent.finish({ resolve: true });
    agent.emit("event", { type: "agent_self_wake", taskId: "bg-1", status: "completed" } as AgentEvent);

    await expect(flow).rejects.toThrow(/stopped before it finished/);
    expect(await git.isRebaseInProgress()).toBe(false);
    expect(log).not.toContain("stage");
    expect(runner.running).toBe(false);
    expect(runner.getAgent()).toBeNull();
  });

  it("ends a turn the CLI starts on the step's process, and a message it took runs after the rebase", async () => {
    const { runner, agents, deps } = setup();
    const flow = runRebaseFlow(deps, "main");
    const agent = await stepStarted(agents, runner);

    agent.finish({ resolve: true });
    runner.enqueue({ text: "and then rename the helper", execution: "interactive" });
    agent.emit("event", { type: "agent_self_wake", taskId: "bg-1", status: "completed" } as AgentEvent);

    await expect(flow).resolves.toMatchObject({ status: "conflicts_resolved" });
    // The flow released the queue: the message runs as a turn of its own, on a new process.
    await vi.waitFor(() => expect(agents[1]?.prompt ?? "").toContain("and then rename the helper"));
    expect(runner.sessionHold).toBeNull();
  });

  it("settles at the result of its own process, also before the worker answers the start", async () => {
    const { runner, log, agents, deps } = setup({ unansweredStart: true });
    const flow = runRebaseFlow(deps, "main");
    const agent = await stepStarted(agents, runner);

    agent.finish({ resolve: true });

    await expect(flow).resolves.toMatchObject({ status: "conflicts_resolved" });
    expect(log).toEqual(["kill", "exit", "stage"]);
  });

  it("leaves a turn that starts after the attempt's deadline alone when the old step's process exits", async () => {
    const { runner, log, agents, deps } = setup();
    const attempt = runAutoResolveAttempt(
      { ...deps, githubAuthManager: makeStubAuth(true), timeoutMs: 3_000, stepExitTimeoutMs: 60_000 },
      "main",
    );
    const agent = await stepStarted(agents, runner);
    agent.exits = false;
    agent.finish({ resolve: true });
    await vi.waitFor(() => expect(log).toContain("kill"));

    await expect(attempt).resolves.toMatchObject({ outcome: "error", lastError: "timeout" });
    expect(runner.sessionHold).toBeNull();
    runner.dispatch(testDispatch({ text: "the next task" }));
    await vi.waitFor(() => expect(agents[1]?.prompt ?? "").toContain("the next task"));

    agent.emit("done", 143);
    await new Promise((r) => setTimeout(r, 50));

    expect(runner.running).toBe(true);
    expect(runner.getAgent()).toBe(agents[1] as unknown as AgentProcess);
    expect(runner.isStreamingActive).toBe(true);
    expect(log).not.toContain("stage");
  }, 15_000);

  it("aborts the rebase when the agent's result is an error", async () => {
    const { git, runner, log, agents, deps } = setup();
    const flow = runRebaseFlow(deps, "main");
    const agent = await stepStarted(agents, runner);

    agent.finish({ resolve: false, error: "the model refused" });

    await expect(flow).rejects.toThrow(/reported an error/);
    expect(await git.isRebaseInProgress()).toBe(false);
    expect(log).not.toContain("stage");
  });

  it("aborts the rebase when the process does not exit in time", async () => {
    const { git, runner, log, agents, deps } = setup();
    const flow = runRebaseFlow({ ...deps, stepExitTimeoutMs: 50 }, "main");
    const agent = await stepStarted(agents, runner);
    agent.exits = false;

    agent.finish({ resolve: true });

    await expect(flow).rejects.toThrow(/did not exit/);
    expect(await git.isRebaseInProgress()).toBe(false);
    expect(log).toEqual(["kill"]);
  });

  it("leaves the process alone when a turn of the CLI's own refuses the step", async () => {
    const { git, runner, agents, deps } = setup();
    const resident = Object.assign(new EventEmitter(), { agentId: "claude" as const, kill: vi.fn() });
    runner.setAgent(resident as unknown as AgentProcess);
    runner.isStreamingActive = true;
    const rebase = git.rebase.bind(git);
    vi.spyOn(git, "rebase").mockImplementation(async (ref: string) => {
      const result = await rebase(ref);
      // A background job of the resident ends: the CLI starts a turn of its own meanwhile.
      runner.running = true;
      return result;
    });

    await expect(runRebaseFlow(deps, "main")).rejects.toMatchObject({ statusCode: 409 });

    expect(resident.kill).not.toHaveBeenCalled();
    expect(runner.getAgent()).toBe(resident as unknown as AgentProcess);
    expect(agents).toHaveLength(0);
    expect(await git.isRebaseInProgress()).toBe(false);
  });

  it("does not enter an idle resident process: it ends that one and starts its own", async () => {
    const { runner, agents, deps } = setup();
    const resident = Object.assign(new EventEmitter(), {
      agentId: "claude" as const,
      kill: vi.fn(),
      sendUserMessage: vi.fn(),
    });
    const superseded = vi.fn();
    resident.on("superseded", superseded);
    runner.setAgent(resident as unknown as AgentProcess);
    runner.isStreamingActive = true;

    const flow = runRebaseFlow(deps, "main");
    const agent = await stepStarted(agents, runner);
    expect(resident.kill).toHaveBeenCalled();
    expect(superseded).toHaveBeenCalled();
    expect(resident.sendUserMessage).not.toHaveBeenCalled();

    agent.finish({ resolve: true });
    await expect(flow).resolves.toMatchObject({ status: "conflicts_resolved" });
  });
});

describe("docs/343-agent-merge-cancel-notice: a pending merge request follows ShipIt's own rebase", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;
  let dbManager: DatabaseManager;
  let claims: AgentMergeClaimStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rebase-merge-claim-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
    dbManager = new DatabaseManager(":memory:");
    new RealSessionManager(dbManager).track("s1", "A session");
    claims = new AgentMergeClaimStore(dbManager);
  });

  afterEach(() => {
    dbManager.close();
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function arm(expectedSha: string): void {
    claims.arm({ sessionId: "s1", repoId: "github:acme/shipit", prNumber: 7, expectedSha, method: "squash" });
  }

  function flowDeps(
    workDir: string,
    git: GitManager,
    captured: { role: string; text: string }[],
    opts: { authenticated?: boolean } = {},
  ): FlowDeps {
    return {
      git,
      githubAuthManager: makeStubAuth(opts.authenticated ?? true),
      runner: new SessionRunner({ sessionId: "s1", sessionDir: workDir, defaultAgentId: "claude" }),
      sessionManager: makeStubSessionManager(),
      chatHistoryManager: makeStubHistory(captured),
      agentFactory: () => new FakeRebaseAgent((cwd) => {
        fs.writeFileSync(path.join(cwd, "shared.txt"), "merged result\n");
        return "Resolved shared.txt.";
      }) as unknown as AgentProcess,
      usageManager: makeStubUsageManager(),
      agentMergeClaims: claims,
    };
  }

  const head = (dir: string, ref = "HEAD"): string =>
    execSync(`git rev-parse ${ref}`, { cwd: dir, encoding: "utf-8" }).trim();

  it("moves the request to the commit a clean rebase pushed, and says so (req 3)", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const before = head(workDir);
    arm(before);
    const captured: { role: string; text: string }[] = [];

    const result = await runFlow(flowDeps(workDir, git, captured), "main");

    expect(result.status).toBe("rebased");
    const pushed = head(bareDir, "feature");
    expect(pushed).not.toBe(before);
    expect(claims.get("s1")).toMatchObject({ expectedSha: pushed, state: "pending" });
    expect(captured.map((m) => m.text).join(" ")).toContain("now targets the rebased commit");
  });

  it("tells the conflict-resolution turn about the armed merge, and moves it after the push (req 3, req 6)", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createConflictingDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const before = head(workDir);
    arm(before);
    const captured: { role: string; text: string }[] = [];

    const result = await runFlow(flowDeps(workDir, git, captured), "main");

    expect(result.status).toBe("conflicts_resolved");
    const prompt = captured.find((m) => m.role === "user")?.text ?? "";
    expect(prompt).toContain(`pull request #7 is armed at ${before.slice(0, 8)}`);
    expect(claims.get("s1")).toMatchObject({ expectedSha: head(bareDir, "feature") });
  });

  it("leaves a request armed at another commit for the executor to cancel", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const older = head(workDir, "HEAD~1");
    arm(older);

    await runFlow(flowDeps(workDir, git, []), "main");

    expect(claims.get("s1")).toMatchObject({ expectedSha: older });
  });

  it("does not overwrite, or move the request over, a push someone else made after the arm", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const before = head(workDir);
    arm(before);
    const other = path.join(tmpDir, "other-clone");
    fs.mkdirSync(other);
    execSync(`git clone ${bareDir} . && git checkout feature`, { cwd: other, stdio: "pipe" });
    fs.writeFileSync(path.join(other, "theirs.txt"), "theirs\n");
    execSync("git add -A && git commit -m 'Their push' && git push", { cwd: other, stdio: "pipe" });
    const theirs = head(other);

    await expect(runFlow(flowDeps(workDir, git, []), "main")).rejects.toThrow("does not have");

    expect(head(workDir)).toBe(before);
    expect(head(bareDir, "feature")).toBe(theirs);
    expect(claims.get("s1")).toMatchObject({ expectedSha: before });
  });

  it("does not move the request when the rebase was not pushed", async () => {
    const { workDir, bareDir, git } = setupRepoWithRemote(tmpDir);
    createCleanDivergence(bareDir, workDir);
    execSync("git push -u origin feature", { cwd: workDir, stdio: "pipe" });
    const before = head(workDir);
    arm(before);

    const result = await runFlow(flowDeps(workDir, git, [], { authenticated: false }), "main");

    expect(result).toMatchObject({ status: "rebased", forcePushed: false });
    expect(claims.get("s1")).toMatchObject({ expectedSha: before });
  });

  it("says nothing about a merge when none is armed", () => {
    const prompt = buildRebaseConflictPrompt("main", [{ path: "single.ts", content: "" }]);
    expect(prompt).not.toContain("is armed at");
  });
});
