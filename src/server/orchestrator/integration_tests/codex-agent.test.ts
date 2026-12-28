import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { AgentRegistry } from "../../shared/agent-registry.js";
import type { FastifyInstance } from "fastify";
import type {
  AgentProcess,
  AgentProcessEvents,
  AgentId,
  AgentRunParams,
  WsClientMessage,
} from "../../shared/types.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
  createTestSession,
  waitFor,
} from "./test-helpers.js";
import { testDispatch } from "./dispatch-test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";
import type { CredentialStore } from "../credential-store.js";

class FakeCodexProcess extends EventEmitter<AgentProcessEvents> implements AgentProcess {
  readonly agentId: AgentId = "codex";

  public runCalled = false;
  public lastParams: AgentRunParams | null = null;
  public killed = false;
  public messages: string[] = [];

  readonly isStreaming = false;

  run(params: AgentRunParams): void {
    this.runCalled = true;
    this.lastParams = params;
  }

  writeStdin(_data: string): void {
    // no-op for tests
  }

  sendUserMessage(text: string): void {
    this.messages.push(text);
  }

  interrupt(): void {
    this.kill();
  }

  kill(): void {
    this.killed = true;
  }

  writeMcpConfig(): { mcpConfigPath?: string; runtimeEnv?: Record<string, string>; cleanup?: () => void } {
    return {};
  }

  finish(threadId = "codex-thread-001", code = 0) {
    this.emit("event", { type: "agent_result", status: "success", sessionId: threadId });
    this.emit("done", code);
  }
}

async function waitForCodex(
  getCodex: () => FakeCodexProcess | null,
  notInstance?: FakeCodexProcess | null,
  timeoutMs = 5000,
): Promise<FakeCodexProcess> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const c = getCodex();
    if (c?.runCalled && c !== notInstance) return c;
    if (Date.now() > deadline) throw new Error("Timed out waiting for CodexProcess.run()");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeAgentFactory(
  _getLastClaude: () => FakeClaudeProcess,
  setLastClaude: (c: FakeClaudeProcess) => void,
  _getLastCodex: () => FakeCodexProcess,
  setLastCodex: (c: FakeCodexProcess) => void,
) {
  return (agentId: AgentId) => {
    if (agentId === "codex") {
      const codex = new FakeCodexProcess();
      setLastCodex(codex);
      return codex;
    }
    const claude = new FakeClaudeProcess();
    setLastClaude(claude);
    return claude as any;
  };
}

async function makeRegistry(): Promise<AgentRegistry> {
  const registry = new AgentRegistry({
    checkBinary: async (binary) => binary === "claude" || binary === "codex",
    checkClaudeAuth: () => true,
  });
  await registry.detect();
  process.env.OPENAI_API_KEY = "test-key-for-codex";
  registry.refreshAuth("codex");
  return registry;
}

let app: FastifyInstance;
let credentialStore: CredentialStore;
let port: number;
let tmpDir: string;
let lastClaude: FakeClaudeProcess = null as any;
let lastCodex: FakeCodexProcess = null as any;
let savedOpenAIKey: string | undefined;
let dbManager: DatabaseManager;
let sessionManager: SessionManager;

async function startApp(opts: { defaultAgentId?: AgentId } = {}): Promise<void> {
  dbManager = createTestDatabaseManager();
  lastClaude = null as any;
  lastCodex = null as any;
  savedOpenAIKey = process.env.OPENAI_API_KEY;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-codex-agent-"));

  sessionManager = new SessionManager(dbManager);
  const chatHistoryManager = new ChatHistoryManager(dbManager);
  const registry = await makeRegistry();

  credentialStore = createTestCredentialStore(tmpDir);
  app = await buildApp({
    credentialStore,
    createGitManager: (dir: string) => new GitManager(dir),
    sessionManager,
    chatHistoryManager,
    authManager: new StubAuthManager() as unknown as AuthManager,
    agentRegistry: registry,
    agentFactory: makeAgentFactory(
      () => lastClaude, (c) => { lastClaude = c; },
      () => lastCodex, (c) => { lastCodex = c; },
    ),
    ...opts,
    workspaceDir: tmpDir,
    serveStatic: false,
  });

  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const match = /:(\d+)$/.exec(address);
  port = match ? Number(match[1]) : 0;
}

