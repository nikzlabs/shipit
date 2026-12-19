// docs/324-agent-requested-compaction — the request, and the post-turn step that acts on it.
// The step runs against a real runner and the real dispatched-turn path, with fake agents.
import { describe, it, expect, vi, afterEach } from "vitest";
import { SessionRunnerRegistry, type QueuedMessage, type SessionRunnerInterface } from "../session-runner.js";
import type { PendingCompaction, SessionManager } from "../sessions.js";
import { turnDropped } from "../turn-settlement.js";
import { beginTurnSetup, noteUserStop } from "../turn-stop-request.js";
import { MISSED_COMPACTION_NOTICE } from "../compact-before-turn.js";
import {
  makeDispatchTurnDeps,
  makeFakeAgent,
  flushTurn,
  waitForTurn,
  type FakeAgent,
} from "../integration_tests/dispatch-test-helpers.js";
import { ServiceError } from "./types.js";
import {
  recordCompactionRequest,
  runRequestedCompaction,
  buildInstructionsNotice,
  buildContinuationPrompt,
  AGENT_COMPACTION_OFF,
} from "./agent-compaction-request.js";
import { GLOBAL_SETTINGS } from "../../shared/settings-catalogue/global-settings.js";
import { DEFAULT_COMPACTION_MIN_CONTEXT_TOKENS } from "../../shared/compaction-threshold.js";
import { stopCompactionContinuation } from "./agent-compaction-stop.js";
import { takeSessionHold } from "../session-hold.js";

const SESSION = "compact-session";

function makeSessionManager(request?: PendingCompaction, agentId = "claude") {
  const state = { request, notices: [] as string[], agentId };
  const manager = {
    get: (id: string) => (id === SESSION ? { id, workspaceDir: "/tmp/ws", agentId: state.agentId } : undefined),
    getPendingCompaction: () => state.request,
    setPendingCompaction: (_id: string, value: PendingCompaction | null) => { state.request = value ?? undefined; },
    dropPendingCompactionNote: () => {
      if (state.request?.note === undefined) return;
      const { note: _dropped, ...kept } = state.request;
      state.request = kept;
    },
    appendPendingCompactionNotice: (_id: string, notice: string) => { state.notices.push(notice); },
  } as unknown as SessionManager;
  return { manager, state };
}

let runner: SessionRunnerInterface | undefined;

function setup(
  request: PendingCompaction | undefined,
  opts: { agentId?: string; enabled?: boolean; context?: number; minimum?: number } = {},
) {
  const { manager, state } = makeSessionManager(request, opts.agentId);
  const runnerRegistry = new SessionRunnerRegistry();
  runner = runnerRegistry.getOrCreate(SESSION, "/tmp/ws", "claude");
  const agents: FakeAgent[] = [];
  const appended: { role?: string; text?: string }[] = [];
  const { deps: turnDeps } = makeDispatchTurnDeps(agents, appended);
  const prompts: string[] = [];
  const compactFlags: (boolean | undefined)[] = [];
  turnDeps.buildRunParams = vi.fn(async (_sid, _agentId, prompt, _route, buildOpts) => {
    prompts.push(prompt);
    compactFlags.push(buildOpts?.compact);
    return { prompt, cwd: "/tmp/ws" } as never;
  });
  // The production wiring: a turn's prompt takes the parked notices.
  turnDeps.consumePendingAgentNotice = () => state.notices.splice(0).join("\n\n") || undefined;
  (runner as unknown as { setSystemTurnDeps(d: unknown): void }).setSystemTurnDeps(turnDeps);
  const userNotices: string[] = [];
  const deps = {
    sessionManager: manager,
    runnerRegistry,
    chatHistoryManager: {
      append: (_sid: string, msg: { text?: string }) => { userNotices.push(msg.text ?? ""); },
    },
    isEnabled: () => opts.enabled ?? true,
    getContextTokens: () => opts.context,
    getCompactionMinimum: () => opts.minimum ?? DEFAULT_COMPACTION_MIN_CONTEXT_TOKENS,
  };
  const turn = {
    sessionId: SESSION,
    runner,
    turnIsCurrent: () => true,
    settle: vi.fn(),
  };
  return { deps, state, runner, turn, agents, prompts, compactFlags, appended, userNotices };
}

