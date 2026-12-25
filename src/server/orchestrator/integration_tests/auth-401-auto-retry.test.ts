import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { SessionRunner } from "../session-runner.js";
import type { SystemTurnDeps } from "../session-runner.js";
import type { AgentId } from "../../shared/types.js";
import type { WsServerMessage } from "../../shared/types.js";
import { DatabaseManager } from "../../shared/database.js";
import { ChatHistoryManager } from "../chat-history.js";
import { persistTurnInProgress } from "../chat-card-persistence.js";
import { executeAgentTurn } from "../turn-executor.js";
import { killAgent } from "../services/recovery.js";
import { deliverWaitingMessages } from "../dispatch-steering.js";
import { noteTurnReady } from "../turn-stop-request.js";
import { recordSteeredMessage } from "../ws-handlers/agent-message-builder.js";
import { noteUserStop } from "../turn-stop-request.js";
import { testDispatch } from "./dispatch-test-helpers.js";
import { buildAccountFailoverNote } from "../account-failover-note.js";

vi.mock("node:child_process", async () => {
  // eslint-disable-next-line no-restricted-syntax -- vitest's blessed form
  const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...real, spawn: vi.fn() };
});

import * as childProcess from "node:child_process";
import { StreamingClaudeProcess } from "../../session/agents/claude/process.js";

const mockChildSpawn = vi.mocked(childProcess.spawn);

// Captured from one unauthenticated Claude CLI 2.1.219 run: two events, one failure.
const REAL_AUTH_FAILURE_NDJSON = `${JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] },
  error: "authentication_failed",
  is_api_error_message: true,
})}\n${JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: true,
  terminal_reason: "api_error",
  session_id: "abc",
  result: "Not logged in · Please run /login",
})}\n`;

function feedRealCliOutput(agent: FakeAgent): (raw: string) => void {
  const stdout = new EventEmitter();
  const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  proc.stdout = stdout;
  proc.stderr = new EventEmitter();
  const stdin = new EventEmitter() as EventEmitter & Record<string, unknown>;
  stdin.write = vi.fn(() => true);
  stdin.end = vi.fn();
  stdin.writable = true;
  stdin.destroyed = false;
  stdin.writableEnded = false;
  proc.stdin = stdin;
  proc.kill = vi.fn();
  mockChildSpawn.mockReturnValue(proc as never);

  const cli = new StreamingClaudeProcess();
  cli.on("auth_required", () => agent.emit("auth_required"));
  cli.run({ prompt: "do work" });

  return (raw: string) => stdout.emit("data", Buffer.from(raw));
}

interface FakeAgent extends EventEmitter {
  run: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  setPermissionMode: ReturnType<typeof vi.fn>;
}

function makeFakeAgent(): FakeAgent {
  const agent = new EventEmitter() as FakeAgent;
  agent.run = vi.fn();
  agent.kill = vi.fn();
  agent.setPermissionMode = vi.fn();
  return agent;
}

function makeDeps(
  agents: FakeAgent[],
  ensureAgentTokenFresh: SystemTurnDeps["ensureAgentTokenFresh"],
  turnRoute?: { kind: "account" | "reserved"; id: string },
): {
  deps: SystemTurnDeps;
  sseBroadcast: ReturnType<typeof vi.fn>;
  startOAuthFlow: ReturnType<typeof vi.fn>;
  persistUserRow: ReturnType<typeof vi.fn>;
  onAgentAuthRequired: ReturnType<typeof vi.fn>;
} {
  const sseBroadcast = vi.fn();
  const startOAuthFlow = vi.fn();
  const persistUserRow = vi.fn();
  const onAgentAuthRequired = vi.fn();
  const deps: SystemTurnDeps = {
    agentFactory: () => {
      const a = makeFakeAgent();
      agents.push(a);
      return a as unknown as ReturnType<SystemTurnDeps["agentFactory"]>;
    },
    ...(ensureAgentTokenFresh ? { ensureAgentTokenFresh } : {}),
    ...(turnRoute ? { prepareAgentEnv: async () => ({ turnRoute }) } : {}),
    autoCommit: vi.fn().mockResolvedValue({
      commitHash: null,
      parentHash: null,
      conflictedFiles: [],
      rebaseInProgress: false,
      secretFindings: [],
    }),
    scheduleAutoPush: vi.fn(),
    listenerDeps: {
      sessionManager: {
        setAgentSessionId: vi.fn(),
        setLastTurnErrored: vi.fn(),
        get: vi.fn(),
        track: vi.fn(),
        touchUnlessResolved: vi.fn(),
        setMuted: vi.fn(),
        list: vi.fn().mockReturnValue([]),
      } as never,
      chatHistoryManager: {
        replaceInProgress: vi.fn(),
        finalizeInProgress: vi.fn(),
        append: persistUserRow,
        updateLastMessage: vi.fn().mockReturnValue(null),
        indexOfMessageId: vi.fn().mockReturnValue(-1),
      } as never,
      usageManager: { record: vi.fn(), getSessionUsage: vi.fn(), getSessionTokenTotals: vi.fn() } as never,
      sseBroadcast,
      broadcastLog: vi.fn(),
      getSelectedModel: () => undefined,
      onAgentAuthRequired,
    },
    buildRunParams: vi.fn().mockResolvedValue({ prompt: "do work", cwd: "/tmp/s1" }),
  };
  return { deps, sseBroadcast, startOAuthFlow, persistUserRow, onAgentAuthRequired };
}

async function flush(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 0));
}

