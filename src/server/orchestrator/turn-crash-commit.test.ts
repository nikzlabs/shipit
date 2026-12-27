import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { SessionRunner } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import { executeAgentTurn } from "./turn-executor.js";
import type { AgentId } from "../shared/types.js";
import {
  flushTurn as flush,
  makeFakeAgent,
  makeListenerDeps,
  realAutoCommit,
  testDispatch,
  waitForTurn as waitFor,
  type FakeAgent,
} from "./integration_tests/dispatch-test-helpers.js";

describe("post-turn commit when the agent process dies", () => {
  let repoDir: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "shi274-"));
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

  function makeDeps(over: Partial<SystemTurnDeps> & Pick<SystemTurnDeps, "agentFactory">): SystemTurnDeps {
    return {
      autoCommit: realAutoCommit,
      scheduleAutoPush: vi.fn(),
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
      ...over,
    };
  }

  /** A streaming turn handed straight to `executeAgentTurn`, with an empty queue. */
  function setupDirectTurn({ onRun, ...over }: Partial<SystemTurnDeps> & { onRun: () => void }) {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: repoDir, defaultAgentId: "claude" as AgentId });
    const agent = makeFakeAgent(onRun);
    const deps = makeDeps({
      agentFactory: () => agent as unknown as ReturnType<SystemTurnDeps["agentFactory"]>,
      ...over,
    });
    const start = async () => {
      await executeAgentTurn(runner, deps, agent as never, {
        agentId: "claude" as AgentId,
        sessionId: "s1",
        prompt: "p",
        userText: "make an edit",
        emitUserEcho: false,
        persistUserMessage: vi.fn(),
        isNewSession: false,
        turnStartHeadHash: null,
        drainNext: async () => {},
        emit: () => {},
        useStreaming: true,
        emitErrorOnNoResult: true,
      });
      await waitFor(() => agent.run.mock.calls.length === 1, "turn started");
    };
    return { runner, agent, start };
  }

  /** A runner whose dispatched turns stream; `onRunByTurn[i]` is the work of the i-th agent. */
  function setupDispatch({ onRunByTurn = [], ...over }: Partial<SystemTurnDeps> & { onRunByTurn?: (() => void)[] } = {}) {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: repoDir, defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    runner.setSystemTurnDeps(makeDeps({
      agentFactory: () => {
        const a = makeFakeAgent(onRunByTurn[agents.length]);
        agents.push(a);
        return a as unknown as ReturnType<SystemTurnDeps["agentFactory"]>;
      },
      steerInputs: () => ({ liveSteering: true, steeringCapable: true }),
      ...over,
    }));
    return { runner, agents };
  }

  it("commits a streaming turn's edits when the process exits with no result and nothing is queued", async () => {
    const scheduleAutoPush = vi.fn();
    const postTurnPrFlow = vi.fn(async () => {});
    const listenerDeps = makeListenerDeps();
    const { runner, agent, start } = setupDirectTurn({
      onRun: () => fs.writeFileSync(path.join(repoDir, "file.txt"), "work the agent did before dying\n"),
      scheduleAutoPush,
      postTurnPrFlow,
      listenerDeps,
    });

    await start();
    expect(listenerDeps.sessionManager.track).toHaveBeenCalledWith("s1");
    expect(runner.queueLength).toBe(0);

    agent.emit("done", 143);
    await waitFor(() => !runner.running, "turn settled");
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "post-turn flow ran");

    const log = execFileSync("git", ["log", "--oneline"], { cwd: repoDir, encoding: "utf8" });
    expect(log.split("\n").filter(Boolean)).toHaveLength(2);
    expect(
      execFileSync("git", ["show", "--stat", "--format=", "HEAD"], { cwd: repoDir, encoding: "utf8" }),
    ).toContain("file.txt");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" })).toBe("");
    expect(scheduleAutoPush).toHaveBeenCalled();

    runner.dispose({ force: true });
  });

  // docs/193 — a worker from before the broker denied abandoned requests exits without saying so.
  it("denies a permission card the exited process left pending, and still commits", async () => {
    const postTurnPrFlow = vi.fn(async () => {});
    const sseBroadcast = vi.fn();
    const { runner, agent, start } = setupDirectTurn({
      onRun: () => fs.writeFileSync(path.join(repoDir, "file.txt"), "work before dying\n"),
      postTurnPrFlow,
      listenerDeps: makeListenerDeps({ sseBroadcast }),
    });
    const resolved: unknown[] = [];
    runner.on("message", (m) => { if (m.type === "permission_resolved") resolved.push(m); });
    // As agent-execution.ts does before the turn; the exit only speaks for the process in the slot.
    runner.setAgent(agent as never);

    await start();
    agent.emit("event", { type: "agent_permission_request", requestId: "perm_1", toolName: "Bash" });
    expect(runner.awaitingPermissionIds.has("perm_1")).toBe(true);

    agent.emit("done", 143);
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "post-turn flow ran");

    expect(resolved).toEqual([{ type: "permission_resolved", sessionId: "s1", requestId: "perm_1", phase: "denied" }]);
    expect(sseBroadcast).toHaveBeenCalledWith("session_attention", { sessionId: "s1", awaitingPermission: false });
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" })).toBe("");
    runner.dispose({ force: true });
  });

  it("declines a non-forced dispose while the crashed turn's post-turn flow runs", async () => {
    let disposedDuringFlow: boolean | null = null;
    const postTurnPrFlow = vi.fn(async () => {
      runner.dispose();
      disposedDuringFlow = runner.disposed;
    });

    const { runner, agent, start } = setupDirectTurn({
      onRun: () => fs.writeFileSync(path.join(repoDir, "file.txt"), "work before dying\n"),
      postTurnPrFlow,
    });

    await start();

    agent.emit("done", 143);
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "post-turn flow ran");

    expect(disposedDuringFlow).toBe(false);
    await waitFor(() => !runner.postTurnWorkInFlight, "post-turn hold released");
    runner.dispose();
    expect(runner.disposed).toBe(true);
  });

  it("does not commit twice when a queued turn drains behind the crashed turn", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const autoCommit = vi.fn(realAutoCommit);
    const { runner, agents } = setupDispatch({
      autoCommit,
      onRunByTurn: [
        () => fs.writeFileSync(filePath, "turn-1 work\n"),
        () => execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: repoDir, stdio: "pipe" }),
      ],
    });

    runner.dispatch(testDispatch({ text: "make an edit" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn 1 started");
    runner.dispatch(testDispatch({ text: "reset the tree", automatic: true }), { whenBusy: "queue" });
    expect(runner.queueLength).toBe(1);

    // Visible output prevents the empty-result retry.
    agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "editing file.txt" }] });
    agents[0]!.emit("done", 137);

    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "turn 2 started");
    expect(fs.readFileSync(filePath, "utf8")).toBe("turn-1 work\n");
    expect(autoCommit).toHaveBeenCalledTimes(1);

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn 2 finished");
    runner.dispose({ force: true });
  });

  it("commits when a dispatched turn dies and surfaces via the agent error path", async () => {
    const postTurnPrFlow = vi.fn(async () => {});
    const { runner, agents } = setupDispatch({
      onRunByTurn: [() => fs.writeFileSync(path.join(repoDir, "file.txt"), "dispatched work\n")],
      postTurnPrFlow,
    });

    runner.dispatch(testDispatch({ text: "make an edit" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn started");
    expect(runner.queueLength).toBe(0);

    agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "editing file.txt" }] });
    agents[0]!.emit("done", 137);

    await waitFor(() => !runner.running, "turn settled");
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "post-turn flow ran");

    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" })).toBe("");
    const log = execFileSync("git", ["log", "--oneline"], { cwd: repoDir, encoding: "utf8" });
    expect(log.split("\n").filter(Boolean)).toHaveLength(2);

    runner.dispose({ force: true });
  });

  it("finalizes a dispatched turn's streamed rows when the process dies and the no-result hook stands down", async () => {
    const listenerDeps = makeListenerDeps();
    const chm = listenerDeps.chatHistoryManager as unknown as {
      replaceInProgress: ReturnType<typeof vi.fn>;
      finalizeInProgress: ReturnType<typeof vi.fn>;
    };

    const { runner, agents } = setupDispatch({ listenerDeps });

    runner.dispatch(testDispatch({ text: "long-running work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn started");

    agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "streamed partial work" }] });
    runner.wasInterrupted = true;
    agents[0]!.emit("done", 143);

    await waitFor(() => !runner.running, "turn settled");
    await waitFor(() => chm.finalizeInProgress.mock.calls.length > 0, "streamed rows finalized");

    const lastReplace = chm.replaceInProgress.mock.calls.at(-1) as [string, unknown[]];
    expect(lastReplace[0]).toBe("s1");
    expect(JSON.stringify(lastReplace[1])).toContain("streamed partial work");

    runner.dispose({ force: true });
  });

  it("does not re-finalize (duplicate) a turn the error path already finalized when done follows error", async () => {
    const listenerDeps = makeListenerDeps();
    const chm = listenerDeps.chatHistoryManager as unknown as {
      replaceInProgress: ReturnType<typeof vi.fn>;
    };

    const { runner, agents } = setupDispatch({ listenerDeps });

    runner.dispatch(testDispatch({ text: "long-running work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn started");

    agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "streamed partial work" }] });
    agents[0]!.emit("error", new Error("adapter blew up"));
    await waitFor(() => chm.replaceInProgress.mock.calls.length > 0, "error path finalized the turn");
    const callsAfterError = chm.replaceInProgress.mock.calls.length;

    // Bypass the dispatch no-result hook to test the fallback guard.
    runner.wasInterrupted = true;
    agents[0]!.emit("done", 1);
    await waitFor(() => !runner.running, "turn settled");
    await flush();
    await flush();

    expect(chm.replaceInProgress.mock.calls.length).toBe(callsAfterError);

    runner.dispose({ force: true });
  });

  it("does not re-run the post-turn flow when a resident streaming process exits after a clean turn", async () => {
    const autoCommit = vi.fn(async () => ({
      commitHash: "abc1234", parentHash: "def5678", conflictedFiles: [], rebaseInProgress: false, secretFindings: [],
    }));
    const postTurnPrFlow = vi.fn(async () => {});

    const { runner, agents } = setupDispatch({ autoCommit: autoCommit as never, postTurnPrFlow });

    runner.dispatch(testDispatch({ text: "only turn" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn started");

    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "post-turn flow ran on agent_result");

    agents[0]!.emit("done", 0);
    await flush();
    await flush();

    expect(autoCommit).toHaveBeenCalledTimes(1);
    expect(postTurnPrFlow).toHaveBeenCalledTimes(1);

    runner.dispose({ force: true });
  });

  for (const kind of ["ops", "sandbox"] as const) {
    it(`makes no fallback commit for a ${kind} session, even when the process dies`, async () => {
      const autoCommit = vi.fn(realAutoCommit);
      const scheduleAutoPush = vi.fn();
      const { runner, agent, start } = setupDirectTurn({
        onRun: () => fs.writeFileSync(path.join(repoDir, "file.txt"), "ops scratch the agent wrote\n"),
        autoCommit,
        scheduleAutoPush,
        postTurnPrFlow: vi.fn(async () => {}),
        listenerDeps: makeListenerDeps({ sessionManager: { get: vi.fn(() => ({ id: "s1", kind })) } }),
      });

      await start();
      agent.emit("done", 143);
      await waitFor(() => !runner.running, "turn settled");
      await flush();
      await flush();

      expect(autoCommit).not.toHaveBeenCalled();
      expect(scheduleAutoPush).not.toHaveBeenCalled();
      expect(
        execFileSync("git", ["log", "--oneline"], { cwd: repoDir, encoding: "utf8" }).split("\n").filter(Boolean),
      ).toHaveLength(1);
      expect(
        execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }),
      ).toContain("file.txt");

      runner.dispose({ force: true });
    });
  }
});