const compacted = (agent: FakeAgent | undefined) => {
  agent?.emit("event", { type: "agent_result", status: "success", sessionId: "after" });
  agent?.emit("done", 0);
};

afterEach(() => {
  runner?.dispose({ force: true });
  runner = undefined;
});

describe("recordCompactionRequest", () => {
  it("stores trimmed instructions and note, and a later request replaces it (req 1, 3, 8)", () => {
    const { manager, state } = makeSessionManager();
    const deps = { sessionManager: manager, defaultAgentId: "claude" as const, isEnabled: () => true, getCompactionMinimum: () => 200_000 };
    expect(recordCompactionRequest(deps, SESSION, { instructions: "  keep A  ", note: " start B " }))
      .toEqual({ requested: true, continues: true, minimumTokens: 200_000 });
    expect(state.request).toEqual({ instructions: "keep A", note: "start B" });
    expect(recordCompactionRequest(deps, SESSION, {})).toEqual({ requested: true, continues: false, minimumTokens: 200_000 });
    expect(state.request).toEqual({});
  });

  it("stores that the user asked, and only a true value (req 13)", () => {
    const { manager, state } = makeSessionManager();
    const deps = { sessionManager: manager, defaultAgentId: "claude" as const, isEnabled: () => true, getCompactionMinimum: () => 200_000 };
    recordCompactionRequest(deps, SESSION, { userAsked: true });
    expect(state.request).toEqual({ userAsked: true });
    recordCompactionRequest(deps, SESSION, { userAsked: false });
    expect(state.request).toEqual({});
    expect(() => recordCompactionRequest(deps, SESSION, { userAsked: "yes" })).toThrow(ServiceError);
  });

  it("refuses a harness that cannot compact, and records nothing (req 7)", () => {
    const { manager, state } = makeSessionManager(undefined, "antigravity");
    let thrown: unknown;
    try {
      recordCompactionRequest(
        { sessionManager: manager, defaultAgentId: "claude", isEnabled: () => true, getCompactionMinimum: () => 200_000 },
        SESSION,
        { note: "x" },
      );
    } catch (err) {
      thrown = err;
    }
    expect((thrown as ServiceError).statusCode).toBe(409);
    expect(state.request).toBeUndefined();
  });

  it("is refused while the setting is off, its default, and names the setting (req 11)", () => {
    const { manager, state } = makeSessionManager();
    let thrown: unknown;
    try {
      recordCompactionRequest(
        { sessionManager: manager, defaultAgentId: "claude", isEnabled: () => false, getCompactionMinimum: () => 200_000 },
        SESSION,
        { note: "x" },
      );
    } catch (err) {
      thrown = err;
    }
    expect((thrown as ServiceError).statusCode).toBe(403);
    expect((thrown as ServiceError).message).toBe(AGENT_COMPACTION_OFF);
    expect(AGENT_COMPACTION_OFF).toContain("advanced.agentCompaction");
    expect(GLOBAL_SETTINGS["advanced.agentCompaction"].type.read(undefined)).toBe(false);
    expect(state.request).toBeUndefined();
  });

  it("refuses an unknown session and non-text fields", () => {
    const { manager } = makeSessionManager();
    const deps = { sessionManager: manager, defaultAgentId: "claude" as const, isEnabled: () => true, getCompactionMinimum: () => 200_000 };
    expect(() => recordCompactionRequest(deps, "other", {})).toThrow(expect.objectContaining({ statusCode: 404 }));
    expect(() => recordCompactionRequest(deps, SESSION, { note: 42 })).toThrow(ServiceError);
  });

  it("stores long instructions and a long note whole", () => {
    const { manager, state } = makeSessionManager();
    const deps = { sessionManager: manager, defaultAgentId: "claude" as const, isEnabled: () => true, getCompactionMinimum: () => 200_000 };
    const long = "x".repeat(50_000);
    recordCompactionRequest(deps, SESSION, { instructions: long, note: long });
    expect(state.request).toEqual({ instructions: long, note: long });
  });
});

