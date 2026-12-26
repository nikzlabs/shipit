import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DatabaseManager } from "../shared/database.js";
import { SessionManager } from "./sessions.js";
import { ChatHistoryManager } from "./chat-history.js";
import { MergeWatchManager, MAX_DELIVERY_ATTEMPTS } from "./merge-watch.js";
import { SessionRunner } from "./session-runner.js";
import type { SessionRunnerInterface, SessionRunnerRegistry, SystemTurnDeps } from "./session-runner.js";
import type { AgentId } from "../shared/types.js";
import { storeOnlyInbox } from "./session-inbox-test-helpers.js";
import { testDispatch, makeDispatchTurnDeps, waitForTurn, flushTurn, type FakeAgent } from "./integration_tests/dispatch-test-helpers.js";

function makeRunner(): SessionRunner {
  return new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
}

describe("dispatch setup failure (planning#265)", () => {
  let runner: SessionRunner;

  beforeEach(() => { runner = makeRunner(); });
  afterEach(() => { runner.dispose({ force: true }); vi.restoreAllMocks(); });

  it("settles `errored` and clears `running` when agent creation throws", async () => {
    const agents: FakeAgent[] = [];
    const { deps } = makeDispatchTurnDeps(agents, []);
    deps.agentFactory = () => { throw new Error("container unreachable"); };
    runner.setSystemTurnDeps(deps);

    const handle = runner.dispatch(testDispatch({ text: "wake up", automatic: true }));
    const outcome = await handle.settled;

    expect(outcome.status).toBe("errored");
    expect(outcome.errored).toBe(true);
    expect(outcome.detail).toContain("container unreachable");
    expect(runner.running).toBe(false);
  });

  it("settles `errored` when setup throws before any agent is created", async () => {
    const agents: FakeAgent[] = [];
    const { deps } = makeDispatchTurnDeps(agents, []);
    deps.steerInputs = () => { throw new Error("credential refresh failed"); };
    runner.setSystemTurnDeps(deps);

    const outcome = await runner.dispatch(testDispatch({ text: "wake up" })).settled;

    expect(outcome.status).toBe("errored");
    expect(outcome.detail).toContain("credential refresh failed");
    expect(agents).toHaveLength(0);
    expect(runner.running).toBe(false);
  });

  it("leaves the runner usable — a later dispatch runs normally", async () => {
    const agents: FakeAgent[] = [];
    const { deps } = makeDispatchTurnDeps(agents, []);
    let failNext = true;
    const good = deps.agentFactory;
    deps.agentFactory = (agentId) => {
      if (failNext) { failNext = false; throw new Error("boom"); }
      return good(agentId);
    };
    runner.setSystemTurnDeps(deps);

    await runner.dispatch(testDispatch({ text: "first" })).settled;
    runner.dispatch(testDispatch({ text: "second" }));
    await waitForTurn(() => agents.length === 1, "second turn started");
    expect(runner.running).toBe(true);
  });

  it("releases the queue: an entry queued behind the failed turn still runs", async () => {
    const agents: FakeAgent[] = [];
    const { deps } = makeDispatchTurnDeps(agents, []);
    let failNext = true;
    const good = deps.agentFactory;
    deps.agentFactory = (agentId) => {
      if (failNext) { failNext = false; throw new Error("boom"); }
      return good(agentId);
    };
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "doomed" }));
    runner.dispatch(testDispatch({ text: "queued behind it" }));
    expect(runner.queueLength).toBe(1);

    await waitForTurn(() => agents.length === 1, "queued turn started after the failure");
    expect(runner.queueLength).toBe(0);
  });
});

