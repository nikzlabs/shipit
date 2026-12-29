import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { registerContainerOriginGuard } from "../api-container-guard.js";
import { registerSessionCrudRoutes } from "../api-routes-session-crud.js";
import type { ApiDeps } from "../api-routes.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { CredentialStore } from "../credential-store.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { SessionStatus } from "../../shared/types.js";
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

const STATUS_SECTION = "## Session status";
const ACTIONS_SECTION = "## Proposing optional follow-up actions";
const CARD: SessionStatus = {
  status: "Billing routes done.",
  needsYou: ["Paste the key."],
  actions: [],
  fresh: true,
  writeSeq: 3,
  turnSeq: 4,
};

describe("Integration: agent cards per session (docs/359)", () => {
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-agent-cards-"));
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
    credentialStore.setSessionStatusCard(true);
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
    app.inject({ method: "PUT", url: `/api/sessions/${id}/agent-cards`, payload: body });
  const writeStatus = (id: string) =>
    app.inject({ method: "POST", url: `/api/sessions/${id}/session-status`, payload: { status: "Working." } });
  const propose = (id: string) =>
    app.inject({
      method: "POST",
      url: `/api/sessions/${id}/propose-actions`,
      payload: { actions: [{ id: "a1", label: "Open a PR", payload: "Open a PR for this change." }] },
    });
  const errorOf = (res: { json: () => unknown }): string => (res.json() as { error: string }).error;

  async function session(parentId?: string): Promise<string> {
    const { sessionId } = await createTestSession(sessionManager, tmpDir);
    if (parentId) {
      const root = sessionManager.get(parentId)?.rootSessionId ?? parentId;
      sessionManager.setParentSession(sessionId, parentId, undefined, root);
    }
    return sessionId;
  }

  async function open(id: string): Promise<TestClient> {
    const client = await TestClient.connect(port, id);
    clients.push(client);
    await client.receive();
    return client;
  }

  /** Runs a turn to its result and leaves the process resident. */
  async function turn(client: TestClient, text: string): Promise<FakeClaudeProcess> {
    const previous = agents.at(-1);
    client.send({ type: "send_message", text });
    const agent = await waitForClaude(() => agents.at(-1)!, previous);
    agent.initSession("resident-turn");
    await endTurn(client, agent);
    return agent;
  }

  async function endTurn(client: TestClient, agent: FakeClaudeProcess): Promise<void> {
    agent.emit("event", { type: "result", subtype: "success", session_id: "resident-turn" });
    await waitFor(() => {
      const runner = app.runnerRegistry.get(client.sessionId);
      return runner !== undefined && !runner.running && !runner.agentBusy;
    }, "the turn settled with the process resident");
  }

  it("answers 404 for an unknown session and 400 for a value that is not a boolean", async () => {
    expect((await put("nope", { enabled: false })).statusCode).toBe(404);
    const id = await session();
    expect((await put(id, {})).statusCode).toBe(400);
    expect((await put(id, { enabled: "false" })).statusCode).toBe(400);
    expect(sessionManager.agentCardsOffBy(id)).toBeUndefined();
  });

  it.each([true, false])("closes both write routes and the read, with the global setting %s", async (globalOn) => {
    credentialStore.setSessionStatusCard(globalOn);
    const id = await session();
    await open(id);
    expect((await put(id, { enabled: false })).statusCode).toBe(200);

    for (const res of [await writeStatus(id), await propose(id)]) {
      expect(res.statusCode).toBe(409);
      expect(errorOf(res)).toContain("where the user's instructions say");
    }
    const read = await app.inject({ method: "GET", url: `/api/sessions/${id}/session-status` });
    expect(read.statusCode).toBe(409);
    expect(errorOf(read)).toContain("cards are off");

    expect((await put(id, { enabled: true })).statusCode).toBe(200);
    expect((await writeStatus(id)).statusCode).toBe(globalOn ? 200 : 409);
    expect((await propose(id)).statusCode).toBe(globalOn ? 409 : 200);
  });

  it.each([true, false])("holds for the sessions below, now and later, with the global setting %s", async (globalOn) => {
    credentialStore.setSessionStatusCard(globalOn);
    const root = await session();
    const child = await session(root);
    const grandchild = await session(child);
    const outside = await session();
    await put(root, { enabled: false });
    const later = await session(child);

    const write = globalOn ? writeStatus : propose;
    for (const id of [root, child, grandchild, later]) {
      await open(id);
      expect((await write(id)).statusCode, id).toBe(409);
    }
    await open(outside);
    expect((await write(outside)).statusCode).toBe(200);

    await put(root, { enabled: true });
    for (const id of [root, child, grandchild, later]) {
      expect((await write(id)).statusCode, id).toBe(200);
    }
  });

  it("composes a child's turn from its parent's value", async () => {
    const root = await session();
    await put(root, { enabled: false });
    const child = await open(await session(root));

    const off = await turn(child, "Do the billing routes");
    expect(off.lastPrompt).not.toContain("<session_status_card>");
    expect(off.lastSystemPrompt).not.toContain(STATUS_SECTION);
    expect(off.lastSystemPrompt).not.toContain(ACTIONS_SECTION);
    expect(off.lastAgentCardsOff).toBe(true);
    expect(off.lastSessionStatusCard).toBeUndefined();
    // The settled turn leaves no missed update behind.
    expect(sessionManager.get(child.sessionId)?.sessionStatus).toBeUndefined();

    await put(root, { enabled: true });
    const on = await turn(child, "Now the webhook");
    expect(on.lastPrompt).toContain("<session_status_card>");
    expect(on.lastSystemPrompt).toContain(STATUS_SECTION);
    expect(on.lastAgentCardsOff).toBeUndefined();
  });

  it.each([true, false])("releases an idle resident at each change and at no other time, with the global setting %s", async (globalOn) => {
    credentialStore.setSessionStatusCard(globalOn);
    const root = await session();
    const child = await open(await session(root));
    const first = await turn(child, "One");

    await put(root, { enabled: true });
    expect(first.killed).toBe(false);

    await put(root, { enabled: false });
    expect(first.killed).toBe(true);
    const second = await turn(child, "Two");
    expect(second.lastAgentCardsOff).toBe(true);

    // The child's own switch changes nothing while its parent's is off.
    await put(child.sessionId, { enabled: false });
    await put(child.sessionId, { enabled: true });
    expect(second.killed).toBe(false);

    await put(root, { enabled: true });
    expect(second.killed).toBe(true);
    const third = await turn(child, "Three");
    expect(third.lastSystemPrompt).toContain(globalOn ? STATUS_SECTION : ACTIONS_SECTION);
  });

  it("lets a running turn end, then starts the next one on a new process", async () => {
    const client = await open(await session());
    client.send({ type: "send_message", text: "One" });
    const first = await waitForClaude(() => agents.at(-1)!);
    first.initSession("resident-turn");
    sessionManager.setSessionStatus(client.sessionId, CARD);

    await put(client.sessionId, { enabled: false });
    expect(first.killed).toBe(false);
    // It still has the tool; the route is what refuses.
    expect((await writeStatus(client.sessionId)).statusCode).toBe(409);
    await endTurn(client, first);
    expect(sessionManager.get(client.sessionId)?.sessionStatus).toEqual(CARD);

    const second = await turn(client, "Two");
    expect(first.killed).toBe(true);
    expect(second.lastAgentCardsOff).toBe(true);
  });

  it("keeps a stored card untouched while off, and brings it back stale", async () => {
    const root = await session();
    const client = await open(await session(root));
    sessionManager.setSessionStatus(client.sessionId, CARD);

    await put(root, { enabled: false });
    const off = await turn(client, "Work");
    expect(off.lastPrompt).not.toContain("Billing routes done.");
    expect(sessionManager.get(client.sessionId)?.sessionStatus).toEqual(CARD);

    await put(root, { enabled: true });
    expect(sessionManager.get(client.sessionId)?.sessionStatus).toEqual({ ...CARD, fresh: false });
    const on = await turn(client, "More work");
    expect(on.lastPrompt).toContain("Billing routes done.");
    expect(on.lastPrompt).not.toContain("ended without a status-card update");
  });

  it("asks for no update after a turn that started with the cards off", async () => {
    const client = await open(await session());
    sessionManager.setSessionStatus(client.sessionId, CARD);
    await put(client.sessionId, { enabled: false });
    client.send({ type: "send_message", text: "Work" });
    const agent = await waitForClaude(() => agents.at(-1)!);
    agent.initSession("resident-turn");
    await put(client.sessionId, { enabled: true });
    await endTurn(client, agent);
    expect(sessionManager.get(client.sessionId)?.sessionStatus).toEqual({ ...CARD, fresh: false });
  });

  it("decides again whether a scheduled run is finished, since its manual steps go with the card", async () => {
    const id = await session();
    sessionManager.setScheduleRun(id, "schedule-1", "run-1", "UTC");
    sessionManager.setSessionStatus(id, CARD);
    await put(id, { enabled: false });
    expect(sessionManager.get(id)?.runFinishedAt).toBeDefined();
    expect(sessionManager.list().find((s) => s.id === id)?.manualStepCount).toBeUndefined();
    await put(id, { enabled: true });
    expect(sessionManager.get(id)?.runFinishedAt).toBeUndefined();
    expect(sessionManager.list().find((s) => s.id === id)?.manualStepCount).toBe(1);
  });

  it("tells the open session's viewer whose switch is off", async () => {
    const root = await session();
    const child = await open(await session(root));
    await put(root, { enabled: false });
    const next = async (off: boolean) => {
      for (;;) {
        const msg = await child.receiveType("session_details") as { agentCardsOffBy?: { sessionId: string } };
        if (!!msg.agentCardsOffBy === off) return msg;
      }
    };
    expect((await next(true)).agentCardsOffBy).toEqual({ sessionId: root, title: "Test session" });
    await put(root, { enabled: true });
    expect((await next(false)).agentCardsOffBy).toBeUndefined();
  });
});

describe("PUT /api/sessions/:id/agent-cards — who may call it (docs/359 req 6)", () => {
  const AGENT_IP = "172.18.0.5";
  const SERVICE_IP = "172.18.0.6";
  const BROWSER_IP = "10.0.0.9";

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

    const call = (remoteAddress: string, enabled: boolean) =>
      app.inject({ method: "PUT", url: "/api/sessions/s1/agent-cards", payload: { enabled }, remoteAddress });
    try {
      for (const ip of [AGENT_IP, SERVICE_IP]) {
        expect((await call(ip, false)).statusCode).toBe(403);
        expect(sessionManager.agentCardsOffBy("s1")).toBeUndefined();
      }
      expect((await call(BROWSER_IP, false)).statusCode).toBe(200);
      expect(sessionManager.agentCardsOffBy("s1")).toEqual({ sessionId: "s1", title: "Mine" });
    } finally {
      await app.close();
      dbManager.close();
    }
  });
});
