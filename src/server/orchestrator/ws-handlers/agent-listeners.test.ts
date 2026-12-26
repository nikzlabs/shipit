import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseManager } from "../../shared/database.js";
import { ChatHistoryManager } from "../chat-history.js";
import { UsageManager } from "../usage.js";
import { SessionRunner } from "../session-runner.js";
import { wireAgentListeners, buildTurnMessages, recordSteeredMessage, type AgentListenerDeps } from "./agent-listeners.js";
import { AGENT_NOT_AUTHENTICATED_MESSAGE } from "./agent-auth-handler.js";
import { PERMISSION_WAIT_NOTICE_MS } from "../permission-wait-notice.js";
import type { ChatMessageGroup, RecordedChatCard } from "../session-runner.js";
import { routeVoiceNote } from "../voice/voice-note-router.js";
import { ProviderRouteUnavailableError } from "../provider-route-preflight.js";
import type { CredentialStore } from "../credential-store.js";
import type { AgentEvent, AgentMcpWriteContext, AgentMcpWriteResult, AgentProcess } from "../../shared/types.js";
import type { AgentPermissionResolvedEvent } from "../../shared/types/agent-types.js";
import { beginTurnSetup, noteUserStop } from "../turn-stop-request.js";
import { isOpsSafeLine } from "../services/host-session-logs.js";

class FakeAgent extends EventEmitter {
  constructor(readonly agentId: AgentProcess["agentId"] = "codex") { super(); }
  readonly isStreaming = true;

  run(): void {}
  writeStdin(): void {}
  sendUserMessage(): void {}
  interrupt(): void {}
  kill(): void {}
  writeMcpConfig(_ctx: AgentMcpWriteContext): AgentMcpWriteResult { return {}; }
}

function deps(): AgentListenerDeps {
  return {
    sessionManager: {
      setAgentSessionId: vi.fn(),
      setLastTurnErrored: vi.fn(),
      setModel: vi.fn(),
      get: vi.fn(() => null),
      track: vi.fn(),
      touchUnlessResolved: vi.fn(),
      setMuted: vi.fn(),
      list: vi.fn(() => []),
    } as any,
    chatHistoryManager: {
      replaceInProgress: vi.fn(),
      append: vi.fn(),
      finalizeInProgress: vi.fn(),
      updateLastMessage: vi.fn(() => null),
      indexOfMessageId: vi.fn(() => -1),
    } as any,
    usageManager: {
      record: vi.fn(),
      getSessionUsage: vi.fn(() => null),
      getSessionTokenTotals: vi.fn(() => null),
    } as any,
    sseBroadcast: vi.fn(),
    broadcastLog: vi.fn(),
    getSelectedModel: vi.fn(() => "gpt-test"),
  };
}

/** docs/264: the wording of each line and its ops-safe template change together. */
function expectOpsSafeLogs(d: AgentListenerDeps, count: number): void {
  const lines = vi.mocked(d.broadcastLog).mock.calls.map((c) => c[1]);
  expect(lines).toHaveLength(count);
  expect(lines.filter((line) => !isOpsSafeLine(line))).toEqual([]);
}

