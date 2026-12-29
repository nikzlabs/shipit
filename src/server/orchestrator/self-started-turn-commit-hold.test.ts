import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { SessionRunner, resetRunnerTurnState } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import type { AgentId } from "../shared/types.js";
import { POST_TURN_HOLD_MAX_MS } from "./post-turn-hold.js";
import { releaseResidentForCredentialChange } from "./resident-spawn-guard.js";
import {
  makeFakeAgent,
  makeListenerDeps,
  testDispatch,
  type FakeAgent,
} from "./integration_tests/dispatch-test-helpers.js";

/**
 * A turn that the resident CLI starts by itself can end while the turn before it is still in its
 * pull request step. Its commit waits for that step, so the next turn must wait for its commit
 * (CLAUDE.md, post-turn invariant 1).
 */
describe("a self-started turn that ends during the pull request step of the turn before it", () => {
  let releasePrFlow: () => void;
  let tree: string[];
  let commits: { summary: string; edits: string[] }[];

  function setup(extraDeps: Partial<SystemTurnDeps> = {}) {
    const agents: FakeAgent[] = [];
    const idles: number[] = [];
    let prFlows = 0;
    let commitCalls = 0;
    const commitGates = new Map<number, Promise<void>>();
    const prGates = new Map([[1, new Promise<void>((resolve) => { releasePrFlow = resolve; })]]);
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/none-s1", defaultAgentId: "claude" as AgentId });
    runner.on("idle", () => idles.push(commits.length));
    runner.setSystemTurnDeps({
      agentFactory: () => {
        const a = makeFakeAgent();
        agents.push(a);
        return a as unknown as ReturnType<SystemTurnDeps["agentFactory"]>;
      },
      autoCommit: vi.fn(),
      scheduleAutoPush: vi.fn(),
      steerInputs: () => ({ liveSteering: true, steeringCapable: true }),
      commitTurn: vi.fn(async ({ summary, deferPushArm }) => {
        await commitGates.get(++commitCalls);
        commits.push({ summary, edits: tree.splice(0) });
        deferPushArm?.(() => {});
        return `abc${commits.length}`;
      }),
      postTurnPrFlow: vi.fn(async () => { await prGates.get(++prFlows); }),
      listenerDeps: makeListenerDeps({ sessionManager: { get: vi.fn(() => ({ model: "opus" })), setLastTurnOutcome: vi.fn() } }),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: "/tmp" }),
      ...extraDeps,
    } as unknown as SystemTurnDeps);
    return {
      runner, agents, idles, prFlows: () => prFlows, commitCalls: () => commitCalls,
      holdCommit: (nth: number, until: Promise<void>) => { commitGates.set(nth, until); },
      holdPrFlow: (nth: number, until: Promise<void>) => { prGates.set(nth, until); },
    };
  }
  type Harness = ReturnType<typeof setup>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    tree = [];
    commits = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  const until = async (fn: () => boolean, label: string): Promise<void> => {
    for (let i = 0; i < 2000; i++) {
      if (fn()) return;
      await new Promise((r) => setImmediate(r));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  const says = (agent: FakeAgent, text: string): void => {
    tree.push(text);
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text }] });
  };
  const result = (agent: FakeAgent): void => {
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
  };

  /** Turn A is in its pull request step, and the self-started turn B works. */
  async function selfStartedTurnRuns(h: Harness): Promise<FakeAgent> {
    h.runner.dispatch(testDispatch({ text: "first" }));
    await until(() => h.agents[0]?.run.mock.calls.length === 1, "turn A started");
    const agent = h.agents[0]!;
    says(agent, "A");
    result(agent);
    await until(() => h.prFlows() === 1, "turn A in its pull request step");
    agent.emit("event", { type: "agent_self_wake", summary: "job done" });
    says(agent, "B");
    await settle();
    expect(h.runner.running).toBe(true);
    return agent;
  }

  const expectNothingHeld = (h: Harness): void => {
    expect(h.runner.running).toBe(false);
    expect(h.runner.turnCommitPending).toBe(false);
    expect(h.runner.postTurnWorkInFlight).toBe(false);
    expect(h.runner.queueLength).toBe(0);
  };

  const NEXT_TURN: [string, (h: Harness) => void, (h: Harness) => FakeAgent | undefined][] = [
    ["reuses the process", () => {}, (h) => (h.agents[0]!.sendUserMessage.mock.calls.length === 1 ? h.agents[0] : undefined)],
    ["needs a new process", (h) => { h.runner.appliedSpawnIdentity = "claude::fable::default"; },
      (h) => (h.agents[1]?.run.mock.calls.length === 1 ? h.agents[1] : undefined)],
  ];

  it.each(NEXT_TURN)("commits its own edits before a next turn that %s", async (_name, prepare, started) => {
    const h = setup();
    const agent = await selfStartedTurnRuns(h);
    result(agent);
    expect(h.runner.running).toBe(false);
    prepare(h);

    expect(h.runner.dispatch(testDispatch({ text: "third" })).admitted).toBe("queued");
    await settle();
    expect(started(h)).toBeUndefined();
    expect(h.runner.agentBusy).toBe(true);

    releasePrFlow();
    await until(() => started(h) !== undefined, "turn C started");
    says(started(h)!, "C");
    result(started(h)!);
    await until(() => commits.length === 3 && !h.runner.agentBusy, "turn C ended");

    expect(commits.map(({ summary, edits }) => [summary, edits])).toEqual([["A", ["A"]], ["B", ["B"]], ["C", ["C"]]]);
    await settle();
    expectNothingHeld(h);
    h.runner.dispose({ force: true });
  });

  it("commits its own edits before the next turn when it ends on a process error", async () => {
    const h = setup();
    const agent = await selfStartedTurnRuns(h);
    agent.emit("error", new Error("the process broke"));
    expect(h.runner.running).toBe(false);

    expect(h.runner.dispatch(testDispatch({ text: "third" })).admitted).toBe("queued");
    await settle();
    expect(h.agents).toHaveLength(1);

    releasePrFlow();
    await until(() => h.agents[1]?.run.mock.calls.length === 1, "turn C started");
    says(h.agents[1]!, "C");
    result(h.agents[1]!);
    await until(() => commits.length === 3 && !h.runner.agentBusy, "turn C ended");

    expect(commits.map((c) => c.edits)).toEqual([["A"], ["B"], ["C"]]);
    await settle();
    expectNothingHeld(h);
    h.runner.dispose({ force: true });
  });

  it("signals idle only after its commit, and leaves nothing held", async () => {
    const h = setup();
    const agent = await selfStartedTurnRuns(h);
    result(agent);
    releasePrFlow();
    await until(() => h.idles.length > 0 && !h.runner.agentBusy, "idle");
    await settle();

    expect(h.idles).toEqual([2]);
    expectNothingHeld(h);
    h.runner.dispose({ force: true });
  });

  it("keeps each of two self-started turns apart from the next turn", async () => {
    const h = setup();
    const agent = await selfStartedTurnRuns(h);
    result(agent);
    agent.emit("event", { type: "agent_self_wake", summary: "another job done" });
    says(agent, "B2");
    result(agent);
    expect(h.runner.dispatch(testDispatch({ text: "third" })).admitted).toBe("queued");
    releasePrFlow();
    await until(() => agent.sendUserMessage.mock.calls.length === 1, "turn C started");
    says(agent, "C");
    result(agent);
    await until(() => tree.length === 0 && !h.runner.agentBusy, "turn C ended");

    // The first of the two takes both: they were in the tree before either could commit.
    expect(commits.map((c) => c.edits)).toEqual([["A"], ["B", "B2"], [], ["C"]]);
    await settle();
    expectNothingHeld(h);
    h.runner.dispose({ force: true });
  });

  it("still commits when its process is released and no next turn comes", async () => {
    const h = setup();
    const agent = await selfStartedTurnRuns(h);
    result(agent);
    expect(releaseResidentForCredentialChange(h.runner)).toBe(true);
    releasePrFlow();
    await until(() => commits.length === 2 && !h.runner.agentBusy, "turn B committed");

    expect(commits.map((c) => c.edits)).toEqual([["A"], ["B"]]);
    await settle();
    expectNothingHeld(h);
    h.runner.dispose({ force: true });
  });

  it("commits a second self-started turn that ends after the first one has committed", async () => {
    const h = setup();
    const agent = await selfStartedTurnRuns(h);
    result(agent);
    agent.emit("event", { type: "agent_self_wake", summary: "another job done" });
    says(agent, "B2");
    releasePrFlow();
    await until(() => h.prFlows() === 2, "the first one's pull request step");
    await settle();
    tree.push("B2, last edit");
    result(agent);
    expect(h.runner.dispatch(testDispatch({ text: "third" })).admitted).toBe("queued");
    await until(() => agent.sendUserMessage.mock.calls.length === 1, "turn C started");
    expect(commits.at(-1)!.edits).toEqual(["B2, last edit"]);
    result(agent);
    await until(() => !h.runner.agentBusy, "turn C ended");
    await settle();
    expectNothingHeld(h);
    h.runner.dispose({ force: true });
  });

  it("protects the runner by itself when the lease of the turn before has expired", async () => {
    const h = setup();
    const agent = await selfStartedTurnRuns(h);
    await vi.advanceTimersByTimeAsync(POST_TURN_HOLD_MAX_MS + 5000);
    expect(h.runner.postTurnWorkInFlight).toBe(false);
    result(agent);
    expect(h.runner.postTurnWorkInFlight).toBe(true);
    releasePrFlow();
    await until(() => commits.length === 2 && !h.runner.agentBusy, "turn B committed");
    expectNothingHeld(h);
    h.runner.dispose({ force: true });
  });

  it.each([true, false])("starts the queue when a rebase step overtakes a sign-in repair behind a hung step (repaired: %s)", async (repaired) => {
    const h = setup({ ensureAgentTokenFresh: async () => repaired });
    const agent = await selfStartedTurnRuns(h);
    result(agent);
    agent.emit("auth_required");
    await settle();
    h.runner.running = true;
    resetRunnerTurnState(h.runner);
    expect(h.runner.dispatch(testDispatch({ text: "third" })).admitted).toBe("queued");
    h.runner.running = false;
    await vi.advanceTimersByTimeAsync(POST_TURN_HOLD_MAX_MS + 5000);
    await until(() => h.agents[1]?.run.mock.calls.length === 1, "turn C started");
    h.runner.dispose({ force: true });
  });

  it.each(["result, then error", "error, then result"])("starts the queued turn after both a result and a process error (%s)", async (how) => {
    const h = setup();
    const agent = await selfStartedTurnRuns(h);
    if (how === "result, then error") result(agent);
    agent.emit("error", new Error("the process broke"));
    if (how === "error, then result") result(agent);
    expect(h.runner.dispatch(testDispatch({ text: "third" })).admitted).toBe("queued");
    let endSecond: () => void = () => {};
    h.holdPrFlow(2, new Promise<void>((resolve) => { endSecond = resolve; }));
    releasePrFlow();
    // It does not wait for the self-started turn's own pull request step either.
    await until(() => h.agents[1]?.run.mock.calls.length === 1, "turn C started");
    expect(commits.map((c) => c.edits)).toEqual([["A"], ["B"]]);
    endSecond();
    result(h.agents[1]!);
    await until(() => !h.runner.agentBusy, "turn C ended");
    await settle();
    expectNothingHeld(h);
    h.runner.dispose({ force: true });
  });

  it("commits before the queue starts when the process then fails sign-in and the step hangs", async () => {
    const h = setup();
    const agent = await selfStartedTurnRuns(h);
    result(agent);
    await vi.advanceTimersByTimeAsync(100);
    agent.emit("auth_required");
    expect(h.runner.dispatch(testDispatch({ text: "third" })).admitted).toBe("queued");
    await vi.advanceTimersByTimeAsync(POST_TURN_HOLD_MAX_MS + 5000);
    await until(() => h.agents[1]?.run.mock.calls.length === 1, "turn C started");
    expect(commits.map((c) => c.edits)).toEqual([["A"], ["B"]]);
    h.runner.dispose({ force: true });
  });

  it("holds the next turn through its commit, but not through its own pull request step", async () => {
    const h = setup();
    let land: () => void = () => {};
    h.holdCommit(2, new Promise<void>((resolve) => { land = resolve; }));
    h.holdPrFlow(2, new Promise<void>(() => {}));
    const agent = await selfStartedTurnRuns(h);
    result(agent);
    h.runner.dispatch(testDispatch({ text: "third" }));
    releasePrFlow();
    await until(() => h.commitCalls() === 2, "turn B commits");
    await settle();
    expect(agent.sendUserMessage).not.toHaveBeenCalled();

    land();
    await until(() => agent.sendUserMessage.mock.calls.length === 1, "turn C started");
    expect(commits.map((c) => c.edits)).toEqual([["A"], ["B"]]);
    h.runner.dispose({ force: true });
  });

  it.each(["result", "error"])("starts the next turn when the step hangs past the hold (%s)", async (how) => {
    const h = setup();
    const agent = await selfStartedTurnRuns(h);
    if (how === "result") result(agent);
    else agent.emit("error", new Error("the process broke"));
    h.runner.appliedSpawnIdentity = "claude::fable::default";
    expect(h.runner.dispatch(testDispatch({ text: "third" })).admitted).toBe("queued");
    await vi.advanceTimersByTimeAsync(POST_TURN_HOLD_MAX_MS - 1000);
    expect(h.agents).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5000);
    await until(() => h.agents[1]?.run.mock.calls.length === 1, "turn C started");
    says(h.agents[1]!, "C");

    // The late sequence ends neither turn C nor its hold.
    let land: () => void = () => {};
    if (how === "result") {
      h.holdCommit(2, new Promise<void>((resolve) => { land = resolve; }));
      result(h.agents[1]!);
      await until(() => h.commitCalls() === 2, "turn C commits");
      releasePrFlow();
      await settle();
      expect(h.runner.turnCommitPending).toBe(true);
      land();
    } else {
      releasePrFlow();
      await settle();
      expect(h.runner.running).toBe(true);
      result(h.agents[1]!);
    }
    await until(() => !h.runner.agentBusy, "turn C ended");
    await settle();
    expect(commits.flatMap((c) => c.edits)).toEqual(["A", "B", "C"]);
    // The late sequence does not stand down: a newer turn is no proof of a later commit.
    expect(h.commitCalls()).toBe(3);
    expectNothingHeld(h);
    h.runner.dispose({ force: true });
  });
});