async function stopApp(): Promise<void> {
  await app.close();
  dbManager.close();
  await new Promise((r) => setTimeout(r, 50));
  if (savedOpenAIKey !== undefined) process.env.OPENAI_API_KEY = savedOpenAIKey;
  else delete process.env.OPENAI_API_KEY;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Ignore cleanup errors
  }
}

describe("Integration: Codex agent — defaultAgentId=codex message flow", () => {
  beforeEach(() => startApp({ defaultAgentId: "codex" as AgentId }));
  afterEach(stopApp);

  it("defaultAgentId=codex uses Codex adapter for send_message", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "Hello Codex" });

    const codex = await waitForCodex(() => lastCodex);
    expect(codex.lastParams?.prompt).toBe("Hello Codex");

    expect(lastClaude).toBeNull();

    client.close();
  });

  it("model param wins over a stale agent param for an unpinned session (docs/142 C)", async () => {
    const client = await TestClient.connect(port, undefined, { model: "claude-opus-5", agent: "codex" });
    await client.receive();

    client.send({ type: "send_message", text: "Hello" });

    await waitForClaude(() => lastClaude);
    expect(lastCodex).toBeNull();

    client.close();
  });

  it("set_model with another agent's model self-heals by switching agent (Codex → Opus)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "set_model", model: "claude-opus-5" });
    await new Promise((r) => setTimeout(r, 50));

    client.send({ type: "send_message", text: "Hello" });
    await waitForClaude(() => lastClaude);
    expect(lastCodex).toBeNull();

    client.close();
  });

  it("carries a session pinned to a RETIRED model onto its successor (docs/252 req 13)", async () => {
    sessionManager.track("s-retired");
    sessionManager.setAgentId("s-retired", "codex" as AgentId);
    sessionManager.setAgentPinned("s-retired");
    sessionManager.setModelSelection("s-retired", {
      serviceId: "openai",
      billingMode: "key",
      modelId: "gpt-5.6",
    });

    const client = await TestClient.connect(port, "s-retired");
    await client.receive();

    const session = sessionManager.get("s-retired");
    expect(session?.model).toBe("gpt-6.1-sol");
    expect(session?.serviceId).toBe("openai");
    expect(session?.billingMode).toBe("key");

    client.send({ type: "send_message", text: "Hello" });
    const codex = await waitForCodex(() => lastCodex);
    expect(codex.lastParams?.model).toBe("gpt-6.1-sol");

    client.close();
  });

  it("set_model rejects a model no installed+authed agent supports", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "set_model", model: "totally-made-up-model" });

    const err = await client.receiveType("error");
    expect((err as any).message).toContain("is not available");

    client.close();
  });

  it("Codex agent_event messages are relayed to the client", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "Write hello world" });

    const codex = await waitForCodex(() => lastCodex);

    codex.emit("event", {
      type: "agent_init",
      agentId: "codex",
      sessionId: "codex-thread-001",
      model: "codex-mini-latest",
      tools: ["shell", "apply_patch"],
    });

    const agentEventMsg = await client.receiveType("agent_event");
    expect((agentEventMsg as any).event.type).toBe("agent_init");
    expect((agentEventMsg as any).event.agentId).toBe("codex");
    expect((agentEventMsg as any).event.sessionId).toBe("codex-thread-001");

    client.close();
  });

  it("Codex agent_result event completes the turn", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "Done?" });

    const codex = await waitForCodex(() => lastCodex);

    codex.emit("event", {
      type: "agent_init",
      agentId: "codex",
      sessionId: "codex-thread-003",
    });
    await client.receiveType("session_started");

    codex.emit("event", {
      type: "agent_result",
      status: "success",
      sessionId: "codex-thread-003",
      tokens: { input: 100, output: 50 },
    });
    codex.emit("done", 0);

    const resultEvent = await client.receiveType("agent_event");
    expect((resultEvent as any).event.type).toBe("agent_result");
    expect((resultEvent as any).event.status).toBe("success");

    client.close();
  });

});