describe("wireAgentListeners", () => {
  it.each(["codex", "opencode"] as const)("attributes %s quota telemetry to the credential route captured for the turn", (agentId) => {
    const agent = new FakeAgent(agentId);
    const runner = new SessionRunner({
      sessionId: "session-1",
      sessionDir: "/tmp/session-1",
      defaultAgentId: "codex",
    });
    const d = deps();
    const session = { providerRouteId: "acct-old" };
    d.sessionManager.get = vi.fn(() => session) as never;
    d.recordAgentRateLimits = vi.fn();

    wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
      capturedSessionId: "session-1",
      getCapturedRouteId: () => "acct-old",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });

    session.providerRouteId = "acct-new";
    const event = {
      type: "agent_rate_limits",
      session: { usedPct: 100, resetAt: "2026-08-10T13:00:00Z" },
      weekly: { usedPct: 52, resetAt: "2026-08-15T00:00:00Z" },
    } satisfies AgentEvent;
    agent.emit("event", event);

    expect(d.recordAgentRateLimits).toHaveBeenCalledWith(
      agentId,
      event.session,
      event.weekly,
      "session-1",
      "acct-old",
    );
    runner.dispose({ force: true });
  });

  it("records the turn's credential route even when the result carries no usage telemetry (docs/260-turn-level-account-routing req 10)", () => {
    const agent = new FakeAgent();
    const runner = new SessionRunner({
      sessionId: "session-1",
      sessionDir: "/tmp/session-1",
      defaultAgentId: "codex",
    });
    const d = deps();

    wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
      capturedSessionId: "session-1",
      getCapturedRouteId: () => "acct-a",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });

    agent.emit("event", {
      type: "agent_result",
      status: "success",
      sessionId: "session-1",
    } satisfies AgentEvent);

    expect(d.usageManager.record).toHaveBeenCalledWith(
      "session-1", 0, 0, undefined, undefined,
      expect.objectContaining({ credentialRouteId: "acct-a" }),
    );
    runner.dispose({ force: true });
  });

  describe("the idle-compaction anchor (docs/333-idle-compaction)", () => {
    afterEach(() => { vi.useRealTimers(); });

    function wire(opts: { compactionTurn?: boolean; maintenanceTurn?: boolean; anchorUnknown?: boolean } = {}) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-19T10:00:00.000Z"));
      const agent = new FakeAgent("claude");
      const runner = new SessionRunner({ sessionId: "session-1", sessionDir: "/tmp/session-1", defaultAgentId: "claude" });
      const d = deps();
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
        ...opts,
      });
      const toolResult = (parentToolUseId?: string): void => {
        agent.emit("event", {
          type: "agent_tool_result",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
          ...(parentToolUseId ? { parentToolUseId } : {}),
        } satisfies AgentEvent);
      };
      const result = (tokens = { input: 10, output: 5, cacheRead: 240_000 }): void => {
        agent.emit("event", {
          type: "agent_result", status: "success", sessionId: "s", tokens, contextTokens: 240_010, cacheTtl: "1h",
        } satisfies AgentEvent);
      };
      const recorded = () => (d.usageManager.record as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[5] as
        { cacheScope?: { agentId: string; model: string | null }; cacheAnchorAt?: number; cacheTtl?: string } | undefined;
      return { agent, runner, d, toolResult, result, recorded };
    }

    it("anchors on the last tool result, a subagent's included, and writes the cache lifetime", () => {
      const { runner, toolResult, result, recorded } = wire();
      const start = Date.now();
      vi.setSystemTime(start + 60_000);
      toolResult();
      vi.setSystemTime(start + 90_000);
      toolResult("toolu_sub");
      vi.setSystemTime(start + 300_000);
      result();
      expect(recorded()).toMatchObject({
        cacheScope: { agentId: "claude", model: null },
        cacheAnchorAt: start + 90_000,
        cacheTtl: "1h",
      });
      runner.dispose({ force: true });
    });

    it("anchors on the turn's start when it had no tool result", () => {
      const { runner, result, recorded } = wire();
      const start = Date.now();
      vi.setSystemTime(start + 300_000);
      result();
      expect(recorded()?.cacheAnchorAt).toBe(start);
      runner.dispose({ force: true });
    });

    it("writes no anchor for a compaction turn, nor for a turn that read nothing", () => {
      const compaction = wire({ compactionTurn: true });
      compaction.result();
      expect(compaction.recorded()?.cacheAnchorAt).toBeUndefined();
      compaction.runner.dispose({ force: true });

      const refused = wire();
      refused.result({ input: 0, output: 0, cacheRead: 0 });
      expect(refused.recorded()?.cacheAnchorAt).toBeUndefined();
      refused.runner.dispose({ force: true });
    });

    it("writes no anchor for a turn adopted after a restart, whose events are replayed", () => {
      const { runner, result, recorded } = wire({ anchorUnknown: true });
      result();
      expect(recorded()?.cacheAnchorAt).toBeUndefined();
      runner.dispose({ force: true });
    });

    it("a silent compaction leaves the session's last use and its last turn's error state alone", () => {
      const { runner, d, result } = wire({ compactionTurn: true, maintenanceTurn: true });
      runner.lastTurnErrored = true;
      result();
      expect(d.sessionManager.touchUnlessResolved).not.toHaveBeenCalled();
      expect(d.sessionManager.setLastTurnErrored).not.toHaveBeenCalled();
      expect(runner.lastTurnErrored).toBe(true);
      runner.dispose({ force: true });
    });
  });

  it("prices a subscription turn's long prompts the same live as on reload (docs/329-tiered-model-pricing)", () => {
    const agent = new FakeAgent("claude");
    const runner = new SessionRunner({
      sessionId: "session-1",
      sessionDir: "/tmp/session-1",
      defaultAgentId: "claude",
    });
    const emitted: { type: string; turn?: { atApiRatesUsd?: number } }[] = [];
    runner.on("message", (msg) => emitted.push(msg as (typeof emitted)[number]));
    const db = new DatabaseManager(":memory:");
    const usageManager = new UsageManager(db);
    const d = { ...deps(), usageManager };
    d.sessionManager.get = vi.fn(() => ({
      model: "claude-haiku-5-5",
      serviceId: "anthropic",
      billingMode: "sub",
    })) as never;

    wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
      capturedSessionId: "session-1",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });
    agent.emit("event", {
      type: "agent_result",
      status: "success",
      sessionId: "session-1",
      tokens: { input: 200_000, output: 1_000 },
      contextTokens: 150_000,
      requests: [{ input: 50_000 }, { input: 150_000 }],
    } satisfies AgentEvent);

    const live = emitted.find((m) => m.type === "turn_usage_update")?.turn?.atApiRatesUsd;
    // Haiku 5.5: the short request at $0.1/M, the long one and the unlisted output at 5x.
    expect(live).toBeCloseTo((50_000 * 0.1 + 150_000 * 0.5 + 1_000 * 2.5) / 1e6, 12);
    expect(usageManager.getPerTurnUsage("session-1")[0].atApiRatesUsd).toBe(live);
    runner.dispose({ force: true });
    db.close();
  });

  it.each([
    ["opencode2", "sub", "gpt-6.1-sol", 500_000],
    ["opencode", "sub", "gpt-6.3-astra", 272_000],
    ["opencode2", "key", "gpt-6.1-sol", 1_050_000],
    ["codex", "sub", "gpt-6.1-sol", 1_050_000],
  ] as const)("starts a %s turn on openai:%s with %s at the input its route allows", (agentId, billingMode, model, expected) => {
    const agent = new FakeAgent(agentId);
    const runner = new SessionRunner({ sessionId: "session-1", sessionDir: "/tmp/session-1", defaultAgentId: agentId });
    const emitted: { type: string; contextWindowTokens?: number }[] = [];
    runner.on("message", (msg) => emitted.push(msg as (typeof emitted)[number]));
    const d = deps();
    d.sessionManager.get = vi.fn(() => ({ model, serviceId: "openai", billingMode })) as never;

    wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
      capturedSessionId: "session-1",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });
    agent.emit("event", { type: "agent_init", agentId, sessionId: "session-1", model } satisfies AgentEvent);

    expect(emitted.find((m) => m.type === "model_info")?.contextWindowTokens).toBe(expected);
    runner.dispose({ force: true });
  });

  it("keeps Codex stream-completion events internal so live text is not duplicated", () => {
    const agent = new FakeAgent();
    const runner = new SessionRunner({
      sessionId: "session-1",
      sessionDir: "/tmp/session-1",
      defaultAgentId: "codex",
    });
    const emitted: unknown[] = [];
    runner.on("message", (msg) => emitted.push(msg));

    wireAgentListeners(agent as unknown as AgentProcess, runner, deps(), {
      capturedSessionId: "session-1",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Hello" }],
    } satisfies AgentEvent);
    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "Hello world" }],
      isStreamCompletion: true,
    } satisfies AgentEvent);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: "agent_event",
      event: {
        type: "agent_assistant",
        content: [{ type: "text", text: "Hello" }],
      },
    });
    expect(runner.turnSummary).toBe("Hello world");
    expect(runner.accumulatedText).toBe("Hello");
    expect(runner.getTurnEventBuffer()).toHaveLength(1);

    runner.dispose({ force: true });
  });

  describe("marking a supplied secret auth_failed on the surface path (planning#358)", () => {
    function wireForAuthFailure(routeKind: "reserved" | "account") {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "claude",
      });
      const d = deps();
      d.sessionManager.get = vi.fn(() => ({ agentId: "claude" })) as never;
      const marked: string[] = [];
      d.markCredentialRouteAuthFailed = (id) => { marked.push(id); };
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        getCapturedRouteId: () => "cred_a",
        getCapturedRouteKind: () => routeKind,
        isNewSession: false,
        persistUserMessage: vi.fn(),
      });
      return { agent, runner, marked };
    }

    it("marks a metered key route, which `recoverAuth` can never reach", () => {
      const { agent, runner, marked } = wireForAuthFailure("reserved");
      agent.emit("auth_required");
      expect(marked).toEqual(["cred_a"]);
      runner.dispose({ force: true });
    });

    it("leaves an account route to its own sign-in flow", () => {
      const { agent, runner, marked } = wireForAuthFailure("account");
      agent.emit("auth_required");
      expect(marked).toEqual([]);
      runner.dispose({ force: true });
    });
  });

  describe("clearing a credential's auth_failed on a real result (planning#358)", () => {
    function wireForResult(routeId: string | undefined) {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "codex",
      });
      const d = deps();
      d.sessionManager.get = vi.fn(() => ({})) as never;
      const cleared: string[] = [];
      d.clearCredentialRouteAuthFailed = (id) => { cleared.push(id); };
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        ...(routeId ? { getCapturedRouteId: () => routeId } : {}),
        isNewSession: false,
        persistUserMessage: vi.fn(),
      });
      return { agent, runner, cleared };
    }

    it("clears the route the turn authenticated with — proof by use", () => {
      const { agent, runner, cleared } = wireForResult("cred_a");
      agent.emit("event", { type: "agent_result" } as AgentEvent);
      expect(cleared).toEqual(["cred_a"]);
      runner.dispose({ force: true });
    });

    it("clears even when the result carries an error", () => {
      const { agent, runner, cleared } = wireForResult("cred_a");
      agent.emit("event", { type: "agent_result", error: "API Error: 500" } as AgentEvent);
      expect(cleared).toEqual(["cred_a"]);
      runner.dispose({ force: true });
    });

    it("does not clear when the same turn already failed authentication", () => {
      const { agent, runner, cleared } = wireForResult("cred_a");
      agent.emit("auth_required");
      agent.emit("event", { type: "agent_result", error: "401" } as AgentEvent);
      expect(cleared).toEqual([]);
      runner.dispose({ force: true });
    });

    it("clears nothing when the turn captured no route", () => {
      const { agent, runner, cleared } = wireForResult(undefined);
      agent.emit("event", { type: "agent_result" } as AgentEvent);
      expect(cleared).toEqual([]);
      runner.dispose({ force: true });
    });
  });

  describe("hard-exhaustion detection on agent_result (docs/150-multiple-provider-subscriptions req 7)", () => {
    function wireForResult() {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "codex",
      });
      const d = deps();
      const session = { providerRouteId: "acct-old" };
      d.sessionManager.get = vi.fn(() => session) as never;
      const marked: { sessionId: string; until: number; routeId?: string }[] = [];
      d.markSessionAccountExhausted = (sessionId, until, routeId) => {
        marked.push({ sessionId, until, routeId });
      };
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        getCapturedRouteId: () => "acct-old",
        isNewSession: false,
        persistUserMessage: vi.fn(),
      });
      return { agent, runner, marked, session };
    }

    it("benches the session's account until the reset the provider named", () => {
      const { agent, runner, marked, session } = wireForResult();
      const resetAt = new Date(Date.now() + 3_600_000).toISOString();

      session.providerRouteId = "acct-new";

      agent.emit("event", {
        type: "agent_result",
        error: `You've hit Codex's 5h usage limit. It resets at ${resetAt}.`,
      } as AgentEvent);

      expect(marked).toEqual([{
        sessionId: "session-1",
        until: Date.parse(resetAt),
        routeId: "acct-old",
      }]);
      runner.dispose({ force: true });
    });

    it("leaves the account alone for an ordinary turn failure", () => {
      const { agent, runner, marked } = wireForResult();

      agent.emit("event", { type: "agent_result", error: "API Error: 500" } as AgentEvent);

      expect(marked).toEqual([]);
      runner.dispose({ force: true });
    });

    it("does not bench anything on a clean result", () => {
      const { agent, runner, marked } = wireForResult();

      agent.emit("event", { type: "agent_result" } as AgentEvent);

      expect(marked).toEqual([]);
      runner.dispose({ force: true });
    });

    it("benches the account when the limit arrives as assistant text on a success turn", () => {
      const { agent, runner, marked } = wireForResult();
      const now = Date.now();

      agent.emit("event", {
        type: "agent_assistant",
        content: [{ type: "text", text: "You've hit your session limit · resets 5:10pm (UTC)" }],
      } as AgentEvent);
      agent.emit("event", { type: "agent_result" } as AgentEvent);

      expect(marked).toHaveLength(1);
      expect(marked[0]!.sessionId).toBe("session-1");
      expect(marked[0]!.until).toBeGreaterThan(now);
      runner.dispose({ force: true });
    });

    it("promotes a text-detected exhaustion to a failed turn", () => {
      const { agent, runner } = wireForResult();
      runner.running = true;

      agent.emit("event", {
        type: "agent_assistant",
        content: [{ type: "text", text: "You've hit your session limit · resets 5:10pm (UTC)" }],
      } as AgentEvent);
      agent.emit("event", { type: "agent_result", status: "success" } as AgentEvent);

      expect(runner.lastTurnErrored).toBe(true);
      runner.dispose({ force: true });
    });

    it("leaves an ordinary success turn marked as a success", () => {
      const { agent, runner } = wireForResult();
      runner.running = true;

      agent.emit("event", {
        type: "agent_assistant",
        content: [{ type: "text", text: "Done — all tests pass." }],
      } as AgentEvent);
      agent.emit("event", { type: "agent_result", status: "success" } as AgentEvent);

      expect(runner.lastTurnErrored).toBe(false);
      runner.dispose({ force: true });
    });

    it("leaves the account alone when a success turn's text is ordinary", () => {
      const { agent, runner, marked } = wireForResult();

      agent.emit("event", {
        type: "agent_assistant",
        content: [{ type: "text", text: "Done — all tests pass." }],
      } as AgentEvent);
      agent.emit("event", { type: "agent_result" } as AgentEvent);

      expect(marked).toEqual([]);
      runner.dispose({ force: true });
    });
  });

  describe("errored result with no streamed content persists an error row (planning#438)", () => {
    const startupDeath = {
      type: "agent_result",
      status: "error",
      sessionId: "cli-session",
      error: "Grok exited with code 1 before producing a result",
    } as AgentEvent;
    const errorRow = {
      role: "assistant",
      text: "Error: Grok exited with code 1 before producing a result",
      isError: true,
    };

    function wire(
      d = deps(),
      extraOpts: Partial<Parameters<typeof wireAgentListeners>[3]> = {},
    ) {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "codex",
      });
      runner.running = true;
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
        ...extraOpts,
      });
      return { agent, runner, d };
    }

    it("records a persisted, finalized error row for a CLI startup death", () => {
      const { agent, runner, d } = wire();

      agent.emit("event", startupDeath);

      const calls = (d.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      const finalRows = calls[calls.length - 1][1] as unknown[];
      expect(finalRows).toContainEqual(expect.objectContaining(errorRow));
      expect(d.chatHistoryManager.finalizeInProgress).toHaveBeenCalledWith("session-1");
      runner.dispose({ force: true });
    });

    it("the error row survives a reload — real history round-trip", () => {
      const d = deps();
      d.chatHistoryManager = new ChatHistoryManager(new DatabaseManager(":memory:")) as never;
      const { agent, runner } = wire(d);

      agent.emit("event", startupDeath);

      const loaded = (d.chatHistoryManager as unknown as ChatHistoryManager).load("session-1");
      const row = loaded.find((m) => m.isError);
      expect(row).toMatchObject(errorRow);
      expect(row?.inProgress).toBeUndefined();
      runner.dispose({ force: true });
    });

    it("adds no row when the turn streamed visible content", () => {
      const { agent, runner, d } = wire();

      agent.emit("event", {
        type: "agent_assistant",
        content: [{ type: "text", text: "Partial progress before the crash." }],
      } as AgentEvent);
      agent.emit("event", {
        type: "agent_result",
        status: "error",
        sessionId: "cli-session",
        error: "API Error: 500",
      } as AgentEvent);

      const calls = (d.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>).mock.calls;
      const finalRows = calls[calls.length - 1][1] as { isError?: boolean }[];
      expect(finalRows.some((m) => m.isError)).toBe(false);
      expect(d.chatHistoryManager.append).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });

    it("adds no row when the same turn already failed authentication", () => {
      const { agent, runner, d } = wire();

      agent.emit("auth_required");
      agent.emit("event", startupDeath);

      const calls = (d.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>).mock.calls;
      const rows = calls.flatMap((c) => c[1] as { isError?: boolean; text?: string }[]);
      expect(rows.filter((m) => m.isError && m.text === errorRow.text)).toHaveLength(0);
      runner.dispose({ force: true });
    });

    it("adds no row for a quota refusal — the failover owns that turn's outcome", () => {
      const { agent, runner, d } = wire();

      agent.emit("event", {
        type: "agent_result",
        status: "error",
        sessionId: "cli-session",
        error: "You've hit Claude's 5h usage limit. It resets at 2099-01-01T00:00:00.000Z.",
      } as AgentEvent);

      const calls = (d.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>).mock.calls;
      const rows = calls.flatMap((c) => c[1] as { isError?: boolean }[]);
      expect(rows.some((m) => m.isError)).toBe(false);
      expect(d.chatHistoryManager.append).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });

    it("DOES add a row for a quota refusal on a metered key, which never fails over", () => {
      const d = deps();
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "grok",
      });
      runner.running = true;
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
        getCapturedRoutePolicy: () => ({
          billingMode: "key",
          serviceId: "xai",
          stopsOnFailure: true,
          vendorOwnedRecovery: true,
        }),
      });

      // Grok CLI capture against a local recorder returning 429.
      const refusal =
        "Out of credits: Your team has either used all available credits or "
        + "reached its monthly spending limit.";
      agent.emit("event", {
        type: "agent_result",
        status: "error",
        sessionId: "cli-session",
        error: refusal,
      } as AgentEvent);

      const calls = (d.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>).mock.calls;
      const rows = calls.flatMap((c) => c[1] as { isError?: boolean; text?: string }[]);
      expect(rows.some((m) => m.isError && m.text === `Error: ${refusal}`)).toBe(true);
      runner.dispose({ force: true });
    });

    it("DOES add a row for a quota refusal on a CLI-started turn, which never re-dispatches", () => {
      const { agent, runner, d } = wire(undefined, {
        isServingAdoptedTurn: () => true,
      });

      const refusal = "You've hit Claude's 5h usage limit. It resets at 2099-01-01T00:00:00.000Z.";
      agent.emit("event", {
        type: "agent_result",
        status: "error",
        sessionId: "cli-session",
        error: refusal,
      } as AgentEvent);

      const calls = (d.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>).mock.calls;
      const rows = calls.flatMap((c) => c[1] as { isError?: boolean; text?: string }[]);
      expect(rows.some((m) => m.isError && m.text === `Error: ${refusal}`)).toBe(true);
      runner.dispose({ force: true });
    });

    it("adds no row for a user-interrupted turn", () => {
      const { agent, runner, d } = wire();
      runner.wasInterrupted = true;

      agent.emit("event", startupDeath);

      const calls = (d.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>).mock.calls;
      const rows = calls.flatMap((c) => c[1] as { isError?: boolean }[]);
      expect(rows.some((m) => m.isError)).toBe(false);
      runner.dispose({ force: true });
    });

    describe("only the first writer records a terminal error row", () => {
      const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

      function errorTexts(d: AgentListenerDeps): string[] {
        const appended = (d.chatHistoryManager.append as ReturnType<typeof vi.fn>).mock.calls
          .map((c) => c[1] as { isError?: boolean; text?: string });
        const replaced = (d.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>).mock.calls
          .flatMap((c) => c[1] as { isError?: boolean; text?: string }[]);
        return [...new Set([...appended, ...replaced].filter((m) => m.isError).map((m) => m.text!))];
      }

      it("the `error` event wins when it fires first, and the synthesized result stands down", async () => {
        const d = deps();
        const history = new ChatHistoryManager(new DatabaseManager(":memory:"));
        d.chatHistoryManager = history as never;
        const { agent, runner } = wire(d);

        agent.emit("error", new Error("spawn ENOENT"));
        await tick();
        agent.emit("event", startupDeath);

        const rows = history.load("session-1").filter((m) => m.isError);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.text).toBe("Error: spawn ENOENT");
        runner.dispose({ force: true });
      });

      it("the result row wins when it lands first, and a late `error` stands down", async () => {
        const { agent, runner, d } = wire();

        agent.emit("event", startupDeath);
        agent.emit("error", new Error("spawn ENOENT"));
        await tick();

        expect(errorTexts(d)).toEqual([errorRow.text]);
        runner.dispose({ force: true });
      });
    });
  });

  describe("a steer that never reached the CLI is re-queued with its origin", () => {
    const origin = { sessionId: "parent-1", sessionTitle: "Parent", relation: "parent" as const };
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

    function wireWithSteers() {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "codex",
      });
      runner.running = true;
      runner.setAgent(agent as unknown as AgentProcess);
      recordSteeredMessage(runner, "earlier", { assembledPrompt: "[earlier]" });
      recordSteeredMessage(runner, "change of scope", {
        assembledPrompt: "[from parent] change of scope",
        messageOrigin: origin,
      });
      const d = deps();
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
      });
      return { agent, runner, d };
    }

    it("a rejected steer re-queues the exact message and leaves the turn running", () => {
      const { agent, runner, d } = wireWithSteers();

      agent.emit("event", { type: "agent_steer_rejected", text: "[from parent] change of scope" });

      expectOpsSafeLogs(d, 1);
      expect(runner.running).toBe(true);
      expect(runner.getAgent()).toBe(agent);
      expect(runner.steeredMessages.map((m) => m.text)).toEqual(["earlier"]);
      expect(runner.dequeue()).toMatchObject({ text: "change of scope", messageOrigin: origin });
      runner.dispose({ force: true });
    });

    // planning#691 — the user's correction must not run before the message it corrects.
    it("puts a rejected steer back in front of the messages the user sent after it", () => {
      const { agent, runner } = wireWithSteers();
      const emitted: { type: string; [key: string]: unknown }[] = [];
      runner.on("message", (m) => emitted.push(m as { type: string }));
      runner.enqueue({ text: "a later correction", execution: "interactive" });
      const [earlier, changed] = runner.steeredMessages;

      agent.emit("event", { type: "agent_steer_rejected", text: "[from parent] change of scope" });
      agent.emit("event", { type: "agent_steer_rejected", text: "[earlier]" });

      expect(runner.messageQueue.map((m) => m.text)).toEqual(["earlier", "change of scope", "a later correction"]);
      expect(emitted.filter((m) => m.type === "message_queued")).toEqual([
        { type: "message_queued", sessionId: "session-1", id: changed?.clientRequestId, text: "change of scope", position: 1 },
        { type: "message_queued", sessionId: "session-1", id: earlier?.clientRequestId, text: "earlier", position: 1 },
      ]);
      runner.dispose({ force: true });
    });

    // docs/328-session-message-inbox — the inbox tells again by its own rule.
    it("a rejected best-effort steer loses its row and is not re-queued", () => {
      const { agent, runner } = wireWithSteers();
      recordSteeredMessage(runner, "you have messages", {
        assembledPrompt: "you have messages",
        bestEffort: true,
      });

      agent.emit("event", { type: "agent_steer_rejected", text: "you have messages" });

      expect(runner.steeredMessages.map((m) => m.text)).toEqual(["earlier", "change of scope"]);
      expect(runner.queueLength).toBe(0);
      runner.dispose({ force: true });
    });

    it("a rejection that arrives after the turn errored does not queue the message twice", async () => {
      const { agent, runner } = wireWithSteers();

      agent.emit("error", new Error("No agent running"));
      await tick();
      agent.emit("event", { type: "agent_steer_rejected", text: "[from parent] change of scope" });

      expect(runner.queueLength).toBe(2);
      expect(runner.dequeue()?.text).toBe("earlier");
      expect(runner.dequeue()).toMatchObject({ text: "change of scope", messageOrigin: origin });
      expect(runner.queueLength).toBe(0);
      runner.dispose({ force: true });
    });

    it("a rejection asks the worker whether the turn is still alive", () => {
      const { agent, runner } = wireWithSteers();
      const verify = vi.spyOn(runner, "verifyRunningState");

      agent.emit("event", { type: "agent_steer_rejected", text: "[from parent] change of scope" });

      expect(verify).toHaveBeenCalledOnce();
      runner.dispose({ force: true });
    });

    it("a turn that errors re-queues its unacked steer and keeps the acked one's row", async () => {
      const { agent, runner, d } = wireWithSteers();
      agent.emit("event", { type: "agent_user_replay", text: "[earlier]" });

      agent.emit("error", new Error("spawn ENOENT"));
      await tick();

      expect(runner.dequeue()).toMatchObject({ text: "change of scope", messageOrigin: origin });
      const rows = (d.chatHistoryManager.replaceInProgress as ReturnType<typeof vi.fn>).mock.calls
        .flatMap((c) => c[1] as { role: string; text: string }[]);
      expect(rows.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["earlier"]);
      runner.dispose({ force: true });
    });
  });

  describe("blocked-turn errors (docs/150-multiple-provider-subscriptions req 13)", () => {
    function wireForError() {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "codex",
      });
      runner.running = true;
      const emitted: { type?: string; message?: string }[] = [];
      runner.on("message", (msg) => emitted.push(msg as { type?: string; message?: string }));
      const d = deps();
      d.chatHistoryManager.append = vi.fn() as never;
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
      });
      return { agent, runner, emitted, d };
    }

    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

    it("surfaces the routing message verbatim and persists it as the turn's error", async () => {
      const { agent, runner, emitted, d } = wireForError();
      const blocked = new ProviderRouteUnavailableError("claude", {
        reason: "all_exhausted",
        earliestResetAt: "2026-08-01T14:30:00.000Z",
      });

      agent.emit("error", blocked);
      await tick();

      const errorMsg = emitted.find((m) => m.type === "error");
      expect(errorMsg?.message).toBe(blocked.message);
      expect(errorMsg?.message).not.toContain("Agent process error");
      expect(d.chatHistoryManager.append).toHaveBeenCalledWith("session-1", {
        role: "assistant",
        text: blocked.message,
        isError: true,
        noticeId: expect.any(String),
      });
      expect(runner.running).toBe(false);
      expect(runner.lastTurnErrored).toBe(true);
      runner.dispose({ force: true });
    });

    it("still frames a genuine process crash as an agent process error", async () => {
      const { agent, runner, emitted, d } = wireForError();

      agent.emit("error", new Error("spawn ENOENT"));
      await tick();

      expect(emitted.find((m) => m.type === "error")?.message).toBe(
        "Agent process error: spawn ENOENT",
      );
      expect(d.chatHistoryManager.append).toHaveBeenCalledWith("session-1", {
        role: "assistant",
        text: "Error: spawn ENOENT",
        isError: true,
        noticeId: expect.any(String),
      });
      runner.dispose({ force: true });
    });
  });

  describe("auth_required auto-recovery (docs/179)", () => {
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

    function wireAuth(extra: {
      willRecoverAuth?: () => boolean;
      recoverAuth?: () => Promise<boolean>;
      onAgentAuthRequired?: (agentId: string) => void;
      markSessionAccountExhausted?: (sessionId: string, until: number, routeId?: string) => void;
      session?: Record<string, unknown>;
      getCapturedRouteId?: () => string | undefined;
      getCapturedRouteKind?: () => "account" | "reserved" | "string" | undefined;
    }) {
      const { session, onAgentAuthRequired, markSessionAccountExhausted, ...opts } = extra;
      const agent = new FakeAgent();
      const killSpy = vi.spyOn(agent, "kill");
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "codex",
      });
      runner.running = true;
      const emitted: { type?: string }[] = [];
      runner.on("message", (msg) => emitted.push(msg as { type?: string }));
      const d = deps();
      if (onAgentAuthRequired) d.onAgentAuthRequired = onAgentAuthRequired as never;
      if (markSessionAccountExhausted) d.markSessionAccountExhausted = markSessionAccountExhausted;
      d.sessionManager.get = vi.fn(() => ({ agentId: "codex", ...session })) as never;
      const extraOpts = opts;
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
        ...extraOpts,
      });
      return { agent, killSpy, runner, emitted, d };
    }

    it("stays quiet (no card, no OAuth) when recovery heals the token", async () => {
      const recoverAuth = vi.fn().mockResolvedValue(true);
      const { agent, killSpy, runner, emitted } = wireAuth({
        willRecoverAuth: () => true,
        recoverAuth,
      });

      agent.emit("auth_required");
      await tick();

      expect(killSpy).toHaveBeenCalled();
      expect(recoverAuth).toHaveBeenCalledTimes(1);
      expect(emitted.find((m) => m.type === "auth_required")).toBeUndefined();
      expect(runner.running).toBe(true);
      runner.dispose({ force: true });
    });

    it("surfaces a re-auth error pointing to Settings (no OAuth popup) when the heal fails", async () => {
      const recoverAuth = vi.fn().mockResolvedValue(false);
      const { agent, killSpy, emitted } = wireAuth({
        willRecoverAuth: () => true,
        recoverAuth,
      });

      agent.emit("auth_required");
      await tick();

      expect(killSpy).toHaveBeenCalled();
      expect(recoverAuth).toHaveBeenCalledTimes(1);
      const err = emitted.find((m) => m.type === "error") as { message?: string } | undefined;
      expect(err).toBeDefined();
      expect(err?.message).toContain("Settings");
    });

    it("reports the turn as stopped when recovery rejects before it settled the turn", async () => {
      const { agent, runner, emitted, d } = wireAuth({
        willRecoverAuth: () => true,
        recoverAuth: vi.fn().mockRejectedValue(new Error("route lookup failed")),
      });

      agent.emit("auth_required");
      await tick();

      expect(emitted).toContainEqual(expect.objectContaining({ type: "session_status", running: false }));
      expect(d.sseBroadcast).toHaveBeenCalledWith("session_agent_finished", { sessionId: "session-1" });
      runner.dispose({ force: true });
    });

    it("surfaces a re-auth error when no recovery hooks are wired", async () => {
      const { agent, killSpy, runner, emitted } = wireAuth({});

      agent.emit("auth_required");
      await tick();

      expect(killSpy).toHaveBeenCalled();
      const err = emitted.find((m) => m.type === "error") as { message?: string } | undefined;
      expect(err).toBeDefined();
      expect(err?.message).toContain("Settings");
      expect(runner.running).toBe(false);
      runner.dispose({ force: true });
    });

    it("PERSISTS the re-auth notice into chat history, finalized", async () => {
      const { agent, runner, d } = wireAuth({});

      agent.emit("auth_required");
      await tick();

      expect(d.chatHistoryManager.append).toHaveBeenCalledWith(
        "session-1",
        expect.objectContaining({
          role: "assistant",
          text: `Error: ${AGENT_NOT_AUTHENTICATED_MESSAGE}`,
          isError: true,
        }),
      );
      expect(d.chatHistoryManager.replaceInProgress).toHaveBeenCalledWith("session-1", expect.any(Array));
      expect(d.chatHistoryManager.finalizeInProgress).toHaveBeenCalledWith("session-1");
      runner.dispose({ force: true });
    });

    it("persists the notice on the failed-heal path too", async () => {
      const { agent, runner, d } = wireAuth({
        willRecoverAuth: () => true,
        recoverAuth: vi.fn().mockResolvedValue(false),
      });

      agent.emit("auth_required");
      await tick();

      expect(d.chatHistoryManager.finalizeInProgress).toHaveBeenCalledWith("session-1");
      expect(d.chatHistoryManager.append).toHaveBeenCalledWith(
        "session-1",
        expect.objectContaining({ isError: true, text: `Error: ${AGENT_NOT_AUTHENTICATED_MESSAGE}` }),
      );
      runner.dispose({ force: true });
    });

    it("records nothing extra on the quiet heal path (the turn is being retried)", async () => {
      const { agent, runner, d } = wireAuth({
        willRecoverAuth: () => true,
        recoverAuth: vi.fn().mockResolvedValue(true),
      });

      agent.emit("auth_required");
      await tick();

      expect(runner.recordedCards).toHaveLength(0);
      expect(d.chatHistoryManager.finalizeInProgress).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });

    describe("a key-authenticated service never enters re-auth (docs/252 req 12)", () => {
      const keySession = {
        serviceId: "deepseek",
        billingMode: "key",
        providerRouteServiceId: "deepseek",
        providerRouteBillingMode: "key",
      };

      it("does not heal or re-dispatch, even with a healer wired", async () => {
        const willRecoverAuth = vi.fn(() => true);
        const recoverAuth = vi.fn().mockResolvedValue(true);
        const { agent, runner } = wireAuth({
          willRecoverAuth,
          recoverAuth,
          session: keySession,
        });

        agent.emit("auth_required");
        await tick();

        expect(willRecoverAuth).not.toHaveBeenCalled();
        expect(recoverAuth).not.toHaveBeenCalled();
        expect(runner.running).toBe(false);
        runner.dispose({ force: true });
      });

      it("does not nudge the vendor's OAuth refresher", async () => {
        const onAgentAuthRequired = vi.fn();
        const { agent, runner } = wireAuth({ onAgentAuthRequired, session: keySession });

        agent.emit("auth_required");
        await tick();

        expect(onAgentAuthRequired).not.toHaveBeenCalled();
        runner.dispose({ force: true });
      });

      it("stops and says so — naming the service, not a sign-in", async () => {
        const { agent, runner, d } = wireAuth({ session: keySession });

        agent.emit("auth_required");
        await tick();

        const appended = (d.chatHistoryManager.append as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as
          | { text?: string }
          | undefined;
        expect(appended?.text).toContain("DeepSeek");
        expect(appended?.text).toContain("Settings → Model providers");
        expect(appended?.text).not.toContain("sign in");
        runner.dispose({ force: true });
      });

      it("still nudges the refresher for the harness vendor's OWN subscription", async () => {
        const onAgentAuthRequired = vi.fn();
        const { agent, runner } = wireAuth({
          onAgentAuthRequired,
          session: {
            serviceId: "openai",
            billingMode: "sub",
            providerRouteServiceId: "openai",
            providerRouteBillingMode: "sub",
            providerRouteKind: "account",
            providerRouteId: "acct_1",
          },
        });

        agent.emit("auth_required");
        await tick();

        expect(onAgentAuthRequired).toHaveBeenCalledWith("codex");
        runner.dispose({ force: true });
      });
    });

    describe("a non-vendor subscription credential is set aside (docs/252 req 12)", () => {
      const glmSession = {
        serviceId: "zai",
        billingMode: "sub",
        providerRouteServiceId: "zai",
        providerRouteBillingMode: "sub",
        providerRouteKind: "reserved",
        providerRouteId: "cred_a",
      };

      it("benches the credential so the next turn fails over", async () => {
        const markSessionAccountExhausted = vi.fn();
        const { agent, runner } = wireAuth({
          markSessionAccountExhausted,
          session: glmSession,
          getCapturedRouteId: () => "cred_a",
          getCapturedRouteKind: () => "reserved",
        });

        agent.emit("auth_required");
        await tick();

        expect(markSessionAccountExhausted).toHaveBeenCalledWith("session-1", expect.any(Number), "cred_a");
        runner.dispose({ force: true });
      });

      it("never benches a metered key", async () => {
        const markSessionAccountExhausted = vi.fn();
        const { agent, runner } = wireAuth({
          markSessionAccountExhausted,
          session: {
            serviceId: "deepseek",
            billingMode: "key",
            providerRouteServiceId: "deepseek",
            providerRouteBillingMode: "key",
            providerRouteKind: "reserved",
            providerRouteId: "cred_k",
          },
        });

        agent.emit("auth_required");
        await tick();

        expect(markSessionAccountExhausted).not.toHaveBeenCalled();
        runner.dispose({ force: true });
      });

      it("neither heals nor nudges the harness vendor", async () => {
        const willRecoverAuth = vi.fn(() => true);
        const onAgentAuthRequired = vi.fn();
        const { agent, runner } = wireAuth({
          willRecoverAuth,
          recoverAuth: vi.fn().mockResolvedValue(true),
          onAgentAuthRequired,
          session: glmSession,
        });

        agent.emit("auth_required");
        await tick();

        expect(willRecoverAuth).not.toHaveBeenCalled();
        expect(onAgentAuthRequired).not.toHaveBeenCalled();
        runner.dispose({ force: true });
      });

      it("says the credential was set aside, not that you should sign in", async () => {
        const { agent, runner, d } = wireAuth({
          session: glmSession,
          getCapturedRouteId: () => "cred_a",
          getCapturedRouteKind: () => "reserved",
        });

        agent.emit("auth_required");
        await tick();

        const appended = (d.chatHistoryManager.append as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as
          | { text?: string }
          | undefined;
        expect(appended?.text).toContain("set that credential aside");
        expect(appended?.text).not.toContain("Settings → Agents");
        runner.dispose({ force: true });
      });
    });
  });

  describe("a conversation the CLI cannot resume (docs/007)", () => {
    it("persists one card that says the conversation was kept and points at fork", () => {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "claude",
      });
      runner.running = true;
      const emitted: { type?: string; message?: string }[] = [];
      runner.on("message", (m) => emitted.push(m as { type?: string; message?: string }));
      const d = deps();
      const onConversationNotFound = vi.fn();
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
        onConversationNotFound,
      });

      agent.emit("log", "stderr", "No conversation found with session ID: abc-123");
      agent.emit("log", "stderr", "No conversation found with session ID: abc-123");

      const message = emitted.find((m) => m.type === "error")?.message ?? "";
      expect(message).toContain("could not resume");
      expect(message).toContain("fork the session");
      expect(runner.recordedCards).toHaveLength(1);
      expect(runner.recordedCards[0]!.message).toEqual(
        expect.objectContaining({ isError: true, text: expect.stringContaining("fork the session") }),
      );
      expect(d.chatHistoryManager.replaceInProgress).toHaveBeenCalled();
      expect(onConversationNotFound).toHaveBeenCalledTimes(1);
      runner.dispose({ force: true });
    });

    it.each([
      [
        "Failed to resume session: This session was started in Code Mode (experimental), which isn't available because "
        + "for now it only works with Opus 5.5, Sonnet 5.5 and later models, so it can't be resumed.",
        "could not continue it: for now it only works with Opus 5.5, Sonnet 5.5 and later models. ShipIt kept",
      ],
      [
        "Failed to resume session: This session was started in Code Mode (experimental), which is off in this run, so it "
        + "can't be resumed. To resume it, set CLAUDE_CODE_EXPERIMENTAL_CODE_MODE to 1 in the env block of --settings "
        + "(the Agent SDK's settings option).",
        "could not continue it. ShipIt kept",
      ],
    ])("says why a Code Mode conversation cannot continue (docs/341-code-mode-setting req 9)", (stderr, expected) => {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "claude",
      });
      runner.running = true;
      const onConversationNotFound = vi.fn();
      wireAgentListeners(agent as unknown as AgentProcess, runner, deps(), {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
        onConversationNotFound,
      });

      agent.emit("log", "stderr", stderr);

      expect(onConversationNotFound).toHaveBeenCalledTimes(1);
      expect(runner.recordedCards).toHaveLength(1);
      expect(runner.recordedCards[0]!.message.text).toContain(expected);
      runner.dispose({ force: true });
    });

    it("finds the CLI's line when the pipe splits it across chunks", () => {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "claude",
      });
      runner.running = true;
      const d = deps();
      const onConversationNotFound = vi.fn();
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
        onConversationNotFound,
      });

      // Chunks arrive trimmed, so a split at a space loses the space.
      agent.emit("log", "stderr", "No conversation found with");
      agent.emit("log", "stderr", "session ID: abc-123");

      expect(onConversationNotFound).toHaveBeenCalledTimes(1);
      expect(runner.recordedCards).toHaveLength(1);
      runner.dispose({ force: true });
    });

    it("never writes the id of the conversation the failed spawn reports", () => {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "claude",
      });
      runner.running = true;
      const d = deps();
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
      });

      agent.emit("event", { type: "agent_init", agentId: "claude", sessionId: "fresh-id", tools: [] } as AgentEvent);
      agent.emit("log", "stderr", "No conversation found with session ID: abc-123");
      agent.emit("event", { type: "agent_result", status: "error", sessionId: "fresh-id" } as AgentEvent);

      expect(d.sessionManager.setAgentSessionId).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });
  });

  describe("the agent session id is stored once the conversation answered (docs/007)", () => {
    const wire = (session?: { agentSessionId?: string; conversationReplay?: string }) => {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "claude",
      });
      runner.running = true;
      const d = deps();
      (d.sessionManager.get as ReturnType<typeof vi.fn>).mockReturnValue(
        session ? { id: "session-1", ...session } : undefined,
      );
      wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
      });
      return { agent, runner, d };
    };

    it("does not store the id of a refused first attempt, so a fork keeps its replay", () => {
      const { agent, runner, d } = wire({ conversationReplay: "User: the parent's transcript" });

      agent.emit("event", { type: "agent_init", agentId: "claude", sessionId: "refused-id", tools: [] } as AgentEvent);
      // A refusal: the CLI's own text, then an error result.
      agent.emit("event", {
        type: "agent_assistant",
        content: [{ type: "text", text: "API Error: 500" }],
        synthetic: true,
      } as AgentEvent);
      agent.emit("event", { type: "agent_result", status: "error", sessionId: "refused-id" } as AgentEvent);

      expect(d.sessionManager.setAgentSessionId).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });

    it("never lets an unanswered failure replace a stored id", () => {
      const { agent, runner, d } = wire({ agentSessionId: "stored-id" });

      agent.emit("event", { type: "agent_result", status: "error", sessionId: "other-id" } as AgentEvent);

      expect(d.sessionManager.setAgentSessionId).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });

    it("stores a new session's first conversation even when it was stopped before an answer", () => {
      const { agent, runner, d } = wire({});

      agent.emit("event", { type: "agent_init", agentId: "codex", sessionId: "first-thread", tools: [] } as AgentEvent);
      agent.emit("event", { type: "agent_result", status: "error", sessionId: "first-thread" } as AgentEvent);

      expect(d.sessionManager.setAgentSessionId).toHaveBeenCalledWith("session-1", "first-thread");
      runner.dispose({ force: true });
    });

    it("stores a Claude first conversation that a Stop killed before any result", () => {
      const { agent, runner, d } = wire({});

      agent.emit("event", { type: "agent_init", agentId: "claude", sessionId: "killed-id", tools: [] } as AgentEvent);
      noteUserStop(runner);
      agent.emit("done", 143);

      expect(d.sessionManager.setAgentSessionId).toHaveBeenCalledWith("session-1", "killed-id");
      runner.dispose({ force: true });
    });

    it("stores nothing at an exit without a Stop, at a Stop with a stored id, or for another agent", () => {
      const crashed = wire({});
      crashed.agent.emit("event", { type: "agent_init", agentId: "claude", sessionId: "crashed-id", tools: [] } as AgentEvent);
      crashed.agent.emit("done", 1);
      expect(crashed.d.sessionManager.setAgentSessionId).not.toHaveBeenCalled();
      crashed.runner.dispose({ force: true });

      const stored = wire({ agentSessionId: "stored-id" });
      stored.agent.emit("event", { type: "agent_init", agentId: "claude", sessionId: "other-id", tools: [] } as AgentEvent);
      noteUserStop(stored.runner);
      stored.agent.emit("done", 143);
      expect(stored.d.sessionManager.setAgentSessionId).not.toHaveBeenCalled();
      stored.runner.dispose({ force: true });

      const codex = wire({});
      codex.agent.emit("event", { type: "agent_init", agentId: "codex", sessionId: "thread-id", tools: [] } as AgentEvent);
      noteUserStop(codex.runner);
      codex.agent.emit("done", 143);
      expect(codex.d.sessionManager.setAgentSessionId).not.toHaveBeenCalled();
      codex.runner.dispose({ force: true });
    });

    it("stores it at the first answer, and on a successful result", () => {
      const answered = wire({ conversationReplay: "User: the parent's transcript" });
      answered.agent.emit("event", { type: "agent_init", agentId: "claude", sessionId: "new-id", tools: [] } as AgentEvent);
      answered.agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "On it." }] } as AgentEvent);
      expect(answered.d.sessionManager.setAgentSessionId).toHaveBeenCalledWith("session-1", "new-id");
      answered.runner.dispose({ force: true });

      const quiet = wire({ agentSessionId: "stored-id" });
      quiet.agent.emit("event", { type: "agent_result", status: "success", sessionId: "stored-id" } as AgentEvent);
      expect(quiet.d.sessionManager.setAgentSessionId).toHaveBeenCalledWith("session-1", "stored-id");
      quiet.runner.dispose({ force: true });
    });
  });

  it("emits a transient indicator on compaction start and persists a card on completion (docs/178)", () => {
    const agent = new FakeAgent();
    const runner = new SessionRunner({
      sessionId: "session-1",
      sessionDir: "/tmp/session-1",
      defaultAgentId: "codex",
    });
    runner.running = true;
    const emitted: any[] = [];
    runner.on("message", (m) => emitted.push(m));

    wireAgentListeners(agent as unknown as AgentProcess, runner, deps(), {
      capturedSessionId: "session-1",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });

    agent.emit("event", { type: "agent_compaction_started", trigger: "manual" } satisfies AgentEvent);
    expect(emitted).toEqual([
      { type: "compaction_status", sessionId: "session-1", active: true, trigger: "manual" },
    ]);
    expect(runner.recordedCards).toHaveLength(0);

    agent.emit("event", {
      type: "agent_compacted",
      trigger: "manual",
      preTokens: 100,
      postTokens: 20,
    } satisfies AgentEvent);

    expect(emitted.some((m) => m.type === "compaction_status" && m.active === false)).toBe(true);
    const cardMsg = emitted.find((m) => m.type === "compaction_card");
    expect(cardMsg).toBeDefined();
    expect(cardMsg.card).toMatchObject({ trigger: "manual", preTokens: 100, postTokens: 20 });
    expect(typeof cardMsg.card.id).toBe("string");

    expect(runner.recordedCards).toHaveLength(1);
    expect(runner.recordedCards[0].message.compaction).toMatchObject({
      trigger: "manual",
      preTokens: 100,
      postTokens: 20,
    });

    runner.dispose({ force: true });
  });

  describe("voice-note source observation (docs/163)", () => {
    function wire(extra: Partial<AgentListenerDeps>) {
      const agent = new FakeAgent();
      const runner = new SessionRunner({
        sessionId: "session-1",
        sessionDir: "/tmp/session-1",
        defaultAgentId: "codex",
      });
      wireAgentListeners(agent as unknown as AgentProcess, runner, { ...deps(), ...extra }, {
        capturedSessionId: "session-1",
        isNewSession: false,
        persistUserMessage: vi.fn(),
      });
      return { agent, runner };
    }

    it("derives an 'ask' headline from a top-level AskUserQuestion", () => {
      const deliverVoiceNote = vi.fn();
      const { agent, runner } = wire({ deliverVoiceNote });
      agent.emit("event", {
        type: "agent_assistant",
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "AskUserQuestion",
            input: { questions: [{ header: "delivery", question: "How should delivery work?" }] },
          },
        ],
      } satisfies AgentEvent);

      expect(deliverVoiceNote).toHaveBeenCalledTimes(1);
      const [payload, , source] = deliverVoiceNote.mock.calls[0];
      expect(source).toBe("ask");
      expect(payload.summary).toContain("delivery");
      runner.dispose({ force: true });
    });

    it("derives a 'plan' headline from a top-level ExitPlanMode", () => {
      const deliverVoiceNote = vi.fn();
      const { agent, runner } = wire({ deliverVoiceNote });
      agent.emit("event", {
        type: "agent_assistant",
        content: [
          { type: "tool_use", id: "p1", name: "ExitPlanMode", input: { plan: "# Add voice notes\nStep one..." } },
        ],
      } satisfies AgentEvent);

      expect(deliverVoiceNote).toHaveBeenCalledTimes(1);
      const [payload, , source] = deliverVoiceNote.mock.calls[0];
      expect(source).toBe("plan");
      expect(payload.summary).toContain("Add voice notes");
      runner.dispose({ force: true });
    });

    it("delivers the authored card the instant the voice_note tool call is observed", () => {
      const deliverVoiceNote = vi.fn();
      const { agent, runner } = wire({ deliverVoiceNote });
      agent.emit("event", {
        type: "agent_assistant",
        content: [
          {
            type: "tool_use",
            id: "v1",
            name: "mcp__shipit__voice_note",
            input: { summary: "Big finding — your call on the direction.", context: { repo: "acme/app" } },
          },
        ],
      } satisfies AgentEvent);

      expect(deliverVoiceNote).toHaveBeenCalledTimes(1);
      const [payload, , source] = deliverVoiceNote.mock.calls[0];
      expect(source).toBe("authored");
      expect(payload.summary).toBe("Big finding — your call on the direction.");
      expect(payload.context).toEqual({ repo: "acme/app" });
      runner.dispose({ force: true });
    });

    it("authored voice_note batched with AskUserQuestion: emits one card (authored) and suppresses the derived nudge", () => {
      const credentialStore = { getVoiceDeliveryMode: () => "native", getVoiceWebhook: () => null } as unknown as CredentialStore;
      const deliverVoiceNote = (payload: { summary: string }, r: SessionRunner, source: "authored" | "ask" | "plan") =>
        void routeVoiceNote(payload, { runner: r, sessionId: "session-1", credentialStore, source, chatHistoryManager: { replaceInProgress: () => {}, append: () => {} } });
      const { agent, runner } = wire({ deliverVoiceNote: deliverVoiceNote as unknown as AgentListenerDeps["deliverVoiceNote"] });

      const cards: { headline: string }[] = [];
      runner.on("message", (m) => { if (m.type === "voice_note") cards.push({ headline: m.headline }); });

      agent.emit("event", {
        type: "agent_assistant",
        content: [
          { type: "tool_use", id: "v1", name: "mcp__shipit__voice_note", input: { summary: "Authored headline." } },
          { type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions: [{ header: "direction", question: "Which way?" }] } },
        ],
      } satisfies AgentEvent);

      expect(cards).toHaveLength(1);
      expect(cards[0].headline).toBe("Authored headline.");
      runner.dispose({ force: true });
    });

    it("persists the in-progress turn the instant the authored card is recorded (no reconnect-clobber window)", () => {
      const credentialStore = { getVoiceDeliveryMode: () => "native", getVoiceWebhook: () => null } as unknown as CredentialStore;
      const replaceInProgress = vi.fn();
      const chatHistoryManager = {
        replaceInProgress,
        finalizeInProgress: vi.fn(),
        updateLastMessage: vi.fn(() => null),
        indexOfMessageId: vi.fn(() => -1),
      } as unknown as AgentListenerDeps["chatHistoryManager"];
      const deliverVoiceNote = (payload: { summary: string }, r: SessionRunner, source: "authored" | "ask" | "plan") =>
        void routeVoiceNote(payload, { runner: r, sessionId: "session-1", credentialStore, source, chatHistoryManager });
      const { agent, runner } = wire({
        deliverVoiceNote: deliverVoiceNote as unknown as AgentListenerDeps["deliverVoiceNote"],
        chatHistoryManager,
      });
      runner.running = true;

      agent.emit("event", {
        type: "agent_assistant",
        content: [
          { type: "text", text: "Here's the summary." },
          { type: "tool_use", id: "v1", name: "mcp__shipit__voice_note", input: { summary: "Done — your call." } },
        ],
      } satisfies AgentEvent);

      expect(replaceInProgress).toHaveBeenCalled();
      const lastBatch = replaceInProgress.mock.calls[replaceInProgress.mock.calls.length - 1][1] as { voiceNote?: unknown }[];
      const persistedCard = lastBatch.find((m) => m.voiceNote);
      expect(persistedCard).toBeDefined();
      expect(runner.recordedCards).toHaveLength(1);
      runner.dispose({ force: true });
    });

    it("does not persist in-progress when no voice-note card is recorded this event", () => {
      const replaceInProgress = vi.fn();
      const chatHistoryManager = {
        replaceInProgress,
        finalizeInProgress: vi.fn(),
        updateLastMessage: vi.fn(() => null),
        indexOfMessageId: vi.fn(() => -1),
      } as unknown as AgentListenerDeps["chatHistoryManager"];
      const { agent, runner } = wire({ deliverVoiceNote: vi.fn(), chatHistoryManager });

      agent.emit("event", {
        type: "agent_assistant",
        content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/x" } }],
      } satisfies AgentEvent);

      expect(replaceInProgress).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });

    it("suppresses the derived headline when an authored note already fired this turn", async () => {
      const deliverVoiceNote = vi.fn();
      const { agent, runner } = wire({ deliverVoiceNote });

      const credentialStore = { getVoiceDeliveryMode: () => "native", getVoiceWebhook: () => null } as unknown as CredentialStore;
      await routeVoiceNote(
        { summary: "I have a question coming up." },
        { runner, sessionId: "session-1", credentialStore, source: "authored", chatHistoryManager: { replaceInProgress: () => {}, append: () => {} } },
      );

      agent.emit("event", {
        type: "agent_assistant",
        content: [
          {
            type: "tool_use",
            id: "t2",
            name: "AskUserQuestion",
            input: { questions: [{ header: "delivery", question: "How?" }] },
          },
        ],
      } satisfies AgentEvent);

      expect(deliverVoiceNote).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    });
  });

  describe("buildTurnMessages chat-card interleaving (docs/163, docs/164)", () => {
    const group = (text: string): ChatMessageGroup => ({ text, toolUse: [] });
    const voiceCard = (id: string, afterGroupIndex: number): RecordedChatCard => ({
      afterGroupIndex,
      message: {
        role: "assistant",
        text: "",
        voiceNote: { id, headline: `note-${id}`, kind: "authored", createdAt: "2026-06-01T00:00:00.000Z" },
      },
    });
    const bugCard = (id: string, afterGroupIndex: number): RecordedChatCard => ({
      afterGroupIndex,
      message: {
        role: "assistant",
        text: "",
        bugReport: { cardId: id, phase: "draft", title: `bug-${id}`, body: "redacted body", stage2Ran: false, producer: "session" },
      },
    });

    it("places an end-of-turn card AFTER the assistant content, not above the turn", () => {
      const out = buildTurnMessages(
        [group("doing work"), group("almost done")],
        [],
        [voiceCard("v1", 2)],
        { inProgress: false },
      );
      expect(out.map((m) => m.text || (m.voiceNote ? `card:${m.voiceNote.id}` : ""))).toEqual([
        "doing work",
        "almost done",
        "card:v1",
      ]);
      expect(out[2]).toMatchObject({ role: "assistant", text: "", voiceNote: { id: "v1" } });
      expect(out[2].inProgress).toBeUndefined();
    });

    it("interleaves a mid-turn card between the groups it sits between", () => {
      const out = buildTurnMessages(
        [group("first"), group("second")],
        [],
        [voiceCard("mid", 1)],
        { inProgress: true },
      );
      expect(out.map((m) => m.text || (m.voiceNote ? `card:${m.voiceNote.id}` : ""))).toEqual([
        "first",
        "card:mid",
        "second",
      ]);
      expect(out.every((m) => m.inProgress)).toBe(true);
    });

    it("interleaves bug-report and voice cards generically via recordedCards", () => {
      const out = buildTurnMessages(
        [group("looking into it"), group("here is a card")],
        [],
        [bugCard("b1", 2), voiceCard("v1", 2)],
        { inProgress: false },
      );
      expect(out.map((m) => m.text || (m.bugReport ? `bug:${m.bugReport.cardId}` : m.voiceNote ? `voice:${m.voiceNote.id}` : ""))).toEqual([
        "looking into it",
        "here is a card",
        "bug:b1",
        "voice:v1",
      ]);
      expect(out[2]).toMatchObject({ role: "assistant", text: "", bugReport: { cardId: "b1", phase: "draft" } });
      expect(out[2].inProgress).toBeUndefined();
    });
  });
});

