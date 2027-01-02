import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DatabaseManager } from "../../shared/database.js";
import type { AgentId } from "../../shared/types.js";
import { SessionManager } from "../sessions.js";
import { SessionInboxStore } from "../session-inbox-store.js";
import { SessionRunnerRegistry, type SessionRunnerInterface, type SystemTurnDeps } from "../session-runner.js";
import {
  flushTurn,
  makeDispatchTurnDeps,
  testDispatch,
  waitForTurn,
  type FakeAgent,
} from "../integration_tests/dispatch-test-helpers.js";
import { requeueUndeliveredSteers } from "../ws-handlers/agent-message-builder.js";
import {
  buildInboxNotice,
  INBOX_QUESTION_TURN_TEXT,
  INBOX_TURN_TEXT,
  prepareInboxNotice,
} from "./session-inbox-notice.js";
import { SessionInbox, type SessionInboxDeps } from "./session-inbox.js";
import { noteTurnReady } from "../turn-stop-request.js";

const CHILD = { sessionId: "child", sessionTitle: "Child", relation: "child" as const };
const APPROVED = { sessionId: "other", sessionTitle: "Other", relation: "proposed" as const };

describe("SessionInbox (docs/328-session-message-inbox)", () => {
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let store: SessionInboxStore;
  let registry: SessionRunnerRegistry;
  let inbox: SessionInbox;
  let agents: FakeAgent[];
  let steering: boolean;
  let liveWork: boolean;
  let inline: boolean;
  let turnDeps: SystemTurnDeps;

  beforeEach(() => {
    dbManager = new DatabaseManager(":memory:");
    sessionManager = new SessionManager(dbManager);
    sessionManager.track("parent", "Parent", "/tmp/parent");
    store = new SessionInboxStore(dbManager);
    agents = [];
    steering = false;
    liveWork = false;
    inline = false;

    const { deps } = makeDispatchTurnDeps(agents, []);
    turnDeps = deps;
    // Echo the real prompt through, so the assertions read what the agent was given.
    deps.buildRunParams = vi.fn(async (_sessionId: string, _agentId: AgentId, prompt: string) => ({
      prompt,
      cwd: "/tmp/parent",
    })) as unknown as SystemTurnDeps["buildRunParams"];
    deps.inboxNotice = (sessionId) => prepareInboxNotice(store, sessionId, { inline });
    deps.steerInputs = () => ({ liveSteering: steering, steeringCapable: steering });
    // The dispatch gate reads the hold too, so a test of the hold must reach it.
    deps.answerHold = sessionManager;

    registry = new SessionRunnerRegistry({
      onRunnerCreated: (runner) => runner.setSystemTurnDeps(deps),
      onRunnerIdle: (sessionId) => inbox.onRunnerIdle(sessionId),
    });
    inbox = makeInbox({ probeLiveWork: async () => liveWork });
  });

  afterEach(() => {
    for (const id of ["parent", "second"]) registry.get(id)?.dispose({ force: true });
    dbManager.close();
    vi.restoreAllMocks();
  });

  const makeInbox = (over: Partial<SessionInboxDeps> = {}) =>
    new SessionInbox({ store, sessionManager, runnerRegistry: registry, defaultAgentId: "claude", ...over });

  const parent = () => sessionManager.get("parent")!;
  const ran = () => agents.filter((a) => a.run.mock.calls.length > 0);
  const promptOf = (agent: FakeAgent) => String((agent.run.mock.calls[0]?.[0] as { prompt?: string }).prompt);

  async function nextRun(count: number): Promise<string> {
    await waitForTurn(() => ran().length === count, `agent run ${count}`);
    return promptOf(ran()[count - 1]!);
  }

  async function endTurn(status: "success" | "error" = "success"): Promise<void> {
    const agent = ran().at(-1)!;
    const turns = ran().length;
    const idle = new Promise<void>((resolve) => registry.get("parent")!.once("idle", () => resolve()));
    agent.emit("event", { type: "agent_result", status, sessionId: "agent-sid" });
    agent.emit("done", 0);
    // The turn is over at its idle signal, or when a queued turn started with no idle between.
    await Promise.race([idle, waitForTurn(() => ran().length > turns, "the next turn")]);
    // The idle trigger tells in the background; let it finish before the test reads.
    await flushTurn();
  }

  async function postTwoDuringSlowProbe(): Promise<string[]> {
    let release!: (working: boolean) => void;
    const probing = new Promise<boolean>((resolve) => { release = resolve; });
    const slow = makeInbox({ probeLiveWork: () => probing });
    const first = slow.post(parent(), { origin: CHILD, body: "one" });
    const second = slow.post(parent(), { origin: CHILD, body: "two" });
    release(false);
    return [(await first).told, (await second).told].sort();
  }

  /** A runner in a streaming turn that can take a steer, as `session-runner.test.ts` builds one. */
  function inStreamingTurn(): {
    runner: SessionRunnerInterface;
    sent: string[];
    setPermissionMode: ReturnType<typeof vi.fn>;
  } {
    steering = true;
    const runner = registry.getOrCreate("parent", "/tmp/parent", "claude");
    const sent: string[] = [];
    const setPermissionMode = vi.fn();
    runner.setAgent({ sendUserMessage: (text: string) => sent.push(text), setPermissionMode, kill: () => {} } as never);
    runner.running = true;
    noteTurnReady(runner);
    runner.isStreamingActive = true;
    return { runner, sent, setPermissionMode };
  }

  function endStreamingTurn(runner: SessionRunnerInterface): void {
    steering = false;
    runner.setAgent(null);
    runner.isStreamingActive = false;
    runner.running = false;
    inbox.onRunnerIdle("parent");
  }

  // docs/322 req 10 — the user approved the message, and not the text that ShipIt tells the agent.
  it.each([CHILD, APPROVED])("marks the notice as ShipIt's own, in a turn and as a steer: $relation", async (origin) => {
    const append = vi.fn();
    turnDeps.listenerDeps.chatHistoryManager.append = append;
    await inbox.post(parent(), { origin, body: "one" });
    await nextRun(1);
    expect(append).toHaveBeenCalledWith("parent", expect.objectContaining({ role: "user", fromShipIt: true }));
    store.takeUnread("parent");
    await endTurn();

    const { runner } = inStreamingTurn();
    expect((await inbox.post(parent(), { origin, body: "two" })).told).toBe("steered");
    expect(runner.steeredMessages.map((s) => s.fromShipIt)).toEqual([true]);
  });

  it("starts one short turn for an idle session, and the notice rides it (req 3)", async () => {
    const { told } = await inbox.post(parent(), { origin: CHILD, body: "the regen command is broken" });

    expect(told).toBe("started");
    const prompt = await nextRun(1);
    expect(prompt).toContain(buildInboxNotice(1));
    expect(prompt.endsWith(INBOX_TURN_TEXT)).toBe(true);
    // The message text is not in the turn: the agent reads the inbox for it (req 1).
    expect(prompt).not.toContain("the regen command is broken");

    inbox.read("parent");
    await endTurn();
    expect(store.owed("parent")).toBeUndefined();
    expect(ran()).toHaveLength(1);
  });

  it("stores for a sender that tells later, and starts nothing until it does", async () => {
    const alongside = vi.fn();
    inbox.add("parent", { body: "Child PR #7 merged." }, alongside);
    await flushTurn();

    expect(alongside).toHaveBeenCalledTimes(1);
    expect(store.owed("parent")).toMatchObject({ unread: 1 });
    expect(ran()).toHaveLength(0);

    expect(await inbox.tell("parent")).toBe("started");
    expect(await nextRun(1)).toContain(buildInboxNotice(1));
  });

  it("gives a busy session one turn for all the messages that arrived, not one for each (req 1, req 5)", async () => {
    const runner = registry.getOrCreate("parent", "/tmp/parent", "claude");
    runner.dispatch(testDispatch({ text: "the user's own work" }));
    expect(await nextRun(1)).toBe("the user's own work");

    for (const body of ["report one", "report two", "report three"]) {
      expect((await inbox.post(parent(), { origin: CHILD, body })).told).toBe("later");
    }
    expect(runner.queueLength).toBe(0);

    await endTurn();
    const prompt = await nextRun(2);
    expect(prompt).toContain(buildInboxNotice(3));
    expect(inbox.read("parent").map((m) => m.id)).toHaveLength(3);

    await endTurn();
    expect(ran()).toHaveLength(2);
  });

  it("rides a turn that the user queued, and then starts no turn of its own", async () => {
    const runner = registry.getOrCreate("parent", "/tmp/parent", "claude");
    runner.dispatch(testDispatch({ text: "first" }));
    await nextRun(1);
    await inbox.post(parent(), { origin: CHILD, body: "a report" });
    runner.dispatch(testDispatch({ text: "the user's next message" }));

    await endTurn();
    const prompt = await nextRun(2);
    expect(prompt).toContain(buildInboxNotice(1));
    expect(prompt.endsWith("the user's next message")).toBe(true);

    inbox.read("parent");
    await endTurn();
    expect(store.owed("parent")).toBeUndefined();
    expect(ran()).toHaveLength(2);
  });

  it("starts a turn of its own after a turn whose agent did not read the notice (planning#222)", async () => {
    const runner = registry.getOrCreate("parent", "/tmp/parent", "claude");
    store.add("parent", { origin: CHILD, body: "a report" });
    runner.dispatch(testDispatch({ text: "the user's message" }));
    expect(await nextRun(1)).toContain(buildInboxNotice(1));

    // The agent produced its result and did not run the read command.
    await endTurn();

    const prompt = await nextRun(2);
    expect(prompt).toContain(buildInboxNotice(1));
    expect(prompt.endsWith(INBOX_TURN_TEXT)).toBe(true);
  });

  it("steers the notice into a streaming turn, one time until the agent reads (req 7)", async () => {
    const { sent } = inStreamingTurn();

    expect((await inbox.post(parent(), { origin: CHILD, body: "one" })).told).toBe("steered");
    expect((await inbox.post(parent(), { origin: CHILD, body: "two" })).told).toBe("steered");
    expect(sent).toEqual([buildInboxNotice(1)]);

    expect(inbox.read("parent").map((m) => m.text)).toHaveLength(2);

    expect((await inbox.post(parent(), { origin: CHILD, body: "three" })).told).toBe("steered");
    expect(sent).toEqual([buildInboxNotice(1), buildInboxNotice(1)]);
  });

  it("leaves the running turn's permission mode as it is", async () => {
    const { runner, sent, setPermissionMode } = inStreamingTurn();
    runner.appliedPermissionMode = "plan";

    expect((await inbox.post(parent(), { origin: CHILD, body: "one" })).told).toBe("steered");

    expect(sent).toHaveLength(1);
    expect(setPermissionMode).not.toHaveBeenCalled();
    expect(runner.appliedPermissionMode).toBe("plan");
  });

  it("does not put a steered notice in the queue when the CLI did not take it", async () => {
    const { runner } = inStreamingTurn();
    await inbox.post(parent(), { origin: CHILD, body: "one" });

    expect(runner.steeredMessages.map((m) => m.text)).toEqual([buildInboxNotice(1)]);

    // The turn ends with no echo of the steer. A user's message in this state is queued again.
    const queued = requeueUndeliveredSteers(runner, () => {});

    expect(queued).toBe(0);
    expect(runner.queueLength).toBe(0);
    // The transcript keeps no notice that the agent did not get.
    expect(runner.steeredMessages).toEqual([]);
    // The notice is still owed, so the idle trigger gives the session its turn.
    endStreamingTurn(runner);
    expect(await nextRun(1)).toContain(buildInboxNotice(1));
  });

  it("tells an agent that does not read again, after a wait that grows, until it reads (planning#222)", async () => {
    const { runner, sent } = inStreamingTurn();
    await inbox.post(parent(), { origin: CHILD, body: "a report" });
    expect(sent).toHaveLength(1);

    endStreamingTurn(runner);
    expect(await nextRun(1)).toContain(buildInboxNotice(1));

    // The agent ends this turn too without a read: the message is still owed, after a wait.
    await endTurn();
    expect(store.owed("parent")).toMatchObject({ unread: 1 });
    expect(await inbox.tell("parent")).toBe("later");
    await inbox.sweep();
    expect(ran()).toHaveLength(1);

    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 61_000);
    await inbox.sweep();
    expect(await nextRun(2)).toContain(buildInboxNotice(1));

    expect(inbox.read("parent")).toHaveLength(1);
    await endTurn();
    expect(store.owed("parent")).toBeUndefined();
    await inbox.sweep();
    expect(ran()).toHaveLength(2);
  });

  it("starts nothing when the steered notice was read before the turn ended", async () => {
    const { runner } = inStreamingTurn();
    await inbox.post(parent(), { origin: CHILD, body: "a report" });
    inbox.read("parent");

    endStreamingTurn(runner);
    await inbox.sweep();

    expect(ran()).toHaveLength(0);
  });

  it("waits before it tries again after a turn that did not reach the agent", async () => {
    await inbox.post(parent(), { origin: CHILD, body: "a report" });
    await nextRun(1);

    await endTurn("error");
    // The idle trigger ran at the end of that turn. No receipt, so the notice is still owed.
    expect(store.owed("parent")).toBeDefined();
    await inbox.sweep();
    expect(ran()).toHaveLength(1);

    const realNow = Date.now.bind(Date);
    let ahead = 61_000;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + ahead);
    await inbox.sweep();
    expect(await nextRun(2)).toContain(buildInboxNotice(1));

    // The second failure doubles the wait one time: two minutes, not four.
    await endTurn("error");
    ahead += 61_000;
    await inbox.sweep();
    expect(ran()).toHaveLength(2);
    ahead += 61_000;
    await inbox.sweep();
    await nextRun(3);
  });

  it("starts the next turn at once for a message that arrived during the turn it started", async () => {
    await inbox.post(parent(), { origin: CHILD, body: "first" });
    await nextRun(1);
    // The session's turn runs and cannot take a steer, so this one waits for the turn to end.
    expect((await inbox.post(parent(), { origin: CHILD, body: "second" })).told).toBe("later");

    // The turn ends without a read. "second" is newer than that turn told of, so it does not wait.
    await endTurn();

    expect(await nextRun(2)).toContain(buildInboxNotice(2));
  });

  it("stays off a turn that a driver owns, and is still owed after it", async () => {
    store.add("parent", { origin: CHILD, body: "a report" });
    const runner = registry.getOrCreate("parent", "/tmp/parent", "claude");

    runner.dispatch(testDispatch({ text: "resolve the conflict in src/a.ts", postTurn: "none" }));

    expect(await nextRun(1)).toBe("resolve the conflict in src/a.ts");
    // The driver's turn carried no notice, so its end is no receipt for one.
    ran()[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    ran()[0]!.emit("done", 0);
    await waitForTurn(() => !runner.running, "the driver's turn ended");
    expect(store.owed("parent")).toMatchObject({ unread: 1, since: 0 });
  });

  it("starts no turn while the worker still has work that no runner shows", async () => {
    // After a restart: no runner, and a resident process with a background job.
    liveWork = true;

    expect((await inbox.post(parent(), { origin: CHILD, body: "a report" })).told).toBe("later");
    expect(registry.get("parent")).toBeUndefined();

    liveWork = false;
    await inbox.sweep();
    await nextRun(1);
  });

  it("starts no turn while the runner's own worker still runs a turn", async () => {
    const runner = registry.getOrCreate("parent", "/tmp/parent", "claude");
    let inFlight = true;
    runner.hasTurnInFlight = async () => inFlight;

    expect((await inbox.post(parent(), { origin: CHILD, body: "a report" })).told).toBe("later");
    expect(ran()).toHaveLength(0);

    inFlight = false;
    await inbox.sweep();
    await nextRun(1);
  });

  it("starts the session one time when two messages arrive together", async () => {
    expect(await postTwoDuringSlowProbe()).toEqual(["later", "started"]);
    expect(await nextRun(1)).toContain(buildInboxNotice(2));
    expect(ran()).toHaveLength(1);
  });

  it("counts one failure when two messages meet a session that cannot start", async () => {
    dbManager.db.prepare("UPDATE sessions SET workspace_dir = NULL WHERE id = ?").run("parent");
    vi.spyOn(console, "error").mockImplementation(() => {});

    // One attempt, so one failure: two would double the wait for a single fault.
    expect(await postTwoDuringSlowProbe()).toEqual(["failed", "later"]);
  });

  describe("a container that is older than the running ShipIt", () => {
    const OLD = { get: () => ({ status: "running", workerBuildId: "old-build" }) } as never;
    let build: string | undefined;

    beforeEach(() => {
      build = process.env.SHIPIT_BUILD_ID;
      process.env.SHIPIT_BUILD_ID = "new-build";
      inline = true;
    });
    afterEach(() => {
      if (build === undefined) delete process.env.SHIPIT_BUILD_ID;
      else process.env.SHIPIT_BUILD_ID = build;
    });

    it("gets the messages in the notice, and its receipt marks them read", async () => {
      await inbox.post(parent(), { origin: CHILD, body: "the regen command is broken" });

      const prompt = await nextRun(1);
      expect(prompt).toContain("the regen command is broken");
      expect(prompt).toContain("Child");
      expect(store.unread("parent")).toHaveLength(1);

      await endTurn();
      expect(store.unread("parent")).toEqual([]);
      expect(inbox.read("parent", { all: true })).toHaveLength(1);
      expect(ran()).toHaveLength(1);
    });

    it("gets no steered notice: its agent cannot run the command, and a steer has no receipt", async () => {
      const { sent } = inStreamingTurn();
      const old = makeInbox({ containerManager: OLD });

      expect((await old.post(parent(), { origin: CHILD, body: "a report" })).told).toBe("later");
      expect(sent).toEqual([]);
    });
  });

  it("starts no turn while the resident process has background work", async () => {
    const runner = registry.getOrCreate("parent", "/tmp/parent", "claude");
    runner.isStreamingActive = true;
    runner.setBackgroundTasks([{ id: "task-1", description: "a long build" }]);

    expect((await inbox.post(parent(), { origin: CHILD, body: "a report" })).told).toBe("later");
    expect(ran()).toHaveLength(0);

    runner.clearBackgroundTasks();
    await inbox.sweep();
    await nextRun(1);
  });

  it("starts the session when its runner says running but its container is gone", async () => {
    const stale = registry.getOrCreate("parent", "/tmp/parent", "claude");
    stale.running = true;
    const withContainers = makeInbox({ containerManager: { get: () => undefined } as never });

    expect((await withContainers.post(parent(), { origin: CHILD, body: "a report" })).told).toBe("started");
    expect(stale.disposed).toBe(true);
    expect(await nextRun(1)).toContain(buildInboxNotice(1));
  });

  // docs/233-child-session-report req 1 — a parent's message wakes a child that is done.
  it("boots a fresh runner for a merged session whose container was stopped", async () => {
    sessionManager.markMerged("parent");
    const leftover = registry.getOrCreate("parent", "/tmp/parent", "claude");
    const stopped = makeInbox({ containerManager: { get: () => ({ status: "stopped" }) } as never });
    const PARENT = { sessionId: "coordinator", sessionTitle: "Coordinator", relation: "parent" as const };

    expect((await stopped.post(parent(), { origin: PARENT, body: "start the second PR" })).told).toBe("started");
    expect(leftover.disposed).toBe(true);
    expect(registry.get("parent")).not.toBe(leftover);
    expect(await nextRun(1)).toContain(buildInboxNotice(1));
  });

  it("tells the agent while its question waits, and the question still holds other turns (docs/322 req 2)", async () => {
    sessionManager.setAwaitingAnswer("parent", true);

    expect((await inbox.post(parent(), { origin: CHILD, body: "a report" })).told).toBe("started");
    const prompt = await nextRun(1);
    expect(prompt).toContain(buildInboxNotice(1));
    expect(prompt.endsWith(INBOX_QUESTION_TURN_TEXT)).toBe(true);
    expect(sessionManager.heldTurns("parent")).toEqual([]);

    inbox.read("parent");
    await endTurn();
    expect(sessionManager.isAwaitingAnswer("parent")).toBe(true);
    expect(ran()).toHaveLength(1);
  });

  it("starts one turn for each new batch while the question waits, even when the agent did not read", async () => {
    sessionManager.setAwaitingAnswer("parent", true);
    await inbox.post(parent(), { origin: CHILD, body: "a report" });
    await nextRun(1);
    await endTurn();
    // Still unread, so the user's reply carries the notice; but no turn tells it again.
    expect(store.unread("parent")).toHaveLength(1);

    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 2 * 60 * 60_000);
    await inbox.sweep();
    // A restart forgets what the class kept in memory; the told batch is saved.
    inbox = makeInbox();
    await inbox.sweep();
    expect(ran()).toHaveLength(1);

    expect((await inbox.post(parent(), { origin: CHILD, body: "a second report" })).told).toBe("started");
    expect(await nextRun(2)).toContain(buildInboxNotice(2));
  });

  it("leaves a batch owed while the question waits when its turn fails before the agent gets it", async () => {
    turnDeps.buildRunParams = vi.fn(async () => {
      throw new Error("setup failed");
    }) as unknown as SystemTurnDeps["buildRunParams"];
    sessionManager.setAwaitingAnswer("parent", true);

    expect((await inbox.post(parent(), { origin: CHILD, body: "a report" })).told).toBe("started");
    await waitForTurn(() => registry.get("parent")?.running === false, "the failed setup");
    await flushTurn();
    expect(ran()).toHaveLength(0);
    expect(store.owed("parent")).toMatchObject({ unread: 1 });
  });

  it("tells again as the user's response when they approve a message while the session boots (docs/322 req 6)", async () => {
    sessionManager.setAwaitingAnswer("parent", true);
    let approve: (() => void) | undefined = () => store.add("parent", { origin: APPROVED, body: "approved" });
    inbox = makeInbox({
      restoreWorkspace: async () => {
        approve?.();
        approve = undefined;
        return true;
      },
    });

    expect((await inbox.post(parent(), { origin: CHILD, body: "a report" })).told).toBe("later");
    const prompt = await nextRun(1);
    expect(prompt).toContain(buildInboxNotice(2));
    expect(prompt.endsWith(INBOX_TURN_TEXT)).toBe(true);
    expect(sessionManager.isAwaitingAnswer("parent")).toBe(false);
  });

  it("runs no compaction before the inbox turn while the question waits, so the turn is not held", async () => {
    turnDeps.shouldCompactBeforeTurn = vi.fn(async () => true);
    sessionManager.setAwaitingAnswer("parent", true);

    await inbox.post(parent(), { origin: CHILD, body: "a report" });
    const prompt = await nextRun(1);
    expect(prompt.endsWith(INBOX_QUESTION_TURN_TEXT)).toBe(true);
    expect(sessionManager.heldTurns("parent")).toEqual([]);
  });

  it("refuses the inbox turn at the gate when the run was stopped after the wake read the hold", () => {
    sessionManager.setAwaitingAnswer("parent", true);
    const runner = registry.getOrCreate("parent", "/tmp/parent", "claude");
    sessionManager.setRunStoppedAt("parent", "2026-11-02T09:00:00.000Z");

    const handle = runner.dispatch(
      testDispatch({ text: INBOX_QUESTION_TURN_TEXT, automatic: true }),
      { whenBusy: "refuse", passesQuestionHold: true },
    );
    expect(handle.admitted).toBe("refused");
    expect(ran()).toHaveLength(0);
  });

  it("holds the turn for a stopped scheduled run (docs/324 req 33)", async () => {
    sessionManager.setRunStoppedAt("parent", "2026-11-02T09:00:00.000Z");

    expect((await inbox.post(parent(), { origin: CHILD, body: "a report" })).told).toBe("later");
    expect(registry.get("parent")).toBeUndefined();
    expect(sessionManager.heldTurns("parent")).toEqual([]);
  });

  it("takes a message the user approved as the user's response to the question (docs/322 req 6)", async () => {
    sessionManager.setAwaitingAnswer("parent", true);

    expect((await inbox.post(parent(), { origin: APPROVED, body: "approved by the user" })).told).toBe("started");
    expect(await nextRun(1)).toContain(buildInboxNotice(1));
    expect(sessionManager.isAwaitingAnswer("parent")).toBe(false);
  });

  it("tells every session that is owed a notice from the sweep", async () => {
    sessionManager.track("second", "Second", "/tmp/second");
    store.add("parent", { origin: CHILD, body: "stored before a restart" });
    store.add("second", { origin: CHILD, body: "stored before a restart" });

    await inbox.sweep();

    await waitForTurn(() => ran().length === 2, "both sessions started");
    expect(registry.get("parent")?.running).toBe(true);
    expect(registry.get("second")?.running).toBe(true);
  });

  it("tells nobody about a session that is archived", async () => {
    sessionManager.archive("parent");

    expect((await inbox.post(parent(), { origin: CHILD, body: "a report" })).told).toBe("later");
    expect(registry.get("parent")).toBeUndefined();
  });

  it("frames an agent's text with its sender and leaves ShipIt's own text bare", async () => {
    store.add("parent", { origin: CHILD, body: "from the child's agent" });
    store.add("parent", { body: "Child PR #7 merged" });

    const [fromAgent, fromShipIt] = inbox.read("parent");
    expect(fromAgent!.from).toEqual(CHILD);
    expect(fromAgent!.text).toContain("from the child's agent");
    expect(fromAgent!.text).not.toBe("from the child's agent");
    expect(fromAgent!.text).toContain("Child");
    expect(fromShipIt!.from).toBeUndefined();
    expect(fromShipIt!.text).toBe("Child PR #7 merged");

    expect(inbox.read("parent")).toEqual([]);
    expect(inbox.read("parent", { all: true })).toHaveLength(2);
  });
});
