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
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";

class FakeCodexProcess extends EventEmitter<AgentProcessEvents> implements AgentProcess {
  readonly agentId: AgentId = "codex";

  public runCalled = false;
  public lastParams: AgentRunParams | null = null;
  public killed = false;

  readonly isStreaming = false;

  run(params: AgentRunParams): void {
    this.runCalled = true;
    this.lastParams = params;
  }

  writeStdin(_data: string): void {
    // no-op for tests
  }

  sendUserMessage(_text: string): void {
    // no-op for tests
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

  app = await buildApp({
    credentialStore: createTestCredentialStore(tmpDir),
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
    expect(codex.runCalled).toBe(true);
    expect(codex.lastParams?.prompt).toBe("Hello Codex");

    expect(lastClaude).toBeNull();

    client.close();
  });

  it("model param wins over a stale agent param for an unpinned session (docs/142 C)", async () => {
    const client = await TestClient.connect(port, undefined, { model: "claude-opus-5", agent: "codex" });
    await client.receive();

    client.send({ type: "send_message", text: "Hello" });

    const claude = await waitForClaude(() => lastClaude);
    expect(claude.runCalled).toBe(true);
    expect(lastCodex).toBeNull();

    client.close();
  });

  it("set_model with another agent's model self-heals by switching agent (Codex → Opus)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "set_model", model: "claude-opus-5" });
    await new Promise((r) => setTimeout(r, 50));

    client.send({ type: "send_message", text: "Hello" });
    const claude = await waitForClaude(() => lastClaude);
    expect(claude.runCalled).toBe(true);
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

    const codex = await waitForCodex(() => lastCodex);
    expect(codex.runCalled).toBe(true);
    expect(lastClaude).toBeNull();

    client.close();
  });

  it("default agent is claude when defaultAgentId is not set", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "Hello Claude" });

    await waitForClaude(() => lastClaude);
    expect(lastClaude.runCalled).toBe(true);
    expect(lastClaude.lastPrompt).toBe("Hello Claude");
    expect(lastCodex).toBeNull();

    client.close();
  });

  it("docs/138: set_agent is rejected once the session is pinned (first turn)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "Hello" });
    await waitForClaude(() => lastClaude);
    expect(lastClaude.runCalled).toBe(true);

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
    await waitForClaude(() => lastClaude);
    expect(lastClaude.runCalled).toBe(true);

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
