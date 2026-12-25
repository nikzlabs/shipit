import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { SessionRunner } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import { executeAgentTurn, type TurnInput } from "./turn-executor.js";
import type { AgentId } from "../shared/types.js";

// docs/342-transient-provider-retry — the executor's half: it reports the error, never re-sends
// the prompt, and leaves auth alone. The manager's half is in services/quota-continuation.test.ts.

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

async function waitFor(fn: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// Claude Code's words for the 2026-11-13 block page, and OpenCode 2's notice for it (#3351).
const CLAUDE_CODE_403 = "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare";
const OPENCODE2_403 =
  "Anthropic's edge blocked this request: Cloudflare at api.anthropic.com answered with a 403 block page, "
  + "so this turn stopped. Signing in again will not help. Sending your message again later usually works.";

describe("a temporary provider error ends a turn (docs/342-transient-provider-retry)", () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "transient-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  function harness() {
    const agents: FakeAgent[] = [];
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: repoDir, defaultAgentId: "claude" as AgentId });
    const recordTransientProviderError = vi.fn(() => true);
    const ensureAgentTokenFresh = vi.fn().mockResolvedValue(true);
    const onAgentAuthRequired = vi.fn();
    const deps: SystemTurnDeps = {
      agentFactory: () => {
        const a = makeFakeAgent();
        agents.push(a);
        return a as unknown as ReturnType<SystemTurnDeps["agentFactory"]>;
      },
      autoCommit: async () => ({ committed: false, parentHash: null }) as never,
      scheduleAutoPush: vi.fn(),
      ensureAgentTokenFresh,
      recordTransientProviderError,
      listenerDeps: {
        sessionManager: {
          setAgentSessionId: vi.fn(),
          setLastTurnErrored: vi.fn(),
          get: vi.fn(() => ({ id: "s1", agentId: "claude", agentSessionId: "a1" })),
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
        onAgentAuthRequired,
      },
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    };
    const start = (agent: FakeAgent, deliveryId?: string, useStreaming = false, over: Partial<TurnInput> = {}) =>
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
        useStreaming,
        ...(deliveryId ? { deliveryId } : {}),
        ...over,
      });
    return { agents, runner, deps, start, recordTransientProviderError, ensureAgentTokenFresh, onAgentAuthRequired };
  }

  it.each([
    ["Claude Code", CLAUDE_CODE_403, "edge-block"],
    ["OpenCode 2", OPENCODE2_403, "edge-block"],
    ["Claude Code, overloaded", "API Error: Repeated 529 Overloaded errors", "overloaded"],
    ["OpenCode 2, overloaded", "Overloaded", "overloaded"],
  ])("%s: reports it with the turn's delivery id, and neither re-sends the prompt nor touches auth", async (_l, error, kind) => {
    const h = harness();
    const first = makeFakeAgent();

    await h.start(first, "transient-provider-retry:1:abc");
    first.emit("event", { type: "agent_result", status: "error", error });
    first.emit("done", 1);
    await waitFor(() => !h.runner.running, "turn settled");

    expect(h.recordTransientProviderError).toHaveBeenCalledTimes(1);
    expect(h.recordTransientProviderError).toHaveBeenCalledWith({
      sessionId: "s1", agentId: "claude", kind, deliveryId: "transient-provider-retry:1:abc",
    });
    expect(h.agents).toHaveLength(0);
    expect(h.ensureAgentTokenFresh).not.toHaveBeenCalled();
    expect(h.onAgentAuthRequired).not.toHaveBeenCalled();
    h.runner.dispose({ force: true });
  });

  it("reports one from the adapter's error path too", async () => {
    const h = harness();
    const first = makeFakeAgent();

    await h.start(first);
    first.emit("error", new Error("API Error: 503 Service Unavailable"));
    await waitFor(() => !h.runner.running, "turn settled");

    expect(h.recordTransientProviderError).toHaveBeenCalledWith(expect.objectContaining({ kind: "server-error" }));
    h.runner.dispose({ force: true });
  });

  it("reads the provider's stderr line when a process with partial work dies without a result", async () => {
    const h = harness();
    const first = makeFakeAgent();

    await h.start(first);
    first.emit("log", "stderr", "API Error: 503 Service Unavailable");
    // dispatched-turn.ts's wording for that exit: its summary first, the stderr detail after.
    first.emit("error", new Error("The agent stopped before finishing (exit 1). The work so far is preserved (API Error: 503 Service Unavailable)"));
    await waitFor(() => !h.runner.running, "turn settled");

    expect(h.recordTransientProviderError).toHaveBeenCalledWith(expect.objectContaining({ kind: "server-error" }));
    h.runner.dispose({ force: true });
  });

  it("does not report such an exit when the provider error was followed by more work", async () => {
    const h = harness();
    const first = makeFakeAgent();

    await h.start(first);
    first.emit("log", "stderr", "API Error: 503 Service Unavailable");
    first.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Retried; carrying on." }] });
    first.emit("error", new Error("The agent stopped before finishing (exit 1). The work so far is preserved"));
    await waitFor(() => !h.runner.running, "turn settled");

    expect(h.recordTransientProviderError).not.toHaveBeenCalled();
    h.runner.dispose({ force: true });
  });

  it("does not report such an exit when a later stderr line names another failure", async () => {
    const h = harness();
    const first = makeFakeAgent();

    await h.start(first);
    // One chunk, as a streaming CLI forwards it.
    first.emit("log", "stderr", "API Error: 503 Service Unavailable\nError: ENOSPC: no space left on device\n");
    first.emit("error", new Error("The agent stopped before finishing (exit 1). The work so far is preserved"));
    await waitFor(() => !h.runner.running, "turn settled");

    expect(h.recordTransientProviderError).not.toHaveBeenCalled();
    h.runner.dispose({ force: true });
  });

  it("does not report such an exit when no provider error was seen", async () => {
    const h = harness();
    const first = makeFakeAgent();

    await h.start(first);
    first.emit("log", "stderr", "Error: ENOSPC: no space left on device");
    first.emit("error", new Error("The agent stopped before finishing (exit 1). The work so far is preserved"));
    await waitFor(() => !h.runner.running, "turn settled");

    expect(h.recordTransientProviderError).not.toHaveBeenCalled();
    h.runner.dispose({ force: true });
  });

  it("reports the error of a turn the CLI started after one that failed the same way", async () => {
    const h = harness();
    const agent = makeFakeAgent();
    const fail = () => agent.emit("event", { type: "agent_result", status: "error", error: CLAUDE_CODE_403 });

    await h.start(agent, undefined, true);
    fail();
    await waitFor(() => !h.runner.running && !h.runner.agentBusy, "first turn settled");
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "A background task ended." }] });
    expect(h.runner.running).toBe(true);
    fail();
    await waitFor(() => h.recordTransientProviderError.mock.calls.length === 2, "the second error is recorded");
    h.runner.dispose({ force: true });
  });

  it.each([
    ["reports", "API Error: 503 Service Unavailable", "after some work", 1],
    ["does not report", "Error: ENOSPC: no space left on device", "after some work", 0],
    // The conversation may not hold the prompt.
    ["does not report", "API Error: 503 Service Unavailable", "before any work", 0],
    ["does not report", "API Error: 503 Service Unavailable", "after the CLI's own text", 0],
    ["does not report", "API Error: 503 Service Unavailable", "after the CLI only read the prompt", 0],
  ])("%s a process that exits without a result on the stderr line %s %s", async (_l, line, when, times) => {
    const h = harness();
    const agent = makeFakeAgent();

    await h.start(agent);
    if (when === "after the CLI only read the prompt") {
      agent.emit("event", { type: "agent_user_replay", text: "p" });
    } else if (when !== "before any work") {
      const synthetic = when === "after the CLI's own text";
      agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Partial" }], synthetic });
    }
    agent.emit("log", "stderr", line);
    agent.emit("done", 1);
    await waitFor(() => !h.runner.running, "turn settled");

    expect(h.recordTransientProviderError).toHaveBeenCalledTimes(times);
    h.runner.dispose({ force: true });
  });

  it.each([[true, "interrupted"], [false, "no-result"]] as const)(
    "settles an adopted delivery so that only one owner continues it (recorded: %s)",
    async (recorded, status) => {
      const h = harness();
      h.recordTransientProviderError.mockReturnValue(recorded);
      const agent = makeFakeAgent();
      const onTurnComplete = vi.fn();

      await h.start(agent, "d1", true, { adopt: true, onTurnComplete });
      agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Partial" }] });
      agent.emit("log", "stderr", "API Error: 503 Service Unavailable");
      agent.emit("done", 1);
      await waitFor(() => onTurnComplete.mock.calls.length > 0, "the delivery settles");

      expect(onTurnComplete).toHaveBeenCalledWith(expect.objectContaining({ status }));
      h.runner.dispose({ force: true });
    },
  );

  it("does not report the exit of a process whose turn had its result", async () => {
    const h = harness();
    const agent = makeFakeAgent();

    await h.start(agent, undefined, true);
    agent.emit("event", { type: "agent_result", status: "success" });
    await waitFor(() => !h.runner.running, "turn settled");
    agent.emit("log", "stderr", "API Error: 503 Service Unavailable");
    agent.emit("done", 1);
    await waitFor(() => !h.runner.agentBusy, "exit handled");

    expect(h.recordTransientProviderError).not.toHaveBeenCalled();
    h.runner.dispose({ force: true });
  });

  it("does not report any other error", async () => {
    const h = harness();
    const first = makeFakeAgent();

    await h.start(first);
    first.emit("event", { type: "agent_result", status: "error", error: "Tool failed: ENOENT" });
    first.emit("done", 1);
    await waitFor(() => !h.runner.running, "turn settled");

    expect(h.recordTransientProviderError).not.toHaveBeenCalled();
    h.runner.dispose({ force: true });
  });

  it("does not report a turn the user stopped", async () => {
    const h = harness();
    const first = makeFakeAgent();

    await h.start(first);
    h.runner.wasInterrupted = true;
    first.emit("event", { type: "agent_result", status: "error", error: CLAUDE_CODE_403 });
    first.emit("done", 1);
    await waitFor(() => !h.runner.running, "turn settled");

    expect(h.recordTransientProviderError).not.toHaveBeenCalled();
    h.runner.dispose({ force: true });
  });

  it("still sends a real 401 to auth recovery, not to the continuation", async () => {
    const h = harness();
    const first = makeFakeAgent();

    await h.start(first);
    first.emit("auth_required");
    first.emit("done", 1);
    await waitFor(() => h.ensureAgentTokenFresh.mock.calls.length > 0, "auth heal");

    expect(h.recordTransientProviderError).not.toHaveBeenCalled();
    h.runner.dispose({ force: true });
  });
});