describe("runRequestedCompaction — when it waits", () => {
  it("does nothing when the agent asked for no compaction", async () => {
    const { deps, turn, prompts } = setup(undefined);
    await runRequestedCompaction(deps, turn);
    await flushTurn();
    expect(prompts).toHaveLength(0);
    expect(turn.settle).not.toHaveBeenCalled();
  });

  it.each([
    ["a turn runs", (r: SessionRunnerInterface) => { r.running = true; }],
    ["a merge holds the session", (r: SessionRunnerInterface) => { r.mergeHold = true; }],
    ["another flow holds the session", (r: SessionRunnerInterface) => { takeSessionHold(r); }],
    ["the agent waits for the user's answer", (r: SessionRunnerInterface) => { r.awaitingUserAnswer = true; }],
  ])("leaves the request pending while %s", async (_label, makeBusy) => {
    const { deps, state, runner: r, turn, prompts } = setup({ instructions: "keep A" });
    makeBusy(r);
    await runRequestedCompaction(deps, turn);
    await flushTurn();
    expect(prompts).toHaveLength(0);
    expect(state.request).toEqual({ instructions: "keep A" });
    expect(state.notices).toHaveLength(0);
    expect(turn.settle).not.toHaveBeenCalled();
    r.running = false;
    r.mergeHold = false;
    r.sessionHold?.release();
    r.awaitingUserAnswer = false;
  });

  it("stands down for a turn that is no longer current", async () => {
    const { deps, state, turn, prompts } = setup({ instructions: "keep A" });
    await runRequestedCompaction(deps, { ...turn, turnIsCurrent: () => false });
    await flushTurn();
    expect(prompts).toHaveLength(0);
    expect(state.request).toEqual({ instructions: "keep A" });
  });
});

