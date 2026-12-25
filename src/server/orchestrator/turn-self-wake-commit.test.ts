import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { SessionRunner, resetRunnerTurnState } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import { executeAgentTurn } from "./turn-executor.js";
import { postTurnCommit } from "./ws-handlers/post-turn.js";
import { AGENT_NOT_AUTHENTICATED_MESSAGE } from "./ws-handlers/agent-auth-handler.js";
import { interruptAgentTurn } from "./services/agent-interrupt.js";
import type { AgentId } from "../shared/types.js";
import { GitManager } from "../shared/git.js";
import { noteUserStop } from "./turn-stop-request.js";
import { FAILED_SUB_AGENTS_NOTICE } from "./account-failover-note.js";

// Allow three sequential waits to fail with their diagnostic labels before Vitest times out.
vi.setConfig({ testTimeout: 90_000 });

interface FakeAgent extends EventEmitter {
  run: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  setPermissionMode: ReturnType<typeof vi.fn>;
  sendUserMessage: ReturnType<typeof vi.fn>;
}

function makeFakeAgent(onRun?: () => void): FakeAgent {
  const agent = new EventEmitter() as FakeAgent;
  agent.run = vi.fn(() => onRun?.());
  agent.kill = vi.fn();
  agent.setPermissionMode = vi.fn();
  agent.sendUserMessage = vi.fn();
  return agent;
}

async function flush(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 0));
}

async function selfWake(agent: FakeAgent, taskId = "bg-1"): Promise<void> {
  agent.emit("event", { type: "agent_self_wake", taskId, status: "completed" });
  await flush();
  await flush();
}

// Slow git polls must not exhaust the deadline before enough attempts run; measured peak: 59.
const MIN_POLLS = 200;

// Some conditions here run git synchronously and block the event loop; the pause lets the async commit progress.
const POLL_INTERVAL_MS = 10;

async function waitFor(fn: () => boolean, label = "condition", timeoutMs = 15_000): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let polls = 0;
  for (;;) {
    if (fn()) return;
    polls += 1;
    if (polls >= MIN_POLLS && Date.now() >= deadline) break;
    await flush();
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(
    `Timed out waiting for ${label} after ${polls} polls / ${Date.now() - startedAt}ms`,
  );
}

function makeListenerDeps(sseBroadcast = vi.fn()): SystemTurnDeps["listenerDeps"] {
  return {
    sessionManager: {
      setAgentSessionId: vi.fn(),
      setLastTurnErrored: vi.fn(),
      setLastTurnOutcome: vi.fn(),
      get: vi.fn(),
      track: vi.fn(),
      touchUnlessResolved: vi.fn(),
      setMuted: vi.fn(),
      list: vi.fn().mockReturnValue([]),
      appendPendingAgentNotice: vi.fn(),
    } as never,
    chatHistoryManager: {
      replaceInProgress: vi.fn(),
      finalizeInProgress: vi.fn(),
      append: vi.fn(),
      updateLastMessage: vi.fn().mockReturnValue(null),
      indexOfMessageId: vi.fn().mockReturnValue(-1),
    } as never,
    usageManager: { record: vi.fn(), getSessionUsage: vi.fn(), getSessionTokenTotals: vi.fn() } as never,
    sseBroadcast,
    broadcastLog: vi.fn(),
    getSelectedModel: () => undefined,
  };
}

const realAutoCommit = async (sessionDir: string, summary: string) => {
  const git = new GitManager(sessionDir);
  const parentHash = await git.getHeadHash();
  const r = await git.autoCommit(summary);
  return { ...r, parentHash };
};

