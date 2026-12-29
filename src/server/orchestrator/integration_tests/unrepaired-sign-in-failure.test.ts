import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { SessionWorker } from "../../session/session-worker.js";
import { ContainerSessionRunner } from "../container-session-runner.js";
import { recordSteeredMessage } from "../ws-handlers/agent-message-builder.js";
import type { SystemTurnDeps } from "../session-runner.js";
import type { TurnOutcome } from "../turn-settlement.js";
import { POST_TURN_HOLD_MAX_MS } from "../post-turn-hold.js";
import { interruptAgentTurn } from "../services/agent-interrupt.js";
import { ChatHistoryManager } from "../chat-history.js";
import { SessionManager } from "../sessions.js";
import { UsageManager } from "../usage.js";
import { DatabaseManager } from "../../shared/database.js";
import type { AgentId, AgentProcess, AgentProcessEvents, AgentRunParams } from "../../shared/types.js";
import { testDispatch } from "./dispatch-test-helpers.js";

class WorkerAgent extends EventEmitter<AgentProcessEvents> implements AgentProcess {
  readonly agentId: AgentId = "claude";
  readonly isStreaming = true;
  prompt: string | undefined;
  killed = false;

  run(params: AgentRunParams): void { this.prompt = params.prompt; }
  writeStdin(): void {}
  sendUserMessage(): void {}
  interrupt(): void {}
  kill(): void {
    if (this.killed) return;
    this.killed = true;
    setTimeout(() => { this.emit("done", 143); }, 5);
  }
  writeMcpConfig(): Record<string, never> { return {}; }
}