// Codex exits up to seconds after its result, and its process takes no prompt in that time.
describe("Integration: Codex agent — a prompt while the finished turn's process exits", () => {
  beforeEach(async () => {
    await startApp({ defaultAgentId: "codex" as AgentId });
    credentialStore.setLiveSteering(true);
  });
  afterEach(stopApp);

  const THREAD = "codex-thread-exiting";

  async function startTurn(): Promise<{ client: TestClient; first: FakeCodexProcess }> {
    const { sessionId } = await createTestSession(sessionManager, tmpDir, "Codex exit window");
    sessionManager.setAgentId(sessionId, "codex");
    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    client.send({ type: "send_message", text: "Ask me something", sessionId });
    const first = await waitForCodex(() => lastCodex);
    expect(first.lastParams?.useStreaming).toBe(true);
    first.interrupt = () => { /* the test emits the interrupted turn's result */ };
    return { client, first };
  }

  function ask(codex: FakeCodexProcess): void {
    codex.emit("event", {
      type: "agent_assistant",
      content: [{
        type: "tool_use",
        id: "ask-1",
        name: "AskUserQuestion",
        input: { questions: [{ question: "Colour?", header: "Colour", options: [{ label: "Red" }, { label: "Blue" }], multiSelect: false }] },
      }],
    });
  }

  function endTurn(codex: FakeCodexProcess): void {
    codex.emit("event", { type: "agent_result", status: "error", sessionId: THREAD, error: "Turn ended with status: interrupted" });
  }

  const idle = (client: TestClient) => waitFor(() => {
    const runner = app.runnerRegistry.get(client.sessionId)!;
    return !runner.running && !runner.turnCommitPending;
  }, "the turn ended");

  const answer = { type: "answer_question", toolUseId: "ask-1", answers: { "0": "Blue" }, text: "Blue" } as const;

  async function expectOwnProcess(first: FakeCodexProcess, text: string): Promise<FakeCodexProcess> {
    const second = await waitForCodex(() => lastCodex, first);
    expect(second.lastParams?.prompt).toContain(text);
    expect(second.lastParams?.sessionId).toBe(THREAD);
    expect(first.messages).toEqual([]);
    return second;
  }

  it("answers a question on a process of its own, and the late exit of the old one ends nothing", async () => {
    const { client, first } = await startTurn();
    ask(first);
    endTurn(first);
    await idle(client);

    client.send(answer);
    const second = await expectOwnProcess(first, "Blue");
    first.emit("done", 0);

    second.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "CHOSEN-Blue" }] });
    second.finish(THREAD);
    await idle(client);
    const res = await app.inject({ method: "GET", url: `/api/sessions/${client.sessionId}/history` });
    expect(res.body).toContain("CHOSEN-Blue");
    expect(res.body).not.toContain("ended without a response");
    client.close();
  });

  it("answers a question on a process of its own when the answer came before the result", async () => {
    const { client, first } = await startTurn();
    ask(first);
    client.send(answer);
    const runner = app.runnerRegistry.get(client.sessionId)!;
    await waitFor(() => runner.queueLength === 1, "the answer waits for the turn that asked");
    endTurn(first);

    await expectOwnProcess(first, "Blue");
    client.close();
  });

  it("runs a normal message on a process of its own", async () => {
    const { client, first } = await startTurn();
    first.emit("event", { type: "agent_result", status: "success", sessionId: THREAD });
    await idle(client);

    client.send({ type: "send_message", text: "And now this", sessionId: client.sessionId });
    await expectOwnProcess(first, "And now this");
    client.close();
  });

  it("with steering off, waits for the finished process and lets its exit end the turn", async () => {
    credentialStore.setLiveSteering(false);
    const { sessionId, sessionDir } = await createTestSession(sessionManager, tmpDir, "Codex exit window, steering off");
    sessionManager.setAgentId(sessionId, "codex");
    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    client.send({ type: "send_message", text: "First", sessionId });
    const first = await waitForCodex(() => lastCodex);
    fs.writeFileSync(path.join(sessionDir, "work.txt"), "the first turn's work");
    first.emit("event", { type: "agent_result", status: "success", sessionId: THREAD });
    const runner = app.runnerRegistry.get(sessionId)!;
    await waitFor(() => !runner.running && runner.turnCommitPending, "the commit waits for the exit");

    client.send({ type: "send_message", text: "And now this", sessionId });
    // A container runner drops the exit of a process that was killed here, and the commit with it.
    await new Promise((r) => setTimeout(r, 300));
    expect(first.killed).toBe(false);
    expect(lastCodex).toBe(first);

    first.emit("done", 0);
    const second = await waitForCodex(() => lastCodex, first);
    expect(second.lastParams?.prompt).toContain("And now this");
    expect(await new GitManager(sessionDir).isClean()).toBe(true);
    client.close();
  });

  it("replaces a finished resident when steering was switched off during its turn", async () => {
    const { client, first } = await startTurn();
    credentialStore.setLiveSteering(false);
    const runner = app.runnerRegistry.get(client.sessionId)!;
    // The commit of a streaming turn does not wait for the exit, so nothing keeps the process.
    const hold = runner.beginTurnCommit();
    first.emit("event", { type: "agent_result", status: "success", sessionId: THREAD });
    await waitFor(() => !runner.running, "the turn ended");

    client.send({ type: "send_message", text: "And now this", sessionId: client.sessionId });
    await waitFor(() => first.killed, "the resident is stopped");
    runner.endTurnCommit(hold);
    await expectOwnProcess(first, "And now this");
    client.close();
  });

  it("runs a queued message on a process of its own when steering was switched on during the turn", async () => {
    credentialStore.setLiveSteering(false);
    const { sessionId } = await createTestSession(sessionManager, tmpDir, "Codex exit window, steering on");
    sessionManager.setAgentId(sessionId, "codex");
    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    client.send({ type: "send_message", text: "First", sessionId });
    const first = await waitForCodex(() => lastCodex);
    credentialStore.setLiveSteering(true);
    client.send({ type: "send_message", text: "And now this", sessionId });
    const runner = app.runnerRegistry.get(sessionId)!;
    await waitFor(() => runner.queueLength === 1, "the message is queued");

    first.emit("event", { type: "agent_result", status: "success", sessionId: THREAD });
    await expectOwnProcess(first, "And now this");
    client.close();
  });

  it("runs a dispatched turn on a process of its own", async () => {
    const { client, first } = await startTurn();
    first.emit("event", { type: "agent_result", status: "success", sessionId: THREAD });
    await idle(client);

    app.runnerRegistry.get(client.sessionId)!.dispatch(testDispatch({ text: "Dispatched work" }));
    await expectOwnProcess(first, "Dispatched work");
    client.close();
  });
});