describe("what the viewers of a session are told when a dispatched turn fails at setup", () => {
  let runner: SessionRunner;
  const failFirst = (deps: SystemTurnDeps, count = 1): void => {
    const good = deps.agentFactory;
    let left = count;
    deps.agentFactory = (agentId) => {
      if (left > 0) { left -= 1; throw new Error("container unreachable"); }
      return good(agentId);
    };
  };
  function setup() {
    const agents: FakeAgent[] = [];
    const rows: { text?: string; isError?: boolean; notice?: boolean; noticeId?: string }[] = [];
    const { deps, sseBroadcast } = makeDispatchTurnDeps(agents, rows);
    // What a page is told, in order: messages of the session and the two sidebar broadcasts.
    const told: { type: string; id?: string; message?: string }[] = [];
    runner.on("message", (m) => told.push(m as never));
    sseBroadcast.mockImplementation((type: string) => { told.push({ type }); });
    runner.setSystemTurnDeps(deps);
    const types = () => told.map((m) => m.type)
      .filter((t) => ["error", "system_notice", "session_agent_started", "session_agent_finished"].includes(t));
    return { agents, rows, deps, told, types };
  }

  beforeEach(() => { runner = makeRunner(); });
  afterEach(() => { runner.dispose({ force: true }); vi.restoreAllMocks(); });

  it("shows and saves the reason, and ends the working state", async () => {
    const { rows, deps, told, types } = setup();
    failFirst(deps);

    await runner.dispatch(testDispatch({ text: "Please create a PR" })).settled;
    await flushTurn();

    expect(types()).toEqual(["error", "session_agent_finished"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ isError: true });
    expect(rows[0]!.text).toContain("container unreachable");
    expect(rows[0]!.text).toContain("Please create a PR");
    expect(rows[0]!.noticeId).toBe(told.find((m) => m.type === "error")!.id);
  });

  it("does not say finished when the next queued message starts", async () => {
    const { agents, rows, deps, types } = setup();
    failFirst(deps);

    runner.dispatch(testDispatch({ text: "doomed" }));
    runner.dispatch(testDispatch({ text: "waiting" }));
    await waitForTurn(() => agents.length === 1, "queued turn started");
    await flushTurn();

    expect(types()).toEqual(["error", "session_agent_started"]);
    expect(rows.filter((r) => r.isError)).toHaveLength(1);
    expect(runner.running).toBe(true);
  });

  it("reports each failure, and finishes once, when the queued message fails too", async () => {
    const { rows, deps, types } = setup();
    failFirst(deps, 2);

    runner.dispatch(testDispatch({ text: "doomed" }));
    runner.dispatch(testDispatch({ text: "doomed too" }));
    await waitForTurn(() => rows.length === 2, "both failures");
    await flushTurn();

    expect(types()).toEqual(["error", "error", "session_agent_finished"]);
  });

  it("does not end the working state of a turn that took the claim during the setup", async () => {
    const { rows, deps, types } = setup();
    deps.preTurnReset = async () => {
      runner.running = false;
      runner.running = true;
      throw new Error("the branch reset failed");
    };

    await runner.dispatch(testDispatch({ text: "displaced" })).settled;
    await flushTurn();

    expect(types()).toEqual(["system_notice"]);
    expect(runner.running).toBe(true);
    expect(runner.recordedCards.map((c) => c.message.text).join()).toContain("the branch reset failed");
    expect(rows.some((r) => r.isError)).toBe(false);
  });

  it("says nothing of a message that a failed compaction put back in the queue", async () => {
    const { agents, rows, deps, types } = setup();
    failFirst(deps);
    let compact = true;
    deps.shouldCompactBeforeTurn = async () => { const now = compact; compact = false; return now; };

    runner.dispatch(testDispatch({ text: "carry on" }));
    await waitForTurn(() => agents.length === 1, "the message ran");
    await flushTurn();

    expect(types()).toEqual(["session_agent_started"]);
    expect(rows.some((r) => r.isError)).toBe(false);
  });

  it("knows a message back in the queue by its send order when it has no callback", async () => {
    const { deps, types } = setup();
    failFirst(deps);
    deps.shouldCompactBeforeTurn = async () => true;

    await expect(runner.runDispatchedTurn(testDispatch({ text: "carry on", sendOrder: 7 }))).rejects.toThrow();

    expect(runner.messageQueue.map((m) => m.text)).toEqual(["carry on"]);
    expect(types()).toEqual([]);
  });

  it("goes on through messages that arrive while a queued one fails", async () => {
    const { agents, rows, deps } = setup();
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    runner.dispatch(testDispatch({ text: "first" }));
    await waitForTurn(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first run");
    const queue = (text: string) => runner.dispatch(testDispatch({ text }), { whenBusy: "queue" });
    let fail = (): void => { /* set below */ };
    let left = 4;
    deps.preTurnReset = () => {
      left -= 1;
      if (left === 0) return Promise.resolve(undefined as never);
      if (left < 3) return Promise.reject(new Error("no"));
      return new Promise((_resolve, reject) => { fail = () => { reject(new Error("no")); }; });
    };
    queue("second");
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "c1", durationMs: 1 });
    await flushTurn();
    ["third", "fourth", "fifth"].forEach(queue);
    fail();

    await waitForTurn(() => runner.queueLength === 0 && rows.filter((r) => r.isError).length === 3, "the last message ran");
    expect(runner.running).toBe(true);
  });

  it("leaves a silent turn and a driver's own step to who started them", async () => {
    const { rows, deps, types } = setup();
    failFirst(deps, 2);

    await runner.dispatch(testDispatch({ text: "/compact", silent: true })).settled;
    await runner.dispatch(testDispatch({ text: "resolve", postTurn: "none" })).settled;
    await flushTurn();

    expect(types()).toEqual(["session_agent_finished", "session_agent_finished"]);
    expect(rows).toHaveLength(0);
  });

  it.each([["one-shot", false], ["resident", true]])("reports a queued message whose setup fails when a %s turn before it ends, and runs the one after", async (_name, resident) => {
    const { agents, rows, deps, types } = setup();
    deps.steerInputs = () => ({ liveSteering: resident, steeringCapable: resident });
    let resetFails = false;
    deps.preTurnReset = () => {
      if (!resetFails) return Promise.resolve(undefined as never);
      resetFails = false;
      return Promise.reject(new Error("the branch reset failed"));
    };
    runner.dispatch(testDispatch({ text: "first" }));
    await waitForTurn(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first run");
    resetFails = true;
    const second = runner.dispatch(testDispatch({ text: "second", onTurnComplete: () => { /* its own turn */ } }), { whenBusy: "queue" });
    runner.dispatch(testDispatch({ text: "third" }), { whenBusy: "queue" });

    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "c1", durationMs: 1 });
    await flushTurn();
    if (!resident) agents[0]!.emit("done", 0);

    expect((await second.settled).status).toBe("errored");
    await waitForTurn(() => types().filter((t) => t === "session_agent_started").length === 2, "third run");
    await flushTurn();
    const errors = rows.filter((r) => r.isError);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.text).toContain("second");
    expect(types()).toEqual(["session_agent_started", "error", "session_agent_started"]);
    expect(runner.queueLength).toBe(0);
  });

  it("ends a turn whose automatic retry cannot start", async () => {
    const { agents, rows, deps, types } = setup();
    const handle = runner.dispatch(testDispatch({ text: "do work" }));
    await waitForTurn(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first run");
    failFirst(deps);

    agents[0]!.emit("done", 0);

    expect((await handle.settled).status).toBe("no-result");
    await flushTurn();
    expect(types()).toEqual(["session_agent_started", "system_notice", "error", "session_agent_finished"]);
    // Appended as final, not written with the rows that the next turn replaces.
    expect(rows.filter((r) => r.isError).map((r) => r.text)).toEqual([expect.stringContaining("container unreachable")]);
    expect(deps.autoCommit).toHaveBeenCalled();
    expect(runner.running).toBe(false);
  });

  it("runs the waiting message after a retry that cannot start, with no finished between", async () => {
    const { agents, deps, types } = setup();
    runner.dispatch(testDispatch({ text: "do work" }));
    await waitForTurn(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first run");
    runner.dispatch(testDispatch({ text: "waiting" }), { whenBusy: "queue" });
    failFirst(deps);

    agents[0]!.emit("done", 0);

    await waitForTurn(() => agents.length === 2, "the waiting message ran");
    await flushTurn();
    expect(types()).toEqual(["session_agent_started", "system_notice", "error", "session_agent_started"]);
  });

  it("sends finished when a queued setup outlasts the turn before it, and fails", async () => {
    const { agents, deps, types } = setup();
    runner.dispatch(testDispatch({ text: "first" }));
    await waitForTurn(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first run");
    let fail = (): void => { /* set below */ };
    deps.preTurnReset = () => new Promise((_resolve, reject) => { fail = () => { reject(new Error("no")); }; });
    const second = runner.dispatch(testDispatch({ text: "second" }), { whenBusy: "queue" });

    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "c1", durationMs: 1 });
    await flushTurn();
    agents[0]!.emit("done", 0);
    await flushTurn();
    expect(types()).toEqual(["session_agent_started"]);
    fail();
    await second.settled;
    await flushTurn();

    expect(types()).toEqual(["session_agent_started", "error", "session_agent_finished"]);
  });
});