async function waitFor(fn: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitFor(${label}) timed out`);
}

const SESSION_ID = "sign-in-session";

// The runner drops what a detached process sends, so a fake that emits `done` hides the fault.
describe("a sign-in failure that ShipIt cannot repair, in a container session (docs/179)", () => {
  let worker: SessionWorker;
  let runner: ContainerSessionRunner;
  let agents: WorkerAgent[];
  let db: DatabaseManager;
  let history: ChatHistoryManager;
  let deps: SystemTurnDeps;
  let order: string[];
  let committing: Promise<void>;

  beforeEach(async () => {
    agents = [];
    order = [];
    committing = Promise.resolve();
    worker = new SessionWorker({
      agentFactory: () => {
        const agent = new WorkerAgent();
        agents.push(agent);
        return agent;
      },
      port: 0,
      host: "127.0.0.1",
    });
    const address = await worker.start();
    db = new DatabaseManager(":memory:");
    const sessionManager = new SessionManager(db);
    sessionManager.track(SESSION_ID, "Session", "/tmp/sign-in-session");
    history = new ChatHistoryManager(db);
    runner = new ContainerSessionRunner({
      sessionId: SESSION_ID,
      sessionDir: "/tmp/sign-in-session",
      defaultAgentId: "claude",
      workerUrl: address.replace("0.0.0.0", "127.0.0.1"),
    });
    deps = {
      agentFactory: (agentId) => runner.createAgent(agentId),
      autoCommit: vi.fn(),
      scheduleAutoPush: () => {},
      commitTurn: async () => {
        await committing;
        order.push("commit");
        return "hash";
      },
      buildRunParams: async (_s, _a, prompt) => ({ prompt, cwd: "/workspace" }),
      prepareAgentEnv: async () => ({ turnRoute: { kind: "reserved", id: "key-1" } }),
      routeProfile: () => ({ billingMode: "key", serviceId: "deepseek" }),
      listenerDeps: {
        sessionManager,
        chatHistoryManager: history,
        usageManager: new UsageManager(db),
        sseBroadcast: () => {},
        broadcastLog: () => {},
        getSelectedModel: () => undefined,
      },
    };
    runner.setSystemTurnDeps(deps);
    runner.on("message", (m) => { if (m.type === "system_user_message") order.push(`prompt: ${m.text}`); });
    runner.on("idle", () => { order.push("idle"); });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    runner.dispose({ force: true });
    await worker.stop();
    db.close();
  });

  const start = async (text: string, n: number): Promise<TurnOutcome[]> => {
    const outcomes: TurnOutcome[] = [];
    runner.dispatch(testDispatch({ text, onTurnComplete: (o) => { outcomes.push(o); } }));
    await waitFor(() => agents[n]?.prompt === text, `${text} runs`);
    return outcomes;
  };
  const rows = () => history.load(SESSION_ID).map((m) => (m.isError ? "error" : m.text));
  const quiet = () => new Promise((r) => setTimeout(r, 100));

  it("commits the turn's work, settles it and goes idle", async () => {
    const outcomes = await start("first", 0);
    agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Partial" }] });
    agents[0]!.emit("auth_required");
    await waitFor(() => outcomes.length > 0, "turn settled");
    await quiet();
    expect(order).toEqual(["prompt: first", "commit", "idle"]);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.status).toBe("errored");
    // `shipit session wait` reads it for a child session.
    expect(runner.lastTurnErrored).toBe(true);
    expect(rows()).toEqual(["first", "Partial", "error"]);
    expect(runner.running).toBe(false);
    expect(runner.agentBusy).toBe(false);
  });

  it("commits before the queued turn starts, and leaves that turn running", async () => {
    await start("first", 0);
    runner.dispatch(testDispatch({ text: "second" }));
    agents[0]!.emit("auth_required");
    await waitFor(() => agents[1]?.prompt === "second", "queued turn runs");
    await quiet();
    expect(order).toEqual(["prompt: first", "commit", "prompt: second"]);
    expect(rows()).toEqual(["first", "error", "second"]);
    expect(runner.running).toBe(true);
  });

  it("holds a message that comes during the commit until the commit is done", async () => {
    let commit!: () => void;
    committing = new Promise((resolve) => { commit = resolve; });
    await start("first", 0);
    agents[0]!.emit("auth_required");
    await waitFor(() => !runner.running, "turn ended");
    runner.dispatch(testDispatch({ text: "second" }));
    await quiet();
    expect(agents).toHaveLength(1);
    expect(runner.agentBusy).toBe(true);
    commit();
    await waitFor(() => agents[1]?.prompt === "second", "second turn runs");
    await quiet();
    expect(order).toEqual(["prompt: first", "commit", "prompt: second"]);
    expect(runner.running).toBe(true);
  });

  it("starts the queue after a self-woken turn that had a result and then failed sign-in", async () => {
    let endPrFlow!: () => void;
    const prFlow = new Promise<void>((resolve) => { endPrFlow = resolve; });
    const postTurnPrFlow = vi.fn(async () => { await prFlow; });
    deps.postTurnPrFlow = postTurnPrFlow;
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    const agent = agents[0]!;
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "first turn in its PR flow");
    agent.emit("event", { type: "agent_self_wake", summary: "job done" });
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Woken" }] });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    agent.emit("auth_required");
    await waitFor(() => rows().includes("error"), "sign-in error");
    runner.dispatch(testDispatch({ text: "second" }));
    endPrFlow();
    await waitFor(() => agents[1]?.prompt === "second", "queued turn runs");
    await quiet();
    expect(runner.running).toBe(true);
    expect(order.filter((step) => step === "commit")).toHaveLength(2);
  });

  it("starts the queue when another turn came and went during the handover", async () => {
    let endPrFlow!: () => void;
    const prFlow = new Promise<void>((resolve) => { endPrFlow = resolve; });
    const postTurnPrFlow = vi.fn(async () => { await prFlow; });
    deps.postTurnPrFlow = postTurnPrFlow;
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "first turn in its PR flow");
    agents[0]!.emit("event", { type: "agent_self_wake", summary: "job done" });
    agents[0]!.emit("auth_required");
    await waitFor(() => rows().includes("error"), "sign-in error");
    runner.dispatch(testDispatch({ text: "second" }));
    // A rebase step passes the commit hold, and here it has already ended.
    runner.turnEpoch += 1;
    endPrFlow();
    await waitFor(() => agents[1]?.prompt === "second", "queued turn runs");
    expect(runner.running).toBe(true);
  });

  it("starts the queue when the turn before hangs in its PR flow for longer than the hold", async () => {
    const postTurnPrFlow = vi.fn(() => new Promise<void>(() => {}));
    deps.postTurnPrFlow = postTurnPrFlow;
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "first turn in its PR flow");
    const timers = vi.spyOn(globalThis, "setTimeout");
    agents[0]!.emit("event", { type: "agent_self_wake", summary: "job done" });
    agents[0]!.emit("auth_required");
    await waitFor(() => rows().includes("error"), "sign-in error");
    runner.dispatch(testDispatch({ text: "second" }));
    await quiet();
    expect(agents).toHaveLength(1);

    const longTimers = () => timers.mock.calls.filter(([, ms]) => ms !== undefined && ms > POST_TURN_HOLD_MAX_MS);
    const expiry = longTimers()[0]!;
    // Still held, because another hold moved the deadline: the timer is armed again.
    (expiry[0] as () => void)();
    expect(longTimers()).toHaveLength(2);
    expect(agents).toHaveLength(1);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + expiry[1]!);
    (expiry[0] as () => void)();
    vi.mocked(Date.now).mockRestore();
    await waitFor(() => agents[1]?.prompt === "second", "queued turn runs");
  });

  it("reads as errored while the turn before is still in its PR flow", async () => {
    let endPrFlow!: () => void;
    const prFlow = new Promise<void>((resolve) => { endPrFlow = resolve; });
    const postTurnPrFlow = vi.fn(async () => { await prFlow; });
    deps.postTurnPrFlow = postTurnPrFlow;
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "first turn in its PR flow");
    agents[0]!.emit("event", { type: "agent_self_wake", summary: "job done" });
    agents[0]!.emit("auth_required");
    await waitFor(() => rows().includes("error"), "sign-in error");
    // `shipit session wait` takes a runner that is not running as finished, and reads this.
    expect(runner.running).toBe(false);
    expect(runner.lastTurnErrored).toBe(true);
    endPrFlow();
    await waitFor(() => !runner.agentBusy, "turn ended");
    expect(runner.lastTurnErrored).toBe(true);
  });

  /** The running process ends a turn of its own while it takes the prompt, and then reads the prompt. */
  const readBehindOwnTurn = async (opts: Parameters<typeof testDispatch>[0]) => {
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    const agent = agents[0]!;
    const sent = vi.spyOn(agent, "sendUserMessage");
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => !runner.agentBusy, "first turn ended");
    const prFlow = vi.fn(async () => {});
    deps.postTurnPrFlow = prFlow;
    let accept!: () => void;
    const submission = new Promise<void>((resolve) => { accept = resolve; });
    runner.getAgent()!.submissionSettled = () => submission;
    const outcomes: TurnOutcome[] = [];
    runner.dispatch(testDispatch({ ...opts, onTurnComplete: (o) => { outcomes.push(o); } }));
    await waitFor(() => sent.mock.calls.length === 1, "the prompt goes to the running process");
    return {
      agent,
      outcomes,
      endOwnTurn: async (flow: Promise<void> = Promise.resolve()) => {
        prFlow.mockImplementation(() => flow);
        agent.emit("event", { type: "agent_self_wake", summary: "job done" });
        agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
        await waitFor(() => prFlow.mock.calls.length === 1, "the process's own turn ended");
        accept();
        agent.emit("event", { type: "agent_user_replay", text: opts.text });
      },
    };
  };

  it("settles a prompt that a running process read behind a turn of its own", async () => {
    const { agent, outcomes, endOwnTurn } = await readBehindOwnTurn({ text: "second" });
    await endOwnTurn();
    agent.emit("auth_required");
    await waitFor(() => outcomes.length > 0, "second turn settled");
    expect(outcomes[0]!.status).toBe("errored");
    expect(runner.lastTurnErrored).toBe(true);
    await waitFor(() => !runner.agentBusy, "turn ended");
    runner.dispatch(testDispatch({ text: "third" }));
    await waitFor(() => agents[1]?.prompt === "third", "third turn runs");
  });

  it("settles that prompt also when another turn came and went during the handover", async () => {
    const { agent, outcomes, endOwnTurn } = await readBehindOwnTurn({ text: "second" });
    let endPrFlow!: () => void;
    await endOwnTurn(new Promise<void>((resolve) => { endPrFlow = resolve; }));
    agent.emit("auth_required");
    await waitFor(() => rows().includes("error"), "sign-in error");
    runner.turnEpoch += 1;
    endPrFlow();
    await waitFor(() => outcomes.length > 0, "second turn settled");
    expect(outcomes[0]!.status).toBe("errored");
    await waitFor(() => !runner.agentBusy, "turn ended");
  });

  it("settles that prompt as errored when a requested restart settles it during the handover", async () => {
    const { agent, outcomes, endOwnTurn } = await readBehindOwnTurn({ text: "second" });
    let endPrFlow!: () => void;
    deps.runRequestedRestart = async ({ settle }) => { settle(); };
    await endOwnTurn(new Promise<void>((resolve) => { endPrFlow = resolve; }));
    agent.emit("auth_required");
    await waitFor(() => rows().includes("error"), "sign-in error");
    endPrFlow();
    await waitFor(() => outcomes.length > 0, "second turn settled");
    expect(outcomes[0]!.status).toBe("errored");
    await waitFor(() => !runner.agentBusy, "turn ended");
  });

  it("reads as errored when the turn that failed was started behind a silent compaction", async () => {
    let endPrFlow!: () => void;
    const prFlow = new Promise<void>((resolve) => { endPrFlow = resolve; });
    const postTurnPrFlow = vi.fn(async () => { await prFlow; });
    deps.postTurnPrFlow = postTurnPrFlow;
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    runner.dispatch(testDispatch({ text: "/compact", silent: true }));
    await waitFor(() => agents[0]?.prompt === "/compact", "compaction runs");
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "compaction in its PR flow");
    agents[0]!.emit("event", { type: "agent_self_wake", summary: "job done" });
    agents[0]!.emit("auth_required");
    await waitFor(() => rows().includes("error"), "sign-in error");
    expect(runner.lastTurnErrored).toBe(true);
    endPrFlow();
    await waitFor(() => !runner.agentBusy, "turn ended");
  });

  it("does not record a silent compaction that failed sign-in as the session's last turn", async () => {
    const { agent, outcomes, endOwnTurn } = await readBehindOwnTurn({ text: "/compact", silent: true });
    const recorded = vi.spyOn(deps.listenerDeps.sessionManager, "setLastTurnOutcome");
    await endOwnTurn();
    recorded.mockClear();
    agent.emit("auth_required");
    await waitFor(() => outcomes.length > 0, "compaction settled");
    await waitFor(() => !runner.agentBusy, "turn ended");
    expect(runner.lastTurnErrored).toBe(false);
    expect(recorded).not.toHaveBeenCalled();
  });

  it("does not send a prompt that was still in preparation to the queued turn's process", async () => {
    const d = deps;
    let endPrFlow!: () => void;
    d.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => !runner.agentBusy, "first turn ended");
    let prepared!: () => void;
    const prepare = d.prepareAgentEnv!;
    const preparing = vi.fn(async (...args: Parameters<typeof prepare>) => {
      if (preparing.mock.calls.length === 1) await new Promise<void>((resolve) => { prepared = resolve; });
      return prepare(...args);
    });
    d.prepareAgentEnv = preparing;
    d.postTurnPrFlow = () => new Promise<void>((resolve) => { endPrFlow = resolve; });
    const outcomes: TurnOutcome[] = [];
    runner.dispatch(testDispatch({ text: "second", onTurnComplete: (o) => { outcomes.push(o); } }));
    await waitFor(() => preparing.mock.calls.length === 1, "second turn prepares");
    agents[0]!.emit("auth_required");
    runner.dispatch(testDispatch({ text: "third" }));
    await waitFor(() => agents[1]?.prompt === "third", "queued turn runs");
    const sent = vi.spyOn(agents[1]!, "sendUserMessage");
    prepared();
    await quiet();
    expect(sent).not.toHaveBeenCalled();
    endPrFlow();
    await waitFor(() => outcomes.length > 0, "second turn settled");
    expect(outcomes[0]!.status).toBe("errored");
  });

  /** The resident process finished "first"; "second" waits in its preparation until `release(0)`. */
  const secondInPreparation = async (beforeSecond?: () => void) => {
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => !runner.agentBusy, "first turn ended");
    const releases: (() => void)[] = [];
    deps.prepareAgentEnv = async () => {
      await new Promise<void>((resolve) => { releases.push(resolve); });
      return undefined;
    };
    const outcomes: TurnOutcome[] = [];
    beforeSecond?.();
    runner.dispatch(testDispatch({ text: "second", onTurnComplete: (o) => { outcomes.push(o); } }));
    await waitFor(() => releases.length === 1, "second turn prepares");
    return { releases, outcomes };
  };
  const pastTheHold = (): void => {
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + POST_TURN_HOLD_MAX_MS + 1);
  };
  const repairWorks = (works: boolean): void => {
    delete deps.routeProfile;
    deps.prepareAgentEnv = async () => undefined;
    deps.ensureAgentTokenFresh = async () => works;
  };

  it("keeps a Stop for the retry it was pressed in, not for the preparation the retry replaced", async () => {
    repairWorks(true);
    const { releases, outcomes } = await secondInPreparation();
    agents[0]!.emit("auth_required");
    await waitFor(() => releases.length === 2, "retry prepares");
    expect(interruptAgentTurn({
      sessionManager: deps.listenerDeps.sessionManager, broadcastLog: () => {},
    } as never, runner)).toBe("turn");
    releases[0]!();
    await quiet();
    releases[1]!();
    await waitFor(() => outcomes.length > 0, "stopped turn settled");
    expect(agents).toHaveLength(1);
    expect(outcomes[0]!.status).toBe("interrupted");
  });

  it("gives the notices of a prompt that never went in to the queued turn, when the repair fails", async () => {
    repairWorks(false);
    const { sessionManager } = deps.listenerDeps;
    deps.consumePendingAgentNotice = (id) => sessionManager.consumePendingAgentNotice(id);
    deps.restorePendingAgentNotice = (id, notice) => { sessionManager.appendPendingAgentNotice(id, notice); };
    const { releases } = await secondInPreparation(() => {
      sessionManager.appendPendingAgentNotice(SESSION_ID, "The branch moved.");
    });
    agents[0]!.emit("auth_required");
    runner.dispatch(testDispatch({ text: "third" }));
    await waitFor(() => releases.length === 2, "queued turn prepares");
    releases[1]!();
    await waitFor(() => agents[1]?.prompt !== undefined, "queued turn runs");
    expect(agents[1]!.prompt).toContain("The branch moved.");
  });

  it("protects a self-woken turn from reclaim when the turn before hangs past its lease", async () => {
    const postTurnPrFlow = vi.fn(() => new Promise<void>(() => {}));
    deps.postTurnPrFlow = postTurnPrFlow;
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "first turn in its PR flow");
    pastTheHold();
    // Another holder keeps the runner busy, and lets go before this turn is done.
    const push = runner.beginPostTurnWork();
    agents[0]!.emit("event", { type: "agent_self_wake", summary: "job done" });
    agents[0]!.emit("auth_required");
    await waitFor(() => rows().includes("error"), "sign-in error");
    runner.endPostTurnWork(push);
    expect(runner.running).toBe(false);
    expect(runner.agentBusy).toBe(true);
  });

  it("still protects it when the turn before ends its PR flow while HEAD is being read", async () => {
    let endPrFlow!: () => void;
    let endCommit!: () => void;
    const postTurnPrFlow = vi.fn(() => new Promise<void>((resolve) => { endPrFlow = resolve; }));
    deps.postTurnPrFlow = postTurnPrFlow;
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "first turn in its PR flow");
    committing = new Promise((resolve) => { endCommit = resolve; });
    const busyWithoutLease: boolean[] = [];
    const end = runner.endPostTurnWork.bind(runner);
    vi.spyOn(runner, "endPostTurnWork").mockImplementation((lease) => {
      end(lease);
      if (runner.turnCommitPending) busyWithoutLease.push(!runner.agentBusy);
    });
    pastTheHold();
    agents[0]!.emit("event", { type: "agent_self_wake", summary: "job done" });
    agents[0]!.emit("auth_required");
    await waitFor(() => rows().includes("error"), "sign-in error");
    endPrFlow();
    await quiet();
    expect(busyWithoutLease).not.toContain(true);
    expect(runner.agentBusy).toBe(true);
    endCommit();
    await waitFor(() => postTurnPrFlow.mock.calls.length === 2, "failed turn in its PR flow");
    endPrFlow();
    await waitFor(() => !runner.agentBusy, "turn ended");
  });

  it.each([true, false])("leaves a turn alone that started while the sign-in was repaired (repair works: %s)", async (works) => {
    repairWorks(works);
    const { releases, outcomes } = await secondInPreparation();
    let endPrFlow!: () => void;
    const postTurnPrFlow = vi.fn(() => new Promise<void>((resolve) => { endPrFlow = resolve; }));
    deps.postTurnPrFlow = postTurnPrFlow;
    const agent = agents[0]!;
    agent.emit("event", { type: "agent_self_wake", summary: "job done" });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "the process's own turn in its PR flow");
    deps.postTurnPrFlow = async () => {};
    agent.emit("event", { type: "agent_self_wake", summary: "another job done" });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    agent.emit("auth_required");
    await quiet();
    pastTheHold();
    runner.dispatch(testDispatch({ text: "third" }));
    await waitFor(() => releases.length === 2, "third turn prepares");
    endPrFlow();
    await waitFor(() => outcomes.length > 0, "second turn settled");
    releases[0]!();
    releases[1]!();
    await waitFor(() => agents[1]?.prompt === "third", "third prompt runs");
    await quiet();
    expect(runner.running).toBe(true);
    expect(agents).toHaveLength(2);
  });

  /** "second" waits in its preparation, and its repair waits for a result behind a hung PR flow. */
  const repairBehindHandover = async (beforeSecond?: () => void, opts: { running?: boolean } = {}) => {
    const { releases, outcomes } = await secondInPreparation(beforeSecond);
    let endPrFlow!: () => void;
    const postTurnPrFlow = vi.fn(() => new Promise<void>((resolve) => { endPrFlow = resolve; }));
    deps.postTurnPrFlow = postTurnPrFlow;
    const agent = agents[0]!;
    agent.emit("event", { type: "agent_self_wake", summary: "job done" });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "the process's own turn in its PR flow");
    deps.postTurnPrFlow = async () => {};
    agent.emit("event", { type: "agent_self_wake", summary: "another job done" });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    if (opts.running) {
      agent.emit("event", { type: "agent_self_wake", summary: "a third job done" });
      agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Woken" }] });
    }
    const timers = vi.spyOn(globalThis, "setTimeout");
    agent.emit("auth_required");
    await quiet();
    /** The turn before never ends: runs what waits for its hold to expire. */
    const handoverHangs = (): void => {
      const due = timers.mock.calls.filter(([, ms]) => ms !== undefined && ms >= POST_TURN_HOLD_MAX_MS);
      pastTheHold();
      for (const [run] of due) (run as () => void)();
    };
    return { releases, outcomes, handoverHangs, endPrFlow: () => { endPrFlow(); } };
  };
  /** Holds the next turn before its executor starts, where its epoch has not moved yet. */
  const holdNextTurnReset = () => {
    let release!: () => void;
    const reset = vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return undefined;
    });
    deps.preTurnReset = reset as never;
    return { reset, release: () => { deps.preTurnReset = undefined; release(); } };
  };

  it.each([true, false])("leaves a turn alone that is still before its executor (repair works: %s)", async (works) => {
    repairWorks(works);
    const { releases, outcomes, endPrFlow } = await repairBehindHandover();
    const commits = order.filter((step) => step === "commit").length;
    const { reset, release } = holdNextTurnReset();
    // Until then, the uncommitted result behind the pull request step keeps the turn queued.
    pastTheHold();
    runner.dispatch(testDispatch({ text: "third" }));
    await waitFor(() => reset.mock.calls.length === 1, "third turn prepares");
    // As when the third turn is stopped, or asks for a plan approval.
    runner.wasInterrupted = true;
    endPrFlow();
    await waitFor(() => outcomes.length > 0, "second turn settled");
    await quiet();
    expect(outcomes[0]!.status).toBe(works ? "dropped" : "errored");
    expect(runner.running).toBe(true);
    expect(releases).toHaveLength(1);
    expect(order.filter((step) => step === "commit")).toHaveLength(commits);
    release();
    await waitFor(() => releases.length === 2, "third turn prepares its environment");
    releases[1]!();
    await waitFor(() => agents[1]?.prompt === "third", "third prompt runs");
    await quiet();
    expect(runner.running).toBe(true);
    expect(agents).toHaveLength(2);
    const notFinished = history.load(SESSION_ID).filter((m) => m.text.includes('not finished: "second"'));
    expect(notFinished).toHaveLength(works ? 1 : 0);
    expect(rows().filter((row) => row === "error")).toHaveLength(works ? 0 : 1);
  });

  it.each([true, false, undefined])("leaves a turn alone that prepares when the idle process fails sign-in (repair works: %s)", async (works) => {
    if (works !== undefined) repairWorks(works);
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => !runner.agentBusy, "first turn ended");
    const { reset, release } = holdNextTurnReset();
    runner.dispatch(testDispatch({ text: "second" }));
    await waitFor(() => reset.mock.calls.length === 1, "second turn prepares");
    agents[0]!.emit("auth_required");
    await quiet();
    expect(runner.running).toBe(true);
    expect(agents).toHaveLength(1);
    release();
    await waitFor(() => agents[1]?.prompt === "second", "second prompt runs");
    await quiet();
    expect(agents).toHaveLength(2);
    expect(runner.running).toBe(true);
    expect(rows()).toEqual(works ? ["first", "second"] : ["first", "error", "second"]);
  });

  it("ends the prompt and starts the queue when the repair fails behind a turn that hangs", async () => {
    repairWorks(false);
    const { sessionManager } = deps.listenerDeps;
    deps.consumePendingAgentNotice = (id) => sessionManager.consumePendingAgentNotice(id);
    deps.restorePendingAgentNotice = (id, notice) => { sessionManager.appendPendingAgentNotice(id, notice); };
    const { releases, outcomes, handoverHangs, endPrFlow } = await repairBehindHandover(() => {
      sessionManager.appendPendingAgentNotice(SESSION_ID, "The branch moved.");
    }, { running: true });
    runner.dispatch(testDispatch({ text: "third" }));
    await quiet();
    expect(outcomes).toHaveLength(0);
    const commits = order.filter((step) => step === "commit").length;
    handoverHangs();
    await waitFor(() => releases.length === 2, "queued turn prepares");
    expect(outcomes.map((o) => o.status)).toEqual(["errored"]);
    expect(rows().filter((row) => row === "error")).toHaveLength(1);
    expect(order.filter((step) => step === "commit")).toHaveLength(commits + 1);
    releases[1]!();
    await waitFor(() => agents[1]?.prompt !== undefined, "queued turn runs");
    expect(agents[1]!.prompt).toContain("The branch moved.");
    expect(agents[1]!.prompt).toContain("third");
    // The hung flow ends after all: what waited for it must not commit the queued turn's work.
    endPrFlow();
    await quiet();
    expect(order.filter((step) => step === "commit")).toHaveLength(commits + 1);
    expect(runner.running).toBe(true);
  });

  it("keeps the queue behind its own commit when the turn that hung ends during it", async () => {
    repairWorks(false);
    const pushes: string[] = [];
    let commitNo = 0;
    const commit = deps.commitTurn!;
    deps.commitTurn = async (args) => {
      const no = ++commitNo;
      const hash = await commit(args);
      args.deferPushArm?.(() => { pushes.push(`push ${no}`); });
      return hash;
    };
    const { releases, handoverHangs, endPrFlow } = await repairBehindHandover(undefined, { running: true });
    runner.dispatch(testDispatch({ text: "third" }));
    let endCommit!: () => void;
    committing = new Promise((resolve) => { endCommit = resolve; });
    const before = commitNo;
    handoverHangs();
    vi.mocked(Date.now).mockRestore();
    await waitFor(() => commitNo === before + 1, "failed turn commits");
    endPrFlow();
    await quiet();
    expect(releases).toHaveLength(1);
    expect(pushes.at(-1)).toBe(`push ${before}`);
    endCommit();
    await waitFor(() => releases.length === 2, "queued turn prepares");
    expect(pushes.at(-1)).toBe(`push ${before + 1}`);
  });

  it("ends the turn when its repair throws while the turn before hangs", async () => {
    repairWorks(false);
    const { releases, outcomes, handoverHangs } = await repairBehindHandover(() => {
      const prepare = deps.prepareAgentEnv!;
      runner.residentRoute = { kind: "account", id: "account-1" };
      deps.prepareAgentEnv = async (...args) => { await prepare(...args); return undefined; };
      deps.routeProfile = () => ({ billingMode: "sub", serviceId: "anthropic" });
      deps.ensureAgentTokenFresh = async () => {
        deps.routeProfile = () => { throw new Error("no such route"); };
        return false;
      };
    }, { running: true });
    runner.dispatch(testDispatch({ text: "third" }));
    handoverHangs();
    await waitFor(() => releases.length === 2, "queued turn prepares");
    await waitFor(() => outcomes.length > 0, "second turn settled");
    expect(outcomes[0]!.status).toBe("errored");
  });

  it("gives the notices back when the repair throws after a newer turn started", async () => {
    repairWorks(false);
    const { sessionManager } = deps.listenerDeps;
    deps.consumePendingAgentNotice = (id) => sessionManager.consumePendingAgentNotice(id);
    deps.restorePendingAgentNotice = (id, notice) => { sessionManager.appendPendingAgentNotice(id, notice); };
    let endRepair!: () => void;
    const { releases, outcomes } = await repairBehindHandover(() => {
      sessionManager.appendPendingAgentNotice(SESSION_ID, "The branch moved.");
      runner.residentRoute = { kind: "account", id: "account-1" };
      deps.ensureAgentTokenFresh = async () => {
        await new Promise<void>((resolve) => { endRepair = resolve; });
        deps.routeProfile = () => { throw new Error("no such route"); };
        return false;
      };
      deps.routeProfile = () => ({ billingMode: "sub", serviceId: "anthropic" });
    });
    pastTheHold();
    runner.dispatch(testDispatch({ text: "third" }));
    await waitFor(() => releases.length === 2, "third turn prepares");
    endRepair();
    await waitFor(() => outcomes.length > 0, "second turn settled");
    expect(outcomes[0]!.status).toBe("errored");
    expect(sessionManager.get(SESSION_ID)?.pendingAgentNotice).toContain("The branch moved.");
    expect(runner.running).toBe(true);
  });

  it("does not commit a late result after a newer turn's own result", async () => {
    repairWorks(false);
    const { releases, outcomes, endPrFlow } = await repairBehindHandover();
    pastTheHold();
    deps.steerInputs = undefined;
    runner.dispatch(testDispatch({ text: "third" }));
    await waitFor(() => releases.length === 2, "third turn prepares");
    releases[1]!();
    await waitFor(() => agents[1]?.prompt === "third", "third prompt runs");
    const commits = order.filter((step) => step === "commit").length;
    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => !runner.running, "third turn has its result");
    endPrFlow();
    await waitFor(() => outcomes.length > 0, "second turn settled");
    await quiet();
    expect(order.filter((step) => step === "commit")).toHaveLength(commits);
    agents[1]!.emit("done", 0);
    await waitFor(() => order.filter((step) => step === "commit").length === commits + 1, "third turn commits");
  });

  it("starts the queue when a hung commit's hold was moved by another holder", async () => {
    repairWorks(false);
    const { releases, handoverHangs } = await repairBehindHandover(undefined, { running: true });
    runner.dispatch(testDispatch({ text: "third" }));
    committing = new Promise(() => {});
    const before = vi.mocked(setTimeout).mock.calls.length;
    handoverHangs();
    await quiet();
    const longTimers = () => vi.mocked(setTimeout).mock.calls.slice(before)
      .filter(([, ms]) => ms !== undefined && ms > POST_TURN_HOLD_MAX_MS);
    expect(longTimers()).toHaveLength(1);
    (longTimers()[0]![0] as () => void)();
    expect(longTimers()).toHaveLength(2);
    expect(releases).toHaveLength(1);
    const now = Date.now();
    vi.mocked(Date.now).mockImplementation(() => now + POST_TURN_HOLD_MAX_MS + 1);
    (longTimers()[1]![0] as () => void)();
    await waitFor(() => releases.length === 2, "queued turn prepares");
  });

  it("starts the queue when the repair fails behind a turn that ends in time", async () => {
    repairWorks(false);
    const { releases, outcomes, endPrFlow } = await repairBehindHandover(undefined, { running: true });
    runner.dispatch(testDispatch({ text: "third" }));
    await quiet();
    expect(runner.running).toBe(true);
    endPrFlow();
    await waitFor(() => releases.length === 2, "queued turn prepares");
    releases[1]!();
    await waitFor(() => agents[1]?.prompt === "third", "queued turn runs");
    await waitFor(() => outcomes.length > 0, "second turn settled");
    await quiet();
    expect(outcomes[0]!.status).toBe("errored");
    expect(runner.running).toBe(true);
    expect(agents).toHaveLength(2);
  });

  it("sends the prompt again when the repair works behind a turn that hangs", async () => {
    repairWorks(true);
    const { releases, handoverHangs } = await repairBehindHandover();
    handoverHangs();
    await waitFor(() => releases.length === 2, "retry prepares");
    releases[1]!();
    await waitFor(() => agents[1]?.prompt === "second", "retry runs");
    expect(runner.running).toBe(true);
  });

  it.each([[true, 1], [false, 1], [true, 2], [false, 2]])(
    "does not send a finished prompt again behind a turn that hangs (repair works: %s, turns of the CLI's own: %s)", async (works, ownTurns) => {
    delete deps.routeProfile;
    if (!works) deps.routeProfile = () => ({ billingMode: "sub", serviceId: "anthropic" });
    deps.ensureAgentTokenFresh = async () => works;
    deps.prepareAgentEnv = async () => ({ turnRoute: { kind: "account", id: "account-1" } });
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    const postTurnPrFlow = vi.fn(() => new Promise<void>(() => {}));
    deps.postTurnPrFlow = postTurnPrFlow;
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "first turn in its PR flow");
    const timers = vi.spyOn(globalThis, "setTimeout");
    for (let n = 1; n <= ownTurns; n++) {
      if (n > 1) agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
      agents[0]!.emit("event", { type: "agent_self_wake", summary: "job done" });
      agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Woken" }] });
    }
    await waitFor(() => runner.running, "woken turn runs");
    agents[0]!.emit("auth_required");
    runner.dispatch(testDispatch({ text: "second" }));
    await quiet();
    expect(agents).toHaveLength(1);
    const due = timers.mock.calls.filter(([, ms]) => ms !== undefined && ms >= POST_TURN_HOLD_MAX_MS);
    pastTheHold();
    for (const [run] of due) (run as () => void)();
    await waitFor(() => agents[1]?.prompt !== undefined, "queued turn runs");
    expect(agents[1]!.prompt).toContain("second");
    expect(agents).toHaveLength(2);
  });

  it("repairs the account of the running process when the prompt is still in preparation", async () => {
    repairWorks(false);
    const { releases } = await secondInPreparation(() => {
      runner.residentRoute = { kind: "account", id: "account-1" };
    });
    const repaired = vi.fn(async (_agentId: AgentId, accountId?: string) => accountId === "account-1");
    deps.ensureAgentTokenFresh = repaired;
    agents[0]!.emit("auth_required");
    await waitFor(() => releases.length === 2, "retry prepares");
    expect(repaired).toHaveBeenCalledWith("claude", "account-1", { force: true });
    releases[1]!();
    await waitFor(() => agents[1]?.prompt === "second", "retry runs");
  });

  it("settles the prompt when nothing repairs the sign-in and the turn before hangs", async () => {
    const { outcomes, handoverHangs } = await repairBehindHandover();
    await quiet();
    expect(outcomes).toHaveLength(0);
    const commits = order.filter((step) => step === "commit").length;
    handoverHangs();
    await waitFor(() => outcomes.length > 0, "second turn settled");
    expect(outcomes[0]!.status).toBe("errored");
    expect(order.filter((step) => step === "commit")).toHaveLength(commits + 1);
  });

  it.each([undefined, false, "throws"] as const)("settles a prompt read behind a turn of the process's own that hangs (repair works: %s)", async (works) => {
    if (works !== undefined) repairWorks(false);
    if (works === "throws") {
      deps.prepareAgentEnv = async () => ({ turnRoute: { kind: "account", id: "account-1" } });
      deps.routeProfile = () => ({ billingMode: "sub", serviceId: "anthropic" });
      deps.ensureAgentTokenFresh = async () => {
        deps.routeProfile = () => { throw new Error("no such route"); };
        return false;
      };
    }
    const { agent, outcomes, endOwnTurn } = await readBehindOwnTurn({ text: "second" });
    await endOwnTurn(new Promise<void>(() => {}));
    const timers = vi.spyOn(globalThis, "setTimeout");
    agent.emit("auth_required");
    await quiet();
    expect(outcomes).toHaveLength(0);
    const due = timers.mock.calls.filter(([, ms]) => ms !== undefined && ms >= POST_TURN_HOLD_MAX_MS);
    pastTheHold();
    for (const [run] of due) (run as () => void)();
    await waitFor(() => outcomes.length > 0, "second turn settled");
    expect(outcomes[0]!.status).toBe("errored");
    expect(runner.lastTurnErrored).toBe(true);
    vi.mocked(Date.now).mockRestore();
    runner.dispatch(testDispatch({ text: "third" }));
    await waitFor(() => agents[1]?.prompt === "third", "third turn runs");
  });

  it("leaves a turn alone that prepares when the repair of the idle process throws", async () => {
    repairWorks(false);
    deps.prepareAgentEnv = async () => ({ turnRoute: { kind: "account", id: "account-1" } });
    deps.routeProfile = () => ({ billingMode: "sub", serviceId: "anthropic" });
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => !runner.agentBusy, "first turn ended");
    const { reset, release } = holdNextTurnReset();
    runner.dispatch(testDispatch({ text: "second" }));
    await waitFor(() => reset.mock.calls.length === 1, "second turn prepares");
    deps.ensureAgentTokenFresh = async () => {
      deps.routeProfile = () => { throw new Error("no such route"); };
      return false;
    };
    agents[0]!.emit("auth_required");
    await quiet();
    expect(runner.running).toBe(true);
    delete deps.routeProfile;
    release();
    await waitFor(() => agents[1]?.prompt === "second", "second prompt runs");
  });

  it("does not send a finished one-shot prompt again, and lets go of the runner", async () => {
    repairWorks(true);
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => !runner.running, "first turn ended");
    agents[0]!.emit("event", { type: "agent_self_wake", summary: "job done" });
    agents[0]!.emit("auth_required");
    await waitFor(() => !runner.agentBusy, "runner released");
    await quiet();
    expect(agents).toHaveLength(1);
  });

  it("moves a prompt that the process read to another account without waiting for the turn before", async () => {
    repairWorks(false);
    deps.routeProfile = () => ({ billingMode: "sub", serviceId: "anthropic" });
    const { releases } = await secondInPreparation(() => {
      const prepare = deps.prepareAgentEnv!;
      deps.prepareAgentEnv = async (...args) => {
        await prepare(...args);
        return { turnRoute: { kind: "account", id: "account-1" } };
      };
    });
    const postTurnPrFlow = vi.fn(() => new Promise<void>(() => {}));
    deps.postTurnPrFlow = postTurnPrFlow;
    const agent = agents[0]!;
    const sent = vi.spyOn(agent, "sendUserMessage");
    agent.emit("event", { type: "agent_self_wake", summary: "job done" });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "the process's own turn in its PR flow");
    releases[0]!();
    await waitFor(() => sent.mock.calls.length === 1, "second prompt goes in");
    agent.emit("event", { type: "agent_user_replay", text: "second" });
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Partial" }] });
    agent.emit("auth_required");
    await waitFor(() => releases.length === 2, "retry prepares");
    releases[1]!();
    await waitFor(() => agents[1]?.prompt?.includes("second") === true, "retry runs");
  });

  it("holds nothing after such a move for a self-woken turn that still waits for the turn before", async () => {
    repairWorks(false);
    deps.routeProfile = () => ({ billingMode: "sub", serviceId: "anthropic" });
    const { releases } = await secondInPreparation(() => {
      const prepare = deps.prepareAgentEnv!;
      deps.prepareAgentEnv = async (...args) => {
        await prepare(...args);
        return { turnRoute: { kind: "account", id: "account-1" } };
      };
    });
    const postTurnPrFlow = vi.fn(() => new Promise<void>(() => {}));
    deps.postTurnPrFlow = postTurnPrFlow;
    const agent = agents[0]!;
    const sent = vi.spyOn(agent, "sendUserMessage");
    agent.emit("event", { type: "agent_self_wake", summary: "job done" });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "the process's own turn in its PR flow");
    deps.postTurnPrFlow = async () => {};
    agent.emit("event", { type: "agent_self_wake", summary: "another job done" });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => runner.turnCommitPending, "the second result is held");
    releases[0]!();
    await waitFor(() => sent.mock.calls.length === 1, "second prompt goes in");
    agent.emit("event", { type: "agent_user_replay", text: "second" });
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Partial" }] });
    agent.emit("auth_required");
    await waitFor(() => releases.length === 2, "retry prepares");
    releases[1]!();
    await waitFor(() => agents[1]?.prompt?.includes("second") === true, "retry runs");
    expect(runner.turnCommitPending).toBe(false);
    order.length = 0;
    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => order.includes("idle"), "idle after the retry");
    expect(order).toEqual(["commit", "idle"]);
  });

  it("puts an unread steer back when the repair fails, also behind a hung PR flow", async () => {
    repairWorks(false);
    const postTurnPrFlow = vi.fn(() => new Promise<void>(() => {}));
    deps.postTurnPrFlow = postTurnPrFlow;
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "first turn in its PR flow");
    agents[0]!.emit("event", { type: "agent_self_wake", summary: "job done" });
    agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Woken" }] });
    await waitFor(() => runner.running, "woken turn runs");
    recordSteeredMessage(runner, "Correction", { assembledPrompt: "Correction" });
    agents[0]!.emit("auth_required");
    await waitFor(() => runner.queueLength === 1, "steer back in the queue");
  });

  it("gives the notices back at once when the turn before hangs in its PR flow", async () => {
    const { sessionManager } = deps.listenerDeps;
    deps.consumePendingAgentNotice = (id) => sessionManager.consumePendingAgentNotice(id);
    deps.restorePendingAgentNotice = (id, notice) => { sessionManager.appendPendingAgentNotice(id, notice); };
    await secondInPreparation(() => { sessionManager.appendPendingAgentNotice(SESSION_ID, "The branch moved."); });
    const postTurnPrFlow = vi.fn(() => new Promise<void>(() => {}));
    deps.postTurnPrFlow = postTurnPrFlow;
    agents[0]!.emit("event", { type: "agent_self_wake", summary: "job done" });
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => postTurnPrFlow.mock.calls.length === 1, "the process's own turn in its PR flow");
    agents[0]!.emit("event", { type: "agent_self_wake", summary: "another job done" });
    agents[0]!.emit("auth_required");
    await waitFor(() => rows().includes("error"), "sign-in error");
    expect(sessionManager.get(SESSION_ID)?.pendingAgentNotice).toContain("The branch moved.");
  });

  it("does not let a turn whose PR flow hung end the idle protection of a newer turn", async () => {
    const ends: (() => void)[] = [];
    deps.postTurnPrFlow = () => new Promise<void>((resolve) => { ends.push(resolve); });
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    await start("first", 0);
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => ends.length === 1, "first turn in its PR flow");
    pastTheHold();
    expect(runner.agentBusy).toBe(false);
    runner.dispatch(testDispatch({ text: "second" }));
    await waitFor(() => order.at(-1) === "prompt: second", "second turn runs");
    await quiet();
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await waitFor(() => ends.length === 2, "second turn in its PR flow");
    ends[0]!();
    await quiet();
    expect(runner.agentBusy).toBe(true);
    ends[1]!();
    await waitFor(() => !runner.agentBusy, "second turn ended");
  });

  it("ends the turn when the retry after a repair fails sign-in too", async () => {
    deps.prepareAgentEnv = async () => undefined;
    delete deps.routeProfile;
    deps.ensureAgentTokenFresh = async () => true;
    const outcomes = await start("first", 0);
    agents[0]!.emit("auth_required");
    await waitFor(() => agents[1]?.prompt === "first", "retry runs");
    agents[1]!.emit("auth_required");
    await waitFor(() => outcomes.length > 0, "turn settled");
    await quiet();
    expect(order).toEqual(["prompt: first", "commit", "idle"]);
    expect(rows()).toEqual(["first", "error"]);
  });
});