describe("wireAgentListeners — background-work marker", () => {
  function wireForBackgroundTasks() {
    const agent = new FakeAgent();
    const runner = new SessionRunner({
      sessionId: "session-bg",
      sessionDir: "/tmp/session-bg",
      defaultAgentId: "codex",
    });
    runner.isStreamingActive = true;
    runner.setAgent(agent as unknown as AgentProcess);
    const announced: string[][] = [];
    runner.on("background_work", () => announced.push(runner.backgroundWorkDescriptions));
    wireAgentListeners(agent as unknown as AgentProcess, runner, deps(), {
      capturedSessionId: "session-bg",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });
    return { agent, runner, announced };
  }

  it("announces the descriptions when a background task starts", () => {
    const { agent, announced } = wireForBackgroundTasks();

    agent.emit("event", {
      type: "agent_background_tasks",
      tasks: [{ id: "bg-1", description: "shipit agent run --agent codex" }],
    } satisfies AgentEvent);

    expect(announced).toEqual([["shipit agent run --agent codex"]]);
  });

  it("announces the drain when the tasks drain", () => {
    const { agent, announced } = wireForBackgroundTasks();

    agent.emit("event", {
      type: "agent_background_tasks",
      tasks: [{ id: "bg-1", description: "npm test" }],
    } satisfies AgentEvent);
    agent.emit("event", { type: "agent_background_tasks", tasks: [] } satisfies AgentEvent);

    expect(announced.at(-1)).toEqual([]);
  });

  it("announces the drain when the agent process errors out", () => {
    const { agent, runner, announced } = wireForBackgroundTasks();

    agent.emit("event", {
      type: "agent_background_tasks",
      tasks: [{ id: "bg-1", description: "npm test" }],
    } satisfies AgentEvent);
    agent.emit("error", new Error("process died"));

    expect(announced.at(-1)).toEqual([]);
    expect(runner.backgroundWorkDescriptions).toEqual([]);
  });

  it("stays silent when nothing actually changed", () => {
    const { agent, runner, announced } = wireForBackgroundTasks();

    agent.emit("event", { type: "agent_background_tasks", tasks: [] } satisfies AgentEvent);
    runner.clearBackgroundTasks();
    runner.isStreamingActive = true;

    expect(announced).toEqual([]);
  });
});

