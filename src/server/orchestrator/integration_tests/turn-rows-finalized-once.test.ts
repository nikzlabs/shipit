import { describe, it, expect, vi, afterEach } from "vitest";
import { SessionRunner } from "../session-runner.js";
import type { AgentId, WsServerMessage } from "../../shared/types.js";
import { ChatHistoryManager, type PersistedMessage } from "../chat-history.js";
import { DatabaseManager } from "../../shared/database.js";
import { emitChatCard } from "../chat-card-persistence.js";
import {
  testDispatch,
  makeDispatchTurnDeps,
  flushTurn,
  waitForTurn,
  type FakeAgent,
} from "./dispatch-test-helpers.js";

// planning#645: one attempt can end through several terminal events, and each used to
// rebuild the turn into history, so every row of an already-final turn was saved again.
const CARD: PersistedMessage = {
  role: "assistant",
  text: "",
  voiceNote: { id: "card-645", headline: "A side-channel card", kind: "authored", createdAt: "t" },
};

async function startTurn(opts: { healFails?: boolean } = {}): Promise<{
  runner: SessionRunner;
  agent: FakeAgent;
  agents: FakeAgent[];
  history: ChatHistoryManager;
}> {
  const history = new ChatHistoryManager(new DatabaseManager(":memory:"));
  const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
  const agents: FakeAgent[] = [];
  const { deps } = makeDispatchTurnDeps(agents, []);
  deps.listenerDeps.chatHistoryManager = history as never;
  if (opts.healFails) deps.ensureAgentTokenFresh = vi.fn().mockResolvedValue(false);
  runner.setSystemTurnDeps(deps);
  runner.dispatch(testDispatch({ text: "do work" }));
  await waitForTurn(() => agents[0]?.run.mock.calls.length === 1, "agent run");
  return { runner, agent: agents[0]!, agents, history };
}

function postCard(runner: SessionRunner, history: ChatHistoryManager): void {
  emitChatCard(
    runner,
    { type: "voice_note", sessionId: "s1", ...CARD.voiceNote! } as WsServerMessage,
    CARD,
    { chatHistoryManager: history, sessionId: "s1" },
  );
}

async function settle(runner: SessionRunner): Promise<void> {
  await waitForTurn(() => !runner.running, "turn finished");
  for (let i = 0; i < 20; i++) await flushTurn();
}

const cards = (history: ChatHistoryManager) => history.load("s1").filter((m) => m.voiceNote?.id === "card-645");

