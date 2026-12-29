import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { writeGlobalSystemPrompt } from "../global-system-prompt.js";
import { registerContainerOriginGuard } from "../api-container-guard.js";
import { registerSessionCrudRoutes } from "../api-routes-session-crud.js";
import type { ApiDeps } from "../api-routes.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { CredentialStore } from "../credential-store.js";
import type { DatabaseManager } from "../../shared/database.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitForClaude,
  waitFor,
  createTestCredentialStore,
  createTestDatabaseManager,
  createTestSession,
} from "./test-helpers.js";

const TEXT = "Answer in French.";
const GLOBAL = "Prefer small functions.";

describe("Integration: instructions of one session (docs/360-session-instructions)", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let credentialStore: CredentialStore;
  let sessionManager: SessionManager;
  let agents: FakeClaudeProcess[];
  let clients: TestClient[];

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-session-instructions-"));
    credentialStore = createTestCredentialStore(tmpDir);
    sessionManager = new SessionManager(dbManager);
    agents = [];
    clients = [];
    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      chatHistoryManager: new ChatHistoryManager(dbManager),
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => {
        const agent = new FakeClaudeProcess();
        agents.push(agent);
        return agent as never;
      },
      databaseManager: dbManager,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
    credentialStore.setLiveSteering(true);
  });

  afterEach(async () => {
    for (const client of clients) client.close();
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* ignore cleanup errors */ }
  });

  const put = (id: string, body: Record<string, unknown>) =>
    app.inject({ method: "PUT", url: `/api/sessions/${id}/instructions`, payload: body });
  const stored = (id: string) => sessionManager.get(id)?.instructions;

  async function session(parentId?: string): Promise<string> {
    const { sessionId } = await createTestSession(sessionManager, tmpDir);
    if (parentId) sessionManager.setParentSession(sessionId, parentId, undefined, parentId);
    return sessionId;
  }

  async function open(id: string): Promise<TestClient> {
    const client = await TestClient.connect(port, id);
    clients.push(client);
    await client.receive();
    return client;
  }

  async function startTurn(client: TestClient, text: string): Promise<FakeClaudeProcess> {
    const previous = agents.at(-1);
    client.send({ type: "send_message", text });
    const agent = await waitForClaude(() => agents.at(-1)!, previous);
    agent.initSession("resident-turn");
    return agent;
  }

  async function endTurn(client: TestClient, agent: FakeClaudeProcess): Promise<void> {
    agent.emit("event", { type: "result", subtype: "success", session_id: "resident-turn" });
    await waitFor(() => {
      const runner = app.runnerRegistry.get(client.sessionId);
      return runner !== undefined && !runner.running && !runner.agentBusy;
    }, "the turn settled with the process resident");
  }

  /** Runs a turn on a new process to its result and leaves the process resident. */
  async function turn(client: TestClient, text: string): Promise<FakeClaudeProcess> {
    const agent = await startTurn(client, text);
    await endTurn(client, agent);
    return agent;
  }

  it("stores, replaces and removes the text", async () => {
    const id = await session();
    const first = await put(id, { text: `${TEXT}\n` });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ text: TEXT });
    expect(stored(id)).toBe(TEXT);

    expect((await put(id, { text: "Answer in German." })).statusCode).toBe(200);
    expect(stored(id)).toBe("Answer in German.");

    expect((await put(id, { text: "" })).statusCode).toBe(200);
    expect(stored(id)).toBeUndefined();
  });

  it("refuses an unknown session, a missing text and a text that is too long", async () => {
    expect((await put("nope", { text: TEXT })).statusCode).toBe(404);
    const id = await session();
    await put(id, { text: TEXT });
    expect((await put(id, {})).statusCode).toBe(400);
    expect((await put(id, { text: null })).statusCode).toBe(400);
    const long = await put(id, { text: "x".repeat(50_001) });
    expect(long.statusCode).toBe(400);
    expect((long.json() as { error: string }).error).toContain("The limit is 50,000");
    // What a client sends when it cuts a text in the middle of an emoji.
    expect((await put(id, { text: "cut \ud83d" })).statusCode).toBe(400);
    expect(stored(id)).toBe(TEXT);

    expect((await put(id, { text: "é".repeat(50_000) })).statusCode).toBe(200);
  });

  it.each([true, false])("ends the system prompt with the text, with ShipIt's own instructions %s", async (own) => {
    credentialStore.setDeclaredSetting("instructions.agentInstructionsEnabled", own);
    await writeGlobalSystemPrompt(tmpDir, GLOBAL);
    const id = await session();
    await put(id, { text: TEXT });
    const agent = await turn(await open(id), "One");
    if (own) expect(agent.lastSystemPrompt?.endsWith(`\n\n${GLOBAL}\n\n${TEXT}`)).toBe(true);
    else expect(agent.lastSystemPrompt).toBe(`${GLOBAL}\n\n${TEXT}`);
  });

  it("does not reach a session started by it, nor its parent", async () => {
    const root = await session();
    const before = await session(root);
    await put(root, { text: TEXT });
    const later = await session(root);
    for (const id of [before, later]) {
      expect(stored(id)).toBeUndefined();
      expect((await turn(await open(id), "One")).lastSystemPrompt).not.toContain(TEXT);
    }
    await put(later, { text: "Only here." });
    expect(stored(root)).toBe(TEXT);
  });

  it("ends an idle process on a change, and at no other time", async () => {
    const client = await open(await session());
    const first = await turn(client, "One");
    await put(client.sessionId, { text: "  " });
    expect(first.killed).toBe(false);

    await put(client.sessionId, { text: TEXT });
    expect(first.killed).toBe(true);
    const second = await turn(client, "Two");
    expect(second.lastSystemPrompt).toContain(TEXT);

    await put(client.sessionId, { text: TEXT });
    expect(second.killed).toBe(false);
    client.send({ type: "send_message", text: "Three" });
    await waitFor(() => second.stdinData.some((data) => data.includes("Three")), "the turn reused the process");
    await endTurn(client, second);
    expect(second.killed).toBe(false);

    await put(client.sessionId, { text: "" });
    expect(second.killed).toBe(true);
    expect((await turn(client, "Four")).lastSystemPrompt).not.toContain(TEXT);
  });

  it("lets a running turn end, then starts the next one on a new process", async () => {
    const client = await open(await session());
    const first = await startTurn(client, "One");
    expect((await put(client.sessionId, { text: TEXT })).statusCode).toBe(200);
    expect(first.killed).toBe(false);
    await endTurn(client, first);
    expect(first.killed).toBe(false);

    const second = await turn(client, "Two");
    expect(first.killed).toBe(true);
    expect(second.lastSystemPrompt).toContain(TEXT);
  });

  it("shows the text to the open session's viewer only, not in the session list", async () => {
    const client = await open(await session());
    const other = await open(await session());
    await put(client.sessionId, { text: TEXT });
    let details: { instructions?: string };
    do details = await client.receiveType("session_details") as { instructions?: string };
    while (!details.instructions);
    expect(details.instructions).toBe(TEXT);

    // Its own next frame follows whatever the change above would have sent it.
    await put(other.sessionId, { text: "Other." });
    let own: { sessionId: string; instructions?: string };
    do {
      own = await other.receiveType("session_details") as typeof own;
      expect(own.sessionId).toBe(other.sessionId);
      expect(own.instructions).not.toBe(TEXT);
    } while (!own.instructions);
    expect(JSON.stringify(sessionManager.list())).not.toContain(TEXT);
  });
});