describe("runRequestedCompaction — the compaction turn", () => {
  it("settles the ending turn first, then runs a silent compaction system turn (req 3, 5)", async () => {
    const { deps, state, runner: r, turn, prompts, compactFlags, appended } = setup({ instructions: "keep A" });
    // The ending turn's outcome must be read before the compaction resets the runner.
    turn.settle.mockImplementation(() => { expect(r.running).toBe(false); });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");

    expect(turn.settle).toHaveBeenCalledTimes(1);
    expect(prompts[0]?.startsWith("/compact keep A")).toBe(true);
    expect(compactFlags[0]).toBe(true);
    expect(r.running).toBe(true);
    expect(state.request).toBeUndefined();
    expect(appended.filter((m) => m.role === "user")).toHaveLength(0);
  });

  it("without instructions sends a bare /compact and parks nothing", async () => {
    const { deps, state, turn, prompts } = setup({});
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    expect(prompts[0]?.trim()).toBe("/compact");
    expect(state.notices).toHaveLength(0);
  });

  // docs/329-user-steers-every-turn — the compaction is ShipIt's, but its turn is an ordinary one.
  it("runs the compaction on the resident process, which a typed turn would use", async () => {
    const { deps, runner: r, turn, agents } = setup({ instructions: "keep A" });
    const resident = makeFakeAgent();
    r.setAgent(resident as never);
    r.isStreamingActive = true;
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => resident.sendUserMessage.mock.calls.length === 1, "the compaction entered the resident");
    expect(String(resident.sendUserMessage.mock.calls[0]?.[0]).startsWith("/compact keep A")).toBe(true);
    expect(resident.kill).not.toHaveBeenCalled();
    expect(agents).toHaveLength(0);
  });

  it("does not start while the resident process has background work", async () => {
    const { deps, state, runner: r, turn, prompts } = setup({ instructions: "keep A" });
    r.setAgent(makeFakeAgent() as never);
    r.isStreamingActive = true;
    r.setBackgroundTasks([{ id: "bg-1", description: "npm test" }]);
    await runRequestedCompaction(deps, turn);
    await flushTurn();
    expect(prompts).toHaveLength(0);
    expect(state.request).toEqual({ instructions: "keep A" });
  });

  it("does not run a request recorded before the setting was turned off (req 11)", async () => {
    const { deps, state, turn, prompts, userNotices } = setup({ instructions: "keep A", note: "start B" }, { enabled: false });
    await runRequestedCompaction(deps, turn);
    await flushTurn();
    expect(prompts).toHaveLength(0);
    expect(state.request).toBeUndefined();
    expect(userNotices).toContain(MISSED_COMPACTION_NOTICE);
    expect(state.notices).toHaveLength(1);
    expect(state.notices[0]).toContain(buildContinuationPrompt("start B"));
  });

  it("compacts nothing under 200K tokens, tells the agent, and does not warn the user (req 12)", async () => {
    const { deps, state, turn, prompts, userNotices } = setup({ instructions: "keep A" }, { context: 199_999 });
    await runRequestedCompaction(deps, turn);
    await flushTurn();
    expect(prompts).toHaveLength(0);
    expect(state.request).toBeUndefined();
    expect(userNotices).toEqual([]);
    expect(state.notices).toHaveLength(1);
    expect(state.notices[0]).toContain("199,999 tokens");
    expect(state.notices[0]).not.toContain(buildInstructionsNotice("keep A"));
  });

  it("under 200K tokens, a note still starts the agent's next turn, with no compaction (req 8, 12)", async () => {
    const { deps, state, turn, prompts, compactFlags } = setup({ note: "start B" }, { context: 199_999 });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "continuation spawn");
    expect(compactFlags[0]).toBeFalsy();
    expect(prompts[0]).toContain("199,999 tokens");
    expect(prompts[0]).toContain(buildContinuationPrompt("start B"));
    expect(state.notices).toHaveLength(0);
  });

  it("compacts under 200K tokens when the user asked for it (req 13)", async () => {
    const { deps, state, turn, prompts, userNotices } = setup(
      { instructions: "keep A", userAsked: true }, { context: 1_000 },
    );
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    expect(prompts[0]?.startsWith("/compact keep A")).toBe(true);
    expect(state.notices).toEqual([buildInstructionsNotice("keep A")]);
    expect(userNotices).toEqual([]);
  });

  it("compacts at 200K tokens", async () => {
    const { deps, turn, prompts } = setup({}, { context: 200_000 });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    expect(prompts[0]?.trim()).toBe("/compact");
  });

  it("follows the user's minimum: 150K compacts under a 100K minimum (docs/345-compaction-settings req 1)", async () => {
    const { deps, turn, prompts } = setup({}, { context: 150_000, minimum: 100_000 });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    expect(prompts[0]?.trim()).toBe("/compact");
  });

  it("follows the user's minimum: 300K does not compact under a 500K minimum, and the notice names it", async () => {
    const { deps, state, turn, prompts } = setup({}, { context: 300_000, minimum: 500_000 });
    await runRequestedCompaction(deps, turn);
    await flushTurn();
    expect(prompts).toHaveLength(0);
    expect(state.notices[0]).toContain("500,000");
  });

  it("re-checks the harness: one that can no longer compact never receives /compact (req 6)", async () => {
    const request = { instructions: "keep A", note: "start B" };
    const { deps, state, turn, prompts, userNotices } = setup(request, { agentId: "antigravity" });
    await runRequestedCompaction(deps, turn);
    await flushTurn();
    expect(prompts).toHaveLength(0);
    expect(state.request).toBeUndefined();
    expect(userNotices).toContain(MISSED_COMPACTION_NOTICE);
    // Nothing is lost: the note waits for the next turn.
    expect(state.notices).toHaveLength(1);
    expect(state.notices[0]).toContain(buildContinuationPrompt("start B"));
  });
});