describe("wireAgentListeners — a CLI-started turn announces itself cross-session (docs/267)", () => {
  function wireForAdoption(opts: { useStreaming?: boolean } = {}) {
    const agent = new FakeAgent();
    const runner = new SessionRunner({
      sessionId: "session-wake",
      sessionDir: "/tmp/session-wake",
      defaultAgentId: "codex",
    });
    runner.setAgent(agent as unknown as AgentProcess);
    const d = deps();
    wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
      capturedSessionId: "session-wake",
      isNewSession: false,
      persistUserMessage: vi.fn(),
      adoptsCliStartedTurns: true,
      ...(opts.useStreaming !== undefined ? { useStreaming: opts.useStreaming } : {}),
    });
    const started = (): unknown[] =>
      (d.sseBroadcast as ReturnType<typeof vi.fn>).mock.calls
        .filter(([event]) => event === "session_agent_started")
        .map(([, payload]) => payload);
    return { agent, runner, started };
  }

  function runAndEndATurn(agent: FakeAgent, runner: SessionRunner): void {
    runner.running = true;
    agent.emit("event", {
      type: "agent_result",
      status: "success",
      sessionId: "session-wake",
    } satisfies AgentEvent);
  }

  it("broadcasts session_agent_started when a background job wakes the CLI", () => {
    const { agent, runner, started } = wireForAdoption({ useStreaming: true });
    runAndEndATurn(agent, runner);

    agent.emit("event", {
      type: "agent_self_wake",
      taskId: "bg-1",
      status: "completed",
    } satisfies AgentEvent);

    expect(runner.running).toBe(true);
    expect(started()).toEqual([{ sessionId: "session-wake" }]);
  });

  it("broadcasts on the assistant edge too, for a steer the CLI ran as its own turn", () => {
    const { agent, runner, started } = wireForAdoption({ useStreaming: true });
    runAndEndATurn(agent, runner);

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "on it" }],
    } satisfies AgentEvent);

    expect(started()).toEqual([{ sessionId: "session-wake" }]);
  });

  it("broadcasts exactly once however many notifications one adopted turn produces", () => {
    const { agent, runner, started } = wireForAdoption({ useStreaming: true });
    runAndEndATurn(agent, runner);

    const wake = {
      type: "agent_self_wake",
      taskId: "bg-1",
      status: "completed",
    } satisfies AgentEvent;
    agent.emit("event", wake);
    agent.emit("event", wake);
    agent.emit("event", wake);
    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "working" }],
    } satisfies AgentEvent);

    expect(started()).toHaveLength(1);
  });

  it("stays silent for a notification that lands mid-turn", () => {
    const { agent, runner, started } = wireForAdoption({ useStreaming: true });
    runner.running = true;

    agent.emit("event", {
      type: "agent_self_wake",
      taskId: "bg-1",
      status: "completed",
    } satisfies AgentEvent);

    expect(started()).toEqual([]);
  });

  it("stays silent on a one-shot turn, where nothing would broadcast the matching finish", () => {
    const { agent, runner, started } = wireForAdoption();
    runAndEndATurn(agent, runner);

    agent.emit("event", {
      type: "agent_self_wake",
      taskId: "bg-1",
      status: "completed",
    } satisfies AgentEvent);

    expect(runner.running).toBe(true);
    expect(started()).toEqual([]);
  });
});