async function waitFor(fn: () => boolean, label = "condition", timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await flush();
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("a turn whose sign-in is under repair keeps to itself (docs/179)", () => {
  afterEach(() => vi.restoreAllMocks());

  async function startHeal(opts: { route?: { kind: "account"; id: string }; steer?: string; silent?: boolean;
    beforeFailure?: (runner: SessionRunner, deps: SystemTurnDeps) => Promise<void>;
  } = {}) {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    let endHeal!: (healed: boolean) => void;
    const heal = new Promise<boolean>((resolve) => { endHeal = resolve; });
    const { deps, sseBroadcast } = makeDeps(agents, vi.fn().mockReturnValue(heal), opts.route);
    const history = new ChatHistoryManager(new DatabaseManager(":memory:"));
    deps.listenerDeps.chatHistoryManager = history;
    deps.routeProfile = vi.fn().mockReturnValue({ serviceId: "anthropic", billingMode: "sub" });
    deps.buildRunParams = vi.fn(async (_s: string, _a: AgentId, prompt: string) => ({ prompt, cwd: "/tmp/s1" }));
    if (opts.beforeFailure) deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
    runner.setSystemTurnDeps(deps);
    const messages: WsServerMessage[] = [];
    runner.on("message", (m) => messages.push(m));
    const settled = vi.fn();
    runner.dispatch(testDispatch({ text: "first", onTurnComplete: settled }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");
    if (!opts.silent) agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "First partial" }] });
    if (opts.steer) recordSteeredMessage(runner, opts.steer, { assembledPrompt: opts.steer });
    await opts.beforeFailure?.(runner, deps);
    agents[0]!.emit("auth_required");
    const settle = async () => { for (let i = 0; i < 20; i++) await flush(); };
    const rows = () => history.load("s1").map((m) => m.text);
    const prompts = () => agents.map((a) => a.run.mock.calls[0]?.[0]?.prompt as string | undefined);
    return { runner, agents, deps, sseBroadcast, history, messages, settled, endHeal, settle, rows, prompts };
  }

  /** `reply` is the worker's: the failed sign-in has already killed the process, or it dies now. */
  async function forceKill(
    runner: SessionRunner, reply: "nothing to kill" | "killed", duringKill?: () => Promise<void>,
  ): Promise<unknown> {
    const target = Object.assign(runner, {
      killAgentOnWorker: async () => {
        await flush();
        await duringKill?.();
        if (reply === "nothing to kill") throw new Error("No agent running");
        runner.setAgent(null);
      },
    });
    return killAgent({
      sessionManager: { get: () => ({}), dropPendingCompactionNote: vi.fn() } as never,
      containerManager: null,
      runnerRegistry: { get: () => target } as never,
      defaultAgentId: "claude" as AgentId,
    }, "s1", { stoppedByUser: true });
  }

  describe.each(["nothing to kill", "killed"] as const)("a force-kill during the heal (worker: %s)", (reply) => {
    it.each([
      ["fails", false, undefined],
      ["fails with another account to try", false, { kind: "account" as const, id: "acct-a" }],
      ["succeeds", true, undefined],
    ])("ends the turn when the heal %s, and only then starts the next message", async (_name, healed, route) => {
      const t = await startHeal({ route });
      await expect(forceKill(t.runner, reply)).resolves.toEqual({ killed: true, noop: false });
      t.runner.dispatch(testDispatch({ text: "newer" }));
      await t.settle();
      expect(t.runner.running).toBe(true);
      expect(t.agents).toHaveLength(1);

      t.endHeal(healed);
      await waitFor(() => t.prompts().includes("newer"), "newer turn run");
      await t.settle();
      expect(t.prompts().filter((p) => p !== undefined)).toEqual(["first", "newer"]);
      expect(t.deps.autoCommit).toHaveBeenCalledTimes(1);
      expect(t.settled).toHaveBeenCalledTimes(1);
      expect(t.runner.running).toBe(true);

      const newer = t.agents.at(-1)!;
      newer.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Newer answer" }] });
      newer.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
      newer.emit("done", 0);
      await waitFor(() => !t.runner.running, "newer turn finished");
      const notice = healed ? [] : [expect.stringContaining(route ? "could not authenticate" : "not authenticated")];
      expect(t.rows()).toEqual(["first", "First partial", ...notice, "newer", "Newer answer"]);
      t.runner.dispose({ force: true });
    });

    it("also ends the retry that the heal has already started to set up", async () => {
      const t = await startHeal();
      let ready!: () => void;
      const setup = new Promise<void>((resolve) => { ready = resolve; });
      t.deps.prepareAgentEnv = vi.fn().mockImplementation(async () => { await setup; return undefined; });
      t.endHeal(true);
      await waitFor(() => t.agents.length === 2, "retry setup");
      await forceKill(t.runner, reply);
      ready();
      await waitFor(() => !t.runner.running, "turn ended");
      await t.settle();
      expect(t.prompts()).toEqual(["first", undefined]);
      expect(t.settled).toHaveBeenCalledTimes(1);
      t.runner.dispose({ force: true });
    });
  });

  it("a force-kill that is answered when the retry already sets up ends the retry", async () => {
    const t = await startHeal();
    let ready!: () => void;
    const setup = new Promise<void>((resolve) => { ready = resolve; });
    t.deps.prepareAgentEnv = vi.fn().mockImplementation(async () => { await setup; return undefined; });
    await forceKill(t.runner, "nothing to kill", async () => {
      t.endHeal(true);
      await waitFor(() => t.agents.length === 2, "retry setup");
    });
    ready();
    await waitFor(() => !t.runner.running, "turn ended");
    expect(t.prompts()).toEqual(["first", undefined]);
    t.runner.dispose({ force: true });
  });

  it.each(["typed while the agent was busy", "sent to a turn by dispatch"])("an unread message %s keeps its permission mode", async (how) => {
    const t = await startHeal({ beforeFailure: async (runner, deps) => {
      Object.assign(runner.getAgent()!, { sendUserMessage: vi.fn() });
      noteTurnReady(runner);
      const message = { text: "unread", permissionMode: "plan", execution: "interactive" } as const;
      if (how.startsWith("typed")) {
        runner.enqueue(message);
        await deliverWaitingMessages(runner, deps);
      } else {
        runner.dispatch(testDispatch(message));
      }
      await waitFor(() => runner.steeredMessages.length === 1, "steered");
    } });
    t.agents[0]!.emit("done", 0);
    t.endHeal(false);
    await waitFor(() => t.agents[1]?.run.mock.calls.length === 1, "queued turn run");
    expect(t.prompts()[1]).toBe("unread");
    expect(t.runner.appliedPermissionMode).toBe("plan");
    t.runner.dispose({ force: true });
  });

  it("an unread message stays a row when the queue is full", async () => {
    const t = await startHeal({ steer: "unread" });
    for (let i = 0; i < 50; i++) t.runner.enqueue({ text: `queued ${i}`, execution: "interactive" });
    t.endHeal(true);
    await waitFor(() => t.agents[1]?.run.mock.calls.length === 1, "retry run");
    expect(t.rows()).toEqual(["first", "First partial", "unread"]);
    t.runner.dispose({ force: true });
  });

  it.each([
    ["fails", false, ["first", "queued"]],
    ["succeeds", true, ["first", "first"]],
  ])("a result during a heal that %s does not start the queue", async (_name, healed, prompts) => {
    const t = await startHeal();
    t.runner.dispatch(testDispatch({ text: "queued" }));
    // The order of the OpenCode 2 adapter when its account sync fails.
    t.agents[0]!.emit("event", { type: "agent_result", status: "error", sessionId: "cli", error: "Credentials expired." });
    t.agents[0]!.emit("done", 1);
    await t.settle();
    expect(t.agents).toHaveLength(1);
    expect(t.runner.running).toBe(true);
    expect(t.messages.some((m) => m.type === "session_status" && !m.running)).toBe(false);
    expect(t.messages.some((m) => m.type === "agent_event" && m.event.type === "agent_result")).toBe(false);

    t.endHeal(healed);
    await waitFor(() => t.agents[1]?.run.mock.calls.length === 1, "next run");
    await t.settle();
    expect(t.prompts()).toEqual(prompts);
    expect(t.runner.running).toBe(true);
    if (!healed) expect(t.runner.lastTurnErrored).toBe(true);
    t.runner.dispose({ force: true });
  });

  it("a message that the retry's agent never read goes back to the queue when the retry fails sign-in too", async () => {
    const t = await startHeal();
    t.endHeal(true);
    await waitFor(() => t.agents[1]?.run.mock.calls.length === 1, "retry run");
    recordSteeredMessage(t.runner, "unread", { assembledPrompt: "unread" });
    t.agents[1]!.emit("auth_required");
    t.agents[1]!.emit("done", 0);
    await waitFor(() => t.agents[2]?.run.mock.calls.length === 1, "queued turn run");
    expect(t.prompts()).toEqual(["first", "first", "unread"]);
    expect(t.rows().filter((text) => text === "unread")).toHaveLength(1);
    t.runner.dispose({ force: true });
  });

  it.each([
    ["the heal succeeds", true, undefined],
    ["another account could take over", false, { kind: "account" as const, id: "acct-a" }],
    ["it is an idle compaction", true, undefined, true],
  ])("a turn adopted after a restart ends when %s, as its prompt is not known", async (_name, healed, route, silent?: boolean) => {
    const t = await startHeal();
    t.agents[0]!.emit("done", 0);
    t.endHeal(false);
    await waitFor(() => t.settled.mock.calls.length > 0, "first turn ended");
    t.runner.residentRoute = route;
    t.deps.ensureAgentTokenFresh = vi.fn().mockResolvedValue(healed);
    t.deps.recordStandDown = vi.fn().mockReturnValue({ continues: false });
    const adopted = makeFakeAgent();
    t.runner.setAgent(adopted as never);
    await executeAgentTurn(t.runner, t.deps, adopted as never, {
      ...(silent ? { compact: true, silent: true } : {}),
      agentId: "claude" as AgentId, sessionId: "s1", adopt: true, prompt: "", userText: "", emitUserEcho: false,
      persistUserMessage: () => undefined, isNewSession: false, turnStartHeadHash: null,
      drainNext: async () => {}, emit: (m) => { t.runner.emitMessage(m); },
    });
    const agentsBefore = t.agents.length;
    adopted.emit("auth_required");
    await waitFor(() => !t.runner.running, "adopted turn ended");
    await t.settle();
    expect(t.agents).toHaveLength(agentsBefore);
    expect(t.deps.recordStandDown).toHaveBeenCalledTimes(healed && !silent ? 1 : 0);
    t.runner.dispose({ force: true });
  });

  it("an unread message that was the only output leaves no row", async () => {
    const t = await startHeal({ steer: "unread", silent: true });
    persistTurnInProgress(t.history, t.runner, "s1");
    expect(t.rows()).toEqual(["first", "unread"]);
    t.endHeal(true);
    await t.settle();
    expect(t.rows()).toEqual(["first"]);
    t.runner.dispose({ force: true });
  });

  it.each([
    ["the heal fails", false, undefined, "done"],
    ["the heal succeeds", true, undefined, "done"],
    ["another account takes over", false, { kind: "account" as const, id: "acct-a" }, "done"],
    ["the killed agent reports an error", true, undefined, "error"],
  ])("a message the agent never read goes back to the queue when %s", async (_name, healed, route, end) => {
    const t = await startHeal({ route, steer: "unread" });
    if (end === "error") t.agents[0]!.emit("error", new Error("worker request aborted"));
    t.agents[0]!.emit("done", 0);
    t.endHeal(healed);
    await waitFor(() => t.agents[1]?.run.mock.calls.length === 1, "next run");
    await t.settle();

    expect(t.messages.filter((m) => m.type === "message_queued" && m.text === "unread")).toHaveLength(1);
    const reached = t.prompts()[1] === "unread" ? 1 : t.runner.messageQueue.filter((m) => m.text === "unread").length
      + t.runner.steeredMessages.filter((s) => s.text === "unread").length;
    expect(reached).toBe(1);
    expect(t.rows().filter((text) => text === "unread")).toHaveLength(t.prompts()[1] === "unread" ? 1 : 0);
    t.runner.dispose({ force: true });
  });
});

