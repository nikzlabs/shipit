import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { SessionRunner } from "./session-runner.js";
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
  let commits: { summary: string; edits: string[]; whileRunning: boolean }[];

  function setup() {
    const agents: FakeAgent[] = [];
    const idles: number[] = [];
    let prFlows = 0;
    const gate = new Promise<void>((resolve) => { releasePrFlow = resolve; });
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
        commits.push({ summary, edits: tree.splice(0), whileRunning: runner.running });
        deferPushArm?.(() => {});
        return `abc${commits.length}`;
      }),
      postTurnPrFlow: vi.fn(async () => { if (++prFlows === 1) await gate; }),
      listenerDeps: makeListenerDeps({ sessionManager: { get: vi.fn(() => ({ model: "opus" })), setLastTurnOutcome: vi.fn() } }),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: "/tmp" }),
    } as unknown as SystemTurnDeps);
    return { runner, agents, idles, prFlows: () => prFlows };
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
    expect(commits.map((c) => c.edits).filter((e) => e.length > 0)).toEqual([["A"], ["B", "B2"], ["C"]]);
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

  it.each(["result", "error"])("starts the next turn when the step hangs past the hold, and never commits over it (%s)", async (how) => {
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
    says(h.agents[1]!, "C, half done");

    releasePrFlow();
    await settle();
    expect(commits.map((c) => c.edits)).toEqual([["A"]]);
    expect(h.runner.running).toBe(true);

    says(h.agents[1]!, "C");
    result(h.agents[1]!);
    await until(() => tree.length === 0 && !h.runner.agentBusy, "turn C ended");
    expect(commits.map((c) => c.edits)).toEqual([["A"], ["B", "C, half done", "C"]]);
    expect(commits.every((c) => !c.whileRunning)).toBe(true);
    await settle();
    expectNothingHeld(h);
    h.runner.dispose({ force: true });
  });
});
