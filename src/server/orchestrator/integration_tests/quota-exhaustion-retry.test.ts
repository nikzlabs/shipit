import { describe, it, expect, vi, afterEach } from "vitest";
import { SessionRunner } from "../session-runner.js";
import type { AgentId } from "../../shared/types.js";
import { ProviderRouteUnavailableError } from "../provider-route-preflight.js";
import { recordSteeredMessage } from "../ws-handlers/agent-message-builder.js";
import {
  makeDispatchTurnDeps,
  flushTurn,
  testDispatch,
  waitForTurn as waitFor,
  type FakeAgent,
} from "./dispatch-test-helpers.js";
import { allRefusedMessage } from "../turn-executor.js";
import { buildAccountFailoverNote, buildParkedFailoverNotice } from "../account-failover-note.js";
import type { TurnOutcome } from "../turn-settlement.js";
import { SessionManager } from "../sessions.js";
import { createTestDatabaseManager } from "./test-helpers.js";

function setup() {
  const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
  const agents: FakeAgent[] = [];
  const { deps } = makeDispatchTurnDeps(agents, []);
  const prepareAgentEnv = vi.fn().mockResolvedValue(undefined);
  const persistUserRow = vi.fn();
  const appendPendingAgentNotice = vi.fn();
  const autoCommit = deps.autoCommit as unknown as ReturnType<typeof vi.fn>;
  deps.prepareAgentEnv = prepareAgentEnv;
  deps.listenerDeps.sessionManager.appendPendingAgentNotice = appendPendingAgentNotice;
  deps.listenerDeps.chatHistoryManager.append = persistUserRow;
  deps.buildRunParams = vi.fn(async (_sessionId: string, _agentId: AgentId, prompt: string) => ({ prompt, cwd: "/tmp/s1" }));
  deps.routeLabel = (routeId: string) => ROUTE_LABELS[routeId];
  runner.setSystemTurnDeps(deps);
  return { runner, agents, deps, prepareAgentEnv, persistUserRow, autoCommit, appendPendingAgentNotice };
}

function findErrorRow(persistUserRow: ReturnType<typeof vi.fn>): { text?: string; isError?: boolean } | undefined {
  return persistUserRow.mock.calls
    .map((call) => call[1] as { text?: string; isError?: boolean } | undefined)
    .find((row) => row?.isError === true);
}

/** What each attempt's agent was started with. */
function runPrompts(agents: FakeAgent[]): (string | undefined)[] {
  return agents.map((agent) => (agent.run.mock.calls[0]?.[0] as { prompt?: string } | undefined)?.prompt);
}

const ROUTE_LABELS: Record<string, string> = {
  "acct-1": "Personal",
  "acct-2": "Work",
};

function selectionOverTwoAccounts(prepareAgentEnv: ReturnType<typeof vi.fn>): void {
  prepareAgentEnv.mockImplementation(
    async (_sessionId: string, _agentId: AgentId, opts?: { excludeRouteIds?: readonly string[] }) => {
      const excluded = opts?.excludeRouteIds ?? [];
      const next = Object.keys(ROUTE_LABELS).find((id) => !excluded.includes(id));
      if (!next) {
        throw new ProviderRouteUnavailableError("claude" as AgentId, {
          reason: "all_exhausted",
          earliestResetAt: null,
        });
      }
      return { turnRoute: { kind: "account" as const, id: next } };
    },
  );
}

const QUOTA_ERROR = "You've hit Claude's 5h usage limit. It resets at 2099-01-01T00:00:00.000Z.";
// Captured CLI notice, delivered as assistant text.
const QUOTA_NOTICE_TEXT = "You've hit your session limit · resets 5:10pm (UTC)";

