import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { SessionRunner } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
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

describe("queue drain vs. post-turn commit ordering (planning#264)", () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "shi262-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
    git("init", "-q", "-b", "main");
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

  /** `onRunByTurn[i]` is the work of the i-th agent. */
  function setup({ onRunByTurn = [], ...over }: Partial<SystemTurnDeps> & { onRunByTurn?: (() => void)[] } = {}) {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: repoDir, defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    runner.setSystemTurnDeps({
      agentFactory: () => {
        const a = makeFakeAgent(onRunByTurn[agents.length]);
        agents.push(a);
        return a as unknown as ReturnType<SystemTurnDeps["agentFactory"]>;
      },
      autoCommit: realAutoCommit,
      scheduleAutoPush: vi.fn(),
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
      ...over,
    });
    return { runner, agents };
  }

  it("commits the finished turn's edits BEFORE a queued turn that resets the working tree runs", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const { runner, agents } = setup({
      onRunByTurn: [
        () => fs.writeFileSync(filePath, "turn-1 work\n"),
        () => execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: repoDir, stdio: "pipe" }),
      ],
    });

    runner.dispatch(testDispatch({ text: "make an edit" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn 1 started");
    expect(fs.readFileSync(filePath, "utf8")).toBe("turn-1 work\n");

    runner.dispatch(testDispatch({ text: "reset the tree" }));
    expect(runner.queueLength).toBe(1);

    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);

    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "turn 2 started");

    expect(fs.readFileSync(filePath, "utf8")).toBe("turn-1 work\n");

    const log = execFileSync("git", ["log", "--oneline"], { cwd: repoDir, encoding: "utf8" });
    expect(log.split("\n").filter(Boolean)).toHaveLength(2);

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn 2 finished");
    runner.dispose({ force: true });
  });

  it("commits before the drain on the STREAMING branch too (post-turn flow runs off agent_result)", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const resetTree = () => execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: repoDir, stdio: "pipe" });
    const { runner, agents } = setup({
      onRunByTurn: [() => fs.writeFileSync(filePath, "turn-1 work\n"), resetTree],
      steerInputs: () => ({ liveSteering: true, steeringCapable: true }),
    });

    runner.dispatch(testDispatch({ text: "make an edit" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn 1 started");
    expect(runner.isStreamingActive).toBe(true);

    // A dispatch that asks for a turn of its own queues instead of steering the streaming turn,
    // and then enters the same process.
    agents[0]!.sendUserMessage.mockImplementation(resetTree);
    runner.dispatch(testDispatch({ text: "reset the tree" }), { whenBusy: "queue" });
    expect(runner.queueLength).toBe(1);

    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => agents[0]!.sendUserMessage.mock.calls.length === 1, "turn 2 started");

    expect(agents).toHaveLength(1);
    expect(fs.readFileSync(filePath, "utf8")).toBe("turn-1 work\n");

    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);
    await waitFor(() => !runner.running, "turns finished");
    runner.dispose({ force: true });
  });

  it("does not drain a second time when an exit without a result started the next turn", async () => {
    let releasePrFlow = (): void => {};
    const prFlow = new Promise<void>((resolve) => { releasePrFlow = resolve; });
    const postTurnPrFlow = vi.fn(() => prFlow);
    const preTurnReset = vi.fn(async () => ({ agentPrefix: "" }));
    const { runner, agents } = setup({
      commitTurn: async () => "hash",
      postTurnPrFlow,
      preTurnReset,
    } as Partial<SystemTurnDeps>);

    runner.dispatch(testDispatch({ text: "first" }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "turn 1 started");
    runner.dispatch(testDispatch({ text: "second" }), { whenBusy: "queue" });
    runner.wasInterrupted = true;
    agents[0]!.emit("done", 0);
    await waitFor(() => agents[1]?.run.mock.calls.length === 1 && postTurnPrFlow.mock.calls.length === 1, "turn 2 started");

    runner.dispatch(testDispatch({ text: "third" }), { whenBusy: "queue" });
    const prepared = preTurnReset.mock.calls.length;
    releasePrFlow();
    await waitFor(() => !runner.postTurnWorkInFlight, "turn 1's post-turn work ended");
    await flush();
    expect(preTurnReset).toHaveBeenCalledTimes(prepared);
    expect(runner.queueLength).toBe(1);
    expect(runner.running).toBe(true);

    runner.clearQueue();
    runner.dispose({ force: true });
  });

  it("does not put a GitHub round-trip between two ordinary queued messages", async () => {
    const order: string[] = [];
    let releasePrFlow: (() => void) | undefined;

    const postTurnPrFlow = vi.fn(() => {
      order.push("pr-flow-entered");
      return new Promise<void>((resolve) => { releasePrFlow = resolve; });
    });
    const { runner, agents } = setup({
      onRunByTurn: [() => order.push("turn-1-started"), () => order.push("turn-2-started")],
      autoCommit: async () => {
        order.push("commit");
        return { commitHash: "abc1234", parentHash: "def5678", conflictedFiles: [], rebaseInProgress: false, secretFindings: [], unreadable: null, hookFailure: null };
      },
      postTurnPrFlow,
    });

    runner.dispatch(testDispatch({ text: "first" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn 1 started");
    runner.dispatch(testDispatch({ text: "second" }));
    expect(runner.queueLength).toBe(1);

    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);

    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "turn 2 started");

    expect(order.indexOf("turn-1-started")).toBe(0);
    expect(order.indexOf("commit")).toBeLessThan(order.indexOf("turn-2-started"));
    expect(postTurnPrFlow).toHaveBeenCalledTimes(1);

    releasePrFlow?.();
    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn 2 finished");
    releasePrFlow?.();
    runner.dispose({ force: true });
  });

  it("commits exactly once when a queued turn drains (the drain-time commit is reused by the PR flow)", async () => {
    const autoCommit = vi.fn(async () => ({
      commitHash: "abc1234", parentHash: "def5678", conflictedFiles: [], rebaseInProgress: false, secretFindings: [],
    }));
    const postTurnPrFlow = vi.fn(async () => {});
    const { runner, agents } = setup({ autoCommit: autoCommit as never, postTurnPrFlow });

    runner.dispatch(testDispatch({ text: "first" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn 1 started");
    runner.dispatch(testDispatch({ text: "second" }));

    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "turn 2 started");
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "pr flow ran");

    expect(autoCommit).toHaveBeenCalledTimes(1);
    expect(postTurnPrFlow).toHaveBeenCalledWith("s1", repoDir, "abc1234", expect.any(Function));

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn 2 finished");
    runner.dispose({ force: true });
  });

  // The adapter-error path reaches finishTurn BEFORE its drain and commit (planning#562).
  it("a turn that ERRORS still commits before the queued turn that resets the tree runs", async () => {
    const filePath = path.join(repoDir, "file.txt");
    const { runner, agents } = setup({
      onRunByTurn: [
        () => fs.writeFileSync(filePath, "first turn's work\n"),
        () => execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: repoDir, stdio: "pipe" }),
      ],
    });

    runner.dispatch(testDispatch({ text: "fix CI", automatic: true }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first turn started");
    expect(fs.readFileSync(filePath, "utf8")).toBe("first turn's work\n");

    runner.dispatch(testDispatch({ text: "reset the tree", automatic: true }));
    expect(runner.queueLength).toBe(1);

    agents[0]!.emit("error", new Error("the CLI fell over"));

    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "queued turn started");
    expect(fs.readFileSync(filePath, "utf8")).toBe("first turn's work\n");
    const log = execFileSync("git", ["log", "--oneline"], { cwd: repoDir, encoding: "utf8" });
    expect(log.split("\n").filter(Boolean)).toHaveLength(2);

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "queued turn finished");
    runner.dispose({ force: true });
  });

  // The error path's drain is the one trigger: a second one would start two successors.
  it("starts exactly one successor when a turn errors with two entries queued", async () => {
    const { runner, agents } = setup();

    runner.dispatch(testDispatch({ text: "fix CI", automatic: true }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first turn started");

    runner.dispatch(testDispatch({ text: "first queued", automatic: true }));
    runner.dispatch(testDispatch({ text: "second queued", automatic: true }));
    expect(runner.queueLength).toBe(2);

    agents[0]!.emit("error", new Error("the CLI fell over"));

    await waitFor(() => agents.length >= 2, "a successor started");
    await flush();
    await flush();

    expect(agents).toHaveLength(2);
    expect(agents[1]!.run).toHaveBeenCalledTimes(1);
    expect(runner.queueLength).toBe(1);

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => agents.length === 3, "the second entry follows in order");
    agents[2]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[2]!.emit("done", 0);
    await waitFor(() => !runner.running, "queue finished");
    runner.dispose({ force: true });
  });

  // `drainFired` is set before the commit it awaits, so an error landing in that window must
  // not free the queue early.
  it("holds the queue while the erroring turn's commit is still in flight", async () => {
    const filePath = path.join(repoDir, "file.txt");
    let releaseCommit = (): void => {};
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    let commitStarted = false;
    const { runner, agents } = setup({
      onRunByTurn: [
        () => fs.writeFileSync(filePath, "first turn's work\n"),
        () => execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: repoDir, stdio: "pipe" }),
      ],
      autoCommit: async (sessionDir: string, summary: string) => {
        commitStarted = true;
        await commitGate;
        return realAutoCommit(sessionDir, summary);
      },
    });

    runner.dispatch(testDispatch({ text: "fix CI", automatic: true }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first turn started");

    runner.dispatch(testDispatch({ text: "reset the tree", automatic: true }));
    expect(runner.queueLength).toBe(1);

    // The result opens the commit; the error then reaches finishTurn while it is still open.
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => commitStarted, "commit started");
    agents[0]!.emit("error", new Error("the CLI fell over"));
    await flush();
    await flush();

    expect(agents).toHaveLength(1);
    expect(runner.queueLength).toBe(1);

    releaseCommit();
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "queued turn started");
    expect(fs.readFileSync(filePath, "utf8")).toBe("first turn's work\n");
    expect(execFileSync("git", ["log", "--oneline"], { cwd: repoDir, encoding: "utf8" })
      .split("\n").filter(Boolean)).toHaveLength(2);

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "queued turn finished");
    runner.dispose({ force: true });
  });

  it("leaves the empty-queue turn end untouched — the commit still runs after the finished SSE", async () => {
    const order: string[] = [];
    const sseBroadcast = vi.fn((event: string) => {
      if (event === "session_agent_finished") order.push("finished");
    });
    const { runner, agents } = setup({
      autoCommit: (async () => {
        order.push("commit");
        return { commitHash: null, parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [] };
      }) as never,
      listenerDeps: makeListenerDeps({ sseBroadcast }),
    });

    runner.dispatch(testDispatch({ text: "only turn" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn started");
    expect(runner.queueLength).toBe(0);

    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);
    await waitFor(() => order.includes("commit"), "commit ran");

    expect(sseBroadcast).toHaveBeenCalledWith("session_agent_finished", { sessionId: "s1" });
    expect(order).toEqual(["finished", "commit"]);

    runner.dispose({ force: true });
  });

  // planning#636 — a rewind waits on this hold. It must not last as long as the lease,
  // which a deferred push can keep past the rewind snapshot's five minutes.
  describe("the rewind hold", () => {
    const committed = { commitHash: "abc1234", parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [] };

    function setupGated(extra: Partial<SystemTurnDeps> = {}) {
      const gates = { landCommit: (): void => {}, finishPrFlow: (): void => {} };
      const autoCommit = vi.fn(async () => {
        await new Promise<void>((resolve) => { gates.landCommit = resolve; });
        return committed;
      });
      const postTurnPrFlow = vi.fn(() => new Promise<void>((resolve) => { gates.finishPrFlow = resolve; }));
      return { ...setup({ autoCommit: autoCommit as never, postTurnPrFlow, ...extra }), gates, autoCommit, postTurnPrFlow };
    }

    // Result only: a resident streaming process sends no `done`, so the result must take the hold.
    it("lasts from a streaming result until the local commit settles, and no longer", async () => {
      const { runner, agents, gates, autoCommit, postTurnPrFlow } = setupGated({
        steerInputs: () => ({ liveSteering: true, steeringCapable: true }),
      });
      runner.dispatch(testDispatch({ text: "only turn" }));
      await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn started");
      expect(runner.isStreamingActive).toBe(true);
      expect(runner.turnCommitPending).toBe(false);

      agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
      await waitFor(() => autoCommit.mock.calls.length === 1, "commit started");
      expect([runner.running, runner.turnCommitPending, runner.postTurnWorkInFlight]).toEqual([false, true, true]);

      gates.landCommit();
      await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "PR flow started");
      expect([runner.turnCommitPending, runner.postTurnWorkInFlight]).toEqual([false, true]);

      gates.finishPrFlow();
      await waitFor(() => !runner.postTurnWorkInFlight, "lease released");
      agents[0]!.emit("done", 0);
      await flush();
      runner.dispose({ force: true });
    });

    // The one-shot turn committed before it drained the queue; its `done` comes later.
    it("is not taken again by a late done, after the commit", async () => {
      const { runner, agents, gates, autoCommit, postTurnPrFlow } = setupGated();
      runner.dispatch(testDispatch({ text: "first" }));
      await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn 1 started");
      runner.dispatch(testDispatch({ text: "second" }));
      expect(runner.queueLength).toBe(1);

      agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
      await waitFor(() => autoCommit.mock.calls.length === 1, "commit started");
      gates.landCommit();
      await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "turn 2 started");

      agents[0]!.emit("done", 0);
      await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "turn 1's PR flow started");
      expect([runner.turnCommitPending, runner.postTurnWorkInFlight]).toEqual([false, true]);

      gates.finishPrFlow();
      await flush();
      runner.dispose({ force: true });
    });
  });
});