describe("wireAgentListeners — a CLI-started turn while the agent waits for an answer (docs/322-question-holds-automatic-turns req 7)", () => {
  function wireHeld(held: boolean) {
    const agent = new FakeAgent();
    const interrupt = vi.spyOn(agent, "interrupt");
    const runner = new SessionRunner({ sessionId: "session-held", sessionDir: "/tmp/session-held", defaultAgentId: "claude" });
    runner.setSystemTurnDeps({
      answerHold: {
        automaticTurnsHeld: () => held,
        setAwaitingAnswer: vi.fn(),
        holdTurn: vi.fn(),
        heldTurns: () => [],
        forgetHeldTurn: vi.fn(),
        hasHeldDelivery: () => false,
      },
    } as never);
    runner.setAgent(agent as unknown as AgentProcess);
    const d = deps();
    wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
      capturedSessionId: "session-held",
      isNewSession: false,
      persistUserMessage: vi.fn(),
      adoptsCliStartedTurns: true,
      useStreaming: true,
    });
    runner.running = true;
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "session-held" } satisfies AgentEvent);
    return { agent, runner, interrupt, d };
  }

  it("stops a turn the CLI starts on its own, and the turn still ends waiting for the user", () => {
    const { agent, runner, interrupt, d } = wireHeld(true);
    runner.running = false;

    agent.emit("event", { type: "agent_self_wake", taskId: "bg-1", status: "completed" } satisfies AgentEvent);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(runner.awaitingUserAnswer).toBe(true);
    expect(runner.wasInterrupted).toBe(true);
    expectOpsSafeLogs(d, 1);
  });

  it("leaves it alone when nothing waits for the user", () => {
    const { agent, runner, interrupt } = wireHeld(false);
    runner.running = false;

    agent.emit("event", { type: "agent_self_wake", taskId: "bg-1", status: "completed" } satisfies AgentEvent);

    expect(interrupt).not.toHaveBeenCalled();
    expect(runner.running).toBe(true);
  });
});

