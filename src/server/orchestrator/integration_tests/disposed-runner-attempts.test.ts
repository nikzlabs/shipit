import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { SessionRunner } from "../session-runner.js";
import type { SystemTurnDeps } from "../session-runner.js";
import { executeAgentTurn } from "../turn-executor.js";
import { ChatHistoryManager } from "../chat-history.js";
import { closeTurnRows, finalizeTurnRows } from "../chat-card-persistence.js";
import { SessionManager } from "../sessions.js";
import { UsageManager } from "../usage.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { AgentId } from "../../shared/types.js";
import type { TurnOutcome } from "../turn-settlement.js";
import { createTestDatabaseManager } from "./test-helpers.js";
import { testDispatch } from "./dispatch-test-helpers.js";

type FakeAgent = EventEmitter & Record<"run" | "kill" | "setPermissionMode" | "sendUserMessage", ReturnType<typeof vi.fn>>;

function fakeAgent(): FakeAgent {
  return Object.assign(new EventEmitter(), {
    run: vi.fn(), kill: vi.fn(), setPermissionMode: vi.fn(), sendUserMessage: vi.fn(),
  }) as unknown as FakeAgent;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

const QUOTA_ERROR = "Claude AI usage limit reached|4070908800";

describe("a disposed runner starts no further attempt of its turn", () => {
  let db: DatabaseManager;
  let history: ChatHistoryManager;
  let agents: FakeAgent[];
  let runner: SessionRunner;
  let deps: SystemTurnDeps;
  let outcomes: TurnOutcome[];

  beforeEach(() => {
    db = createTestDatabaseManager();
    const sessionManager = new SessionManager(db);
    sessionManager.track("s1", "Session", "/tmp/s1");
    history = new ChatHistoryManager(db);
    agents = [];
    outcomes = [];
    deps = {
      agentFactory: () => {
        const agent = fakeAgent();
        agents.push(agent);
        return agent as never;
      },
      prepareAgentEnv: async () => ({ turnRoute: { kind: "account" as const, id: "acct-a" } }),
      routeProfile: () => ({ serviceId: "anthropic", billingMode: "sub" }),
      autoCommit: vi.fn().mockResolvedValue({
        commitHash: null, parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [],
      }),
      scheduleAutoPush: vi.fn(),
      buildRunParams: async (_s, _a, prompt) => ({ prompt, cwd: "/tmp/s1" }),
      listenerDeps: {
        sessionManager,
        chatHistoryManager: history,
        usageManager: new UsageManager(db),
        sseBroadcast: vi.fn(),
        broadcastLog: vi.fn(),
        getSelectedModel: () => undefined,
      },
    };
    runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
  });
  afterEach(() => { db.close(); });

  async function startTurn(): Promise<FakeAgent> {
    runner.setSystemTurnDeps(deps);
    runner.dispatch(testDispatch({ text: "do work", onTurnComplete: (o) => outcomes.push(o) }));
    await vi.waitFor(() => { expect(agents[0]?.run).toHaveBeenCalled(); });
    return agents[0]!;
  }

  /** The replacement runner's turn has saved a row by the time the old one hears of its end. */
  const saveNewTurn = () => {
    // As the registry does before it creates the replacement.
    finalizeTurnRows(history, runner, "s1", { skipEmpty: true });
    closeTurnRows(runner);
    history.replaceInProgress("s1", [{ role: "assistant", text: "NEW_TURN", inProgress: true }]);
  };
  const expectNewTurnUntouched = () => {
    expect(history.load("s1").filter((m) => m.text === "NEW_TURN" && m.inProgress)).toHaveLength(1);
  };

  it.each([true, false])("when a sign-in renewal ends after the disposal (renewed: %s)", async (renewed) => {
    let finish = (_ok: boolean): void => {};
    deps.ensureAgentTokenFresh = () => new Promise<boolean>((resolve) => { finish = resolve; });
    const agent = await startTurn();
    agent.emit("auth_required");
    runner.dispose({ force: true });
    agent.emit("done", 143);
    saveNewTurn();

    finish(renewed);
    await settle();

    expect(agents).toHaveLength(1);
    expectNewTurnUntouched();
    expect(outcomes).toHaveLength(1);
  });

  it("when the killed agent still reports a spent account", async () => {
    const agent = await startTurn();
    runner.dispose({ force: true });
    saveNewTurn();

    agent.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "cli-1" });
    agent.emit("done", 143);
    await settle();

    expect(agents).toHaveLength(1);
    expect(outcomes).toHaveLength(1);
  });

  it("when the killed agent reports a spent account as a process error", async () => {
    const agent = await startTurn();
    runner.dispose({ force: true });

    agent.emit("error", new Error(QUOTA_ERROR));
    await settle();

    expect(agents).toHaveLength(1);
  });

  it("when the disposal comes while the turn is being set up", async () => {
    let ready = (): void => {};
    deps.prepareAgentEnv = () => new Promise((resolve) => { ready = () => resolve({ turnRoute: { kind: "account", id: "acct-a" } }); });
    runner.setSystemTurnDeps(deps);
    runner.dispatch(testDispatch({ text: "do work", onTurnComplete: (o) => outcomes.push(o) }));
    await settle();
    runner.dispose({ force: true });

    ready();
    await settle();

    expect(agents[0]?.run).not.toHaveBeenCalled();
    expect(outcomes).toHaveLength(1);
  });

  it("without a kill for a resident process that a shutdown keeps alive", async () => {
    const agent = await startTurn();
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-1" });
    await settle();
    let ready = (): void => {};
    deps.prepareAgentEnv = () => new Promise((resolve) => { ready = () => resolve({ turnRoute: { kind: "account", id: "acct-a" } }); });
    void executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude", sessionId: "s1", prompt: "next", userText: "next", emitUserEcho: false,
      persistUserMessage: () => {}, isNewSession: false, fallbackTitle: "t", turnStartHeadHash: null,
      drainNext: async () => {}, emit: () => {}, useStreaming: true, reuseExistingAgent: true,
      onTurnComplete: (o) => outcomes.push(o),
    });
    await settle();
    runner.dispose({ force: true });
    agent.kill.mockClear();

    ready();
    await settle();

    expect(agent.kill).not.toHaveBeenCalled();
    expect(agent.sendUserMessage).not.toHaveBeenCalled();
    expect(outcomes).toHaveLength(2);
  });

  it("when the disposal comes before the turn is prepared", async () => {
    let ready = (): void => {};
    deps.preTurnReset = () => new Promise((resolve) => { ready = () => resolve({ agentPrefix: "" }); });
    runner.setSystemTurnDeps(deps);
    runner.dispatch(testDispatch({ text: "do work", onTurnComplete: (o) => outcomes.push(o) }));
    await settle();
    runner.dispose({ force: true });
    saveNewTurn();

    ready();
    await settle();

    for (const agent of agents) expect(agent.run).not.toHaveBeenCalled();
    expectNewTurnUntouched();
    expect(outcomes).toHaveLength(1);
  });

  it("when the killed agent exits without having done anything", async () => {
    const agent = await startTurn();
    runner.dispose({ force: true });
    saveNewTurn();

    agent.emit("done", 143);
    await settle();

    expect(agents).toHaveLength(1);
    expectNewTurnUntouched();
  });

  it("when the CLI wakes by itself before it dies", async () => {
    const agent = await startTurn();
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "FIRST" }] });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-1" });
    await settle();
    runner.dispose({ force: true });
    saveNewTurn();

    agent.emit("event", { type: "agent_self_wake", status: "completed" });
    agent.emit("event", { type: "agent_assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] });
    agent.emit("event", { type: "agent_tool_result", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] });
    await settle();

    expectNewTurnUntouched();
    expect(runner.running).toBe(false);
  });

  it("with a message that the agent never read, which stays in the transcript", async () => {
    const agent = await startTurn();
    runner.steeredMessages = [{ text: "UNREAD", assembledPrompt: "UNREAD", afterGroupIndex: 0 } as never];
    runner.dispose({ force: true });

    agent.emit("event", { type: "agent_steer_rejected", text: "UNREAD" });
    agent.emit("done", 143);
    await settle();

    expect(agents).toHaveLength(1);
    expect(history.load("s1").filter((m) => m.text === "UNREAD")).toHaveLength(1);
  });
});
