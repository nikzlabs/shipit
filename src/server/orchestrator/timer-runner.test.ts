import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DatabaseManager } from "../shared/database.js";
import type { AgentId } from "../shared/types.js";
import { ChatHistoryManager } from "./chat-history.js";
import { DisarmNoticeStore } from "./disarm-notice.js";
import { SessionManager } from "./sessions.js";
import { SessionTimerStore } from "./session-timer-store.js";
import { SessionRunnerRegistry, type SessionRunnerInterface, type SystemTurnDeps } from "./session-runner.js";
import { TimerRunner } from "./timer-runner.js";
import { disarmSessionTimer, readSessionTimers, type SessionTimersDeps } from "./services/session-timers.js";
import { noteCompactionTurn, noteTurnReady } from "./turn-stop-request.js";
import { requeueUndeliveredSteers } from "./ws-handlers/agent-message-builder.js";
import { flushTurn, makeDispatchTurnDeps, testDispatch, waitForTurn, type FakeAgent } from "./integration_tests/dispatch-test-helpers.js";

const S = "s1";
const MINUTE = 60_000;

describe("TimerRunner (docs/354-session-timers)", () => {
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let timers: SessionTimerStore;
  let service: SessionTimersDeps;
  let registry: SessionRunnerRegistry;
  let runner: TimerRunner;
  let agents: FakeAgent[];
  let steering: boolean;
  let turnDeps: SystemTurnDeps;

  beforeEach(() => {
    dbManager = new DatabaseManager(":memory:");
    sessionManager = new SessionManager(dbManager);
    sessionManager.track(S, "Session", "/tmp/s1");
    timers = new SessionTimerStore(dbManager);
    agents = [];
    steering = false;
    const { deps } = makeDispatchTurnDeps(agents, []);
    turnDeps = deps;
    deps.buildRunParams = vi.fn(async (_sessionId: string, _agentId: AgentId, prompt: string) => ({
      prompt,
      cwd: "/tmp/s1",
    })) as unknown as SystemTurnDeps["buildRunParams"];
    deps.steerInputs = () => ({ liveSteering: steering, steeringCapable: true });
    deps.answerHold = sessionManager;
    registry = new SessionRunnerRegistry({
      onRunnerCreated: (r) => r.setSystemTurnDeps(deps),
      onRunnerIdle: (sessionId) => runner.onRunnerIdle(sessionId),
    });
    runner = newRunner();
    service = {
      timers,
      disarmNotices: new DisarmNoticeStore(dbManager),
      sessionManager,
      chatHistoryManager: new ChatHistoryManager(dbManager),
      runnerRegistry: registry,
    };
  });

  afterEach(() => {
    registry.get(S)?.dispose({ force: true });
    dbManager.close();
    vi.restoreAllMocks();
  });

  function newRunner(over: Partial<ConstructorParameters<typeof TimerRunner>[0]> = {}): TimerRunner {
    const made = new TimerRunner({
      timers, sessionManager, runnerRegistry: registry, defaultAgentId: "claude", liveSteering: () => steering, ...over,
    });
    made.start({ interval: false });
    return made;
  }

  /** A runner whose starts wait in the preparation of the session until `boot`. */
  async function bootingRunner(): Promise<() => void> {
    let boot!: () => void;
    const booting = new Promise<void>((resolve) => { boot = resolve; });
    runner = newRunner({ restoreWorkspace: async () => { await booting; return true; } });
    // The pass of its own start is over before the test adds a timer.
    await flushTurn();
    return boot;
  }

  const ran = () => agents.filter((a) => a.run.mock.calls.length > 0);
  const promptOf = (agent: FakeAgent) => String((agent.run.mock.calls[0]?.[0] as { prompt?: string }).prompt);
  const dueTimer = (note = "check the deploy", agoMs = MINUTE) =>
    timers.add(S, { dueAt: new Date(Date.now() - agoMs), note });
  const read = () => readSessionTimers(service, S, {}, new Date());

  function later(ms: number): void {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
  }
  afterEach(() => vi.useRealTimers());

  async function nextRun(count: number): Promise<string> {
    await waitForTurn(() => ran().length === count, `agent run ${count}`);
    return promptOf(ran()[count - 1]!);
  }

  async function endTurn(status: "success" | "error" = "success"): Promise<void> {
    const agent = ran().at(-1)!;
    const turns = ran().length;
    const idle = new Promise<void>((resolve) => registry.get(S)!.once("idle", () => resolve()));
    agent.emit("event", { type: "agent_result", status, sessionId: "agent-sid" });
    agent.emit("done", 0);
    await Promise.race([idle, waitForTurn(() => ran().length > turns, "the next turn")]);
    await flushTurn();
  }

  function inStreamingTurn(): { runner: SessionRunnerInterface; sent: string[] } {
    steering = true;
    const live = registry.getOrCreate(S, "/tmp/s1", "claude");
    const sent: string[] = [];
    live.setAgent({ sendUserMessage: (text: string) => sent.push(text), setPermissionMode: vi.fn(), kill: () => {} } as never);
    live.running = true;
    noteTurnReady(live);
    live.isStreamingActive = true;
    return { runner: live, sent };
  }

  function endStreamingTurn(live: SessionRunnerInterface): void {
    steering = false;
    live.setAgent(null);
    live.isStreamingActive = false;
    live.running = false;
    runner.onRunnerIdle(S);
  }

  it("starts a turn for an idle session, and the turn names the command and not the note (req 1, req 2)", async () => {
    dueTimer("check the staging deploy");
    timers.add(S, { dueAt: new Date(Date.now() + 60 * MINUTE), note: "not yet" });

    await runner.runPass();
    const prompt = await nextRun(1);

    expect(prompt).toMatch(/\[ShipIt\] Your timer for .+ is due\. Run `shipit timer read`/);
    expect(prompt).not.toContain("staging deploy");
    expect(read()).toMatchObject({ timers: [{ note: "check the staging deploy" }] });
    await endTurn();
    await runner.runPass();
    expect(ran()).toHaveLength(1);
  });

  it("starts nothing before a timer is due", async () => {
    timers.add(S, { dueAt: new Date(Date.now() + MINUTE), note: "later" });
    await runner.runPass();
    expect(ran()).toHaveLength(0);

    later(2 * MINUTE);
    await runner.runPass();
    await nextRun(1);
  });

  it("gives timers that are due together one turn (req 15)", async () => {
    dueTimer("one");
    dueTimer("two");
    await runner.runPass();
    expect(await nextRun(1)).toContain("2 of your timers");
    const result = read();
    expect(result.timers.map((t) => t.note)).toEqual(["one", "two"]);
    await endTurn();
    expect(ran()).toHaveLength(1);
  });

  it("starts one turn when two triggers come together", async () => {
    dueTimer();
    await Promise.all([runner.tell(S), runner.tell(S), runner.runPass()]);
    await nextRun(1);
    await flushTurn();
    expect(ran()).toHaveLength(1);
  });

  it("comes at the due time, so that a turn that ends before the next pass still gets the line (req 11)", async () => {
    runner.stop();
    runner = new TimerRunner({
      timers, sessionManager, runnerRegistry: registry, defaultAgentId: "claude", liveSteering: () => steering,
    });
    const { sent } = inStreamingTurn();
    timers.setChangeListener(() => runner.onTimersChanged());
    runner.start({ interval: true });
    // Set after the pass: only the change says that it is due before the next one.
    dueTimer("soon", -150);
    expect(sent).toHaveLength(0);
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 3000 });
    runner.stop();
  });

  it("keeps the wake of a timer whose time came while ShipIt was busy, when another one is ended just then", async () => {
    runner.stop();
    runner = new TimerRunner({
      timers, sessionManager, runnerRegistry: registry, defaultAgentId: "claude", liveSteering: () => steering,
    });
    timers.setChangeListener(() => runner.onTimersChanged());
    const { sent } = inStreamingTurn();
    runner.start({ interval: true });
    dueTimer("soon", -100);
    const other = dueTimer("other", -MINUTE);
    const until = Date.now() + 150;
    while (Date.now() < until) { /* the event loop is busy */ }
    timers.remove(S, other.id);
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 3000 });
    runner.stop();
  });

  it("steers one line into a running turn, one time for each timer (req 11)", async () => {
    const { runner: live, sent } = inStreamingTurn();
    dueTimer("one");
    await runner.runPass();
    await runner.runPass();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("shipit timer read");

    dueTimer("two");
    await runner.runPass();
    expect(sent).toHaveLength(2);

    expect(read().timers).toHaveLength(2);
    endStreamingTurn(live);
    await flushTurn();
    expect(ran()).toHaveLength(0);
  });

  it("starts a turn after one whose agent ignored the line, or whose CLI did not take it", async () => {
    const { runner: live, sent } = inStreamingTurn();
    dueTimer();
    await runner.runPass();
    expect(sent).toHaveLength(1);
    // The steer was not taken: it is dropped and never queued, so no copy can outlive a disarm.
    expect(requeueUndeliveredSteers(live, () => {})).toBe(0);
    expect(live.queueLength).toBe(0);

    endStreamingTurn(live);
    expect(await nextRun(1)).toContain("shipit timer read");
  });

  it("waits for the end of a turn that cannot take a message", async () => {
    const live = registry.getOrCreate(S, "/tmp/s1", "claude");
    live.dispatch(testDispatch({ text: "the user's work" }));
    await nextRun(1);
    dueTimer();
    await runner.runPass();
    expect(live.queueLength).toBe(0);

    await endTurn();
    expect(await nextRun(2)).toContain("shipit timer read");
  });

  it("stays out of ShipIt's own steps and of a compaction", async () => {
    const { runner: live, sent } = inStreamingTurn();
    dueTimer();
    live.sessionHold = { release: () => {} } as never;
    await runner.runPass();
    live.sessionHold = null;
    noteCompactionTurn(live, true);
    await runner.runPass();
    expect(sent).toHaveLength(0);

    noteCompactionTurn(live, false);
    await runner.runPass();
    expect(sent).toHaveLength(1);
  });

  it("starts nothing on a session that a flow holds between turns, and spends no attempt", async () => {
    const live = registry.getOrCreate(S, "/tmp/s1", "claude");
    live.sessionHold = { release: () => {} } as never;
    dueTimer();
    await runner.runPass();
    expect(ran()).toHaveLength(0);
    expect(timers.armed(S)[0]).toMatchObject({ toldCount: 0 });

    live.sessionHold = null;
    await runner.runPass();
    await nextRun(1);
  });

  it("waits while a question waits for the user, and the notes wait too (req 17)", async () => {
    dueTimer();
    sessionManager.setAwaitingAnswer(S, true);
    await runner.runPass();
    expect(ran()).toHaveLength(0);
    // A turn that runs meanwhile, such as one for the inbox, does not use the note up.
    expect(read()).toEqual({ timers: [], waiting: 1 });
    expect(timers.due(S, new Date())).toHaveLength(1);

    // The user's reply releases the hold and starts a turn; the line goes into that turn.
    sessionManager.setAwaitingAnswer(S, false);
    const { sent } = inStreamingTurn();
    await runner.runPass();
    expect(sent).toHaveLength(1);
    expect(read().timers).toHaveLength(1);
  });

  it("does not wake a scheduled run that the user stopped", async () => {
    sessionManager.setRunStoppedAt(S, new Date().toISOString());
    dueTimer();
    await runner.runPass();
    expect(ran()).toHaveLength(0);
    expect(timers.due(S, new Date())).toHaveLength(1);
  });

  it("tries again after a pause that grows while the agent does not read, and never gives up", async () => {
    dueTimer();
    await runner.runPass();
    await nextRun(1);
    later(10 * MINUTE);
    // The turn itself was longer than the pause, which therefore runs from its end.
    await endTurn();
    await runner.runPass();
    expect(ran()).toHaveLength(1);

    later(61_000);
    await runner.runPass();
    await nextRun(2);
    await endTurn("error");
    later(61_000);
    await runner.runPass();
    expect(ran()).toHaveLength(2);
    later(MINUTE);
    await runner.runPass();
    await nextRun(3);

    read();
    await endTurn();
    later(120 * MINUTE);
    await runner.runPass();
    expect(ran()).toHaveLength(3);
  });

  it("does not hold a new timer back behind one that waits its pause", async () => {
    dueTimer("ignored");
    await runner.runPass();
    await nextRun(1);
    await endTurn();
    dueTimer("new");
    await runner.runPass();
    expect(await nextRun(2)).toContain("2 of your timers");
  });

  it("keeps the pause over a restart of ShipIt", async () => {
    dueTimer();
    await runner.runPass();
    await nextRun(1);
    await endTurn();

    runner = newRunner();
    await runner.runPass();
    expect(ran()).toHaveLength(1);
    later(61_000);
    await runner.runPass();
    await nextRun(2);
  });

  it("starts no turn for a timer that is disarmed while the session starts", async () => {
    const boot = await bootingRunner();
    const timer = dueTimer();
    const pass = runner.runPass();
    await flushTurn();
    expect(disarmSessionTimer(service, S, timer.id)).toBe(true);
    boot();
    await pass;
    await flushTurn();
    expect(ran()).toHaveLength(0);
  });

  it("starts no turn for one that waits its pause when the one that asked is disarmed meanwhile", async () => {
    const boot = await bootingRunner();
    const waits = dueTimer("waits for the quota reset");
    const reset = new Date(Date.now() + 300 * MINUTE).toISOString();
    timers.setRetry(waits.id, reset, 1);
    const asks = dueTimer("asks");
    const pass = runner.runPass();
    await flushTurn();
    disarmSessionTimer(service, S, asks.id);
    boot();
    await pass;
    await flushTurn();
    expect(ran()).toHaveLength(0);
    expect(timers.armed(S)).toMatchObject([{ id: waits.id, retryAt: reset, toldCount: 1 }]);
  });

  it("does not shorten the pause of one that only comes along", async () => {
    const waits = dueTimer("waits for the quota reset");
    const reset = new Date(Date.now() + 300 * MINUTE).toISOString();
    timers.setRetry(waits.id, reset, 1);
    dueTimer("asks");
    await runner.runPass();
    await nextRun(1);
    await endTurn();
    expect(timers.armed(S).find((t) => t.id === waits.id)?.retryAt).toBe(reset);
  });

  it.each([
    ["ShipIt stops", () => runner.stop()],
    ["the session is archived", () => { void sessionManager.whileArchiving(S, () => new Promise(() => {})); }],
  ])("starts no turn when %s while the session starts, and spends no attempt", async (_when, act) => {
    const boot = await bootingRunner();
    dueTimer();
    const pass = runner.runPass();
    await flushTurn();
    act();
    boot();
    await pass;
    await flushTurn();
    expect(ran()).toHaveLength(0);
    // Not even a container: the checkout can be gone.
    expect(registry.get(S)).toBeUndefined();
    expect(timers.armed(S)[0]).toMatchObject({ toldCount: 0 });
    expect(timers.armed(S)[0].retryAt).toBeUndefined();
    await runner.runPass();
    runner.onRunnerIdle(S);
    await flushTurn();
    expect(ran()).toHaveLength(0);
  });

  it("does nothing before ShipIt listens", async () => {
    dueTimer();
    const early = new TimerRunner({
      timers, sessionManager, runnerRegistry: registry, defaultAgentId: "claude", liveSteering: () => steering,
    });
    early.onRunnerIdle(S);
    await early.runPass();
    await flushTurn();
    expect(ran()).toHaveLength(0);
  });

  it("starts a session that became due while another one starts, with no wait for the next pass", async () => {
    sessionManager.track("s2", "Other", "/tmp/s2");
    const boot = await bootingRunner();
    dueTimer();
    const first = runner.runPass();
    await flushTurn();
    timers.add("s2", { dueAt: new Date(Date.now() - MINUTE), note: "other" });
    await runner.runPass();
    expect(registry.get("s2")).toBeUndefined();
    boot();
    await first;
    await waitForTurn(() => ran().length === 2, "both turns");
    registry.get("s2")?.dispose({ force: true });
  });

  it("puts the line into a turn that took the session while it was prepared", async () => {
    const boot = await bootingRunner();
    dueTimer();
    const pass = runner.runPass();
    await flushTurn();
    const { sent } = inStreamingTurn();
    boot();
    await pass;
    expect(sent).toHaveLength(1);
    expect(timers.armed(S)[0]).toMatchObject({ toldCount: 0 });
  });

  it("puts the line into a turn that began while the worker was asked for one", async () => {
    let answer!: (inFlight: boolean) => void;
    const live = registry.getOrCreate(S, "/tmp/s1", "claude");
    live.hasTurnInFlight = () => new Promise((resolve) => { answer = resolve; });
    dueTimer();
    const pass = runner.runPass();
    await flushTurn();
    const { sent } = inStreamingTurn();
    answer(true);
    await pass;
    expect(sent).toHaveLength(1);
  });

  it("tells the turn that comes next too, also when the session was never idle between them (req 11)", async () => {
    const { runner: live, sent } = inStreamingTurn();
    dueTimer();
    await runner.runPass();
    live.running = false;
    live.running = true;
    noteTurnReady(live);
    await runner.runPass();
    await runner.runPass();
    expect(sent).toHaveLength(2);
  });

  it("does not start a turn while the last one still settles", async () => {
    const live = registry.getOrCreate(S, "/tmp/s1", "claude");
    const lease = live.beginPostTurnWork();
    dueTimer();
    await runner.runPass();
    expect(ran()).toHaveLength(0);
    live.endPostTurnWork(lease);
    await runner.runPass();
    await nextRun(1);
  });

  it("calls a timer late by when the agent was told, not by when it read (req 16)", async () => {
    dueTimer("told in time", 10_000);
    await runner.runPass();
    await nextRun(1);
    later(5 * MINUTE);
    const [note] = read().timers;
    expect(note.late).toBeUndefined();
  });

  it("reads nothing for a timer that was disarmed while its turn ran, and the other one still", async () => {
    const one = dueTimer("one");
    dueTimer("two");
    await runner.runPass();
    await nextRun(1);
    disarmSessionTimer(service, S, one.id);
    expect(read().timers.map((t) => t.note)).toEqual(["two"]);
    expect(read()).toEqual({ timers: [] });
  });

  it("wakes nobody after the user's reply for a timer that was disarmed while the question waited", async () => {
    const timer = dueTimer();
    sessionManager.setAwaitingAnswer(S, true);
    await runner.runPass();
    disarmSessionTimer(service, S, timer.id);
    sessionManager.setAwaitingAnswer(S, false);
    await runner.runPass();
    expect(ran()).toHaveLength(0);
  });

  it("gives a turn that a compaction put back in the queue nothing to read once the timer is disarmed", async () => {
    const timer = dueTimer();
    let compactions = 0;
    turnDeps.shouldCompactBeforeTurn = async () => compactions++ === 0;
    await runner.runPass();
    // The compaction runs first, and the wake waits behind it.
    expect(await nextRun(1)).not.toContain("shipit timer read");
    disarmSessionTimer(service, S, timer.id);
    await endTurn();
    expect(await nextRun(2)).toContain("shipit timer read");
    expect(read()).toEqual({ timers: [] });
    await endTurn();
    await runner.runPass();
    expect(ran()).toHaveLength(2);
  });

  it("waits for the reset that a provider named when no credential could run the turn", async () => {
    const timer = dueTimer();
    const reset = new Date(Date.now() + 5 * 60 * MINUTE).toISOString();
    const dispatched: ((outcome: unknown) => void)[] = [];
    const live = registry.getOrCreate(S, "/tmp/s1", "claude");
    vi.spyOn(live, "dispatch").mockImplementation((opts) => {
      dispatched.push(opts.onTurnComplete as (outcome: unknown) => void);
      return { admitted: "started", settled: new Promise(() => {}) } as never;
    });
    await runner.runPass();
    dispatched[0]!({ status: "errored", errored: true, quotaRefused: { resetsAt: [reset] } });
    runner.onRunnerIdle(S);

    const [stored] = timers.armed(S);
    expect(stored).toMatchObject({ id: timer.id });
    expect(Date.parse(stored.retryAt!)).toBeGreaterThanOrEqual(Date.parse(reset));
    later(60 * MINUTE);
    await runner.runPass();
    expect(dispatched).toHaveLength(1);
    later(5 * 60 * MINUTE);
    await runner.runPass();
    expect(dispatched).toHaveLength(2);
  });

  it("does not shorten a longer pause for a reset that comes earlier", async () => {
    const timer = dueTimer();
    timers.setRetry(timer.id, new Date(Date.now() - 1000).toISOString(), 8);
    let settle!: (outcome: unknown) => void;
    const live = registry.getOrCreate(S, "/tmp/s1", "claude");
    vi.spyOn(live, "dispatch").mockImplementation((opts) => {
      settle = opts.onTurnComplete as (outcome: unknown) => void;
      return { admitted: "started", settled: new Promise(() => {}) } as never;
    });
    await runner.runPass();
    const { retryAt } = timers.armed(S)[0];
    settle({ status: "errored", errored: true, quotaRefused: { resetsAt: [new Date(Date.now() + 5 * MINUTE).toISOString()] } });
    expect(timers.armed(S)[0].retryAt).toBe(retryAt);
  });

  it("is not held back by a background job, but by a turn that no runner shows", async () => {
    const live = registry.getOrCreate(S, "/tmp/s1", "claude");
    vi.spyOn(live, "backgroundWorkDescriptions", "get").mockReturnValue(["npm run build"]);
    let inFlight = true;
    live.hasTurnInFlight = async () => inFlight;
    dueTimer();
    await runner.runPass();
    expect(ran()).toHaveLength(0);

    inFlight = false;
    await runner.runPass();
    await nextRun(1);
  });

  it("stays due through a Stop, and is told again after its pause (req 18)", async () => {
    dueTimer();
    await runner.runPass();
    await nextRun(1);
    registry.get(S)!.wasInterrupted = true;
    await endTurn();
    expect(timers.due(S, new Date())).toHaveLength(1);
    later(61_000);
    await runner.runPass();
    await nextRun(2);
  });
});