describe("wireAgentListeners — tool-call time", () => {
  it("stamps an unstamped tool_use with one time that reaches both the wire and the persisted row", () => {
    const agent = new FakeAgent();
    const runner = new SessionRunner({
      sessionId: "session-1",
      sessionDir: "/tmp/session-1",
      defaultAgentId: "codex",
    });
    wireAgentListeners(agent as unknown as AgentProcess, runner, deps(), {
      capturedSessionId: "session-1",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });

    const before = Date.now();
    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }],
    } as unknown as AgentEvent);
    const after = Date.now();

    // What a live viewer receives.
    const emitted = runner.getTurnEventBuffer()
      .find((m): m is Extract<typeof m, { type: "agent_event" }> => m.type === "agent_event");
    const wireBlock = (emitted?.event as unknown as { content: Record<string, unknown>[] }).content[0];
    expect(typeof wireBlock.startedAt).toBe("string");
    const stampedMs = Date.parse(wireBlock.startedAt as string);
    expect(stampedMs).toBeGreaterThanOrEqual(before);
    expect(stampedMs).toBeLessThanOrEqual(after);

    // What a reload rehydrates. Same instant — the dialog must not show one
    // time live and another after a refresh.
    const persisted = buildTurnMessages(runner.chatMessageGroups, [], [], { inProgress: false });
    expect(persisted[0].toolUse?.[0].startedAt).toBe(wireBlock.startedAt);

    runner.dispose({ force: true });
  });

  it("measures the shown duration from the shown time", () => {
    const agent = new FakeAgent();
    const runner = new SessionRunner({
      sessionId: "session-1",
      sessionDir: "/tmp/session-1",
      defaultAgentId: "codex",
    });
    wireAgentListeners(agent as unknown as AgentProcess, runner, deps(), {
      capturedSessionId: "session-1",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });

    agent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }],
    } as unknown as AgentEvent);
    agent.emit("event", {
      type: "agent_tool_result",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
    } as unknown as AgentEvent);

    const events = runner.getTurnEventBuffer()
      .filter((m): m is Extract<typeof m, { type: "agent_event" }> => m.type === "agent_event");
    const useBlock = (events[0].event as unknown as { content: Record<string, unknown>[] }).content[0];
    const resultBlock = (events[1].event as unknown as { content: Record<string, unknown>[] }).content[0];
    const startedAtMs = Date.parse(useBlock.startedAt as string);
    const elapsed = Date.now() - startedAtMs;
    expect(resultBlock.duration_ms).toBeLessThanOrEqual(elapsed);

    runner.dispose({ force: true });
  });
});