describe("Integration: Codex agent — validation and default agent", () => {
  beforeEach(() => startApp());
  afterEach(stopApp);

  it("activation adopts the session's persisted agent over a pre-seeded runner", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/_test/sessions",
      payload: { title: "codex session" },
    });
    const sessionId = created.json().sessionId as string;

    sessionManager.setAgentId(sessionId, "codex" as AgentId);
    sessionManager.setModel(sessionId, "gpt-6.1-sol");

    await app.inject({
      method: "POST",
      url: `/api/_test/runner/${sessionId}/running`,
      payload: { running: false },
    });

    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    client.send({ type: "send_message", text: "what model are you?" });

    await waitForCodex(() => lastCodex);
    expect(lastClaude).toBeNull();

    client.close();
  });

  it("default agent is claude when defaultAgentId is not set", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "Hello Claude" });

    await waitForClaude(() => lastClaude);
    expect(lastClaude.lastPrompt).toBe("Hello Claude");
    expect(lastCodex).toBeNull();

    client.close();
  });

  it("docs/138: set_agent is rejected once the session is pinned (first turn)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "Hello" });
    await waitForClaude(() => lastClaude);

    client.send({ type: "set_agent", agentId: "codex" });
    const err = await client.receiveType("error");
    expect((err as { message: string }).message).toContain("locked to claude");

    client.close();
  });

  it.each<WsClientMessage>([
    { type: "set_agent", agentId: "codex" },
    { type: "set_model", model: "gpt-6.1-sol" },
  ])("$type to another agent is rejected while the first turn still prepares its credentials", async (change) => {
    const client = await TestClient.connect(port);
    await client.receive();
    client.send({ type: "send_message", text: "Hello" });
    await waitForClaude(() => lastClaude);
    dbManager.db.prepare("UPDATE sessions SET agent_pinned = 0 WHERE id = ?").run(client.sessionId);
    expect(sessionManager.get(client.sessionId)?.agentPinned).toBeFalsy();

    client.send(change);
    const err = await client.receiveType("error");
    expect((err as { message: string }).message).toMatch(/locked to claude/i);
    expect(sessionManager.get(client.sessionId)?.agentId ?? "claude").toBe("claude");

    client.close();
  });

  it("a second connection does not change the agent while the first turn still prepares its credentials", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    client.send({ type: "send_message", text: "Hello" });
    await waitForClaude(() => lastClaude);
    dbManager.db.prepare("UPDATE sessions SET agent_pinned = 0, model = NULL WHERE id = ?").run(client.sessionId);

    const second = await TestClient.connect(port, client.sessionId, { agent: "codex", model: "gpt-6.1-sol" });
    await second.receive();
    expect(sessionManager.get(client.sessionId)?.agentId).toBe("claude");
    expect(sessionManager.get(client.sessionId)?.model).not.toBe("gpt-6.1-sol");

    second.close();
    client.close();
  });

  it("docs/138: re-selecting the SAME agent after pin is a no-op (no error)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "Hello" });
    await waitForClaude(() => lastClaude);

    client.send({ type: "set_agent", agentId: "claude" });
    client.send({ type: "send_message", text: "Again" });
    const messages = await client.collectUntil((m) => m.type === "message_queued");
    expect(messages.map((m) => m.type)).toContain("message_queued");
    expect(messages.filter((m) => m.type === "error")).toEqual([]);

    client.close();
  });

  it("set_model within the pinned agent's lineup succeeds mid-session", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "Hello" });
    await waitForClaude(() => lastClaude);
    const sid = client.sessionId;
    expect(sessionManager.get(sid)?.agentPinned).toBe(true);

    client.send({ type: "set_model", model: "claude-opus-5" });
    await new Promise((r) => setTimeout(r, 50));
    expect(sessionManager.get(sid)?.model).toBe("claude-opus-5");
    expect(sessionManager.get(sid)?.agentId).toBe("claude");

    client.close();
  });

  it("set_model is rejected mid-session when the model belongs to a different agent", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "Hello" });
    await waitForClaude(() => lastClaude);
    const sid = client.sessionId;
    expect(sessionManager.get(sid)?.agentPinned).toBe(true);

    client.send({ type: "set_model", model: "gpt-6.1-sol" });
    const err = await client.receiveType("error");
    expect((err as { message: string }).message).toContain("locked to Claude Code");
    expect((err as { message: string }).message).toContain("gpt-6.1-sol");
    expect(sessionManager.get(sid)?.agentId).toBe("claude");
    expect(sessionManager.get(sid)?.model).not.toBe("gpt-6.1-sol");

    client.close();
  });
});