describe("post-turn flow for a self-woken turn", () => {
  let repoDir: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
  const gitOut = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
  const commitSubjects = (): string[] =>
    gitOut("log", "--format=%s").split("\n").filter(Boolean);

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "shi247-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    fs.writeFileSync(path.join(repoDir, "file.txt"), "base\n");
    git("add", "-A");
    git("commit", "-qm", "initial");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  function makeRealCommitTurn() {
    const gitManager = new GitManager(repoDir);
    const scan = vi.spyOn(gitManager, "scanUnpublishedCommits");
    const scheduleAutoPush = vi.fn();
    const ctx = {
      createGitManager: () => gitManager,
      chatHistoryManager: {
        updateLastMessage: vi.fn().mockReturnValue(null),
        indexOfMessageId: vi.fn().mockReturnValue(-1),
        append: vi.fn(),
      },
      sessionManager: {
        get: vi.fn().mockReturnValue({ id: "s1" }),
        getPrStatus: vi.fn().mockReturnValue(undefined),
        getSecretBlock: vi.fn().mockReturnValue(undefined),
        setSecretBlock: vi.fn(),
        setWorkspaceBlock: vi.fn().mockReturnValue(false),
      },
      scheduleAutoPush,
    } as unknown as Parameters<typeof postTurnCommit>[0];

    const headsSeen: (string | null | undefined)[] = [];
    const commitTurn: SystemTurnDeps["commitTurn"] = async (args) => {
      headsSeen.push(args.turnStartHeadHash);
      return postTurnCommit(ctx, {
        sessionDir: args.sessionDir,
        sessionId: args.sessionId,
        emit: args.emit,
        turnSummary: args.summary,
        turnStartHeadHash: args.turnStartHeadHash,
        runner: args.runner,
        ...(args.deferPushArm ? { deferPushArm: args.deferPushArm } : {}),
      });
    };
    return { commitTurn, gitManager, scan, scheduleAutoPush, headsSeen };
  }

  async function runFirstStreamingTurn(opts?: {
    onRun?: () => void;
    ensureAgentTokenFresh?: SystemTurnDeps["ensureAgentTokenFresh"];
    extraDeps?: Partial<SystemTurnDeps>;
  }) {
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(opts?.onRun);
    const scheduleAutoPush = vi.fn();
    const postTurnPrFlow = vi.fn(async () => {});
    const finalizeAgentEnv = vi.fn();
    const drainNext = vi.fn(async () => {});
    const autoCommit = vi.fn(realAutoCommit);
    let settledTurns = 0;
    runner.on("idle", () => { settledTurns += 1; });
    const messages: { type: string; [k: string]: unknown }[] = [];
    runner.on("message", (m) => messages.push(m as never));

    const sseBroadcast = vi.fn();
    const listenerDeps = makeListenerDeps(sseBroadcast);
    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit,
      scheduleAutoPush,
      postTurnPrFlow,
      finalizeAgentEnv,
      listenerDeps,
      ...(opts?.ensureAgentTokenFresh ? { ensureAgentTokenFresh: opts.ensureAgentTokenFresh } : {}),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
      ...(opts?.extraDeps ?? {}),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "kick off a background job",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext,
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    return {
      runner, agent, scheduleAutoPush, postTurnPrFlow, finalizeAgentEnv, drainNext, autoCommit,
      listenerDeps, sseBroadcast, messages,
      settledTurns: () => settledTurns,
    };
  }

  it("commits, pushes and runs the PR flow for a turn the agent started itself", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
    });

    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Backgrounding the consult" }],
    });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");
    expect(h.postTurnPrFlow).toHaveBeenCalledTimes(1);
    expect(commitSubjects()).toHaveLength(2);

    await selfWake(h.agent);
    expect(h.runner.running).toBe(true);

    fs.writeFileSync(filePath, "self-woken work\n");
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Applied the consult's fix" }],
    });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });

    await waitFor(() => h.postTurnPrFlow.mock.calls.length === 2, "wake turn post-turn flow ran");

    const subjects = commitSubjects();
    expect(subjects).toHaveLength(3);
    expect(subjects[0]).toBe("Applied the consult's fix");
    expect(gitOut("show", "HEAD:file.txt")).toBe("self-woken work\n");
    expect(gitOut("status", "--porcelain")).toBe("");
    expect(h.scheduleAutoPush).toHaveBeenCalledTimes(2);
    expect(h.finalizeAgentEnv).toHaveBeenCalledTimes(2);
    expect(h.runner.running).toBe(false);

    h.runner.dispose({ force: true });
  });

  it("drains a message queued during the self-woken turn", async () => {
    const h = await runFirstStreamingTurn();

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");
    expect(h.drainNext).toHaveBeenCalledTimes(1);

    await selfWake(h.agent);
    expect(h.runner.running).toBe(true);

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.drainNext.mock.calls.length === 2, "wake turn drained");

    h.runner.dispose({ force: true });
  });

  it("heals a self-woken turn's token quietly instead of demanding a sign-in", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
      ensureAgentTokenFresh,
    });

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");

    await selfWake(h.agent);
    expect(h.runner.running).toBe(true);

    fs.writeFileSync(filePath, "self-woken work\n");
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Applying the consult's fix" }],
    });
    h.agent.emit("auth_required");
    h.agent.emit("done", 0);

    await waitFor(() => !h.runner.running, "wake turn settled");

    expect(h.messages.filter((m) => m.type === "error")).toEqual([]);
    expect(ensureAgentTokenFresh).toHaveBeenCalledTimes(1);
    expect(h.agent.run).toHaveBeenCalledTimes(1);

    await waitFor(() => gitOut("status", "--porcelain") === "", "wake turn's edits committed");
    expect(gitOut("show", "HEAD:file.txt")).toBe("self-woken work\n");
    expect(commitSubjects()[0]).toBe("Applying the consult's fix");

    const replace = h.listenerDeps.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>;
    expect(
      replace.mock.calls.some((c) =>
        ((c[1] ?? []) as { text?: string }[]).some((r) => r.text === "Applying the consult's fix"),
      ),
    ).toBe(true);
    expect(h.listenerDeps.chatHistoryManager.finalizeInProgress).toHaveBeenCalled();

    h.runner.dispose({ force: true });
  });

  // A container runner drops the exit of the detached process, so none comes here.
  it("commits and drains a self-woken turn that fails sign-in without a repair, while the turn before is in its PR flow", async () => {
    const filePath = path.join(repoDir, "file.txt");
    let endPrFlow!: () => void;
    const firstPrFlow = new Promise<void>((resolve) => { endPrFlow = resolve; });
    const postTurnPrFlow = vi.fn(async () => { await firstPrFlow; });
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
      extraDeps: { postTurnPrFlow },
    });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "turn 1 in its PR flow");

    h.agent.emit("event", { type: "agent_self_wake", summary: "consult done" });
    fs.writeFileSync(filePath, "self-woken work\n");
    h.agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Applying the fix" }] });
    h.agent.emit("auth_required");
    expect(h.runner.running).toBe(false);
    await flush();
    // The first turn's commit is done, and this turn's is not.
    expect(h.runner.turnCommitPending).toBe(true);
    endPrFlow();

    await waitFor(() => h.drainNext.mock.calls.length === 2, "wake turn drained");
    await waitFor(() => gitOut("status", "--porcelain") === "", "wake turn's edits committed");
    expect(gitOut("show", "HEAD:file.txt")).toBe("self-woken work\n");
    expect(h.runner.running).toBe(false);
    await waitFor(() => !h.runner.agentBusy, "holds released");

    h.runner.dispose({ force: true });
  });

  it("leaves a turn alone that started while a failed self-woken turn waited for the PR flow before it", async () => {
    let endPrFlow!: () => void;
    const prFlow = new Promise<void>((resolve) => { endPrFlow = resolve; });
    const postTurnPrFlow = vi.fn(async () => { await prFlow; });
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(path.join(repoDir, "file.txt"), "turn-1 work\n"),
      extraDeps: { postTurnPrFlow },
    });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "turn 1 in its PR flow");
    h.agent.emit("event", { type: "agent_self_wake", summary: "consult done" });
    h.agent.emit("auth_required");
    // A rebase step starts here: the commit hold does not stop it.
    h.runner.running = true;
    resetRunnerTurnState(h.runner);
    endPrFlow();
    await waitFor(() => !h.runner.postTurnWorkInFlight, "lease released");
    for (let i = 0; i < 10; i++) await flush();

    expect(h.runner.running).toBe(true);
    expect(h.runner.turnCommitPending).toBe(false);
    expect(h.autoCommit).toHaveBeenCalledTimes(1);

    h.runner.dispose({ force: true });
  });

  it("holds the next turn for the commit of a self-woken turn that fails sign-in at once", async () => {
    let commits = 0;
    let endCommit!: () => void;
    const secondCommit = new Promise<void>((resolve) => { endCommit = resolve; });
    const h = await runFirstStreamingTurn({
      extraDeps: {
        autoCommit: async (dir, summary) => {
          commits += 1;
          if (commits === 2) await secondCommit;
          return realAutoCommit(dir, summary);
        },
      },
    });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1 && !h.runner.agentBusy, "turn 1 settled");

    h.agent.emit("event", { type: "agent_self_wake", summary: "consult done" });
    h.agent.emit("auth_required");
    await waitFor(() => commits === 2, "wake turn commits");
    await flush();
    expect(h.runner.turnCommitPending).toBe(true);
    endCommit();
    await waitFor(() => !h.runner.agentBusy, "holds released");
    expect(h.runner.turnCommitPending).toBe(false);

    h.runner.dispose({ force: true });
  });

  it("does not leave the killed process's background tasks behind after a quiet heal", async () => {
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const h = await runFirstStreamingTurn({ ensureAgentTokenFresh });
    // Match agent-execution's setup so the auth teardown's identity guard is reached.
    h.runner.setAgent(h.agent as never);

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");

    await selfWake(h.agent);

    h.agent.emit("event", {
      type: "agent_background_tasks",
      tasks: [{ id: "bg-1", description: "npm test" }],
    });
    expect(h.runner.backgroundWorkDescriptions).toEqual(["npm test"]);

    h.agent.emit("auth_required");
    h.agent.emit("done", 0);
    await waitFor(() => !h.runner.running, "wake turn settled");

    h.runner.isStreamingActive = true;
    expect(h.runner.backgroundWorkDescriptions).toEqual([]);

    h.runner.dispose({ force: true });
  });

  const pressStop = (runner: SessionRunner): string =>
    interruptAgentTurn(
      {
        sessionManager: { dropPendingCompactionNote: vi.fn() },
        broadcastLog: vi.fn(),
        postInterruptCommitDeps: {} as never,
      },
      runner,
    );

  type StreamingTurn = Awaited<ReturnType<typeof runFirstStreamingTurn>>;

  const accountRoute = {
    prepareAgentEnv: async () => ({ turnRoute: { kind: "account" as const, id: "acct-a" } }),
    routeProfile: () => ({ billingMode: "sub" as const, serviceId: undefined }),
    routeLabel: () => "Work account",
  };

  async function cutAdoptedTurnShort(
    extraDeps: Partial<SystemTurnDeps>,
    beforeCut?: (h: StreamingTurn) => void,
  ) {
    const filePath = path.join(repoDir, "file.txt");
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
      extraDeps: {
        ...accountRoute,
        ensureAgentTokenFresh: vi.fn().mockResolvedValue(true),
        ...extraDeps,
      },
    });
    const outcomes = h.listenerDeps.sessionManager.setLastTurnOutcome as ReturnType<typeof vi.fn>;

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");
    outcomes.mockClear();

    await selfWake(h.agent);
    fs.writeFileSync(filePath, "adopted work\n");
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Applying the consult's fix" }],
    });
    beforeCut?.(h);
    h.agent.emit("auth_required");
    h.agent.emit("done", 0);
    return { h, outcomes };
  }

  const notices = (h: { messages: { type: string; [k: string]: unknown }[] }) =>
    h.messages.filter((m) => m.type === "system_notice");

  // docs/140 Phase 6.13 — production 2026-10-11, session 83d3273c: this path ended with no
  // chat row and nothing to continue the work.
  describe("a healed sign-in that cut a CLI-started turn short", () => {
    it("continues the work with a turn of ShipIt's own, and says why the output stops", async () => {
      const recordStandDown = vi.fn(() => ({ continues: true }));
      // The continuation is a new turn: the cut one must be committed and settled before it starts.
      const stateAtContinuation: { porcelain: string; prFlows: number; running: boolean; noticed: boolean }[] = [];
      const continueAfterStandDown = vi.fn(async () => {
        stateAtContinuation.push({
          porcelain: gitOut("status", "--porcelain"),
          prFlows: h.postTurnPrFlow.mock.calls.length,
          running: h.runner.running,
          noticed: notices(h).length === 1,
        });
      });
      const { h, outcomes } = await cutAdoptedTurnShort({ recordStandDown, continueAfterStandDown });

      await waitFor(() => continueAfterStandDown.mock.calls.length === 1, "the cut turn was continued");

      expect(recordStandDown).toHaveBeenCalledWith({ sessionId: "s1", agentId: "claude", cause: "auth" });
      expect(continueAfterStandDown).toHaveBeenCalledWith("s1");
      expect(stateAtContinuation).toEqual([{ porcelain: "", prFlows: 2, running: false, noticed: true }]);
      expect(gitOut("show", "HEAD:file.txt")).toBe("adopted work\n");

      // The CLI started this turn, so there is no prompt of its own to run again.
      expect(h.agent.run).toHaveBeenCalledTimes(1);
      expect(h.messages.filter((m) => m.type === "error")).toEqual([]);

      const [notice] = notices(h);
      expect(notice).toMatchObject({ level: "info" });
      expect(notice?.message).toContain("Work account");
      const append = h.listenerDeps.chatHistoryManager.append as ReturnType<typeof vi.fn>;
      expect(append.mock.calls.map((c) => (c[1] as { text?: string }).text)).toContain(notice?.message);
      // The continuation is the turn that records how the work ended.
      expect(outcomes).not.toHaveBeenCalled();

      h.runner.dispose({ force: true });
    });

    it("records the mode the cut turn ran in, which the killed process no longer tells", async () => {
      const recordStandDown = vi.fn(() => ({ continues: false }));
      const { h } = await cutAdoptedTurnShort({ recordStandDown }, (turn) => {
        turn.runner.setAgent(turn.agent as never);
        turn.runner.appliedPermissionMode = "plan";
      });
      await waitFor(() => recordStandDown.mock.calls.length === 1, "stand-down recorded");
      expect(recordStandDown).toHaveBeenCalledWith({
        sessionId: "s1", agentId: "claude", cause: "auth", permissionMode: "plan",
      });
      h.runner.dispose({ force: true });
    });

    // The manager keeps the session and resumes it itself (docs/306-quota-continuation req 3).
    it("does not ask for a message when no credential is free to continue now", async () => {
      const continueAfterStandDown = vi.fn(async () => {});
      const { h, outcomes } = await cutAdoptedTurnShort({
        recordStandDown: () => ({ continues: false }),
        continueAfterStandDown,
      });

      await waitFor(() => !h.runner.running, "cut turn settled");
      await waitFor(() => gitOut("status", "--porcelain") === "", "cut turn's edits committed");

      const [notice, ...others] = notices(h);
      expect(others).toEqual([]);
      expect(notice).toMatchObject({ level: "warn" });
      expect(notice?.message).toContain("as soon as one of your credentials is free");
      expect(notice?.message).not.toMatch(/send a message/i);
      expect(outcomes).toHaveBeenCalledWith("s1", "errored", null);
      expect(continueAfterStandDown).not.toHaveBeenCalled();
      expect(h.agent.run).toHaveBeenCalledTimes(1);

      h.runner.dispose({ force: true });
    });

    // The 401 has already killed the process, so this Stop finds no agent to signal.
    it("does not continue a turn the user stops while the sign-in is renewed", async () => {
      let finishHeal: (healed: boolean) => void = () => {};
      const healing = new Promise<boolean>((resolve) => { finishHeal = resolve; });
      const recordStandDown = vi.fn(() => ({ continues: true }));
      const continueAfterStandDown = vi.fn(async () => {});
      const { h, outcomes } = await cutAdoptedTurnShort({
        ensureAgentTokenFresh: () => healing,
        recordStandDown,
        continueAfterStandDown,
      });
      await flush();

      expect(pressStop(h.runner)).toBe("turn");
      finishHeal(true);

      await waitFor(() => !h.runner.running, "stopped turn settled");
      await waitFor(() => gitOut("status", "--porcelain") === "", "stopped turn's edits committed");

      expect(recordStandDown).not.toHaveBeenCalled();
      expect(continueAfterStandDown).not.toHaveBeenCalled();
      expect(notices(h)).toEqual([]);
      expect(outcomes).toHaveBeenCalledWith("s1", "ok", null);

      h.runner.dispose({ force: true });
    });

    it("still commits and continues the cut turn when persisting the notice throws", async () => {
      const continueAfterStandDown = vi.fn(async () => {});
      const { h } = await cutAdoptedTurnShort(
        { recordStandDown: () => ({ continues: true }), continueAfterStandDown },
        (turn) => {
          const append = turn.listenerDeps.chatHistoryManager.append as ReturnType<typeof vi.fn>;
          append.mockImplementation((_id: string, row: { notice?: boolean }) => {
            if (row?.notice) throw new Error("sqlite is having a day");
          });
        },
      );

      await waitFor(() => continueAfterStandDown.mock.calls.length === 1, "the cut turn was continued");
      expect(gitOut("status", "--porcelain")).toBe("");
      expect(gitOut("show", "HEAD:file.txt")).toBe("adopted work\n");

      h.runner.dispose({ force: true });
    });
  });

  // The finalize writes to SQLite ahead of the commit or the retry (post-turn invariant 3).
  describe("a row finalize that throws during auth recovery", () => {
    /** Returns a reading of whether the injected failure was the call that ran. */
    const failFinalizeOnce = (h: StreamingTurn): (() => boolean) => {
      let failed = false;
      const finalize = h.listenerDeps.chatHistoryManager.finalizeInProgress as ReturnType<typeof vi.fn>;
      finalize.mockImplementationOnce(() => {
        failed = true;
        throw new Error("sqlite is having a day");
      });
      return () => failed;
    };

    async function cutDispatchedTurnShort(opts: Parameters<typeof runFirstStreamingTurn>[0]) {
      const h = await runFirstStreamingTurn(opts);
      h.agent.emit("event", {
        type: "agent_assistant",
        content: [{ type: "text", text: "Answering the prompt" }],
      });
      const finalizeFailed = failFinalizeOnce(h);
      h.agent.emit("auth_required");
      h.agent.emit("done", 0);
      return { h, finalizeFailed };
    }

    it("still commits and continues a CLI-started turn after a healed renewal", async () => {
      const continueAfterStandDown = vi.fn(async () => {});
      let finalizeFailed = (): boolean => false;
      const { h } = await cutAdoptedTurnShort(
        { recordStandDown: () => ({ continues: true }), continueAfterStandDown },
        (turn) => { finalizeFailed = failFinalizeOnce(turn); },
      );

      await waitFor(() => continueAfterStandDown.mock.calls.length === 1, "the cut turn was continued");
      expect(finalizeFailed()).toBe(true);
      expect(gitOut("status", "--porcelain")).toBe("");
      expect(h.runner.running).toBe(false);
      expect(h.messages.filter((m) => m.type === "error")).toEqual([]);

      h.runner.dispose({ force: true });
    });

    it("still commits a CLI-started turn whose renewal was refused", async () => {
      let finalizeFailed = (): boolean => false;
      const { h } = await cutAdoptedTurnShort(
        { ensureAgentTokenFresh: vi.fn().mockResolvedValue(false) },
        (turn) => { finalizeFailed = failFinalizeOnce(turn); },
      );

      await waitFor(() => !h.runner.running, "refused turn settled");
      await waitFor(() => gitOut("status", "--porcelain") === "", "refused turn's edits committed");
      expect(finalizeFailed()).toBe(true);
      // The card is posted when the recovery returns, which is after the commit.
      await waitFor(
        () => h.messages.some((m) => m.type === "error" && m.message === AGENT_NOT_AUTHENTICATED_MESSAGE),
        "sign-in card shown",
      );

      h.runner.dispose({ force: true });
    });

    it("still re-dispatches a prompt after a healed renewal", async () => {
      const { h, finalizeFailed } = await cutDispatchedTurnShort({
        ensureAgentTokenFresh: vi.fn().mockResolvedValue(true),
      });

      await waitFor(() => h.agent.run.mock.calls.length === 2, "the prompt was re-dispatched");
      expect(finalizeFailed()).toBe(true);

      h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
      await waitFor(() => !h.runner.running, "re-dispatched turn settled");
      h.runner.dispose({ force: true });
    });

    it("still retries a prompt on the next account after a refused renewal", async () => {
      const { h, finalizeFailed } = await cutDispatchedTurnShort({
        ensureAgentTokenFresh: vi.fn().mockResolvedValue(false),
        extraDeps: accountRoute,
      });

      await waitFor(() => h.agent.run.mock.calls.length === 2, "the prompt was retried");
      expect(finalizeFailed()).toBe(true);

      h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
      await waitFor(() => !h.runner.running, "retried turn settled");
      h.runner.dispose({ force: true });
    });
  });

  // A resumed CLI can announce a job its previous process left before it reads the prompt
  // (docs/235-agent-self-wake-liveness §8). The prompt is still this executor's to re-run.
  it("re-dispatches the prompt after a healed 401 when a task notice came before its answer", async () => {
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const recordStandDown = vi.fn(() => ({ continues: true }));
    const h = await runFirstStreamingTurn({ ensureAgentTokenFresh, extraDeps: { recordStandDown } });

    await selfWake(h.agent);
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Answering the prompt" }],
    });
    h.agent.emit("auth_required");
    h.agent.emit("done", 0);

    await waitFor(() => h.agent.run.mock.calls.length === 2, "the prompt was re-dispatched");
    expect(recordStandDown).not.toHaveBeenCalled();
    expect(h.messages.filter((m) => m.type === "system_notice" || m.type === "error")).toEqual([]);

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => !h.runner.running, "re-dispatched turn settled");
    h.runner.dispose({ force: true });
  });

  it("does not re-dispatch a prompt the user stops while the sign-in is renewed", async () => {
    let finishHeal: (healed: boolean) => void = () => {};
    const healing = new Promise<boolean>((resolve) => { finishHeal = resolve; });
    const h = await runFirstStreamingTurn({ ensureAgentTokenFresh: () => healing });

    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Answering the prompt" }],
    });
    h.agent.emit("auth_required");
    await flush();

    expect(pressStop(h.runner)).toBe("turn");
    finishHeal(true);

    await waitFor(() => !h.runner.running, "stopped turn settled");
    expect(h.agent.run).toHaveBeenCalledTimes(1);
    expect(h.messages.filter((m) => m.type === "error")).toEqual([]);

    h.runner.dispose({ force: true });
  });

  it("still surfaces the sign-in card on a self-woken turn when the heal is refused", async () => {
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(false);
    const h = await runFirstStreamingTurn({
      ensureAgentTokenFresh,
      extraDeps: {
        prepareAgentEnv: async () => ({ turnRoute: { kind: "account" as const, id: "acct-a" } }),
        routeProfile: () => ({ billingMode: "sub" as const, serviceId: undefined }),
      },
    });

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");

    await selfWake(h.agent);
    expect(h.runner.running).toBe(true);

    h.agent.emit("auth_required");
    h.agent.emit("done", 0);

    await waitFor(
      () => h.messages.some((m) => m.type === "error"),
      "re-auth card surfaced",
    );
    expect(ensureAgentTokenFresh).toHaveBeenCalledTimes(1);
    expect(
      h.messages.some(
        (m) => m.type === "error" && m.message === AGENT_NOT_AUTHENTICATED_MESSAGE,
      ),
    ).toBe(true);
    expect(h.agent.run).toHaveBeenCalledTimes(1);
    await waitFor(() => !h.runner.running, "wake turn settled");
    expect(h.sseBroadcast).toHaveBeenCalledWith("session_agent_finished", { sessionId: "s1" });

    h.runner.dispose({ force: true });
  });

  it("does not re-dispatch a CLI-started turn whose quota limit leaves no credential free", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const markSessionAccountExhausted = vi.fn();
    const continueAfterStandDown = vi.fn(async () => {});
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
      extraDeps: {
        prepareAgentEnv: async () => ({ turnRoute: { kind: "account" as const, id: "acct-a" } }),
        routeProfile: () => ({ billingMode: "sub" as const, serviceId: undefined }),
        routeLabel: () => "Work account",
        recordStandDown: () => ({ continues: false }),
        continueAfterStandDown,
      },
    });
    (h.listenerDeps as { markSessionAccountExhausted?: unknown }).markSessionAccountExhausted =
      markSessionAccountExhausted;

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");
    expect(commitSubjects()).toHaveLength(2);

    await selfWake(h.agent);
    expect(h.runner.running).toBe(true);
    fs.writeFileSync(filePath, "adopted work\n");
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "You've hit your session limit · resets 6:40pm (UTC)" }],
    });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });

    await waitFor(
      () => h.agent.run.mock.calls.length > 1 || h.messages.some((m) => m.type === "system_notice"),
      "the adopted turn's quota refusal was handled",
    );

    expect(h.agent.run).toHaveBeenCalledTimes(1);

    await waitFor(() => h.postTurnPrFlow.mock.calls.length === 2, "adopted turn post-turn flow ran");

    const notice = h.messages.find((m) => m.type === "system_notice");
    expect(notice?.message).toContain("Work account is out of quota");
    expect(notice?.message).toContain("will continue this work as soon as one of your credentials is free");
    expect(continueAfterStandDown).not.toHaveBeenCalled();
    const append = h.listenerDeps.chatHistoryManager.append as ReturnType<typeof vi.fn>;
    expect(
      append.mock.calls.some((c) =>
        typeof (c[1] as { text?: string })?.text === "string"
        && (c[1] as { text: string }).text.includes("Work account is out of quota"),
      ),
    ).toBe(true);

    const subjects = commitSubjects();
    expect(subjects).toHaveLength(3);
    expect(subjects[0]).toBe("Agent turn");
    expect(gitOut("show", "HEAD:file.txt")).toBe("adopted work\n");
    expect(gitOut("status", "--porcelain")).toBe("");

    expect(markSessionAccountExhausted).toHaveBeenCalledWith("s1", expect.any(Number), "acct-a");

    await waitFor(() => !h.runner.running, "adopted turn settled");
    h.runner.dispose({ force: true });
  });

  it("continues a CLI-started turn on another credential when one is free", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const recordStandDown = vi.fn(() => ({ continues: true }));
    // The continuation is a new turn: this one must be committed and settled before it starts.
    const stateAtContinuation: { porcelain: string; prFlows: number; running: boolean; parked: unknown[][] }[] = [];
    const continueAfterStandDown = vi.fn(async () => {
      stateAtContinuation.push({
        porcelain: gitOut("status", "--porcelain"),
        prFlows: h.postTurnPrFlow.mock.calls.length,
        running: h.runner.running,
        parked: [...vi.mocked(h.listenerDeps.sessionManager.appendPendingAgentNotice).mock.calls],
      });
    });

    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
      extraDeps: {
        prepareAgentEnv: async () => ({ turnRoute: { kind: "account" as const, id: "acct-a" } }),
        routeProfile: () => ({ billingMode: "sub" as const, serviceId: undefined }),
        routeLabel: () => "Work account",
        recordStandDown,
        continueAfterStandDown,
      },
    });

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");

    await selfWake(h.agent);
    fs.writeFileSync(filePath, "adopted work\n");
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "You've hit your session limit · resets 6:40pm (UTC)" }],
    });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });

    await waitFor(
      () => continueAfterStandDown.mock.calls.length === 1,
      "the stood-down session was continued",
    );

    expect(recordStandDown).toHaveBeenCalledWith({
      sessionId: "s1",
      agentId: "claude",
      benchedRouteId: "acct-a",
    });
    expect(continueAfterStandDown).toHaveBeenCalledWith("s1");
    // planning#712 — parked before the continuation, so its prompt carries the note.
    expect(stateAtContinuation).toEqual([{
      porcelain: "", prFlows: 2, running: false, parked: [["s1", FAILED_SUB_AGENTS_NOTICE]],
    }]);

    const notice = h.messages.find((m) => m.type === "system_notice");
    expect(notice?.message).toContain("Work account is out of quota");
    expect(notice?.message).toContain("is continuing this work on another credential");

    // The stood-down turn's own work still lands, under a subject that is not the quota notice.
    const subjects = commitSubjects();
    expect(subjects).toHaveLength(3);
    expect(subjects[0]).toBe("Agent turn");
    expect(gitOut("show", "HEAD:file.txt")).toBe("adopted work\n");

    h.runner.dispose({ force: true });
  });

  // The same refusal can arrive as an adapter error instead of a result; both are terminal.
  it("continues a CLI-started turn whose quota refusal arrives as an adapter error", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const markSessionAccountExhausted = vi.fn();
    const recordStandDown = vi.fn(() => ({ continues: true }));
    const continueAfterStandDown = vi.fn(async () => {});
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
      extraDeps: {
        prepareAgentEnv: async () => ({ turnRoute: { kind: "account" as const, id: "acct-a" } }),
        routeProfile: () => ({ billingMode: "sub" as const, serviceId: undefined }),
        routeLabel: () => "Work account",
        recordStandDown,
        continueAfterStandDown,
      },
    });
    (h.listenerDeps as { markSessionAccountExhausted?: unknown }).markSessionAccountExhausted =
      markSessionAccountExhausted;

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");

    await selfWake(h.agent);
    fs.writeFileSync(filePath, "adopted work\n");
    h.agent.emit("error", new Error("Claude AI usage limit reached · resets 6:40pm (UTC)"));

    await waitFor(
      () => continueAfterStandDown.mock.calls.length === 1,
      "the errored adopted turn was continued",
    );

    expect(h.agent.run).toHaveBeenCalledTimes(1);
    // Nothing else stamps the bench on this path, so the notice's promise would be false.
    expect(markSessionAccountExhausted).toHaveBeenCalledWith("s1", expect.any(Number), "acct-a");
    expect(recordStandDown).toHaveBeenCalledWith({
      sessionId: "s1",
      agentId: "claude",
      benchedRouteId: "acct-a",
    });
    const notice = h.messages.find((m) => m.type === "system_notice");
    expect(notice?.message).toContain("Work account is out of quota");

    await waitFor(() => gitOut("status", "--porcelain") === "", "errored turn's edits committed");
    expect(gitOut("show", "HEAD:file.txt")).toBe("adopted work\n");

    h.runner.dispose({ force: true });
  });

  it("does not promise an account move to a CLI-started turn billed to a metered key", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
      extraDeps: {
        prepareAgentEnv: async () => ({ turnRoute: { kind: "string" as const, id: "key-a" } }),
        routeProfile: () => ({ billingMode: "key" as const, serviceId: "xai" }),
        routeLabel: () => "My API key",
      },
    });

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");

    await selfWake(h.agent);
    fs.writeFileSync(filePath, "adopted work\n");
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "You've hit your session limit · resets 6:40pm (UTC)" }],
    });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });

    await waitFor(() => h.postTurnPrFlow.mock.calls.length === 2, "adopted turn post-turn flow ran");

    expect(h.messages.filter((m) => m.type === "system_notice")).toEqual([]);
    expect(h.listenerDeps.sessionManager.appendPendingAgentNotice).not.toHaveBeenCalled();
    expect(h.agent.run).toHaveBeenCalledTimes(1);
    expect(commitSubjects()[0]).toBe("Agent turn");
    expect(gitOut("show", "HEAD:file.txt")).toBe("adopted work\n");

    await waitFor(() => !h.runner.running, "adopted turn settled");
    h.runner.dispose({ force: true });
  });

  it("still commits the adopted turn when persisting the quota notice throws", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
      extraDeps: {
        prepareAgentEnv: async () => ({ turnRoute: { kind: "account" as const, id: "acct-a" } }),
        routeProfile: () => ({ billingMode: "sub" as const, serviceId: undefined }),
        routeLabel: () => "Work account",
      },
    });

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");

    const append = h.listenerDeps.chatHistoryManager.append as ReturnType<typeof vi.fn>;
    append.mockImplementation((_id: string, row: { text?: string }) => {
      if (row?.text?.includes("is out of quota")) throw new Error("sqlite is having a day");
    });

    await selfWake(h.agent);
    fs.writeFileSync(filePath, "adopted work\n");
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "You've hit your session limit · resets 6:40pm (UTC)" }],
    });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });

    await waitFor(() => h.postTurnPrFlow.mock.calls.length === 2, "adopted turn post-turn flow ran");
    expect(gitOut("status", "--porcelain")).toBe("");
    expect(gitOut("show", "HEAD:file.txt")).toBe("adopted work\n");
    expect(commitSubjects()[0]).toBe("Agent turn");
    expect(h.scheduleAutoPush).toHaveBeenCalledTimes(2);

    await waitFor(() => !h.runner.running, "adopted turn settled");
    h.runner.dispose({ force: true });
  });

  it("keeps the limit notice out of the commit even when a second turn is adopted first", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
      extraDeps: {
        prepareAgentEnv: async () => ({ turnRoute: { kind: "account" as const, id: "acct-a" } }),
        routeProfile: () => ({ billingMode: "sub" as const, serviceId: undefined }),
        routeLabel: () => "Work account",
      },
    });

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");

    await selfWake(h.agent);
    fs.writeFileSync(filePath, "adopted work\n");

    let releaseDrain: () => void = () => {};
    const parked = new Promise<void>((r) => { releaseDrain = r; });
    let drainEntered: () => void = () => {};
    const inDrain = new Promise<void>((r) => { drainEntered = r; });
    h.drainNext.mockImplementation(async () => { drainEntered(); await parked; });

    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "You've hit your session limit · resets 6:40pm (UTC)" }],
    });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await inDrain;

    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Picking up where I left off" }],
    });
    await flush();
    expect(h.runner.turnSummary).toBe("Picking up where I left off");
    releaseDrain();

    await waitFor(() => h.postTurnPrFlow.mock.calls.length === 2, "first adopted turn committed");
    expect(commitSubjects()[0]).toBe("Agent turn");
    expect(gitOut("show", "HEAD:file.txt")).toBe("adopted work\n");

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => !h.runner.running, "second adopted turn settled");
    h.runner.dispose({ force: true });
  });

  it("does not re-dispatch when the 401 lands before the re-arm has settled", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));
    const messages: { type: string; [k: string]: unknown }[] = [];
    runner.on("message", (m) => messages.push(m as never));
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);

    let releasePr: () => void = () => {};
    let signalPrEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releasePr = r; });
    const prEntered = new Promise<void>((r) => { signalPrEntered = r; });
    let prCalls = 0;
    const postTurnPrFlow = vi.fn(async () => {
      prCalls += 1;
      if (prCalls === 1) {
        signalPrEntered();
        await parked;
      }
    });

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: realAutoCommit,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow,
      ensureAgentTokenFresh,
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "do the thing",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext: vi.fn(async () => {}),
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await prEntered;

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Reading the consult" }],
    });
    await flush();
    expect(runner.running).toBe(true);
    fs.writeFileSync(filePath, "adopted work\n");

    agent.emit("auth_required");
    agent.emit("done", 0);
    await flush();
    releasePr();

    await waitFor(() => !runner.running, "adopted turn settled");
    expect(agent.run).toHaveBeenCalledTimes(1);
    expect(ensureAgentTokenFresh).toHaveBeenCalledTimes(1);
    expect(messages.filter((m) => m.type === "error")).toEqual([]);
    await waitFor(() => gitOut("status", "--porcelain") === "", "adopted turn's edits committed");
    expect(gitOut("show", "HEAD:file.txt")).toBe("adopted work\n");

    runner.dispose({ force: true });
  });

  it("ignores a mid-turn task notification and runs the post-turn flow exactly once", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "mid-turn work\n"),
    });

    await selfWake(h.agent);

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "post-turn flow settled");
    await flush();
    await flush();

    expect(h.postTurnPrFlow).toHaveBeenCalledTimes(1);
    expect(h.autoCommit).toHaveBeenCalledTimes(1);
    expect(h.drainNext).toHaveBeenCalledTimes(1);
    expect(commitSubjects()).toHaveLength(2);

    h.runner.dispose({ force: true });
  });

  it("still commits the wake turn when the wake lands mid post-turn flow", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));

    let releaseDrain: () => void = () => {};
    let signalDrainEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releaseDrain = r; });
    const drainEntered = new Promise<void>((r) => { signalDrainEntered = r; });
    let drainCalls = 0;
    const drainNext = vi.fn(async () => {
      drainCalls += 1;
      if (drainCalls === 1) {
        signalDrainEntered();
        await parked;
      }
    });
    const postTurnPrFlow = vi.fn(async () => {});

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: realAutoCommit,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow,
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "kick off a background job",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext,
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await drainEntered;

    agent.emit("event", { type: "agent_self_wake", taskId: "bg-1" });
    await flush();
    expect(runner.running).toBe(true);
    releaseDrain();
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "turn 1 committed");
    await flush();
    await flush();

    fs.writeFileSync(filePath, "self-woken work\n");
    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Wake turn edit" }],
    });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });

    await waitFor(() => postTurnPrFlow.mock.calls.length === 2, "wake turn post-turn flow ran");
    expect(commitSubjects()).toHaveLength(3);
    expect(gitOut("show", "HEAD:file.txt")).toBe("self-woken work\n");

    runner.dispose({ force: true });
  });

  it("commits a turn the CLI started on its own after acking a late live steer", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
    });

    h.runner.steeredMessages = [
      { afterGroupIndex: 1, text: "rename the folder too", assembledPrompt: "rename the folder too" },
    ];
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Both done." }],
    });
    h.agent.emit("event", { type: "agent_user_replay", text: "rename the folder too" });
    expect(h.runner.steeredMessages[0].delivered).toBe(true);

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");
    expect(commitSubjects()).toHaveLength(2);
    expect(h.runner.running).toBe(false);
    expect(h.runner.queueLength).toBe(0);

    h.agent.emit("event", { type: "agent_init", agentId: "claude", sessionId: "agent-sid" });
    await flush();
    expect(h.runner.running).toBe(false);

    fs.writeFileSync(filePath, "steered work\n");
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Renamed the folder" }],
    });
    await flush();
    await flush();
    expect(h.runner.running).toBe(true);
    expect(h.runner.chatMessageGroups.map((g) => g.text)).toEqual(["Renamed the folder"]);

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });

    await waitFor(() => h.postTurnPrFlow.mock.calls.length === 2, "cli-started turn post-turn flow ran");
    const subjects = commitSubjects();
    expect(subjects).toHaveLength(3);
    expect(subjects[0]).toBe("Renamed the folder");
    expect(gitOut("show", "HEAD:file.txt")).toBe("steered work\n");
    expect(gitOut("status", "--porcelain")).toBe("");
    expect(h.scheduleAutoPush).toHaveBeenCalledTimes(2);
    expect(h.runner.running).toBe(false);

    h.runner.dispose({ force: true });
  });

  it("does not adopt a bare post-result init (the set_permission_mode control response)", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "turn-1 work\n"),
    });

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "turn 1 post-turn flow settled");
    expect(h.runner.running).toBe(false);

    h.agent.emit("event", { type: "agent_init", agentId: "claude", sessionId: "agent-sid" });
    await flush();
    await flush();

    expect(h.runner.running).toBe(false);
    expect(h.postTurnPrFlow).toHaveBeenCalledTimes(1);

    h.runner.dispose({ force: true });
  });

  it("does not adopt a backend that cannot start its own turns (Codex's late final text)", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));
    const drainNext = vi.fn(async () => {});
    let settledTurns = 0;
    runner.on("idle", () => { settledTurns += 1; });

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: realAutoCommit,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow: vi.fn(async () => {}),
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "codex" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "do the thing",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext,
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "." }],
    });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => settledTurns === 1, "turn 1 settled");

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Renamed the folder" }],
      isStreamCompletion: true,
    });
    await flush();
    await flush();

    expect(runner.running).toBe(false);
    expect(settledTurns).toBe(1);
    expect(drainNext).toHaveBeenCalledTimes(1);
    expect(commitSubjects()).toHaveLength(2);

    runner.dispose({ force: true });
  });

  it("ignores mid-turn output and a backgrounded subagent's output after the result", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(filePath, "mid-turn work\n"),
    });

    h.agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Working on it" }],
    });
    await flush();
    expect(h.runner.running).toBe(true);

    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => h.settledTurns() === 1, "post-turn flow settled");

    h.agent.emit("event", {
      type: "agent_assistant",
      parentToolUseId: "task-1",
      content: [{ type: "text", text: "subagent still going" }],
    });
    await flush();
    await flush();

    expect(h.runner.running).toBe(false);
    expect(h.postTurnPrFlow).toHaveBeenCalledTimes(1);
    expect(h.autoCommit).toHaveBeenCalledTimes(1);
    expect(h.drainNext).toHaveBeenCalledTimes(1);
    expect(commitSubjects()).toHaveLength(2);

    h.runner.dispose({ force: true });
  });

  it("does not clear running or drain when a CLI-started turn was adopted mid-sequence", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));

    let releaseSync: () => void = () => {};
    let signalSyncEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releaseSync = r; });
    const syncEntered = new Promise<void>((r) => { signalSyncEntered = r; });
    const finalizeAgentEnv = vi.fn(async () => {
      signalSyncEntered();
      await parked;
    });
    const drainNext = vi.fn(async () => {});

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: realAutoCommit,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow: vi.fn(async () => {}),
      finalizeAgentEnv,
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "do the thing",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext,
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await syncEntered;

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Renamed the folder" }],
    });
    await flush();
    expect(runner.running).toBe(true);

    releaseSync();
    await flush();
    await flush();
    await flush();

    expect(runner.running).toBe(true);
    expect(drainNext).not.toHaveBeenCalled();

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => drainNext.mock.calls.length === 1, "adopted turn drained");
    expect(runner.running).toBe(false);

    runner.dispose({ force: true });
  });

  // Early adopted edits can enter the predecessor's commit; attribution differs, but work survives.
  it("runs the post-turn flow for an adopted turn that finishes before the re-arm settles", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));

    let releaseDrain: () => void = () => {};
    let signalDrainEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releaseDrain = r; });
    const drainEntered = new Promise<void>((r) => { signalDrainEntered = r; });
    let drainCalls = 0;
    const drainNext = vi.fn(async () => {
      drainCalls += 1;
      if (drainCalls === 1) {
        signalDrainEntered();
        await parked;
      }
    });
    let settledTurns = 0;
    runner.on("idle", () => { settledTurns += 1; });

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: realAutoCommit,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow: vi.fn(async () => {}),
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "do the thing",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext,
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Both done." }],
    });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await drainEntered;

    fs.writeFileSync(filePath, "steered work\n");
    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Renamed the folder" }],
    });
    await flush();
    expect(runner.running).toBe(true);
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await flush();

    releaseDrain();

    await waitFor(() => drainCalls === 2, "adopted turn drained for itself");
    await waitFor(() => settledTurns === 2, "adopted turn settled");
    expect(runner.running).toBe(false);

    expect(commitSubjects()[0]).toBe("Both done.");
    expect(gitOut("show", "HEAD:file.txt")).toBe("steered work\n");
    expect(gitOut("status", "--porcelain")).toBe("");

    runner.dispose({ force: true });
  });

  it("commits AND finalizes an adopted turn that crashes while the re-arm is pending", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));

    let releasePr: () => void = () => {};
    let signalPrEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releasePr = r; });
    const prEntered = new Promise<void>((r) => { signalPrEntered = r; });
    let prCalls = 0;
    const postTurnPrFlow = vi.fn(async () => {
      prCalls += 1;
      if (prCalls === 1) {
        signalPrEntered();
        await parked;
      }
    });

    const listenerDeps = makeListenerDeps();
    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: realAutoCommit,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow,
      listenerDeps,
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "do the thing",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext: vi.fn(async () => {}),
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Both done." }],
    });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await prEntered;
    const finalizedBefore = (listenerDeps.chatHistoryManager.finalizeInProgress as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(gitOut("status", "--porcelain")).toBe("");

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Renaming the folder" }],
    });
    await flush();
    expect(runner.running).toBe(true);
    fs.writeFileSync(filePath, "steered work\n");
    agent.emit("done", 137);
    await flush();

    releasePr();

    await waitFor(() => gitOut("status", "--porcelain") === "", "adopted turn's edits committed");
    expect(gitOut("show", "HEAD:file.txt")).toBe("steered work\n");
    expect(commitSubjects()[0]).toBe("Renaming the folder");
    await waitFor(() => !runner.running, "session settled after the crash");

    const finalize = listenerDeps.chatHistoryManager.finalizeInProgress as ReturnType<typeof vi.fn>;
    expect(finalize.mock.calls.length).toBeGreaterThan(finalizedBefore);
    const replace = listenerDeps.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>;
    const lastRows = replace.mock.calls[replace.mock.calls.length - 1]?.[1] as { text?: string }[];
    expect(lastRows.map((r) => r.text)).toContain("Renaming the folder");

    runner.dispose({ force: true });
  });

  it("commits an adopted turn that errors while the re-arm is pending", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));

    let releasePr: () => void = () => {};
    let signalPrEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releasePr = r; });
    const prEntered = new Promise<void>((r) => { signalPrEntered = r; });
    let prCalls = 0;
    const postTurnPrFlow = vi.fn(async () => {
      prCalls += 1;
      if (prCalls === 1) {
        signalPrEntered();
        await parked;
      }
    });

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: realAutoCommit,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow,
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "do the thing",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext: vi.fn(async () => {}),
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Both done." }],
    });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await prEntered;
    expect(gitOut("status", "--porcelain")).toBe("");

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Renaming the folder" }],
    });
    await flush();
    expect(runner.running).toBe(true);
    fs.writeFileSync(filePath, "steered work\n");
    agent.emit("error", new Error("worker agent_error"));
    await flush();

    releasePr();

    await waitFor(() => gitOut("status", "--porcelain") === "", "errored adopted turn's edits committed");
    expect(gitOut("show", "HEAD:file.txt")).toBe("steered work\n");
    expect(commitSubjects()[0]).toBe("Renaming the folder");

    runner.dispose({ force: true });
  });

  it("re-checks ownership after the queued-turn commit before draining", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));
    const drainNext = vi.fn(async () => {});

    runner.enqueue({ text: "next please", execution: "interactive" });

    let releaseCommit: () => void = () => {};
    let signalCommitEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releaseCommit = r; });
    const commitEntered = new Promise<void>((r) => { signalCommitEntered = r; });
    let commits = 0;
    const autoCommit = vi.fn(async (dir: string, summary: string) => {
      commits += 1;
      if (commits === 1) {
        signalCommitEntered();
        await parked;
      }
      return realAutoCommit(dir, summary);
    });

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow: vi.fn(async () => {}),
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "do the thing",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext,
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await commitEntered;

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Renamed the folder" }],
    });
    await flush();
    expect(runner.running).toBe(true);

    releaseCommit();
    await waitFor(() => commitSubjects().length === 2, "turn 1's queued-turn commit landed");
    await flush();
    await flush();

    expect(drainNext).not.toHaveBeenCalled();
    expect(runner.running).toBe(true);
    expect(runner.queueLength).toBe(1);

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => drainNext.mock.calls.length === 1, "queued turn drained after the adopted turn");

    runner.dispose({ force: true });
  });

  it("does not re-arm a non-streaming turn", async () => {
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent();
    const drainNext = vi.fn(async () => {});
    const autoCommit = vi.fn(realAutoCommit);

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit,
      scheduleAutoPush: vi.fn(),
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "one-shot",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext,
      emit: () => {},
      useStreaming: false,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn started");

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => drainNext.mock.calls.length === 1, "drained at agent_result");

    await selfWake(agent);
    agent.emit("done", 0);
    await flush();
    await flush();

    expect(drainNext).toHaveBeenCalledTimes(1);
    expect(autoCommit).toHaveBeenCalledTimes(1);

    runner.dispose({ force: true });
  });

  it("clears the latched running flag when a task notification lands after a one-shot turn's result", async () => {
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent();
    const sseBroadcast = vi.fn();
    let idleSignals = 0;
    runner.on("idle", () => { idleSignals += 1; });

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: vi.fn(realAutoCommit),
      scheduleAutoPush: vi.fn(),
      listenerDeps: makeListenerDeps(sseBroadcast),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "one-shot",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext: vi.fn(async () => {}),
      emit: () => {},
      useStreaming: false,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn started");

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await flush();
    expect(runner.running).toBe(false);

    await selfWake(agent);
    expect(runner.running).toBe(true);

    agent.emit("done", 0);

    await waitFor(() => !runner.running, "one-shot turn settled idle");
    await waitFor(
      () => sseBroadcast.mock.calls.some(
        ([type, payload]) => type === "session_agent_finished"
          && (payload as { sessionId: string }).sessionId === "s1",
      ),
      "finished SSE broadcast",
    );
    await waitFor(() => idleSignals === 1, "idle signalled");

    runner.dispose({ force: true });
  });

  it("drains a message queued during the latched phantom turn", async () => {
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent();
    const drainNext = vi.fn(async () => { runner.dequeue(); });

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: vi.fn(realAutoCommit),
      scheduleAutoPush: vi.fn(),
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "one-shot",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext,
      emit: () => {},
      useStreaming: false,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn started");

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => drainNext.mock.calls.length === 1, "drained at agent_result");

    await selfWake(agent);
    expect(runner.running).toBe(true);
    runner.enqueue({ text: "and now do the other thing", execution: "interactive" });

    agent.emit("done", 0);

    await waitFor(() => drainNext.mock.calls.length === 2, "queued message drained after the unlatch");
    expect(runner.queueLength).toBe(0);

    runner.dispose({ force: true });
  });

  // planning#644 — a one-shot `done` can arrive after the result's drain started a successor,
  // which holds `running` through its setup before it installs an agent of its own.
  it("leaves a successor still in setup running when the predecessor's done arrives late", async () => {
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent();
    let idleSignals = 0;
    runner.on("idle", () => { idleSignals += 1; });
    // As drainNextQueuedMessage does: the entry is claimed before the successor's setup.
    const drainNext = vi.fn(async () => {
      runner.dequeue();
      runner.running = true;
    });

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: vi.fn(realAutoCommit),
      scheduleAutoPush: vi.fn(),
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    runner.setAgent(agent as never);
    runner.enqueue({ text: "first queued", execution: "interactive" });
    runner.enqueue({ text: "second queued", execution: "interactive" });
    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "one-shot",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext,
      emit: () => {},
      useStreaming: false,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn started");

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => drainNext.mock.calls.length === 1, "successor claimed at agent_result");

    agent.emit("done", 0);
    await waitFor(() => !runner.postTurnWorkInFlight, "predecessor's teardown finished");

    expect(runner.running).toBe(true);
    expect(drainNext).toHaveBeenCalledTimes(1);
    expect(runner.queueLength).toBe(1);
    expect(idleSignals).toBe(0);

    runner.dispose({ force: true });
  });

  // docs/235 §9. The event orders below are the CLI's own, measured on 2.1.284.
  describe("background jobs a one-shot process stops at its exit", () => {
    const BUILD = { id: "b1", type: "local_bash", description: "npm run build" };
    const RENDER = { id: "b2", type: "local_bash", description: "node render.js" };

    async function startTurn(over: { deliveryId?: string } = {}) {
      const runner = new SessionRunner({
        sessionId: "s1",
        sessionDir: repoDir,
        defaultAgentId: "claude" as AgentId,
      });
      const agent = makeFakeAgent(() => fs.writeFileSync(path.join(repoDir, "file.txt"), "work\n"));
      const order: string[] = [];
      runner.on("idle", () => { order.push("idle"); });
      let heldAtReport: boolean | undefined;
      const reportStoppedBackgroundJobs = vi.fn(async () => {
        order.push("report");
        heldAtReport = runner.postTurnWorkInFlight;
      });
      const deps: SystemTurnDeps = {
        agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
        autoCommit: vi.fn(async (dir: string, summary: string) => {
          const result = await realAutoCommit(dir, summary);
          order.push("commit");
          return result;
        }),
        scheduleAutoPush: vi.fn(),
        listenerDeps: makeListenerDeps(),
        buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
        reportStoppedBackgroundJobs,
      };
      await executeAgentTurn(runner, deps, agent as never, {
        agentId: "claude" as AgentId,
        sessionId: "s1",
        prompt: "p",
        userText: "merge wake",
        emitUserEcho: false,
        persistUserMessage: vi.fn(),
        isNewSession: false,
        turnStartHeadHash: null,
        drainNext: vi.fn(async () => {}),
        emit: () => {},
        useStreaming: false,
        automatic: true,
        onTurnComplete: () => { order.push("settled"); },
        ...(over.deliveryId !== undefined ? { deliveryId: over.deliveryId } : {}),
      });
      await waitFor(() => agent.run.mock.calls.length === 1, "turn started");
      const tasks = (...list: typeof BUILD[]): void => {
        agent.emit("event", { type: "agent_background_tasks", tasks: list });
      };
      const result = async (): Promise<void> => {
        agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
        await flush();
      };
      const notify = async (taskId: string, status: string): Promise<void> => {
        agent.emit("event", { type: "agent_self_wake", taskId, status });
        await flush();
      };
      // The report runs after the hold is released, so give it the ticks it needs.
      const exit = async (): Promise<void> => {
        agent.emit("done", 0);
        await waitFor(() => !runner.postTurnWorkInFlight, "teardown finished");
        await flush();
        await flush();
      };
      return {
        runner, agent, order, reportStoppedBackgroundJobs, tasks, result, notify, exit,
        heldAtReport: () => heldAtReport,
      };
    }

    it("reports them last of all, after the commit, the idle signal and the settlement", async () => {
      const h = await startTurn({ deliveryId: "merge-watch:7" });

      h.tasks(BUILD);
      await h.result();
      h.tasks();
      await h.notify("b1", "stopped");
      await h.exit();

      expect(h.reportStoppedBackgroundJobs).toHaveBeenCalledTimes(1);
      expect(h.reportStoppedBackgroundJobs).toHaveBeenCalledWith({
        sessionId: "s1",
        jobs: ["npm run build"],
        deliveryId: "merge-watch:7",
        mayWake: true,
      });
      expect(h.order).toEqual(["commit", "idle", "settled", "report"]);
      expect(h.heldAtReport()).toBe(false);

      h.runner.dispose({ force: true });
    });

    it("reports a job that ended mid-turn as nothing, and the ones still running by name", async () => {
      const h = await startTurn();

      h.tasks(BUILD, RENDER);
      h.tasks(RENDER);
      await h.result();
      await h.exit();

      expect(h.reportStoppedBackgroundJobs).toHaveBeenCalledWith(
        expect.objectContaining({ jobs: ["node render.js"] }),
      );

      h.runner.dispose({ force: true });
    });

    it("does not report a job that completed before the process exited", async () => {
      const h = await startTurn();

      h.tasks(BUILD);
      await h.result();
      h.tasks();
      await h.notify("b1", "completed");
      await h.exit();

      expect(h.reportStoppedBackgroundJobs).not.toHaveBeenCalled();

      h.runner.dispose({ force: true });
    });

    // §8: the resumed process first closes the notice of a job its predecessor left. That
    // job was this wake's subject; only the jobs of the turn itself are reported.
    it("reports only this turn's jobs when the turn opens with the previous process's notice", async () => {
      const h = await startTurn();

      await h.notify("old-job", "stopped");
      h.tasks(RENDER);
      await h.result();
      await h.exit();

      expect(h.reportStoppedBackgroundJobs).toHaveBeenCalledTimes(1);
      expect(h.reportStoppedBackgroundJobs).toHaveBeenCalledWith(
        expect.objectContaining({ jobs: ["node render.js"] }),
      );

      h.runner.dispose({ force: true });
    });

    it("reads the jobs again at the result of the turn the CLI starts for a finished job", async () => {
      const h = await startTurn();

      h.tasks(BUILD, RENDER);
      await h.result();
      h.tasks(RENDER);
      await h.notify("b1", "completed");
      h.tasks();
      await h.notify("b2", "failed");
      await h.result();
      await h.exit();

      expect(h.reportStoppedBackgroundJobs).not.toHaveBeenCalled();

      h.runner.dispose({ force: true });
    });

    it("does not report work that the user's Stop ended before the result", async () => {
      const h = await startTurn();

      h.tasks(BUILD);
      noteUserStop(h.runner);
      await h.result();
      await h.exit();

      expect(h.reportStoppedBackgroundJobs).not.toHaveBeenCalled();

      h.runner.dispose({ force: true });
    });

    // The stopped process sends its notification, and adopting that as a turn starts a new
    // Stop record. The Stop must be read before that.
    it("does not report when the Stop comes after the result, through the notification it causes", async () => {
      const h = await startTurn();

      h.tasks(BUILD);
      await h.result();
      noteUserStop(h.runner);
      // No task-list event first: the notification must be what the latch reads.
      await h.notify("b1", "stopped");
      await h.exit();

      expect(h.reportStoppedBackgroundJobs).not.toHaveBeenCalled();

      h.runner.dispose({ force: true });
    });

    it("does not report when a Stop after the result ends the process with no further event", async () => {
      const h = await startTurn();

      h.tasks(BUILD);
      await h.result();
      noteUserStop(h.runner);
      await h.exit();

      expect(h.reportStoppedBackgroundJobs).not.toHaveBeenCalled();

      h.runner.dispose({ force: true });
    });

    // A container runner drops the `done` of a displaced process, so displacement reports.
    // The displaced turn's work can be uncommitted, so that report may start no turn.
    it("reports a displaced process once, and lets that report start no turn", async () => {
      const h = await startTurn();

      h.tasks(BUILD);
      await h.result();
      // As a drain does: the successor claims the runner before it installs its agent.
      h.runner.running = true;
      h.agent.emit("superseded");
      await flush();
      await flush();

      expect(h.reportStoppedBackgroundJobs).toHaveBeenCalledTimes(1);
      expect(h.reportStoppedBackgroundJobs).toHaveBeenCalledWith(
        expect.objectContaining({ jobs: ["npm run build"], mayWake: false }),
      );

      await h.exit();
      expect(h.reportStoppedBackgroundJobs).toHaveBeenCalledTimes(1);

      h.runner.dispose({ force: true });
    });

    // A local runner still delivers the later events of a displaced process. One of its
    // jobs ends, the CLI runs a turn of its own, and that turn's result must not make a
    // second report, which would be free to start a turn.
    it("takes no new reading from a process that was displaced", async () => {
      const h = await startTurn();

      h.tasks(BUILD, RENDER);
      await h.result();
      h.runner.running = true;
      h.agent.emit("superseded");
      await flush();
      await flush();
      expect(h.reportStoppedBackgroundJobs).toHaveBeenCalledTimes(1);

      h.tasks(RENDER);
      await h.notify("b1", "completed");
      await h.result();
      await h.exit();

      expect(h.reportStoppedBackgroundJobs).toHaveBeenCalledTimes(1);

      h.runner.dispose({ force: true });
    });
  });

  it("gives an adopted turn its own turn-start head, so a no-op wake neither re-scans nor re-pushes", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));

    const { commitTurn, gitManager, scan, scheduleAutoPush, headsSeen } = makeRealCommitTurn();

    let settledTurns = 0;
    runner.on("idle", () => { settledTurns += 1; });

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: realAutoCommit,
      commitTurn,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow: vi.fn(async () => {}),
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    const headBeforeTurn1 = gitOut("rev-parse", "HEAD").trim();

    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "kick off a background job",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: headBeforeTurn1,
      readTurnStartHeadHash: () => gitManager.getHeadHash(),
      drainNext: vi.fn(async () => {}),
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Backgrounding the consult" }],
    });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => settledTurns === 1, "turn 1 post-turn flow settled");
    const headAfterTurn1 = gitOut("rev-parse", "HEAD").trim();
    expect(headAfterTurn1).not.toBe(headBeforeTurn1);
    expect(scheduleAutoPush).toHaveBeenCalledTimes(1);
    scan.mockClear();

    await selfWake(agent);
    expect(runner.running).toBe(true);
    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "The reviewer found nothing blocking" }],
    });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => headsSeen.length === 2, "wake turn reached the commit");
    await waitFor(() => settledTurns === 2, "wake turn post-turn flow settled");

    expect(scan).not.toHaveBeenCalled();
    expect(scheduleAutoPush).toHaveBeenCalledTimes(1);
    expect(commitSubjects()).toHaveLength(2);
    expect(headsSeen).toEqual([headBeforeTurn1, headAfterTurn1]);

    runner.dispose({ force: true });
  });

  it("samples an adopted turn's baseline at the adoption edge, so a commit the adopted turn makes itself is still scanned and pushed", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));
    const { commitTurn, gitManager, scan, scheduleAutoPush, headsSeen } = makeRealCommitTurn();
    const headsRead: (string | null)[] = [];

    let releasePrFlow: () => void = () => {};
    let signalPrFlowEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releasePrFlow = r; });
    const prFlowEntered = new Promise<void>((r) => { signalPrFlowEntered = r; });
    let prFlowDone = false;
    const postTurnPrFlow = vi.fn(async () => {
      signalPrFlowEntered();
      await parked;
      prFlowDone = true;
    });

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: realAutoCommit,
      commitTurn,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow,
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    const headBeforeTurn1 = gitOut("rev-parse", "HEAD").trim();
    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "kick off a background job",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: headBeforeTurn1,
      readTurnStartHeadHash: async () => {
        const head = await gitManager.getHeadHash();
        headsRead.push(head);
        return head;
      },
      drainNext: vi.fn(async () => {}),
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Backgrounding the consult" }],
    });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await prFlowEntered;
    const predecessorCommit = gitOut("rev-parse", "HEAD").trim();
    expect(predecessorCommit).not.toBe(headBeforeTurn1);

    agent.emit("event", { type: "agent_self_wake", taskId: "bg-1" });
    await flush();
    expect(runner.running).toBe(true);
    await waitFor(() => headsRead.length === 1, "baseline sampled at the adoption edge");

    fs.writeFileSync(path.join(repoDir, "fix.txt"), "the consult's fix\n");
    git("add", "-A");
    git("commit", "-qm", "Agent's own commit during the adopted turn");
    const adoptedCommit = gitOut("rev-parse", "HEAD").trim();

    releasePrFlow();
    await waitFor(() => prFlowDone, "turn 1 post-turn flow settled");

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Applied and committed the consult's fix" }],
    });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => headsSeen.length === 2, "adopted turn reached the commit");
    await waitFor(() => scheduleAutoPush.mock.calls.length === 2, "adopted turn's commit pushed");

    expect(headsRead).toEqual([predecessorCommit]);
    expect(headsSeen[1]).toBe(predecessorCommit);
    expect(headsSeen[1]).not.toBe(adoptedCommit);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(scheduleAutoPush).toHaveBeenCalledTimes(2);

    runner.dispose({ force: true });
  });

  it("builds one re-arm for one adopted turn, however many edges announce it", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const agent = makeFakeAgent(() => fs.writeFileSync(filePath, "turn-1 work\n"));
    const { commitTurn, gitManager, headsSeen } = makeRealCommitTurn();

    let releasePrFlow: () => void = () => {};
    let signalPrFlowEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releasePrFlow = r; });
    const prFlowEntered = new Promise<void>((r) => { signalPrFlowEntered = r; });
    let prFlowDone = false;
    const postTurnPrFlow = vi.fn(async () => {
      signalPrFlowEntered();
      await parked;
      prFlowDone = true;
    });
    const readTurnStartHeadHash = vi.fn(() => gitManager.getHeadHash());

    const deps: SystemTurnDeps = {
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      autoCommit: realAutoCommit,
      commitTurn,
      scheduleAutoPush: vi.fn(),
      postTurnPrFlow,
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };

    const headBeforeTurn1 = gitOut("rev-parse", "HEAD").trim();
    await executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "kick off a background job",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: headBeforeTurn1,
      readTurnStartHeadHash,
      drainNext: vi.fn(async () => {}),
      emit: () => {},
      useStreaming: true,
      emitErrorOnNoResult: true,
    });
    await waitFor(() => agent.run.mock.calls.length === 1, "turn 1 started");

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await prFlowEntered;
    const predecessorCommit = gitOut("rev-parse", "HEAD").trim();

    agent.emit("event", { type: "agent_self_wake", taskId: "bg-1" });
    await flush();
    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Reading the consult" }],
    });
    await flush();

    releasePrFlow();
    await waitFor(() => prFlowDone, "turn 1 post-turn flow settled");

    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => headsSeen.length === 2, "adopted turn reached the commit");

    expect(readTurnStartHeadHash).toHaveBeenCalledTimes(1);
    expect(headsSeen[1]).toBe(predecessorCommit);

    runner.dispose({ force: true });
  });

  // The release flow reads the turn's text after the drain; an adopted turn must not
  // lend its markers to the turn before it, nor lose its own.
  it("hands each turn's release flow its own text when the CLI starts a turn mid-flow", async () => {
    let releasePr: () => void = () => {};
    let signalPrEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releasePr = r; });
    const prEntered = new Promise<void>((r) => { signalPrEntered = r; });
    let prCalls = 0;
    const releaseTexts: string[] = [];
    const h = await runFirstStreamingTurn({
      // The PR flow runs only after a commit, so the turn must change something.
      onRun: () => fs.writeFileSync(path.join(repoDir, "file.txt"), "draft\n"),
      extraDeps: {
        postTurnPrFlow: vi.fn(async () => {
          prCalls += 1;
          if (prCalls === 1) {
            signalPrEntered();
            await parked;
          }
        }),
        postTurnReleaseFlow: vi.fn(async (_sid: string, _dir: string, text: string) => {
          releaseTexts.push(text);
        }),
      },
    });

    h.agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Draft written" }] });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await prEntered;

    const marker = '<!--shipit:release {"action":"propose","version":"0.5.1","tag":"v0.5.1"}-->';
    h.agent.emit("event", {
      type: "agent_assistant",
      content: [
        { type: "text", text: marker },
        { type: "tool_use", id: "status-1", name: "mcp__shipit__session_status", input: {} },
      ],
    });
    await flush();
    expect(h.runner.running).toBe(true);
    releasePr();
    await waitFor(() => releaseTexts.length === 1, "first turn's release flow ran");

    h.agent.emit("event", {
      type: "agent_tool_result",
      content: [{ type: "tool_result", tool_use_id: "status-1", content: "ok" }],
    });
    h.agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Confirm on the card." }] });
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => releaseTexts.length === 2, "adopted turn's release flow ran");

    expect(releaseTexts[0]).toBe("Draft written");
    expect(releaseTexts[1]).toContain(marker);
    expect(releaseTexts[1]).toContain("Confirm on the card.");

    h.runner.dispose({ force: true });
  });

  it("gives each of three CLI-started turns its own text and summary when all start during one handover", async () => {
    let releasePr: () => void = () => {};
    let signalPrEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releasePr = r; });
    const prEntered = new Promise<void>((r) => { signalPrEntered = r; });
    let prCalls = 0;
    const releaseTexts: string[] = [];
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(path.join(repoDir, "file.txt"), "work A\n"),
      extraDeps: {
        postTurnPrFlow: vi.fn(async () => {
          prCalls += 1;
          if (prCalls === 1) {
            signalPrEntered();
            await parked;
          }
        }),
        postTurnReleaseFlow: vi.fn(async (_sid: string, _dir: string, text: string) => {
          releaseTexts.push(text);
          // Each edit lands after the previous commit, so every turn has a commit of its own.
          if (text === "Work B") fs.writeFileSync(path.join(repoDir, "c.txt"), "work C\n");
          if (text === "Work C") fs.writeFileSync(path.join(repoDir, "d.txt"), "work D\n");
        }),
      },
    });
    const say = (text: string) =>
      h.agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text }] });
    const result = () =>
      h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });

    say("Work A");
    result();
    await prEntered;

    fs.writeFileSync(path.join(repoDir, "b.txt"), "work B\n");
    say("Work B");
    await flush();
    result();
    await flush();
    say("Work C");
    await flush();
    result();
    await flush();
    say("Work D");
    await flush();
    result();
    await flush();

    releasePr();
    await waitFor(() => releaseTexts.length === 4, "all four release flows ran");

    expect(releaseTexts).toEqual(["Work A", "Work B", "Work C", "Work D"]);
    expect(commitSubjects().slice(0, 4)).toEqual(["Work D", "Work C", "Work B", "Work A"]);
    expect(gitOut("status", "--porcelain")).toBe("");

    h.runner.dispose({ force: true });
  });

  it("records the mode of the turn that failed, not of one that started while its result waited", async () => {
    let releasePr: () => void = () => {};
    const parked = new Promise<void>((r) => { releasePr = r; });
    const recordTransientProviderError = vi.fn();
    const postTurnPrFlow = vi.fn(async () => { await parked; });
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(path.join(repoDir, "file.txt"), "work A\n"),
      extraDeps: { postTurnPrFlow, recordTransientProviderError },
    });
    h.runner.setAgent(h.agent as never);
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "first turn in its PR flow");

    h.runner.appliedPermissionMode = "plan";
    h.agent.emit("event", { type: "agent_self_wake", taskId: "bg-1", status: "completed" });
    h.agent.emit("event", { type: "agent_result", status: "error", error: "API Error: 503 Service Unavailable" });
    h.runner.appliedPermissionMode = undefined;
    h.agent.emit("event", { type: "agent_init", agentId: "claude", sessionId: "agent-sid", tools: [] });
    releasePr();

    await waitFor(() => recordTransientProviderError.mock.calls.length === 1, "provider error recorded");
    expect(recordTransientProviderError.mock.calls[0]![0]).toMatchObject({ permissionMode: "plan" });
    h.runner.dispose({ force: true });
  });

  it("settles a CLI-started turn that crashes after other turns ended during the same handover", async () => {
    let releasePr: () => void = () => {};
    let signalPrEntered: () => void = () => {};
    const parked = new Promise<void>((r) => { releasePr = r; });
    const prEntered = new Promise<void>((r) => { signalPrEntered = r; });
    let prCalls = 0;
    const h = await runFirstStreamingTurn({
      onRun: () => fs.writeFileSync(path.join(repoDir, "file.txt"), "work A\n"),
      extraDeps: {
        postTurnPrFlow: vi.fn(async () => {
          prCalls += 1;
          if (prCalls === 1) {
            signalPrEntered();
            await parked;
          }
        }),
      },
    });
    const say = (text: string) =>
      h.agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text }] });

    say("Work A");
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await prEntered;
    expect(h.drainNext).toHaveBeenCalledTimes(1);

    say("Work B");
    await flush();
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await flush();
    say("Work C");
    await flush();
    h.agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await flush();
    say("Work D");
    await flush();
    h.agent.emit("done", 1);
    await flush();

    releasePr();
    await waitFor(() => h.drainNext.mock.calls.length === 2, "crashed turn drained for itself");
    await waitFor(() => !h.runner.running, "crashed turn cleared running");

    h.runner.dispose({ force: true });
  });
});