// A viewer that switched sessions drops a streamed event of the session it left.
describe("wireAgentListeners — a streamed event names its session", () => {
  it("carries the session the turn was wired for", () => {
    const agent = new FakeAgent();
    const runner = new SessionRunner({
      sessionId: "session-stream",
      sessionDir: "/tmp/session-stream",
      defaultAgentId: "codex",
    });
    wireAgentListeners(agent as unknown as AgentProcess, runner, deps(), {
      capturedSessionId: "session-stream",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });

    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "hi" }] } as unknown as AgentEvent);

    const streamed = runner.getTurnEventBuffer().filter((m) => m.type === "agent_event");
    expect(streamed).toEqual([expect.objectContaining({ type: "agent_event", sessionId: "session-stream" })]);
    runner.dispose({ force: true });
  });
});

describe("wireAgentListeners — a subagent's call that waits for approval (docs/193-sensitive-file-permission req 2)", () => {
  function wireAndRequest(subagent: "background" | "foreground" | undefined) {
    const agent = new FakeAgent("claude");
    const runner = new SessionRunner({ sessionId: "session-wait", sessionDir: "/tmp/session-wait", defaultAgentId: "claude" });
    runner.setAgent(agent as unknown as AgentProcess);
    runner.running = true;
    runner.isStreamingActive = true;
    const d = deps();
    Object.assign(d.chatHistoryManager, { hasInProgress: () => false, updatePermissionCard: vi.fn() });
    wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
      capturedSessionId: "session-wait",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });
    const dispatch = vi.spyOn(runner, "dispatch");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    agent.emit("event", {
      type: "agent_permission_request",
      requestId: "perm_1",
      toolName: "Write",
      summary: "Write /workspace/link/a.txt",
      ...(subagent ? { subagent } : {}),
    } satisfies AgentEvent);
    return { runner, dispatch, agent };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("offers the running turn a line about a background subagent's request", () => {
    const { runner, dispatch } = wireAndRequest("background");

    vi.advanceTimersByTime(PERMISSION_WAIT_NOTICE_MS);

    expect(dispatch).toHaveBeenCalledTimes(1);
    const [prepared, admission] = dispatch.mock.calls[0]!;
    expect(prepared.text).toContain("Write /workspace/link/a.txt");
    expect(admission).toEqual({ whenBusy: "steer-or-refuse" });
    runner.dispose({ force: true });
  });

  it("offers no line once the request has its answer", () => {
    const { runner, dispatch, agent } = wireAndRequest("background");

    agent.emit("event", { type: "agent_permission_resolved", requestId: "perm_1", behavior: "allow" } satisfies AgentEvent);
    vi.advanceTimersByTime(10 * PERMISSION_WAIT_NOTICE_MS);

    expect(dispatch).not.toHaveBeenCalled();
    runner.dispose({ force: true });
  });

  // The main agent waits inside these calls, so it reads a line only after the request ended.
  it.each([["the main agent's own request", undefined], ["a foreground subagent's request", "foreground"]] as const)(
    "sends no line about %s",
    (_label, subagent) => {
      const { runner, dispatch } = wireAndRequest(subagent);

      vi.advanceTimersByTime(10 * PERMISSION_WAIT_NOTICE_MS);

      expect(dispatch).not.toHaveBeenCalled();
      runner.dispose({ force: true });
    },
  );
});