// A parent's watch stores its notice in the inbox and has no delivery to fail
// (docs/328-session-message-inbox req 6), so the wake turn under test is a session's own.
describe("a merge-watch delivery whose dispatch dies at setup reaches delivery-failed (planning#265)", () => {
  it("is retried to `delivery-failed` with no orchestrator restart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const db = new DatabaseManager(":memory:");
    const sessionManager = new SessionManager(db);
    const chatHistoryManager = new ChatHistoryManager(db);

    sessionManager.track("s1", "Chained work", "/tmp/s1");

    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: "/tmp/s1",
      defaultAgentId: "claude" as AgentId,
    });
    const setupDeps = {
      ...makeDispatchTurnDeps([], []).deps,
      agentFactory: () => { throw new Error("worker unreachable"); },
    } as SystemTurnDeps;
    runner.setSystemTurnDeps(setupDeps);

    const registry = {
      get: (id: string) => (id === "s1" ? (runner as unknown as SessionRunnerInterface) : undefined),
      getOrCreate: () => runner as unknown as SessionRunnerInterface,
      dispose: () => { /* unused */ },
    } as unknown as SessionRunnerRegistry;

    const manager = new MergeWatchManager({
      sessionManager,
      runnerRegistry: registry,
      chatHistoryManager,
      sessionInbox: storeOnlyInbox(db).sessionInbox,
      defaultAgentId: "claude",
    });

    const now = new Date().toISOString();
    sessionManager.setSelfMergeWatch("s1", {
      kind: "self",
      parentSessionId: "s1",
      watchId: "watch-1",
      prNumber: 7,
      state: "merge-observed",
      registeredAt: now,
      observedAt: now,
      mergedPr: {
        prNumber: 7,
        prUrl: "https://github.com/o/r/pull/7",
        prTitle: "Foundation",
        branch: "shipit/s1",
      },
    });

    await manager.handleSelfMerge("s1");
    await flushTurn();

    expect(sessionManager.getSelfMergeWatch("s1")?.deliveryAttempts).toBe(1);
    expect(sessionManager.getSelfMergeWatch("s1")?.state).toBe("merge-observed");

    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS + 1; i++) {
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await manager.retryStalledDeliveries();
      await flushTurn();
    }

    expect(sessionManager.getSelfMergeWatch("s1")?.state).toBe("delivery-failed");
    expect(sessionManager.getSelfMergeWatch("s1")?.lastDeliveryError).toContain("worker unreachable");

    manager.stopRetryLoop();
    runner.dispose({ force: true });
    db.close();
    vi.useRealTimers();
  });
});