describe("a turn's rows are saved once, however many terminal events end it (planning#645)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a card posted before the agent fails sign-in is saved once when the agent also reports a result", async () => {
    const { runner, agent, history } = await startTurn();
    postCard(runner, history);

    agent.emit("auth_required");
    agent.emit("event", { type: "agent_result", status: "error", sessionId: "cli", error: "Not logged in" });
    agent.emit("done", 0);
    await settle(runner);

    expect(cards(history)).toHaveLength(1);
    expect(cards(history)[0]!.inProgress).toBeUndefined();
    runner.dispose({ force: true });
  });

  it.each([
    ["sign-in is refused", {}, (agent: FakeAgent) => { agent.emit("auth_required"); }],
    ["the heal fails and a queued turn runs", { healFails: true, queued: true }, (agent: FakeAgent) => {
      agent.emit("auth_required");
      agent.emit("done", 0);
    }],
  ])("an error is saved once, and a replay of it names its row: %s", async (_name, opts: { healFails?: boolean; queued?: boolean }, fail) => {
    const { runner, agent, agents, history } = await startTurn(opts);
    if (opts.queued) runner.dispatch(testDispatch({ text: "next message" }));
    fail(agent);
    await waitForTurn(() => history.load("s1").some((m) => m.isError), "error row");
    if (opts.queued) await waitForTurn(() => agents[1]?.run.mock.calls.length === 1, "queued turn run");
    for (let i = 0; i < 20; i++) await flushTurn();

    const replayed = runner.getTurnEventBuffer().slice(runner.lastPersistedBufferIndex).filter((m) => m.type === "error");
    const saved = history.load("s1").filter((m) => m.isError);
    expect(saved.map((m) => m.noticeId)).toEqual([expect.any(String)]);
    // The error came before the queued turn, so that turn's events do not hold it.
    expect(replayed.map((event) => event.id)).toEqual(opts.queued ? [] : saved.map((m) => m.noticeId));
    runner.dispose({ force: true });
  });

  it("a card is saved once when the killed agent reports a process error before the failed heal surfaces", async () => {
    const { runner, agent, history } = await startTurn({ healFails: true });
    postCard(runner, history);

    agent.emit("auth_required");
    agent.emit("error", new Error("worker request aborted"));
    agent.emit("done", 1);
    await settle(runner);

    expect(cards(history)).toHaveLength(1);
    const rows = history.load("s1");
    const authError = rows.findIndex((m) => m.isError && m.text.includes("not authenticated"));
    expect(authError).toBeGreaterThan(rows.findIndex((m) => m.voiceNote?.id === "card-645"));
    runner.dispose({ force: true });
  });

  it("a process error that reaches viewers names its saved row", async () => {
    const { runner, agent, history } = await startTurn();
    const errors: WsServerMessage[] = [];
    runner.on("message", (m: WsServerMessage) => { if (m.type === "error") errors.push(m); });

    agent.emit("error", new Error("worker gone"));
    await settle(runner);

    const saved = history.load("s1").filter((m) => m.isError);
    expect(saved).toMatchObject([{ text: "Error: worker gone", noticeId: expect.any(String) }]);
    expect(errors).toMatchObject([{ message: "Agent process error: worker gone", id: saved[0].noticeId }]);
    runner.dispose({ force: true });
  });

  it("a tool result that arrives after the result does not save the turn again", async () => {
    const { runner, agent, history } = await startTurn();
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Partial output" }] });
    postCard(runner, history);

    agent.emit("event", { type: "agent_result", status: "error", sessionId: "cli", error: "API Error: 500" });
    agent.emit("event", { type: "agent_tool_result", content: [{ type: "tool_result", tool_use_id: "t1", content: "late" }] });
    agent.emit("error", new Error("process exited"));
    agent.emit("done", 1);
    await settle(runner);

    const rows = history.load("s1");
    expect(rows.filter((m) => m.text === "Partial output")).toHaveLength(1);
    expect(cards(history)).toHaveLength(1);
    expect(rows.every((m) => !m.inProgress)).toBe(true);
    runner.dispose({ force: true });
  });

  it("a failed heal that starts a queued turn leaves the queued turn's rows its own", async () => {
    const { runner, agent, agents, history } = await startTurn({ healFails: true });
    postCard(runner, history);
    runner.dispatch(testDispatch({ text: "next message" }));

    agent.emit("auth_required");
    agent.emit("done", 0);
    await waitForTurn(() => agents[1]?.run.mock.calls.length === 1, "queued turn run");
    for (let i = 0; i < 20; i++) await flushTurn();
    agents[1]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Queued turn answer" }] });
    agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    agents[1]!.emit("done", 0);
    await settle(runner);

    const rows = history.load("s1");
    expect(cards(history)).toHaveLength(1);
    expect(rows.filter((m) => m.text === "Queued turn answer")).toHaveLength(1);
    expect(rows.filter((m) => m.isError && m.text.includes("not authenticated"))).toHaveLength(1);
    expect(rows.every((m) => !m.inProgress)).toBe(true);
    runner.dispose({ force: true });
  });

  it("a process death that reports both a result and an error saves the partial output once", async () => {
    const { runner, agent, history } = await startTurn();
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Partial output" }] });
    postCard(runner, history);

    agent.emit("event", { type: "agent_result", status: "error", sessionId: "cli", error: "API Error: 500" });
    agent.emit("error", new Error("process exited"));
    agent.emit("done", 1);
    await settle(runner);

    const rows = history.load("s1");
    expect(rows.filter((m) => m.text === "Partial output")).toHaveLength(1);
    expect(cards(history)).toHaveLength(1);
    runner.dispose({ force: true });
  });
});
