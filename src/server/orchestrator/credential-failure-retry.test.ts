import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { SessionRunner } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import { executeAgentTurn, type TurnInput } from "./turn-executor.js";
import { buildParkedFailoverNotice } from "./account-failover-note.js";
import type { AgentId, SessionInfo } from "../shared/types.js";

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

async function flush(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 0));
}

async function waitFor(fn: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await flush();
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// Past reset dates trigger the unknown-reset fallback.
const RESET_AT = "2099-01-01T00:00:00.000Z";
const EXHAUSTED = `You've hit your weekly usage limit. It resets at ${RESET_AT}.`;

describe("same-turn quota failover (docs/252 phase 5, req 12)", () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "shi321-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repoDir, stdio: "pipe" });
    fs.writeFileSync(path.join(repoDir, "file.txt"), "base\n");
    execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: repoDir, stdio: "pipe" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  function harness(session: Partial<SessionInfo>) {
    const agents: FakeAgent[] = [];
    const markSessionAccountExhausted = vi.fn();
    const runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: repoDir,
      defaultAgentId: "claude" as AgentId,
    });
    const deps: SystemTurnDeps = {
      agentFactory: () => {
        const a = makeFakeAgent();
        agents.push(a);
        return a as unknown as ReturnType<SystemTurnDeps["agentFactory"]>;
      },
      autoCommit: async () => ({ committed: false, parentHash: null }) as never,
      scheduleAutoPush: vi.fn(),
      listenerDeps: {
        sessionManager: {
          setAgentSessionId: vi.fn(),
          setLastTurnErrored: vi.fn(),
          setLastTurnOutcome: vi.fn(),
          get: vi.fn(() => ({ id: "s1", agentId: "claude", ...session })),
          track: vi.fn(),
          touchUnlessResolved: vi.fn(),
          setMuted: vi.fn(),
          list: vi.fn().mockReturnValue([]),
          appendPendingAgentNotice: vi.fn(),
        } as never,
        chatHistoryManager: {
          replaceInProgress: vi.fn(),
          finalizeInProgress: vi.fn(),
          append: vi.fn(),
          updateLastMessage: vi.fn().mockReturnValue(null),
          indexOfMessageId: vi.fn().mockReturnValue(-1),
        } as never,
        usageManager: { record: vi.fn(), getSessionUsage: vi.fn(), getSessionTokenTotals: vi.fn() } as never,
        sseBroadcast: vi.fn(),
        broadcastLog: vi.fn(),
        getSelectedModel: () => undefined,
        markSessionAccountExhausted,
      },
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };
    return { agents, deps, runner, markSessionAccountExhausted };
  }

  const start = (runner: SessionRunner, deps: SystemTurnDeps, agent: FakeAgent, over: Partial<TurnInput> = {}) =>
    executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "p",
      userText: "do work",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext: async () => {},
      emit: () => {},
      useStreaming: true,
      ...over,
    });

  // A turn adopted after a restart has no prompt here to send again (docs/306-quota-continuation).
  describe.each([
    ["a result", (agent: FakeAgent) => agent.emit("event", { type: "agent_result", status: "error", error: EXHAUSTED })],
    ["an adapter error", (agent: FakeAgent) => agent.emit("error", new Error(`JSON-RPC error -32000: ${EXHAUSTED}`))],
    ["a one-shot result", (agent: FakeAgent) => {
      agent.emit("event", { type: "agent_result", status: "error", error: EXHAUSTED });
      agent.emit("done", 1);
    }],
  ])("an adopted turn refused with %s", (label, refuse) => {
    const useStreaming = label !== "a one-shot result";
    const adopted = { adopt: true, prompt: "", userText: "", useStreaming };
    const session = { billingMode: "sub", providerRouteBillingMode: "sub", serviceId: "anthropic", agentSessionId: "a1" } as Partial<SessionInfo>;

    it("continues with a turn of ShipIt's own, on a benched account", async () => {
      const { agents, deps, runner, markSessionAccountExhausted } = harness(session);
      const recordStandDown = vi.fn(() => ({ continues: true }));
      const continueAfterStandDown = vi.fn(async () => {});
      Object.assign(deps, { recordStandDown, continueAfterStandDown });
      const agent = makeFakeAgent();

      await start(runner, deps, agent, adopted);
      refuse(agent);
      await waitFor(() => continueAfterStandDown.mock.calls.length > 0 || agents.length > 0, "the turn ends");

      expect(agents).toHaveLength(0);
      expect(recordStandDown).toHaveBeenCalledTimes(1);
      expect(continueAfterStandDown).toHaveBeenCalledTimes(1);
      expect(markSessionAccountExhausted).toHaveBeenCalledTimes(1);
      runner.dispose({ force: true });
    });

    it.each(["stopped by the user", "on a disposed runner"])("does not continue one %s", async (how) => {
      const { agents, deps, runner } = harness(session);
      const recordStandDown = vi.fn(() => ({ continues: true }));
      Object.assign(deps, { recordStandDown });
      const agent = makeFakeAgent();
      const onTurnComplete = vi.fn();

      await start(runner, deps, agent, { ...adopted, onTurnComplete });
      if (how === "on a disposed runner") runner.dispose({ force: true });
      else runner.wasInterrupted = true;
      refuse(agent);
      await waitFor(() => onTurnComplete.mock.calls.length > 0, "the turn ends");

      expect(agents).toHaveLength(0);
      expect(recordStandDown).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });

    it("tells the owner of its delivery not to send it again", async () => {
      const { deps, runner } = harness(session);
      const onTurnEnd = vi.fn();
      Object.assign(deps, { recordStandDown: () => ({ continues: false }), onTurnEnd });
      const agent = makeFakeAgent();
      const onTurnComplete = vi.fn();

      await start(runner, deps, agent, { ...adopted, deliveryId: "d1", onTurnComplete });
      refuse(agent);
      await waitFor(() => onTurnComplete.mock.calls.length > 0, "the delivery settles");

      expect(onTurnComplete).toHaveBeenCalledWith(expect.objectContaining({ status: "interrupted" }));
      // An issue rule reads a refused first turn as a failed start and sends its prompt again.
      expect(onTurnEnd).toHaveBeenCalledWith(expect.objectContaining({ outcome: "errored", submitted: true }));
      runner.dispose({ force: true });
    });

    it("leaves the continuation to the sweep when the runner is disposed during the teardown", async () => {
      const { deps, runner } = harness(session);
      const continueAfterStandDown = vi.fn(async () => {});
      Object.assign(deps, { recordStandDown: () => ({ continues: true }), continueAfterStandDown });
      let torndown = false;
      deps.commitTurn = async () => { runner.dispose({ force: true }); torndown = true; return null; };
      const agent = makeFakeAgent();

      await start(runner, deps, agent, adopted);
      refuse(agent);
      await waitFor(() => torndown, "the commit");
      for (let i = 0; i < 20; i++) await flush();
      expect(continueAfterStandDown).not.toHaveBeenCalled();
    });

    it("does not continue a new conversation that never got its prompt", async () => {
      const { deps, runner } = harness({ ...session, agentSessionId: undefined });
      const recordStandDown = vi.fn(() => ({ continues: true }));
      Object.assign(deps, { recordStandDown });
      const agent = makeFakeAgent();

      await start(runner, deps, agent, adopted);
      refuse(agent);
      await waitFor(() => !runner.running, "the turn ends");

      expect(recordStandDown).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });

    it("does not continue an idle compaction", async () => {
      const { agents, deps, runner } = harness(session);
      const recordStandDown = vi.fn(() => ({ continues: true }));
      Object.assign(deps, { recordStandDown });
      const agent = makeFakeAgent();

      await start(runner, deps, agent, { ...adopted, compact: true, silent: true });
      refuse(agent);
      await waitFor(() => !runner.running || agents.length > 0, "the turn ends");

      expect(agents).toHaveLength(0);
      expect(recordStandDown).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });
  });

  it("does NOT retry a turn billed to a metered key", async () => {
    const session = { billingMode: "key", providerRouteBillingMode: "key", serviceId: "deepseek" };
    const { agents, deps, runner } = harness(session as Partial<SessionInfo>);
    const first = makeFakeAgent();

    await start(runner, deps, first);
    first.emit("event", { type: "agent_result", status: "error", error: EXHAUSTED });
    await waitFor(() => !runner.running, "turn settled");

    expect(agents).toHaveLength(0);
    runner.dispose({ force: true });
  });

  it("retries once for a subscription, as it does today", async () => {
    const session = { billingMode: "sub", providerRouteBillingMode: "sub", serviceId: "anthropic" };
    const { agents, deps, runner } = harness(session as Partial<SessionInfo>);
    const first = makeFakeAgent();

    await start(runner, deps, first);
    first.emit("event", { type: "agent_result", status: "error", error: EXHAUSTED });
    await waitFor(() => agents.length === 1, "retry dispatched");

    expect(first.kill).toHaveBeenCalled();
    runner.dispose({ force: true });
  });

  it("captures quota ownership after environment preparation moves the route", async () => {
    const oldSession = {
      billingMode: "sub",
      providerRouteBillingMode: "sub",
      serviceId: "anthropic",
      providerRouteKind: "account",
      providerRouteId: "acct-old",
    } as Partial<SessionInfo>;
    const { deps, runner } = harness(oldSession);
    deps.prepareAgentEnv = vi.fn(async () => ({
      turnRoute: { kind: "account" as const, id: "acct-new" },
    }));
    const recordAgentRateLimits = vi.fn();
    deps.listenerDeps.recordAgentRateLimits = recordAgentRateLimits;
    const first = makeFakeAgent();

    await start(runner, deps, first);
    first.emit("event", {
      type: "agent_rate_limits",
      session: { usedPct: 5, resetAt: "2026-09-01T00:00:00.000Z" },
      weekly: { usedPct: 7, resetAt: "2026-09-07T00:00:00.000Z" },
    });

    expect(recordAgentRateLimits).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ usedPct: 5 }),
      expect.objectContaining({ usedPct: 7 }),
      "s1",
      "acct-new",
    );
    runner.dispose({ force: true });
  });

  it("fails over from an adapter-level error too, and benches the credential", async () => {
    const session = { billingMode: "sub", providerRouteBillingMode: "sub", serviceId: "openai" };
    const { agents, deps, runner, markSessionAccountExhausted } = harness(session as Partial<SessionInfo>);
    const first = makeFakeAgent();

    await start(runner, deps, first);
    first.emit("error", new Error(`JSON-RPC error -32000: ${EXHAUSTED}`));
    await waitFor(() => agents.length === 1, "retry dispatched from the error path");

    expect(markSessionAccountExhausted).toHaveBeenCalledWith(
      "s1",
      Date.parse(RESET_AT),
      undefined,
    );
    runner.dispose({ force: true });
  });

  it("does not fail over from an adapter error on a metered key", async () => {
    const session = { billingMode: "key", providerRouteBillingMode: "key", serviceId: "deepseek" };
    const { agents, deps, runner, markSessionAccountExhausted } = harness(session as Partial<SessionInfo>);
    const first = makeFakeAgent();

    await start(runner, deps, first);
    first.emit("error", new Error(`JSON-RPC error -32000: ${EXHAUSTED}`));
    await waitFor(() => !runner.running, "turn settled");

    expect(agents).toHaveLength(0);
    expect(markSessionAccountExhausted).not.toHaveBeenCalled();
    runner.dispose({ force: true });
  });

  it("finalizes the first attempt's output before the retry resets the accumulators", async () => {
    const session = { billingMode: "sub", providerRouteBillingMode: "sub", serviceId: "openai" };
    const { agents, deps, runner } = harness(session as Partial<SessionInfo>);
    const first = makeFakeAgent();

    await start(runner, deps, first);
    first.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "partial work" }],
    });
    first.emit("error", new Error(`JSON-RPC error -32000: ${EXHAUSTED}`));
    await waitFor(() => agents.length === 1, "retry dispatched");

    const history = deps.listenerDeps.chatHistoryManager;
    expect(history.replaceInProgress).toHaveBeenCalledWith("s1", expect.any(Array));
    expect(history.finalizeInProgress).toHaveBeenCalledWith("s1");
    runner.dispose({ force: true });
  });

  // planning#710 — the killed process takes its background tasks with it; the retry's
  // streaming flag must not bring them back as "Waiting for: …".
  it("does not carry the refused process's background tasks into the retry", async () => {
    const session = { billingMode: "sub", providerRouteBillingMode: "sub", serviceId: "anthropic" };
    const { agents, deps, runner } = harness(session as Partial<SessionInfo>);
    const first = makeFakeAgent();

    await start(runner, deps, first);
    first.emit("event", { type: "agent_background_tasks", tasks: [{ id: "t1", description: "sleep 600" }] });
    expect(runner.backgroundWorkDescriptions).toEqual(["sleep 600"]);
    first.emit("event", { type: "agent_result", status: "error", error: EXHAUSTED });
    await waitFor(() => agents.length === 1, "retry dispatched");
    await waitFor(() => runner.isStreamingActive, "retry streaming");

    expect(runner.backgroundWorkDescriptions).toEqual([]);
    runner.dispose({ force: true });
  });

  // planning#712 — the CLI reads everything after `/goal ` as the objective (docs/297).
  it("sends a verbatim command again unchanged, and parks the failover note for the next turn", async () => {
    const session = { billingMode: "sub", providerRouteBillingMode: "sub", serviceId: "anthropic" };
    const { agents, deps, runner } = harness(session as Partial<SessionInfo>);
    deps.buildRunParams = vi.fn(async (_sessionId: string, _agentId: AgentId, prompt: string) => ({ prompt, cwd: repoDir }));
    const first = makeFakeAgent();

    await executeAgentTurn(runner, deps, first as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "/goal ship the release",
      verbatimCommand: true,
      userText: "/goal ship the release",
      emitUserEcho: false,
      persistUserMessage: vi.fn(),
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext: async () => {},
      emit: () => {},
      useStreaming: true,
    });
    first.emit("event", { type: "agent_background_tasks", tasks: [{ id: "t1", description: "sleep 600" }] });
    first.emit("event", { type: "agent_result", status: "error", error: EXHAUSTED });
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "retry started");

    expect((agents[0]!.run.mock.calls[0]?.[0] as { prompt: string }).prompt).toBe("/goal ship the release");
    expect(deps.listenerDeps.sessionManager.appendPendingAgentNotice)
      .toHaveBeenCalledWith("s1", buildParkedFailoverNotice(["sleep 600"]));
    runner.dispose({ force: true });
  });

  // The clear at turn start is for a new process only: these still run the tasks they reported.
  for (const [label, extra] of [
    ["a turn that reuses the resident", { reuseExistingAgent: true }],
    ["an adopted turn", { adopt: true }],
  ] as const) {
    it(`keeps the task list of the process ${label} runs on`, async () => {
      const session = { billingMode: "sub", providerRouteBillingMode: "sub", serviceId: "anthropic" };
      const { deps, runner } = harness(session as Partial<SessionInfo>);
      const resident = Object.assign(makeFakeAgent(), { sendUserMessage: vi.fn() });
      runner.setAgent(resident as never);
      runner.isStreamingActive = true;
      runner.setBackgroundTasks([{ id: "t1", description: "sleep 600" }]);

      await executeAgentTurn(runner, deps, resident as never, {
        agentId: "claude" as AgentId,
        sessionId: "s1",
        prompt: "p",
        userText: "do work",
        emitUserEcho: false,
        persistUserMessage: vi.fn(),
        isNewSession: false,
        turnStartHeadHash: null,
        drainNext: async () => {},
        emit: () => {},
        useStreaming: true,
        ...extra,
      });

      expect(runner.backgroundWorkDescriptions).toEqual(["sleep 600"]);
      runner.dispose({ force: true });
    });
  }

  it("leaves an ordinary process error alone", async () => {
    const session = { billingMode: "sub", providerRouteBillingMode: "sub", serviceId: "anthropic" };
    const { agents, deps, runner } = harness(session as Partial<SessionInfo>);
    const first = makeFakeAgent();

    await start(runner, deps, first);
    first.emit("error", new Error("spawn ENOENT"));
    await waitFor(() => !runner.running, "turn settled");

    expect(agents).toHaveLength(0);
    runner.dispose({ force: true });
  });
});