describe("same-turn quota failover (docs/150-multiple-provider-subscriptions req 14)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("preserves quota details when the attempt ledger also contains an auth failure", () => {
    const message = allRefusedMessage([
      {
        routeId: "acct-1",
        label: "Personal",
        providerMessage: QUOTA_ERROR,
        resetAt: "2099-01-01T00:00:00.000Z",
        failureKind: "quota",
      },
      {
        routeId: "acct-2",
        label: "Work",
        providerMessage: "Authentication failed",
        resetAt: null,
        failureKind: "auth",
      },
    ]);

    expect(message).toContain("Personal");
    expect(message).toContain(QUOTA_ERROR);
    expect(message).toContain("2099-01-01T00:00:00.000Z");
    expect(message).toContain("Authentication failed for: Work");
    expect(message).not.toContain("Authentication failed for: Personal");
  });

  it("re-runs the turn once on a fresh agent when the provider reports exhaustion", async () => {
    const { runner, agents, prepareAgentEnv } = setup();

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });

    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "retry agent run");
    expect(agents[0]!.kill).toHaveBeenCalled();
    expect(prepareAgentEnv).toHaveBeenCalledTimes(2);

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");

    runner.dispose({ force: true });
  });

  it("queues a message the refused agent never read, when the refusal is a process error", async () => {
    const { runner, agents } = setup();
    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");
    recordSteeredMessage(runner, "unread", { assembledPrompt: "unread" });

    agents[0]!.emit("error", new Error(QUOTA_ERROR));
    await waitFor(() => agents[1]?.run.mock.calls.length === 1, "retry agent run");

    expect(runPrompts(agents)[1]).toContain("do work");
    expect(runner.messageQueue.map((m) => m.text)).toEqual(["unread"]);
    runner.dispose({ force: true });
  });

  it("starts the retry in the turn's permission mode", async () => {
    const { runner, agents, deps } = setup();
    deps.buildRunParams = vi.fn(async (_s: string, _a: AgentId, prompt: string, _route, opts) => ({
      prompt, cwd: "/tmp/s1", ...(opts?.permissionMode ? { permissionMode: opts.permissionMode } : {}),
    }));
    runner.dispatch(testDispatch({ text: "do work", permissionMode: "plan" }));
    await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");
    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    await waitFor(() => agents[1]?.run.mock.calls.length === 1, "retry agent run");
    expect(agents.map((a) => (a.run.mock.calls[0]![0] as { permissionMode?: string }).permissionMode)).toEqual(["plan", "plan"]);
    runner.dispose({ force: true });
  });

  it("keeps the mark of a release card the first attempt raised (docs/322 req 9)", async () => {
    const dbManager = createTestDatabaseManager();
    const answerHold = new SessionManager(dbManager);
    answerHold.track("s1");
    const { runner, agents, deps } = setup();
    deps.answerHold = answerHold;

    runner.dispatch(testDispatch({ text: "cut an rc" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");
    // What the release/prepare route does when it proposes an rc.
    answerHold.setAwaitingAnswer("s1", true);
    runner.dispatch(testDispatch({ text: "CI failed: fix it.", automatic: true }), { whenBusy: "queue" });
    expect(answerHold.heldTurns("s1")).toHaveLength(1);
    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });

    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "retry agent run");
    expect(runner.queueLength).toBe(0);
    expect(answerHold.heldTurns("s1")).toHaveLength(1);
    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");
    expect(answerHold.isAwaitingAnswer("s1")).toBe(true);

    // This time the agent read the user's reply to the card before the account ran out.
    runner.dispatch(testDispatch({ text: "cut another rc" }));
    await waitFor(() => agents.length === 3 && agents[2]!.run.mock.calls.length === 1, "second turn's agent");
    answerHold.setAwaitingAnswer("s1", true);
    runner.steeredMessages = [{ afterGroupIndex: 0, text: "Cancel the rc", delivered: true }];
    agents[2]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    await waitFor(() => agents.length === 4 && agents[3]!.run.mock.calls.length === 1, "its retry");
    expect(answerHold.isAwaitingAnswer("s1")).toBe(false);

    runner.dispose({ force: true });
    dbManager.close();
  });

  it("keeps the mark of a release card through a retry of an attempt without output (docs/322 req 9)", async () => {
    const dbManager = createTestDatabaseManager();
    const answerHold = new SessionManager(dbManager);
    answerHold.track("s1");
    const { runner, agents, deps } = setup();
    deps.answerHold = answerHold;

    runner.dispatch(testDispatch({ text: "cut an rc" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");
    answerHold.setAwaitingAnswer("s1", true);
    agents[0]!.emit("done", 1);
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "retry agent run");
    expect(answerHold.isAwaitingAnswer("s1")).toBe(true);

    runner.dispose({ force: true });
    dbManager.close();
  });

  it("tries each account once, then fails with the ledger-built all-refused report (docs/260-turn-level-account-routing reqs 6, 12)", async () => {
    const { runner, agents, prepareAgentEnv, persistUserRow } = setup();
    selectionOverTwoAccounts(prepareAgentEnv);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "second account's attempt");
    expect(prepareAgentEnv.mock.calls[1]?.[2]?.excludeRouteIds).toEqual(["acct-1"]);

    agents[1]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");

    expect(agents).toHaveLength(3);
    expect(agents[2]!.run).not.toHaveBeenCalled();
    expect(prepareAgentEnv.mock.calls[2]?.[2]?.excludeRouteIds).toEqual(["acct-1", "acct-2"]);

    const errorRow = findErrorRow(persistUserRow);
    expect(errorRow?.text).toContain("Every connected account refused this turn for quota");
    expect(errorRow?.text).toContain("Personal");
    expect(errorRow?.text).toContain("Work");
    expect(errorRow?.text).toContain("resets at 2099-01-01T00:00:00.000Z");
    expect(errorRow?.text).toContain("usage limit");
    expect(runner.lastTurnErrored).toBe(true);

    runner.dispose({ force: true });
  });

  it("settles a turn that every account refused with the resets they stated, so its owner can wait (docs/306-quota-continuation)", async () => {
    const { runner, agents, prepareAgentEnv } = setup();
    selectionOverTwoAccounts(prepareAgentEnv);
    const outcomes: TurnOutcome[] = [];

    runner.dispatch(testDispatch({ text: "do work", onTurnComplete: (outcome) => outcomes.push(outcome) }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");
    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "second account's attempt");
    agents[1]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => outcomes.length === 1, "settlement");

    expect(outcomes[0]).toMatchObject({
      status: "errored",
      quotaRefused: { resetsAt: ["2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z"] },
    });
    runner.dispose({ force: true });
  });

  it("does not ask the user to send again a message that ShipIt started (docs/306-quota-continuation req 3)", async () => {
    const { runner, agents, prepareAgentEnv, persistUserRow } = setup();
    selectionOverTwoAccounts(prepareAgentEnv);

    runner.dispatch(testDispatch({ text: "Your PR merged", automatic: true }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");
    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "second account's attempt");
    agents[1]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");

    const errorRow = findErrorRow(persistUserRow);
    expect(errorRow?.text).toContain("Every connected account refused this turn for quota");
    expect(errorRow?.text).not.toMatch(/send this message again|resend/i);
    expect(allRefusedMessage([
      { routeId: "acct-2", label: "Work", providerMessage: "Authentication failed", resetAt: null, failureKind: "auth" },
    ], { automatic: true })).not.toMatch(/resend/i);
    runner.dispose({ force: true });
  });

  it("does not call a turn quota-refused when no account was there to refuse it", async () => {
    const { runner, prepareAgentEnv } = setup();
    prepareAgentEnv.mockRejectedValue(
      new ProviderRouteUnavailableError("claude" as AgentId, { reason: "all_exhausted", earliestResetAt: null }),
    );
    const outcomes: TurnOutcome[] = [];

    runner.dispatch(testDispatch({ text: "do work", onTurnComplete: (outcome) => outcomes.push(outcome) }));
    await waitFor(() => outcomes.length === 1, "settlement");

    expect(outcomes[0]?.status).toBe("errored");
    expect(outcomes[0]?.quotaRefused).toBeUndefined();
    runner.dispose({ force: true });
  });

  it("adds no transcript row and no echo for a prompt that an earlier attempt showed (docs/306-quota-continuation)", async () => {
    const { runner, agents, deps, persistUserRow } = setup();
    const emitted = vi.spyOn(runner, "emitMessage");

    runner.dispatch(testDispatch({ text: "do work", promptShown: true }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "agent run");
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");

    expect(vi.mocked(deps.buildRunParams).mock.calls[0]?.[2]).toContain("do work");
    const userRows = persistUserRow.mock.calls.filter((call) => (call[1] as { role?: string }).role === "user");
    expect(userRows).toEqual([]);
    expect(emitted.mock.calls.some(([message]) => message.type === "system_user_message")).toBe(false);
    runner.dispose({ force: true });
  });

  it("does not signal idle before the errored turn's post-turn commit has run", async () => {
    const { runner, agents, autoCommit } = setup();

    let committedWhenIdle: number | null = null;
    runner.on("idle", () => { committedWhenIdle = autoCommit.mock.calls.length; });

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "retry agent run");

    agents[1]!.emit("error", new Error("turn blocked: no eligible account"));
    await waitFor(() => committedWhenIdle !== null, "idle signal");

    expect(committedWhenIdle).toBeGreaterThan(0);

    runner.dispose({ force: true });
  });

  it("retries when the limit arrives as assistant text on a success turn", async () => {
    const { runner, agents, prepareAgentEnv, autoCommit } = setup();

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: QUOTA_NOTICE_TEXT }],
    });
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });

    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "retry agent run");
    expect(agents[0]!.kill).toHaveBeenCalled();
    expect(prepareAgentEnv).toHaveBeenCalledTimes(2);
    expect(autoCommit).not.toHaveBeenCalled();

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");

    runner.dispose({ force: true });
  });

  it("ends errored on the all-refused report, not successful, when every account hits the limit in text (docs/260-turn-level-account-routing req 6)", async () => {
    const { runner, agents, prepareAgentEnv, persistUserRow } = setup();
    selectionOverTwoAccounts(prepareAgentEnv);

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: QUOTA_NOTICE_TEXT }],
    });
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "second account's attempt");

    agents[1]!.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: QUOTA_NOTICE_TEXT }],
    });
    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");

    expect(agents).toHaveLength(3);
    expect(agents[2]!.run).not.toHaveBeenCalled();
    expect(runner.lastTurnErrored).toBe(true);
    const errorRow = findErrorRow(persistUserRow);
    expect(errorRow?.text).toContain("Every connected account refused this turn for quota");
    expect(errorRow?.text).toContain(QUOTA_NOTICE_TEXT);

    runner.dispose({ force: true });
  });

  it("does not retry a successful turn whose text merely mentions limits", async () => {
    const { runner, agents } = setup();

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("event", {
      type: "agent_assistant",
      content: [{
        type: "text",
        text: "The Vercel deploy failed because your account is out of credits; add funds and retry.",
      }],
    });
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");

    expect(agents).toHaveLength(1);
    expect(runner.lastTurnErrored).toBe(false);

    runner.dispose({ force: true });
  });

  it("does not retry an error that is not quota exhaustion", async () => {
    const { runner, agents } = setup();

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("event", { type: "agent_result", error: "API Error: 500", sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");

    expect(agents).toHaveLength(1);

    runner.dispose({ force: true });
  });

  // planning#712 — the retry's own turn start clears the task list (planning#710), so the note
  // must have read it before.
  for (const streaming of [true, false]) {
    it(`names the refused process's background tasks in a note before the replayed prompt (${streaming ? "streaming" : "one-shot"})`, async () => {
      const { runner, agents, deps } = setup();
      if (streaming) deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });

      runner.dispatch(testDispatch({ text: "do work" }));
      await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");
      agents[0]!.emit("event", { type: "agent_background_tasks", tasks: [{ id: "t1", description: "npm run e2e" }] });
      agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
      await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "retry agent run");

      const prompts = runPrompts(agents);
      expect(prompts[0]).not.toContain(buildAccountFailoverNote([]));
      expect(prompts[1]).toBe(`${buildAccountFailoverNote(["npm run e2e"])}\n\n${prompts[0]}`);
      expect(runner.backgroundWorkDescriptions).toEqual([]);

      agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
      agents[1]!.emit("done", 0);
      await waitFor(() => !runner.running, "turn finished");
      runner.dispose({ force: true });
    });
  }

  // One note per attempt, never two stacked. Its tasks are carried on until a CLI echoes the
  // note back: before that, the conversation the next attempt resumes may not hold it.
  for (const [label, echoed, named] of [
    ["carries the earlier tasks when the refused attempt's CLI never echoed its note", false, ["first job", "second job"]],
    ["names only the newest tasks once the CLI has echoed the earlier note", true, ["second job"]],
  ] as const) {
    it(label, async () => {
      const { runner, agents, deps } = setup();
      deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });

      runner.dispatch(testDispatch({ text: "do work" }));
      await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");
      agents[0]!.emit("event", { type: "agent_background_tasks", tasks: [{ id: "t1", description: "first job" }] });
      agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
      await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "second attempt");
      if (echoed) agents[1]!.emit("event", { type: "agent_user_replay", text: runPrompts(agents)[1] });
      agents[1]!.emit("event", { type: "agent_background_tasks", tasks: [{ id: "t2", description: "second job" }] });
      agents[1]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
      await waitFor(() => agents.length === 3 && agents[2]!.run.mock.calls.length === 1, "third attempt");

      const prompts = runPrompts(agents);
      expect(prompts[2]).toBe(`${buildAccountFailoverNote(named)}\n\n${prompts[0]}`);

      agents[2]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
      agents[2]!.emit("done", 0);
      await waitFor(() => !runner.running, "turn finished");
      runner.dispose({ force: true });
    });
  }

  it("swaps the current status card into the replayed prompt behind the note (docs/303 req 35)", async () => {
    const { runner, agents, deps } = setup();
    let card = "<session_status_card>before</session_status_card>";
    deps.sessionStatusContext = () => card;

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");
    card = "<session_status_card>after</session_status_card>";
    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "retry agent run");

    const prompts = runPrompts(agents);
    expect(prompts[0]).toContain("before");
    expect(prompts[1]).toBe(
      `${buildAccountFailoverNote([])}\n\n${prompts[0]!.replace("before", "after")}`,
    );

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");
    runner.dispose({ force: true });
  });

  // docs/299-native-command-prompt — text after a command lands in its argument, so the note waits.
  it("replays a command alone and parks the note for the next turn", async () => {
    const { runner, agents, appendPendingAgentNotice } = setup();

    runner.dispatch(testDispatch({ text: "/code-review high" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");
    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "retry agent run");

    const prompts = runPrompts(agents);
    expect(prompts[0]).toBe("/code-review high");
    expect(prompts[1]).toBe("/code-review high");
    expect(appendPendingAgentNotice).toHaveBeenCalledWith("s1", buildParkedFailoverNotice([]));

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");
    runner.dispose({ force: true });
  });

  it("leaves a compaction's prompt whole and parks the note for the next turn", async () => {
    const { runner, agents, deps, appendPendingAgentNotice } = setup();
    deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });

    runner.dispatch(testDispatch({ text: "/compact" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");
    agents[0]!.emit("event", { type: "agent_background_tasks", tasks: [{ id: "t1", description: "npm run e2e" }] });
    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "retry agent run");

    const prompts = runPrompts(agents);
    expect(prompts[0]).toBe("/compact");
    expect(prompts[1]).toBe(prompts[0]);
    expect(appendPendingAgentNotice).toHaveBeenCalledWith("s1", buildParkedFailoverNotice(["npm run e2e"]));

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");
    runner.dispose({ force: true });
  });

  it("leaves drain and commit to the retry, not the exhausted attempt", async () => {
    const { runner, agents, autoCommit } = setup();

    runner.dispatch(testDispatch({ text: "do work" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "first agent run");

    agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);
    await waitFor(() => agents.length === 2 && agents[1]!.run.mock.calls.length === 1, "retry agent run");

    expect(autoCommit).not.toHaveBeenCalled();
    expect(runner.running).toBe(true);

    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.running, "turn finished");
    // The commit can finish after running clears.
    await waitFor(() => autoCommit.mock.calls.length > 0, "retry committed");

    runner.dispose({ force: true });
  });

  describe("when the retry cannot start", () => {
    /** The next process fails: it cannot be made, or the setup of its turn throws. */
    function setupFailingRetry(opts: { streaming: boolean; failure?: "factory" | "setup" }) {
      const context = setup();
      const { agents, deps, autoCommit } = context;
      vi.spyOn(console, "error").mockImplementation(() => {});
      if (opts.streaming) deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
      const createAgent = deps.agentFactory;
      deps.agentFactory = (agentId) => {
        const attempt = agents.length;
        if (attempt === 1 && opts.failure !== "setup") {
          deps.agentFactory = createAgent;
          throw new Error("no agent for the retry");
        }
        const agent = createAgent(agentId);
        if (attempt === 1) {
          const on = agents[1]!.on.bind(agents[1]);
          agents[1]!.on = ((event: string, listener: (...args: unknown[]) => void) => {
            if (event === "superseded") throw new Error("the retry's setup failed");
            return on(event, listener);
          }) as FakeAgent["on"];
        }
        return agent;
      };
      const commits = { done: 0 };
      const commitResult = (autoCommit.getMockImplementation() as () => Promise<unknown>);
      autoCommit.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        commits.done += 1;
        return commitResult();
      });
      const outcomes: TurnOutcome[] = [];
      const start = async () => {
        context.runner.dispatch(testDispatch({ text: "do work", onTurnComplete: (outcome) => outcomes.push(outcome) }));
        await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");
      };
      return { ...context, commits, outcomes, start };
    }

    function refuse(agent: FakeAgent, via: "error result" | "notice text" | "process error"): void {
      if (via === "process error") {
        agent.emit("error", new Error(QUOTA_ERROR));
      } else if (via === "error result") {
        agent.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" });
      } else {
        agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: QUOTA_NOTICE_TEXT }] });
        agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
      }
    }

    for (const streaming of [true, false]) {
      const mode = streaming ? "streaming" : "one-shot";
      for (const via of ["error result", "notice text", "process error"] as const) {
        it(`commits, then starts the queued message on a new process (${via}, ${mode})`, async () => {
          const { runner, agents, deps, commits, outcomes, start } = setupFailingRetry({ streaming });
          await start();
          runner.dispatch(testDispatch({ text: "queued work" }), { whenBusy: "queue" });
          const commitsAtQueuedTurn: number[] = [];
          deps.buildRunParams = vi.fn(async (_sessionId: string, _agentId: AgentId, prompt: string) => {
            commitsAtQueuedTurn.push(commits.done);
            return { prompt, cwd: "/tmp/s1" };
          });

          refuse(agents[0]!, via);
          agents[0]!.emit("done", 0);

          await waitFor(() => agents[1]?.run.mock.calls.length === 1, "queued turn on a new process");
          expect(runPrompts(agents)[1]).toContain("queued work");
          expect(commitsAtQueuedTurn).toEqual([1]);
          await waitFor(() => outcomes.length === 1, "settlement");
          expect(outcomes[0]?.status).toBe("errored");
          expect(runner.running).toBe(true);
          runner.dispose({ force: true });
        });
      }

      it(`commits and settles with an empty queue, and a late error starts nothing (${mode})`, async () => {
        const { runner, agents, deps, commits, outcomes, start } = setupFailingRetry({ streaming });
        await start();
        const commitsAtIdle: number[] = [];
        const finishedAtIdle: number[] = [];
        const finished = () => vi.mocked(deps.listenerDeps.sseBroadcast).mock.calls
          .filter(([event]) => event === "session_agent_finished").length;
        const finishedBefore = finished();
        runner.on("idle", () => {
          commitsAtIdle.push(commits.done);
          finishedAtIdle.push(finished() - finishedBefore);
        });

        refuse(agents[0]!, "error result");
        await waitFor(() => outcomes.length === 1 && !runner.agentBusy, "turn finished");
        expect(commits.done).toBe(1);
        expect(commitsAtIdle).toEqual([1]);

        agents[0]!.emit("error", new Error(QUOTA_ERROR));
        agents[0]!.emit("done", 1);
        for (let i = 0; i < 10; i += 1) await flushTurn();
        expect(agents).toHaveLength(1);
        expect(commits.done).toBe(1);
        expect(outcomes.map((outcome) => outcome.status)).toEqual(["errored"]);
        expect(finished()).toBe(finishedBefore + 1);
        expect(finishedAtIdle).toEqual([1]);
        expect(commitsAtIdle).toEqual([1]);
        runner.dispose({ force: true });
      });

      it(`does not send the queued message to a retry process whose setup failed (${mode})`, async () => {
        const { runner, agents, commits, start } = setupFailingRetry({ streaming, failure: "setup" });
        await start();
        runner.dispatch(testDispatch({ text: "queued work" }), { whenBusy: "queue" });

        refuse(agents[0]!, "error result");
        await waitFor(() => !runner.running, "the failure is handled");
        expect(runner.turnCommitPending).toBe(true);

        await waitFor(() => agents[2]?.run.mock.calls.length === 1, "queued turn on a new process");
        expect(runPrompts(agents)[2]).toContain("queued work");
        expect(agents[1]!.run).not.toHaveBeenCalled();
        expect(agents[1]!.sendUserMessage).not.toHaveBeenCalled();
        expect(commits.done).toBe(1);
        runner.dispose({ force: true });
      });
    }

    for (const streaming of [true, false]) {
      it(`starts the queued message when the retry ends in its own setup (${streaming ? "streaming" : "one-shot"})`, async () => {
        const { runner, agents, deps, prepareAgentEnv } = setup();
        if (streaming) deps.steerInputs = () => ({ liveSteering: true, steeringCapable: true });
        runner.dispatch(testDispatch({ text: "do work" }));
        await waitFor(() => agents[0]?.run.mock.calls.length === 1, "first agent run");
        runner.dispatch(testDispatch({ text: "queued work" }), { whenBusy: "queue" });
        prepareAgentEnv.mockImplementationOnce(() => { throw new Error("the environment is not ready"); });

        refuse(agents[0]!, "error result");

        await waitFor(() => agents[2]?.run.mock.calls.length === 1, "queued turn");
        expect(runPrompts(agents)[2]).toContain("queued work");
        await waitFor(() => !runner.turnCommitPending, "no hold is left");
        runner.dispose({ force: true });
      });

      it(`keeps a message sent during the failure waiting for the commit (${streaming ? "streaming" : "one-shot"})`, async () => {
        const { runner, agents, deps, commits, start } = setupFailingRetry({ streaming });
        await start();
        const commitsAtNewerTurn: number[] = [];
        deps.buildRunParams = vi.fn(async (_sessionId: string, _agentId: AgentId, prompt: string) => {
          commitsAtNewerTurn.push(commits.done);
          return { prompt, cwd: "/tmp/s1" };
        });

        refuse(agents[0]!, "error result");
        runner.dispatch(testDispatch({ text: "newer work" }));

        await waitFor(() => agents[1]?.run.mock.calls.length === 1, "the newer turn's run");
        expect(commitsAtNewerTurn).toEqual([1]);
        expect(runner.running).toBe(true);
        runner.dispose({ force: true });
      });
    }
  });
});