describe("PUT /api/sessions/:id/instructions — who may call it (docs/360-session-instructions req 4)", () => {
  const AGENT_IP = "172.18.0.5";
  const SERVICE_IP = "172.18.0.6";
  const CLIENT_IP = "10.0.0.9";

  it("refuses the session's own agent and Compose containers, and serves the user's side", async () => {
    const dbManager = createTestDatabaseManager();
    const sessionManager = new SessionManager(dbManager);
    sessionManager.track("s1", "Mine");
    const app = Fastify({ logger: false });
    registerContainerOriginGuard(app, {
      containerManager: {
        getSessionByContainerIp: (ip) => (ip === AGENT_IP ? { sessionId: "s1" } : undefined),
        getSessionByAnyContainerIp: async (ip) => (ip === SERVICE_IP ? { sessionId: "s1" } : undefined),
      },
    });
    await registerSessionCrudRoutes(app, {
      sessionManager,
      runnerRegistry: { get: () => undefined },
      sseBroadcast: () => undefined,
    } as unknown as ApiDeps);

    const call = (remoteAddress: string) =>
      app.inject({ method: "PUT", url: "/api/sessions/s1/instructions", payload: { text: TEXT }, remoteAddress });
    try {
      for (const ip of [AGENT_IP, SERVICE_IP]) {
        expect((await call(ip)).statusCode).toBe(403);
        expect(sessionManager.get("s1")?.instructions).toBeUndefined();
      }
      expect((await call(CLIENT_IP)).statusCode).toBe(200);
      expect(sessionManager.get("s1")?.instructions).toBe(TEXT);
    } finally {
      await app.close();
      dbManager.close();
    }
  });
});