describe("runRequestedCompaction — after the compaction", () => {
  it("with a note, the next turn is the continuation, carrying the instructions and the note (req 8, 9)", async () => {
    const { deps, turn, agents, prompts, compactFlags } = setup({ instructions: "keep A", note: "start B" });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    compacted(agents[0]);

    await waitForTurn(() => prompts.length === 2, "continuation spawn");
    expect(compactFlags[1]).toBeFalsy();
    expect(prompts[1]).toContain(buildInstructionsNotice("keep A"));
    expect(prompts[1]).toContain(buildContinuationPrompt("start B"));
  });

  it("continues from the compaction's result, before its process exits", async () => {
    const { deps, turn, agents, prompts } = setup({ note: "start B" });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    agents[0]?.emit("event", { type: "agent_result", status: "success", sessionId: "after" });

    await waitForTurn(() => prompts.length === 2, "continuation spawn");
    expect(prompts[1]).toContain("start B");
  });

  it("without a note, a message queued during the compaction runs next and takes the instructions (req 9)", async () => {
    const { deps, state, runner: r, turn, agents, prompts } = setup({ instructions: "keep A" });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    r.enqueue({ text: "USER NEXT", execution: "dispatched" } as QueuedMessage);
    compacted(agents[0]);

    await waitForTurn(() => prompts.length === 2, "user turn");
    expect(prompts[1]).toContain("USER NEXT");
    expect(prompts[1]).toContain(buildInstructionsNotice("keep A"));
    expect(state.notices).toHaveLength(0);
  });

  it("with a note, a message of the user's queued during the compaction runs ahead of the continuation (docs/329 req 2)", async () => {
    const { deps, runner: r, turn, agents, prompts } = setup({ note: "start B" });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    r.enqueue({ text: "USER NEXT", execution: "dispatched" } as QueuedMessage);
    compacted(agents[0]);

    await waitForTurn(() => prompts.length === 2, "next spawn");
    expect(prompts[1]).toContain("USER NEXT");
    expect(r.getQueueSnapshot().map((q) => q.text)).toEqual([buildContinuationPrompt("start B")]);
  });

  it("with a note, the continuation runs ahead of an automatic entry queued during the compaction", async () => {
    const { deps, runner: r, turn, agents, prompts } = setup({ note: "start B" });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    r.enqueue({ text: "CI FAILED", execution: "dispatched", automatic: true } as QueuedMessage);
    compacted(agents[0]);

    await waitForTurn(() => prompts.length === 2, "next spawn");
    expect(prompts[1]).toContain("start B");
    expect(r.getQueueSnapshot().map((q) => q.text)).toEqual(["CI FAILED"]);
  });

  it("a Stop on the requesting turn compacts but does not continue (req 10)", async () => {
    const { deps, state, runner: r, turn, prompts } = setup({ instructions: "keep A", note: "start B" });
    beginTurnSetup(r);
    noteUserStop(r);
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    expect(r.queueLength).toBe(0);
    expect(state.notices).toEqual([buildInstructionsNotice("keep A")]);
  });

  it("a Stop during the compaction ends the continuation, even when the stopped turn reports a result", async () => {
    const { deps, state, runner: r, turn, agents, prompts } = setup({ instructions: "keep A", note: "start B" });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    expect(r.queueLength).toBe(1);

    stopCompactionContinuation(deps.sessionManager, r);
    r.wasInterrupted = true;
    agents[0]?.emit("event", { type: "agent_result", status: "error", sessionId: "after", error: "interrupted" });
    agents[0]?.emit("done", 143);
    await flushTurn();
    await flushTurn();

    expect(prompts).toHaveLength(1);
    expect(r.queueLength).toBe(0);
    // The instructions still reach the user's next turn.
    expect(state.notices).toEqual([buildInstructionsNotice("keep A")]);
  });

  it("parks the note when the continuation never reaches the agent", async () => {
    const { deps, state, runner: r, turn, prompts } = setup({ note: "start B" });
    await runRequestedCompaction(deps, turn);
    await waitForTurn(() => prompts.length === 1, "compaction spawn");
    r.messageQueue[0]?.onTurnComplete?.(turnDropped("runner disposed"));
    expect(state.notices).toEqual([`[System] ${buildContinuationPrompt("start B")}`]);
  });
});