describe("wireAgentListeners — permission cards no agent can answer (docs/193)", () => {
  function wireForPermission() {
    const agent = new FakeAgent("claude");
    const runner = new SessionRunner({
      sessionId: "session-perm",
      sessionDir: "/tmp/session-perm",
      defaultAgentId: "claude",
    });
    runner.setAgent(agent as unknown as AgentProcess);
    const d = deps();
    const updatePermissionCard = vi.fn();
    Object.assign(d.chatHistoryManager, { updatePermissionCard, hasInProgress: () => false });
    const emitted: { type?: string; requestId?: string; phase?: string }[] = [];
    runner.on("message", (m) => emitted.push(m as { type?: string }));
    wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
      capturedSessionId: "session-perm",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });
    agent.emit("event", {
      type: "agent_permission_request",
      requestId: "perm_1",
      toolName: "Bash",
      summary: "Bash: curl x",
    } satisfies AgentEvent);
    const attention = () =>
      vi.mocked(d.sseBroadcast).mock.calls.filter(([e]) => e === "session_attention").map(([, data]) => data);
    const denied = () => emitted.filter((m) => m.type === "permission_resolved" && m.phase === "denied");
    return { agent, runner, updatePermissionCard, denied, attention };
  }

  it("denies the card and clears attention when the agent process errors out", () => {
    const { agent, runner, updatePermissionCard, denied, attention } = wireForPermission();
    expect(attention()).toEqual([{ sessionId: "session-perm", awaitingPermission: true }]);

    agent.emit("error", new Error("process died"));

    expect(denied().map((m) => m.requestId)).toEqual(["perm_1"]);
    expect(updatePermissionCard).toHaveBeenCalledWith("session-perm", "perm_1", { phase: "denied" });
    expect(attention().at(-1)).toEqual({ sessionId: "session-perm", awaitingPermission: false });
    expect(runner.awaitingPermissionIds.size).toBe(0);
    runner.dispose({ force: true });
  });

  it("still runs the error path's drain and commit when the card write fails", async () => {
    const agent = new FakeAgent("claude");
    const runner = new SessionRunner({ sessionId: "session-perm", sessionDir: "/tmp/session-perm", defaultAgentId: "claude" });
    runner.setAgent(agent as unknown as AgentProcess);
    const d = deps();
    Object.assign(d.chatHistoryManager, {
      updatePermissionCard: () => { throw new Error("database is locked"); },
      hasInProgress: () => false,
    });
    const onError = vi.fn(async () => {});
    wireAgentListeners(agent as unknown as AgentProcess, runner, d, {
      capturedSessionId: "session-perm",
      isNewSession: false,
      persistUserMessage: vi.fn(),
      onError,
    });
    agent.emit("event", { type: "agent_permission_request", requestId: "perm_1", toolName: "Bash" } satisfies AgentEvent);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    agent.emit("error", new Error("process died"));
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());

    logged.mockRestore();
    runner.dispose({ force: true });
  });

  it("leaves the card to the process that now holds the slot", () => {
    const { agent, runner, denied } = wireForPermission();
    runner.setAgent(new FakeAgent("claude") as unknown as AgentProcess);

    agent.emit("error", new Error("late error from a replaced process"));

    expect(denied()).toEqual([]);
    expect(runner.awaitingPermissionIds.has("perm_1")).toBe(true);
    runner.dispose({ force: true });
  });

  it("settles the card from the worker's own deny", () => {
    const { agent, runner, denied, attention } = wireForPermission();

    agent.emit("event", { type: "agent_permission_resolved", requestId: "perm_1", behavior: "deny" } satisfies AgentEvent);

    expect(denied().map((m) => m.requestId)).toEqual(["perm_1"]);
    expect(attention().at(-1)).toEqual({ sessionId: "session-perm", awaitingPermission: false });
    runner.dispose({ force: true });
  });
});

describe("wireAgentListeners — an approval request that nobody answers (docs/193-sensitive-file-permission req 6, req 7)", () => {
  function wireForApproval() {
    const agent = new FakeAgent("claude");
    const runner = new SessionRunner({ sessionId: "session-ask", sessionDir: "/tmp/session-ask", defaultAgentId: "claude" });
    runner.setAgent(agent as unknown as AgentProcess);
    const d = deps();
    const updatePermissionCard = vi.fn();
    Object.assign(d.chatHistoryManager, { updatePermissionCard, hasInProgress: () => false });
    const appendPendingAgentNotice = vi.fn();
    Object.assign(d.sessionManager, { appendPendingAgentNotice });
    const deliverVoiceNote = vi.fn();
    wireAgentListeners(agent as unknown as AgentProcess, runner, { ...d, deliverVoiceNote }, {
      capturedSessionId: "session-ask",
      isNewSession: false,
      persistUserMessage: vi.fn(),
    });
    const request = (requestId: string, toolName: string) =>
      agent.emit("event", { type: "agent_permission_request", requestId, toolName, summary: `${toolName}: x` } satisfies AgentEvent);
    const resolve = (requestId: string, extra: Partial<AgentPermissionResolvedEvent> = {}) =>
      agent.emit("event", { type: "agent_permission_resolved", requestId, behavior: "deny", ...extra } satisfies AgentEvent);
    return { runner, request, resolve, deliverVoiceNote, appendPendingAgentNotice, updatePermissionCard };
  }

  afterEach(() => vi.restoreAllMocks());

  it("sends a permission voice note when the session starts to wait, and none for a card that joins the wait", () => {
    const { runner, request, resolve, deliverVoiceNote } = wireForApproval();

    request("perm_1", "Bash");
    request("perm_2", "Write");

    expect(deliverVoiceNote).toHaveBeenCalledTimes(1);
    const [payload, , source] = deliverVoiceNote.mock.calls[0]!;
    expect(source).toBe("permission");
    expect((payload as { summary: string }).summary).toContain("run a command");

    resolve("perm_1");
    resolve("perm_2");
    request("perm_3", "Write");

    expect(deliverVoiceNote).toHaveBeenCalledTimes(2);
    expect((deliverVoiceNote.mock.calls[1]![0] as { summary: string }).summary).toContain("change a file");
    runner.dispose({ force: true });
  });

  it("tells the next turn that nobody answered when the call ended first", () => {
    const { runner, request, resolve, appendPendingAgentNotice, updatePermissionCard } = wireForApproval();
    request("perm_1", "Write");

    resolve("perm_1", { callEnded: { summary: "Write: .claude/skills/x/SKILL.md", waitedMs: 1_800_000 } });

    expect(updatePermissionCard).toHaveBeenCalledWith("session-ask", "perm_1", {
      phase: "denied",
      unanswered: { waitedMs: 1_800_000 },
    });
    expect(appendPendingAgentNotice).toHaveBeenCalledTimes(1);
    const [sessionId, notice] = appendPendingAgentNotice.mock.calls[0]!;
    expect(sessionId).toBe("session-ask");
    expect(notice).toContain("`Write: .claude/skills/x/SKILL.md`");
    expect(notice).toContain("nobody answered");
    runner.dispose({ force: true });
  });

  it("marks the card unanswered with no duration when the worker measured none", () => {
    const { runner, request, resolve, updatePermissionCard } = wireForApproval();
    request("perm_1", "Write");

    resolve("perm_1", { callEnded: { summary: "Write: .claude/x" } });

    expect(updatePermissionCard).toHaveBeenCalledWith("session-ask", "perm_1", { phase: "denied", unanswered: {} });
    runner.dispose({ force: true });
  });

  it("sends no notice for a deny that did not come from an ended call", () => {
    const { runner, request, resolve, appendPendingAgentNotice, updatePermissionCard } = wireForApproval();
    request("perm_1", "Write");

    resolve("perm_1");

    expect(updatePermissionCard).toHaveBeenCalledWith("session-ask", "perm_1", { phase: "denied" });
    expect(appendPendingAgentNotice).not.toHaveBeenCalled();
    runner.dispose({ force: true });
  });

  it("sends no notice and no reason when the user's Stop ended the call", () => {
    const { runner, request, resolve, appendPendingAgentNotice, updatePermissionCard } = wireForApproval();
    runner.running = true;
    beginTurnSetup(runner);
    noteUserStop(runner);
    request("perm_1", "Write");

    resolve("perm_1", { callEnded: { summary: "Write: .claude/x", waitedMs: 5_000 } });

    expect(appendPendingAgentNotice).not.toHaveBeenCalled();
    expect(updatePermissionCard).toHaveBeenCalledWith("session-ask", "perm_1", { phase: "denied" });
    runner.dispose({ force: true });
  });
});