describe("a sign-in failure without a repair, on a local process that still exits (docs/179)", () => {
  it.each([
    ["at once", false],
    ["after a late job notification", true],
  ])("ends the turn once when the exit comes %s", async (_name, lateJob) => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const { deps } = makeDeps(agents, undefined);
    runner.setSystemTurnDeps(deps);
    const settled = vi.fn();
    runner.dispatch(testDispatch({ text: "first", onTurnComplete: settled }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    if (lateJob) {
      await waitFor(() => settled.mock.calls.length > 0, "turn ended");
      agents[0]!.emit("event", { type: "agent_self_wake", taskId: "job-1", status: "stopped" });
      expect(runner.running).toBe(false);
    }
    const idle = vi.fn();
    runner.on("idle", idle);
    agents[0]!.emit("done", 143);
    await waitFor(() => !runner.agentBusy, "session idle");
    for (let i = 0; i < 20; i++) await flush();

    expect(runner.running).toBe(false);
    expect(idle).toHaveBeenCalledTimes(lateJob ? 0 : 1);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(deps.autoCommit).toHaveBeenCalledTimes(1);
    runner.dispatch(testDispatch({ text: "second" }));
    await waitFor(() => agents[1]?.run.mock.calls.length === 1, "next turn runs");
    runner.dispose({ force: true });
  });
});

describe("late output of a local process killed for its failed sign-in (docs/179)", () => {
  it("does not go into the reply of the queued turn", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const { deps } = makeDeps(agents, undefined);
    runner.setSystemTurnDeps(deps);
    runner.dispatch(testDispatch({ text: "first" }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");
    runner.dispatch(testDispatch({ text: "second" }));
    agents[0]!.emit("auth_required");
    await waitFor(() => agents[1]?.run.mock.calls.length === 1, "queued turn runs");
    agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Late" }] });
    agents[1]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Reply" }] });
    expect(runner.accumulatedText).toBe("Reply");
    runner.dispose({ force: true });
  });

  it("does not store its conversation when the user stops the queued turn", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const { deps } = makeDeps(agents, undefined);
    runner.setSystemTurnDeps(deps);
    runner.dispatch(testDispatch({ text: "first" }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");
    agents[0]!.emit("event", { type: "agent_init", agentId: "claude", sessionId: "failed-conversation", tools: [] });
    runner.dispatch(testDispatch({ text: "second" }));
    agents[0]!.emit("auth_required");
    await waitFor(() => agents[1]?.run.mock.calls.length === 1, "queued turn runs");
    noteUserStop(runner);
    agents[0]!.emit("done", 143);
    expect(deps.listenerDeps.sessionManager.setAgentSessionId).not.toHaveBeenCalled();
    runner.dispose({ force: true });
  });
});

describe("a turn that a background job starts after the result, and that fails sign-in (docs/179)", () => {
  it("does not change how the prompt's own turn settled, and starts the queue", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const { deps } = makeDeps(agents, undefined);
    runner.setSystemTurnDeps(deps);
    const settled = vi.fn();
    runner.dispatch(testDispatch({ text: "first", onTurnComplete: settled }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    agents[0]!.emit("event", { type: "agent_self_wake", taskId: "job-1", status: "completed" });
    expect(runner.running).toBe(true);
    runner.dispatch(testDispatch({ text: "second" }));
    agents[0]!.emit("auth_required");

    await waitFor(() => agents[1]?.run.mock.calls.length === 1, "queued turn runs");
    expect(settled.mock.calls).toEqual([[expect.objectContaining({ status: "completed" })]]);
    expect(deps.autoCommit).toHaveBeenCalledTimes(1);
    runner.dispose({ force: true });
  });
});

describe("runtime-401 auto-retry (docs/179)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("heals the token and silently re-dispatches the turn (no sign-in card) on a transient 401", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const messages: { type: string; [k: string]: unknown }[] = [];
    runner.on("message", (m) => messages.push(m as never));
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const { deps, startOAuthFlow } = makeDeps(agents, ensureAgentTokenFresh);
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);

    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "re-dispatched agent run");
    expect(ensureAgentTokenFresh).toHaveBeenCalledTimes(1);
    expect(agents[0]!.kill).toHaveBeenCalled();

    expect(messages.some((m) => m.type === "auth_required")).toBe(false);
    expect(startOAuthFlow).not.toHaveBeenCalled();

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");
    expect(agents).toHaveLength(2);

    runner.dispose({ force: true });
  });

  it("runs the turn exactly once when the real CLI reports one failure as two events", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const messages: { type: string; [k: string]: unknown }[] = [];
    runner.on("message", (m) => messages.push(m as never));
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const { deps, startOAuthFlow } = makeDeps(agents, ensureAgentTokenFresh);
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    const feed = feedRealCliOutput(agents[0]!);
    feed(REAL_AUTH_FAILURE_NDJSON);
    agents[0]!.emit("done", 0);

    await waitFor(() => agents.length >= 2 && agents[1]!.run.mock.calls.length === 1, "re-dispatched agent run");
    for (let i = 0; i < 20; i++) await flush();

    expect(ensureAgentTokenFresh).toHaveBeenCalledTimes(1);
    expect(agents).toHaveLength(2);
    expect(agents[1]!.run).toHaveBeenCalledTimes(1);
    expect(messages.some((m) => m.type === "error")).toBe(false);
    expect(messages.some((m) => m.type === "auth_required")).toBe(false);
    expect(startOAuthFlow).not.toHaveBeenCalled();

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");
    expect(agents).toHaveLength(2);

    runner.dispose({ force: true });
  });

  it("surfaces a re-auth error pointing to Settings (no re-dispatch, no OAuth popup) when the heal fails — token revoked / rate-limited", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const messages: { type: string; [k: string]: unknown }[] = [];
    runner.on("message", (m) => messages.push(m as never));
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(false);
    const { deps, sseBroadcast, startOAuthFlow } = makeDeps(agents, ensureAgentTokenFresh);
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);

    await waitFor(() => messages.some((m) => m.type === "error"), "re-auth error surfaced");
    expect(ensureAgentTokenFresh).toHaveBeenCalledTimes(1);
    expect(startOAuthFlow).not.toHaveBeenCalled();
    expect(agents).toHaveLength(1);
    expect(sseBroadcast).toHaveBeenCalledWith("session_agent_finished", { sessionId: "s1" });
    expect(runner.running).toBe(false);

    runner.dispose({ force: true });
  });

  it.each([
    ["exits", []],
    ["reports a process error and exits", ["error"]],
  ])("reports a failed heal before the queued turn starts, and leaves that turn running, when the killed agent %s", async (_name, before) => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const seen: string[] = [];
    let failHeal!: () => void;
    const heal = new Promise<boolean>((resolve) => { failHeal = () => resolve(false); });
    const { deps, sseBroadcast, persistUserRow } = makeDeps(agents, vi.fn().mockReturnValue(heal));
    sseBroadcast.mockImplementation((event: string) => { seen.push(event); });
    runner.on("message", (m) => {
      if (m.type === "error") seen.push("error");
      if (m.type === "system_user_message") seen.push(`prompt: ${m.text}`);
      if (m.type === "session_status") seen.push(`running: ${m.running}`);
    });
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");
    runner.dispatch(testDispatch({ text: "next message" }));
    seen.length = 0;

    agents[0]!.emit("auth_required");
    for (const event of before) agents[0]!.emit(event, new Error("worker request aborted"));
    agents[0]!.emit("done", 0);
    for (let i = 0; i < 20; i++) await flush();
    expect(agents).toHaveLength(1);
    failHeal();
    await waitFor(() => agents[1]?.run.mock.calls.length === 1, "queued turn run");
    for (let i = 0; i < 20; i++) await flush();

    expect(runner.running).toBe(true);
    expect(seen.filter((e) => e === "error")).toHaveLength(1);
    expect(seen.indexOf("error")).toBeLessThan(seen.indexOf("prompt: next message"));
    expect(seen.slice(seen.indexOf("prompt: next message"))).not.toContain("running: false");
    expect(seen).not.toContain("session_agent_finished");
    const rows = persistUserRow.mock.calls.map((call) => call[1] as { text: string; isError?: boolean });
    expect(rows.map((r) => (r.isError ? "error" : r.text))).toEqual(["do work", "error", "next message"]);
    expect(runner.getTurnEventBuffer().some((m) => m.type === "error")).toBe(false);

    runner.dispose({ force: true });
  });

  it.each(["during the heal", "during the commit after it"])("settles a failed heal as errored when the killed agent reports a process error %s", async (when) => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const { deps } = makeDeps(agents, vi.fn().mockResolvedValue(false));
    const fail = () => agents[0]!.emit("error", new Error("worker request aborted"));
    // A failed write of the outcome must not cost the commit.
    vi.mocked(deps.listenerDeps.sessionManager.setLastTurnErrored).mockImplementation(() => { throw new Error("db locked"); });
    deps.autoCommit = vi.fn().mockImplementation(async () => {
      if (when !== "during the heal") fail();
      return { commitHash: null, parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [] };
    });
    runner.setSystemTurnDeps(deps);
    const onTurnSettled = vi.fn();
    runner.dispatch(testDispatch({ text: "do work", onTurnComplete: onTurnSettled }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    if (when === "during the heal") fail();
    agents[0]!.emit("done", 0);
    await waitFor(() => onTurnSettled.mock.calls.length > 0, "turn settled");

    expect(onTurnSettled.mock.calls[0]![0]).toMatchObject({ status: "errored" });
    expect(runner.lastTurnErrored).toBe(true);
    expect(deps.autoCommit).toHaveBeenCalledTimes(1);
    runner.dispose({ force: true });
  });

  it("ends the turn and runs the queue when recovery throws after the killed agent reported an error", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const { deps, persistUserRow } = makeDeps(agents, vi.fn().mockResolvedValue(false), { kind: "account", id: "acct-a" });
    runner.setSystemTurnDeps(deps);
    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");
    runner.dispatch(testDispatch({ text: "next message" }));
    deps.routeProfile = vi.fn().mockReturnValueOnce({ serviceId: "anthropic", billingMode: "sub" })
      .mockImplementationOnce(() => { throw new Error("route lookup failed"); })
      .mockReturnValue({ serviceId: "anthropic", billingMode: "sub" });

    agents[0]!.emit("auth_required");
    agents[0]!.emit("error", new Error("worker request aborted"));
    agents[0]!.emit("done", 0);
    await waitFor(() => agents[1]?.run.mock.calls.length === 1, "queued turn run");

    expect(vi.mocked(deps.routeProfile).mock.results.map((r) => r.type)).toContain("throw");
    expect(deps.autoCommit).toHaveBeenCalled();
    expect(deps.listenerDeps.sessionManager.setLastTurnErrored).toHaveBeenCalledWith("s1", true);
    expect(runner.running).toBe(true);
    const rows = persistUserRow.mock.calls.map((call) => call[1] as { text: string; isError?: boolean });
    expect(rows.map((r) => (r.isError ? "error" : r.text))).toEqual(["do work", "error", "next message"]);
    runner.dispose({ force: true });
  });

  it("continues the same logical turn on the next healthy subscription account after a confirmed auth failure", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const messages: { type: string; [key: string]: unknown }[] = [];
    runner.on("message", (message) => messages.push(message as never));
    const authFailedAccounts = new Set<string>();
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(false);
    const { deps, persistUserRow, onAgentAuthRequired } = makeDeps(agents, ensureAgentTokenFresh);
    onAgentAuthRequired.mockImplementation(() => authFailedAccounts.add("acct-a"));
    const prepareAgentEnv = vi.fn().mockImplementation(
      async (_sessionId: string, _agentId: AgentId, opts?: { excludeRouteIds?: readonly string[] }) => {
        const excluded = opts?.excludeRouteIds ?? [];
        if (!excluded.includes("acct-a") && !authFailedAccounts.has("acct-a")) {
          return { turnRoute: { kind: "account" as const, id: "acct-a" } };
        }
        return {
          turnRoute: {
            kind: "account" as const,
            id: "acct-b",
          },
        };
      },
    );
    deps.prepareAgentEnv = prepareAgentEnv;
    deps.routeProfile = vi.fn().mockReturnValue({
      serviceId: "anthropic",
      billingMode: "sub",
    });
    deps.routeLabel = (routeId) => routeId === "acct-a" ? "Primary" : "Backup";
    deps.buildRunParams = vi.fn(async (_sessionId: string, _agentId: AgentId, prompt: string) => ({ prompt, cwd: "/tmp/s1" }));
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first account run");

    agents[0]!.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Partial work before authentication failed" }],
    });
    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "backup account run");

    expect(ensureAgentTokenFresh).toHaveBeenCalledWith("claude", "acct-a", { force: true });
    // The account picks the refresher; an OpenCode harness can hold a Claude login (docs/340).
    expect(onAgentAuthRequired).toHaveBeenCalledWith("claude", "acct-a");
    expect(authFailedAccounts).toContain("acct-a");
    expect(prepareAgentEnv.mock.calls[1]?.[2]?.excludeRouteIds).toEqual(["acct-a"]);
    expect(agents[0]!.run.mock.calls[0]?.[0]?.prompt).toBe("do work");
    // planning#712 — the sub-agents failed on that account too.
    expect(agents[1]!.run.mock.calls[0]?.[0]?.prompt).toBe(`${buildAccountFailoverNote([])}\n\ndo work`);
    const history = deps.listenerDeps.chatHistoryManager as any;
    expect(history.replaceInProgress.mock.calls.some((call: any[]) =>
      call[1]?.some((row: { text?: string }) => row.text === "Partial work before authentication failed"),
    )).toBe(true);
    expect(history.finalizeInProgress).toHaveBeenCalled();
    expect(messages.some((message) =>
      String(message.message).includes("Primary could not authenticate")
      && !String(message.message).includes("out of quota"),
    )).toBe(true);

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "failover turn finished");

    expect(agents).toHaveLength(2);
    expect(runner.lastTurnErrored).toBe(false);
    expect(messages.filter((message) => message.type === "error")).toHaveLength(0);
    const userRows = persistUserRow.mock.calls
      .map((call) => call[1] as { role?: string; text?: string } | undefined)
      .filter((row) => row?.role === "user" && row.text === "do work");
    expect(userRows).toHaveLength(1);
    runner.dispose({ force: true });
  });

  it("does not cross to metered billing and stops after the backup subscription also fails auth", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(false);
    const { deps } = makeDeps(agents, ensureAgentTokenFresh);
    const selectedRoutes: string[] = [];
    const prepareAgentEnv = vi.fn().mockImplementation(
      async (_sessionId: string, _agentId: AgentId, opts?: { excludeRouteIds?: readonly string[] }) => {
        const excluded = opts?.excludeRouteIds ?? [];
        if (excluded.includes("acct-a") && excluded.includes("acct-b")) {
          selectedRoutes.push("metered-key");
          return { turnRoute: { kind: "reserved" as const, id: "metered-key" } };
        }
        if (excluded.includes("acct-a")) {
          selectedRoutes.push("acct-b");
          return { turnRoute: { kind: "account" as const, id: "acct-b" } };
        }
        selectedRoutes.push("acct-a");
        return { turnRoute: { kind: "account" as const, id: "acct-a" } };
      },
    );
    deps.prepareAgentEnv = prepareAgentEnv;
    deps.routeProfile = vi.fn().mockImplementation((_kind, routeId) => ({
      serviceId: "anthropic",
      billingMode: routeId === "metered-key" ? "key" : "sub",
    }));
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "primary run");
    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "backup run");

    agents[1]!.emit("auth_required");
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "bounded auth failure");
    expect(agents).toHaveLength(2);
    expect(prepareAgentEnv).toHaveBeenCalledTimes(2);
    expect(selectedRoutes).toEqual(["acct-a", "acct-b"]);
    runner.dispose({ force: true });
  });

  it("a late `done` does not release the failed-heal sequence's reclaim hold", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(false);
    const { deps } = makeDeps(agents, ensureAgentTokenFresh);
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((r) => { releaseCommit = r; });
    deps.autoCommit = vi.fn().mockImplementation(async () => {
      await commitGate;
      return { commitHash: null, parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [] };
    });
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    await waitFor(() => (deps.autoCommit as ReturnType<typeof vi.fn>).mock.calls.length === 1, "commit started");
    expect(runner.postTurnWorkInFlight).toBe(true);
    expect(runner.agentBusy).toBe(true);

    agents[0]!.emit("done", 0);
    await flush();
    expect(runner.postTurnWorkInFlight).toBe(true);
    expect(runner.agentBusy).toBe(true);

    releaseCommit();
    await waitFor(() => !runner.postTurnWorkInFlight, "hold released after the commit");
    expect(runner.agentBusy).toBe(false);

    runner.dispose({ force: true });
  });

  it("does not loop: a second auth_required on the re-dispatched turn surfaces the card instead of healing again", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const messages: { type: string; [k: string]: unknown }[] = [];
    runner.on("message", (m) => messages.push(m as never));
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const { deps, startOAuthFlow } = makeDeps(agents, ensureAgentTokenFresh);
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "re-dispatched agent run");

    agents[1]!.emit("auth_required");
    agents[1]!.emit("done", 0);
    await waitFor(() => messages.some((m) => m.type === "error"), "re-auth error on the retry");

    expect(ensureAgentTokenFresh).toHaveBeenCalledTimes(1);
    expect(startOAuthFlow).not.toHaveBeenCalled();
    expect(agents).toHaveLength(2);
    expect(runner.running).toBe(false);

    runner.dispose({ force: true });
  });

  it("finalizes visible first-attempt output before a healed auth retry that fails empty", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const { deps } = makeDeps(agents, ensureAgentTokenFresh);
    let durableHistory: any[] = [];
    const history = deps.listenerDeps.chatHistoryManager as any;
    history.replaceInProgress = vi.fn((_sid: string, messages: any[]) => {
      durableHistory = [...durableHistory.filter((m) => !m.inProgress), ...messages];
    });
    history.finalizeInProgress = vi.fn(() => {
      durableHistory = durableHistory.map((m) => ({ ...m, inProgress: false }));
    });
    history.append = vi.fn((_sid: string, message: any) => { durableHistory.push(message); });
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");
    agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Visible before auth failed" }] });
    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "healed retry");

    agents[1]!.emit("error", new Error("retry spawn failed"));
    await waitFor(() => durableHistory.some((m) => m.isError), "durable retry error");
    expect(durableHistory.map((m) => m.text)).toContain("Visible before auth failed");
    expect(durableHistory.some((m) => String(m.text).includes("retry spawn failed"))).toBe(true);
    expect(durableHistory.every((m) => !m.inProgress)).toBe(true);

    runner.dispose({ force: true });
  });

  it("forces the heal rather than letting it short-circuit on source expiry", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const { deps } = makeDeps(agents, ensureAgentTokenFresh);
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);
    await waitFor(() => agents.length === 2, "re-dispatched agent");

    expect(ensureAgentTokenFresh).toHaveBeenCalledWith("claude", undefined, { force: true });

    runner.dispose({ force: true });
  });

  it("force-pushes the source token into the session BEFORE the healed retry spawns", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const { deps } = makeDeps(agents, ensureAgentTokenFresh);
    const repushed: { sessionId: string; agentId: AgentId; agentsAtCall: number }[] = [];
    deps.repushSessionAgentToken = (sessionId, agentId) => {
      repushed.push({ sessionId, agentId, agentsAtCall: agents.length });
    };
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "healed retry");

    expect(repushed).toEqual([{ sessionId: "s1", agentId: "claude", agentsAtCall: 1 }]);

    runner.dispose({ force: true });
  });

  it("does not repush when the heal failed (no retry to prepare for)", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const messages: { type: string }[] = [];
    runner.on("message", (m) => messages.push(m as never));
    const { deps } = makeDeps(agents, vi.fn().mockResolvedValue(false));
    const repush = vi.fn();
    deps.repushSessionAgentToken = repush;
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);
    await waitFor(() => messages.some((m) => m.type === "error"), "re-auth error surfaced");

    expect(repush).not.toHaveBeenCalled();

    runner.dispose({ force: true });
  });

  it("leaves the surfaced sign-in notice in durable chat history", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const { deps } = makeDeps(agents, vi.fn().mockResolvedValue(false));
    let durableHistory: any[] = [];
    const history = deps.listenerDeps.chatHistoryManager as any;
    history.replaceInProgress = vi.fn((_sid: string, messages: any[]) => {
      durableHistory = [...durableHistory.filter((m) => !m.inProgress), ...messages];
    });
    history.finalizeInProgress = vi.fn(() => {
      durableHistory = durableHistory.map((m) => ({ ...m, inProgress: false }));
    });
    history.append = vi.fn((_sid: string, message: any) => { durableHistory.push(message); });
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);
    await waitFor(() => durableHistory.some((m) => m.isError), "durable sign-in notice");

    const notice = durableHistory.find((m) => m.isError);
    expect(String(notice.text)).toContain("Settings → Model providers");
    expect(durableHistory.every((m) => !m.inProgress)).toBe(true);
    expect(durableHistory.filter((m) => m.isError)).toHaveLength(1);

    runner.dispose({ force: true });
  });

  it("heals the account the turn ran on, not the whole provider", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const ensureAgentTokenFresh = vi.fn(
      async (_agentId: AgentId, accountId?: string) => accountId === "acct_healthy",
    );
    const { deps, startOAuthFlow } = makeDeps(
      agents,
      ensureAgentTokenFresh as unknown as SystemTurnDeps["ensureAgentTokenFresh"],
      { kind: "account", id: "acct_healthy" },
    );
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);

    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "re-dispatched agent run");
    expect(ensureAgentTokenFresh).toHaveBeenCalledWith("claude", "acct_healthy", { force: true });
    expect(startOAuthFlow).not.toHaveBeenCalled();

    runner.dispose({ force: true });
  });

  it("does not heal a reserved-route turn off other accounts' tokens", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const messages: { type: string; [k: string]: unknown }[] = [];
    runner.on("message", (m) => messages.push(m as never));
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const { deps } = makeDeps(
      agents,
      ensureAgentTokenFresh,
      { kind: "reserved", id: "claude-api-key" },
    );
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("auth_required");
    agents[0]!.emit("done", 0);
    await waitFor(() => messages.some((m) => m.type === "error"), "re-auth error surfaced");

    expect(ensureAgentTokenFresh).not.toHaveBeenCalled();
    expect(agents).toHaveLength(1);

    runner.dispose({ force: true });
  });

  it("keeps a rejected resume id and ends the turn without a retry (docs/007)", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const messages: { type: string; message?: string }[] = [];
    runner.on("message", (m) => messages.push(m as never));
    const { deps } = makeDeps(agents, undefined);
    let agentSessionId: string | undefined = "rejected-resume-id";
    const sessionManager = deps.listenerDeps.sessionManager as any;
    sessionManager.get = vi.fn(() => ({ id: "s1", agentId: "claude", agentSessionId }));
    sessionManager.setAgentSessionId = vi.fn((_sid: string, next: string) => { agentSessionId = next; });
    deps.buildRunParams = vi.fn(async () => ({
      prompt: "do work",
      cwd: "/tmp/s1",
      ...(agentSessionId ? { sessionId: agentSessionId } : {}),
    }));
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "resumed run");
    expect(agents[0]!.run).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "rejected-resume-id" }));

    agents[0]!.emit("log", "stderr", "No conversation found with session ID: rejected-resume-id");
    agents[0]!.emit("event", { type: "agent_init", agentId: "claude", sessionId: "fresh-session-id", tools: [] });
    agents[0]!.emit("done", 1);
    await waitFor(() => !runner.running, "the turn ended");
    await flush();

    expect(agents[0]!.kill).not.toHaveBeenCalled();
    expect(agents).toHaveLength(1);
    expect(sessionManager.setAgentSessionId).not.toHaveBeenCalled();
    expect(agentSessionId).toBe("rejected-resume-id");
    const errors = messages.filter((m) => m.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("fork the session");

    runner.dispose({ force: true });
  });

  it("keeps first-attempt output durable when the CLI cannot resume", async () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    const { deps } = makeDeps(agents, undefined);
    let durableHistory: any[] = [];
    const sessionManager = deps.listenerDeps.sessionManager as any;
    sessionManager.get = vi.fn(() => ({ id: "s1", agentId: "claude", agentSessionId: "rejected-resume-id" }));
    const history = deps.listenerDeps.chatHistoryManager as any;
    history.replaceInProgress = vi.fn((_sid: string, messages: any[]) => {
      durableHistory = [...durableHistory.filter((m) => !m.inProgress), ...messages];
    });
    history.finalizeInProgress = vi.fn(() => {
      durableHistory = durableHistory.map((m) => ({ ...m, inProgress: false }));
    });
    history.append = vi.fn((_sid: string, message: any) => { durableHistory.push(message); });
    runner.setSystemTurnDeps(deps);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "resumed run");
    agents[0]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Work already shown" }] });
    agents[0]!.emit("log", "stderr", "No conversation found with session ID: rejected-resume-id");
    agents[0]!.emit("done", 1);
    await waitFor(() => !runner.running, "the turn ended");
    await flush();

    expect(durableHistory.map((m) => m.text)).toContain("Work already shown");
    expect(durableHistory.some((m) => m.isError && String(m.text).includes("fork the session"))).toBe(true);
    expect(durableHistory.every((m) => !m.inProgress)).toBe(true);
    expect(agents).toHaveLength(1);

    runner.dispose({ force: true });
  });
});
