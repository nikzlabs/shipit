import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { CredentialStore } from "../credential-store.js";
import { buildInboxNotice, INBOX_QUESTION_TURN_TEXT, INBOX_TURN_TEXT } from "../services/session-inbox-notice.js";
import { clearSessionReportRateLimits } from "../services/session-report.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
  createTestSession,
  recordSse,
  waitFor,
  waitForClaude,
} from "./test-helpers.js";
import { testDispatch } from "./dispatch-test-helpers.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import { turnTakesMessages } from "../turn-stop-request.js";
import type { SessionInfo } from "../../shared/types.js";

/**
 * docs/328-session-message-inbox, through the app: the report route, the turn that
 * ShipIt starts, the notice on a turn the user starts (`agent-execution.ts`), and the
 * read route. The rules themselves are in `services/session-inbox.test.ts`.
 */
describe("Integration: session message inbox", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let parentId: string;
  let childId: string;
  let agents: FakeClaudeProcess[];
  let credentialStore: CredentialStore;

  beforeEach(async () => {
    clearSessionReportRateLimits();
    agents = [];
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-inbox-"));
    sessionManager = new SessionManager(dbManager);
    credentialStore = createTestCredentialStore(tmpDir);

    app = await buildApp({
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => {
        const agent = new FakeClaudeProcess();
        agents.push(agent);
        return agent as unknown as never;
      },
      credentialStore,
      databaseManager: dbManager,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);

    parentId = (await createTestSession(sessionManager, tmpDir, "Coordinator")).sessionId;
    childId = (await createTestSession(sessionManager, tmpDir, "Parser slice")).sessionId;
    sessionManager.setParentSession(childId, parentId);
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* ignore */ }
  });

  const report = (body: string) =>
    app.inject({ method: "POST", url: `/api/sessions/${childId}/report`, payload: { body, severity: "warn" } });

  /** The child's pull request merges while the parent watches it. */
  const merge = async (prNumber = 7) => {
    sessionManager.setMergeWatch(childId, { parentSessionId: parentId, state: "armed", registeredAt: new Date().toISOString() });
    await app.mergeWatchManager!.handleChildPrTerminal({
      sessionId: childId,
      outcome: "merged",
      prNumber,
      prUrl: `https://github.com/o/r/pull/${prNumber}`,
      prTitle: "Parser",
      branch: "shipit/parser",
    });
    return { statusCode: 200 };
  };

  const readInbox = async (sessionId: string, all = false) =>
    (await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/inbox/read`, payload: { all } }))
      .json().messages as { id: number; text: string; from?: { sessionId: string; relation: string } }[];

  const agentRun = (index: number) => waitForClaude(() => agents[index] ?? null);

  function step(agent: FakeClaudeProcess, id: string): void {
    agent.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: id }, { type: "tool_use", id, name: "Bash", input: { command: "true" } }] },
    });
    agent.emit("event", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
  }

  async function finish(agent: FakeClaudeProcess): Promise<void> {
    agent.emit("event", { type: "result", subtype: "success", session_id: "agent-sid" });
    agent.emit("done", 0);
    await new Promise((r) => setTimeout(r, 100));
  }

  it("turns two reports to an idle parent into one turn, and one read returns both", async () => {
    const first = await report("The regen command deletes every catalog.");
    expect(first.statusCode).toBe(200);
    expect(first.json().recipients).toEqual([
      expect.objectContaining({ sessionId: parentId, woken: true, told: "started" }),
    ]);
    const agent = await agentRun(0);
    // The parent's turn runs now; the second report starts no second turn.
    expect((await report("It also resets the lock file.")).json().recipients[0].told).toBe("later");

    // The turn says that messages wait. Their text is in the inbox, not in the turn (req 1).
    expect(agent.lastPrompt).toContain(buildInboxNotice(1));
    expect(agent.lastPrompt.endsWith(INBOX_TURN_TEXT)).toBe(true);
    expect(agent.lastPrompt).not.toContain("The regen command deletes every catalog.");

    const read = await readInbox(parentId);
    expect(read.map((m) => m.from)).toEqual([
      { sessionId: childId, sessionTitle: "Parser slice", relation: "child" },
      { sessionId: childId, sessionTitle: "Parser slice", relation: "child" },
    ]);
    expect(read[0]!.text).toContain("The regen command deletes every catalog.");
    expect(read[1]!.text).toContain("It also resets the lock file.");
    expect(await readInbox(parentId)).toEqual([]);
    expect(await readInbox(parentId, true)).toHaveLength(2);

    await finish(agent);
    expect(agents.filter((a) => a.runCalled)).toHaveLength(1);
    // The user still has a card for each report in the parent's transcript.
    expect(app.chatHistoryManager.load(parentId).filter((m) => m.sessionReport)).toHaveLength(2);
  });

  it("gives a parent that was busy with the user's turn one turn when that turn ends", async () => {
    const client = await TestClient.connect(port, parentId);
    await client.receive();
    client.send({ type: "send_message", text: "Refactor the parser." });
    const usersTurn = await agentRun(0);

    expect((await report("Found during your refactor.")).json().recipients[0].told).toBe("later");
    expect((await report("And one more thing.")).json().recipients[0].told).toBe("later");
    expect(usersTurn.lastPrompt).toBe("Refactor the parser.");

    await finish(usersTurn);
    const inboxTurn = await agentRun(1);
    client.close();

    expect(inboxTurn.lastPrompt).toContain(buildInboxNotice(2));
    expect(inboxTurn.lastPrompt.endsWith(INBOX_TURN_TEXT)).toBe(true);
    await finish(inboxTurn);
    expect(agents.filter((a) => a.runCalled)).toHaveLength(2);
  });

  it.each([
    { kind: "report", recipient: () => parentId, send: () => report("Found on the way.") },
    {
      kind: "message",
      recipient: () => childId,
      send: () => app.inject({
        method: "POST",
        url: `/api/sessions/${parentId}/children/${childId}/message`,
        payload: { text: "Found on the way." },
      }),
    },
    { kind: "child-merged", recipient: () => parentId, send: merge },
  ])("a $kind card keeps its place in the history after a reload, during a turn and after it (docs/191-card-persist-on-emit)", async ({ recipient, send }) => {
    const sessionId = recipient();
    const rows = async () => {
      const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/history` });
      return (res.json() as { messages: { role: string; text: string; sessionReport?: unknown; childMerged?: unknown }[] }).messages
        .map((m) => (m.sessionReport || m.childMerged ? "card" : m.role === "user" ? "user" : m.text));
    };

    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    client.send({ type: "send_message", text: "Refactor the parser." });
    const turn = await agentRun(0);
    turn.initSession("agent-sid");
    step(turn, "before");
    expect((await send()).statusCode).toBe(200);
    expect(await rows()).toEqual(["user", "before", "card"]);
    step(turn, "after");
    expect(await rows()).toEqual(["user", "before", "card", "after"]);

    await finish(turn);
    const inboxTurn = await agentRun(1);
    await finish(inboxTurn);
    client.close();
    expect(await rows()).toEqual(["user", "before", "card", "after", "user"]);

    // An idle runner still holds its last turn.
    const runner = app.runnerRegistry.get(sessionId)!;
    await waitFor(() => !runner.agentBusy, "the inbox turn settled");
    expect((await send()).statusCode).toBe(200);
    const nextTurn = await agentRun(2);
    step(nextTurn, "next");
    await finish(nextTurn);
    expect(await rows()).toEqual(["user", "before", "card", "after", "user", "card", "user", "next"]);
  });

  it("a report and then a child-merged card in one turn keep their order after a reload", async () => {
    const client = await TestClient.connect(port, parentId);
    await client.receive();
    client.send({ type: "send_message", text: "Refactor the parser." });
    const turn = await agentRun(0);
    turn.initSession("agent-sid");
    step(turn, "before");
    await report("The PR is ready.");
    await merge();
    step(turn, "after");
    await readInbox(parentId);
    await finish(turn);
    client.close();

    const res = await app.inject({ method: "GET", url: `/api/sessions/${parentId}/history` });
    const { messages } = res.json() as { messages: { text: string; sessionReport?: unknown; childMerged?: unknown }[] };
    expect(messages.map((m) => (m.sessionReport ? "report" : m.childMerged ? "merged" : m.text)))
      .toEqual(["Refactor the parser.", "before", "report", "merged", "after"]);
  });

  it("a card stays before the notice that it steers into the running turn, after a reload too (docs/191-card-persist-on-emit)", async () => {
    credentialStore.setLiveSteering(true);
    const order = async () => {
      const res = await app.inject({ method: "GET", url: `/api/sessions/${parentId}/history` });
      return (res.json() as { messages: { text: string; sessionReport?: unknown }[] }).messages
        .map((m) => (m.sessionReport ? "card" : m.text));
    };
    const client = await TestClient.connect(port, parentId);
    await client.receive();
    client.send({ type: "send_message", text: "Refactor the parser." });
    const turn = await agentRun(0);
    turn.initSession("agent-sid");
    const runner = app.runnerRegistry.get(parentId)!;
    await waitFor(() => turnTakesMessages(runner), "the agent has the prompt");
    step(turn, "On it.");

    expect((await report("Found on the way.")).json().recipients[0].told).toBe("steered");
    const notice = runner.steeredMessages[0]!;
    await readInbox(parentId);
    turn.emit("event", { type: "agent_user_replay", text: notice.assembledPrompt! });
    turn.emit("event", { type: "assistant", message: { content: [{ type: "text", text: "Done." }] } });
    await finish(turn);
    client.close();

    expect(await order()).toEqual(["Refactor the parser.", "On it.", "card", notice.text, "Done."]);
  });

  it.each([{ steering: false }, { steering: true }])("a card does not stop the retry of an agent that exits before any output, and survives it (live steering: $steering)", async ({ steering }) => {
    credentialStore.setLiveSteering(steering);
    await report("Starts the turn.");
    const first = await agentRun(0);
    const runner = app.runnerRegistry.get(parentId)!;
    if (steering) await waitFor(() => turnTakesMessages(runner), "the agent has the prompt");
    await report("Arrives in the turn.");
    await report("So does this one.");
    await merge();
    first.emit("done", 1);
    const retry = await agentRun(1);
    // A reload now gets an empty snapshot of the retry, which replaces the rows in progress.
    expect(app.chatHistoryManager.load(parentId).filter((m) => m.inProgress)).toEqual([]);
    await readInbox(parentId);
    retry.emit("event", { type: "assistant", message: { content: [{ type: "text", text: "Read them." }] } });
    await finish(retry);

    const rows = app.chatHistoryManager.load(parentId);
    expect(rows.flatMap((m) => m.sessionReport?.body ?? [])).toEqual(["Starts the turn.", "Arrives in the turn.", "So does this one."]);
    expect(rows.filter((m) => m.childMerged)).toHaveLength(1);
    expect(rows.at(-1)!.text).toBe("Read them.");
    expect(rows.filter((m) => m.isError)).toEqual([]);
  });

  it.each([{ steering: false }, { steering: true }])("a card in a turn that the agent began itself survives when the agent exits without a result (live steering: $steering)", async ({ steering }) => {
    credentialStore.setLiveSteering(steering);
    const client = await TestClient.connect(port, parentId);
    await client.receive();
    client.send({ type: "send_message", text: "Refactor the parser." });
    const agent = await agentRun(0);
    agent.initSession("agent-sid");
    agent.emit("event", { type: "result", subtype: "success", session_id: "agent-sid" });
    const runner = app.runnerRegistry.get(parentId)!;
    // A one-shot process holds the commit until it exits.
    await waitFor(() => !runner.running && (!steering || !runner.agentBusy), "the user's turn ended");

    agent.emit("event", { type: "agent_self_wake", taskId: "job-1", status: "completed" });
    agent.emit("event", { type: "assistant", message: { content: [{ type: "text", text: "The job ended." }] } });
    expect(runner.running).toBe(true);
    await report("Found on the way.");
    await merge();
    agent.emit("done", 1);

    const next = await agentRun(1);
    next.emit("event", { type: "assistant", message: { content: [{ type: "text", text: "Read it." }] } });
    await finish(next);
    client.close();
    const rows = app.chatHistoryManager.load(parentId).map((m) => m.sessionReport?.body ?? m.childMerged?.prTitle ?? m.text);
    expect(rows.filter((text) => text === "Parser")).toHaveLength(1);
    expect(rows.indexOf("Parser")).toBe(rows.indexOf("Found on the way.") + 1);
    expect(rows.filter((text) => text === "Found on the way.")).toHaveLength(1);
    expect(rows.indexOf("Found on the way.")).toBeLessThan(rows.indexOf("Read it."));
  });

  it("tells the agent while its question waits, and the question waits on (docs/322 req 2)", async () => {
    sessionManager.setAwaitingAnswer(parentId, true);
    const viewer = await TestClient.connect(port, parentId);
    await viewer.receive();

    expect((await report("Found while you were waiting.")).json().recipients[0].told).toBe("started");
    const inboxTurn = await agentRun(0);
    // docs/337-waiting-card-stays-last req 1 — a live viewer gets the marker with the row.
    const echo = await viewer.receiveType("system_user_message");
    viewer.close();
    expect(echo).toMatchObject({ whileAnswerWaits: true });
    expect(inboxTurn.lastPrompt).toContain(buildInboxNotice(1));
    expect(inboxTurn.lastPrompt.endsWith(INBOX_QUESTION_TURN_TEXT)).toBe(true);
    expect(await readInbox(parentId)).toHaveLength(1);
    await finish(inboxTurn);
    // The turn was not the user's reply, so automatic turns still wait for it.
    expect(sessionManager.isAwaitingAnswer(parentId)).toBe(true);

    const client = await TestClient.connect(port, parentId);
    await client.receive();
    client.send({ type: "send_message", text: "Use SQLite." });
    const reply = await agentRun(1);
    client.close();
    expect(reply.lastPrompt.endsWith("Use SQLite.")).toBe(true);
    expect(sessionManager.isAwaitingAnswer(parentId)).toBe(false);
    await finish(reply);
    expect(agents.filter((a) => a.runCalled)).toHaveLength(2);

    // docs/337-waiting-card-stays-last req 3 — the chat steps over the inbox turn after a reload.
    const history = await app.inject({ method: "GET", url: `/api/sessions/${parentId}/history` });
    const users = (history.json() as { messages: { role: string; text: string; whileAnswerWaits?: boolean }[] })
      .messages.filter((m) => m.role === "user");
    expect(users.find((m) => m.text.endsWith(INBOX_QUESTION_TURN_TEXT))?.whileAnswerWaits).toBe(true);
    expect(users.find((m) => m.text === "Use SQLite.")?.whileAnswerWaits).toBeUndefined();
  });

  it("an answer steered into the inbox turn ends the wait, and the held turn runs next (docs/322 req 3, 4)", async () => {
    credentialStore.setLiveSteering(true);
    sessionManager.setAwaitingAnswer(parentId, true);
    const sse = await recordSse(port);
    const client = await TestClient.connect(port, parentId);
    await client.receive();
    try {
      await report("Found while you were waiting.");
      const inboxTurn = await agentRun(0);
      inboxTurn.initSession("agent-sid");
      const runner = (app as unknown as { runnerRegistry: SessionRunnerRegistry }).runnerRegistry.get(parentId)!;
      runner.dispatch(testDispatch({ text: "[ci-fix] CI failed", automatic: true }), { whenBusy: "queue" });
      expect(sessionManager.heldTurns(parentId)).toHaveLength(1);

      client.send({ type: "answer_question", toolUseId: "ask-1", answers: { "0": "Redis" } });
      await waitFor(() => inboxTurn.stdinData.includes("Redis"), "the answer reached the running turn");
      inboxTurn.emit("event", { type: "agent_user_replay", text: "Redis" });

      const ran = () => agents.some((a) => a.lastPrompt.includes("[ci-fix]") || a.stdinData.some((d) => d.includes("[ci-fix]")));
      expect(ran()).toBe(false);
      const seen = sse.events.length;
      await finish(inboxTurn);
      expect(sessionManager.isAwaitingAnswer(parentId)).toBe(false);

      await waitFor(ran, "the held turn ran");
      const after = () => sse.events.slice(seen);
      await waitFor(() => after().some((e) => e.event === "session_agent_started"), "the held turn started");
      // The list drops the mark at the settlement, not only when the next turn lists again.
      const marks = after().slice(0, after().findIndex((e) => e.event === "session_agent_started"))
        .filter((e) => e.event === "session_list")
        .flatMap((e) => (e.data as { sessions: SessionInfo[] }).sessions.filter((s) => s.id === parentId))
        .map((s) => s.awaitingAnswer);
      expect(marks.length).toBeGreaterThan(0);
      expect(marks.at(-1)).toBeUndefined();
      expect(sessionManager.heldTurns(parentId)).toEqual([]);
    } finally {
      sse.close();
      client.close();
    }
  });

  it.each([
    { end: "asks a new question", asks: true, read: true, waits: true },
    { end: "is stopped by the user", asks: false, read: true, waits: false },
    { end: "is stopped before the agent read the answer", asks: false, read: false, waits: true },
  ])("an answered inbox turn that $end starts no held turn (docs/322 req 3, 4)", async ({ end, asks, read, waits }) => {
    credentialStore.setLiveSteering(true);
    sessionManager.setAwaitingAnswer(parentId, true);
    const client = await TestClient.connect(port, parentId);
    await client.receive();
    try {
      await report("Found while you were waiting.");
      const inboxTurn = await agentRun(0);
      inboxTurn.initSession("agent-sid");
      inboxTurn.streamingInterrupt = true;
      const runner = (app as unknown as { runnerRegistry: SessionRunnerRegistry }).runnerRegistry.get(parentId)!;
      runner.dispatch(testDispatch({ text: "[ci-fix] CI failed", automatic: true }), { whenBusy: "queue" });
      client.send({ type: "answer_question", toolUseId: "ask-1", answers: { "0": "Redis" } });
      await waitFor(() => inboxTurn.stdinData.includes("Redis"), "the answer reached the running turn");
      if (read) inboxTurn.emit("event", { type: "agent_user_replay", text: "Redis" });
      if (asks) {
        inboxTurn.emit("event", {
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "ask-2", name: "AskUserQuestion", input: { questions: [{
            question: "Which port?", header: "Port", options: [{ label: "6379", description: "Default" }], multiSelect: false,
          }] } }] },
        });
      } else {
        client.send({ type: "interrupt_agent" });
      }
      await waitFor(() => inboxTurn.interrupted || inboxTurn.killed, end);
      if (read) await finish(inboxTurn);
      else inboxTurn.emit("done", 143);
      await waitFor(() => !runner.running, "the inbox turn settled");
      await new Promise((r) => setTimeout(r, 150));

      expect(sessionManager.isAwaitingAnswer(parentId)).toBe(waits);
      expect(sessionManager.heldTurns(parentId)).toHaveLength(1);
      expect(agents.filter((a) => a.runCalled)).toHaveLength(1);
      expect(inboxTurn.stdinData).toEqual(["Redis"]);
    } finally {
      client.close();
    }
  });

  it("404s a read for a session that does not exist", async () => {
    const res = await app.inject({ method: "POST", url: "/api/sessions/nope/inbox/read", payload: {} });
    expect(res.statusCode).toBe(404);
  });
});
