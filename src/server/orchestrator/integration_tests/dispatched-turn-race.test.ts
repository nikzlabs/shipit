import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";

import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { DatabaseManager } from "../../shared/database.js";

import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitFor,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { testDispatch } from "./dispatch-test-helpers.js";

describe("Integration: dispatched turn vs WS turn race", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let sessionManager: SessionManager;
  let chatHistoryManager: ChatHistoryManager;
  let lastClaude: FakeClaudeProcess | null = null;
  let allClaudes: FakeClaudeProcess[] = [];
  let dbManager: DatabaseManager;
  let stubAuth: StubAuthManager;
  let credentialStore: ReturnType<typeof createTestCredentialStore>;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    lastClaude = null;
    allClaudes = [];
    stubAuth = new StubAuthManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-race-"));

    sessionManager = new SessionManager(dbManager);
    chatHistoryManager = new ChatHistoryManager(dbManager);
    credentialStore = createTestCredentialStore(tmpDir);

    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      chatHistoryManager,
      authManager: stubAuth as unknown as AuthManager,
      agentFactory: () => {
        const claude = new FakeClaudeProcess();
        lastClaude = claude;
        allClaudes.push(claude);
        return claude as any;
      },
      workspaceDir: tmpDir,
      serveStatic: false,
    });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const match = /:(\d+)$/.exec(address);
    port = match ? Number(match[1]) : 0;
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore cleanup errors
    }
  });

  it("concurrent WS send_message can NOT clobber an active dispatched turn's agent slot", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    const dispatchPromise = app.inject({
      method: "POST",
      url: `/api/sessions/${client.sessionId}/agent/dispatch`,
      payload: { text: "[ci-fix] dispatched prompt" },
    });
    client.send({ type: "send_message", text: "concurrent ws" });

    const dispatchRes = await dispatchPromise;
    expect(dispatchRes.statusCode).toBe(200);

    const dispatchedAgent = await waitForClaude(() => lastClaude);
    expect(dispatchedAgent.lastPrompt).toBe("[ci-fix] dispatched prompt");

    const queued = await client.receiveType("message_queued");
    expect(queued).toMatchObject({ type: "message_queued", text: "concurrent ws" });

    expect(allClaudes.length).toBe(1);
    expect(allClaudes[0]).toBe(dispatchedAgent);

    client.close();
  });

  it("a stale done handler from a prior turn does NOT clear a later turn's agent slot", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    const firstRes = await app.inject({
      method: "POST",
      url: `/api/sessions/${client.sessionId}/agent/dispatch`,
      payload: { text: "first" },
    });
    expect(firstRes.statusCode).toBe(200);
    const firstAgent = await waitForClaude(() => lastClaude);

    await client.receiveType("system_user_message");

    const secondRes = await app.inject({
      method: "POST",
      url: `/api/sessions/${client.sessionId}/agent/dispatch`,
      payload: { text: "second" },
    });
    expect(secondRes.statusCode).toBe(200);
    expect(secondRes.json()).toMatchObject({ ok: true, queued: true });

    const queued = await client.receiveType("message_queued");
    expect(queued).toMatchObject({ text: "second" });

    // The queue drains at the result, so the first process can exit after the second starts.
    firstAgent.emit("event", { type: "result", subtype: "success", session_id: "s-first" });

    const secondAgent = await waitForClaude(() => lastClaude, firstAgent);
    expect(secondAgent.lastPrompt).toBe("second");
    expect(secondAgent).not.toBe(firstAgent);

    firstAgent.emit("done", 0);
    // The done handler awaits before it reaches the slot, so give it time to run.
    await new Promise((r) => setTimeout(r, 200));
    expect(app.runnerRegistry.get(client.sessionId)?.getAgent()).toBe(secondAgent);

    client.close();
  });

  it("a dispatched turn reuses a resident streaming agent instead of spawning a competing one-shot (docs/146 prod race)", async () => {
    credentialStore.setLiveSteering(true);

    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "first turn" });
    const streamingAgent = await waitForClaude(() => lastClaude);
    streamingAgent.initSession("race-resident-session");
    expect((streamingAgent as any).lastUseStreaming).toBe(true);

    const runner = (app as any).runnerRegistry.get(client.sessionId);
    await waitFor(() => runner.running && runner.isStreamingActive && runner.getAgent());

    streamingAgent.emit("event", { type: "result", subtype: "success", session_id: "race-resident-session" });
    await waitFor(() => !runner.running && runner.isStreamingActive && runner.getAgent());

    credentialStore.setLiveSteering(false);
    runner.dispatch(testDispatch({ text: "second instruction" }));

    await waitFor(() => streamingAgent.stdinData.includes("second instruction"));
    expect(allClaudes.length).toBe(1);
    expect(lastClaude).toBe(streamingAgent);
    expect(runner.getAgent()).toBe(streamingAgent);

    client.close();
  });

  it("a dispatched turn retires a resident spawned with the other session-status-card value (docs/303 req 21)", async () => {
    credentialStore.setLiveSteering(true);
    credentialStore.setSessionStatusCard(false);

    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "first turn" });
    const streamingAgent = await waitForClaude(() => lastClaude);
    streamingAgent.initSession("status-card-resident-session");

    const runner = (app as any).runnerRegistry.get(client.sessionId);
    await waitFor(() => runner.running && runner.isStreamingActive && runner.getAgent());

    streamingAgent.emit("event", { type: "result", subtype: "success", session_id: "status-card-resident-session" });
    await waitFor(() => !runner.running && runner.isStreamingActive && runner.getAgent());

    // Written to the store rather than through the settings service, so the toggle's own
    // sweep does not retire the resident: this is the session that sweep missed, and the
    // dispatched turn is the only thing left to notice.
    credentialStore.setSessionStatusCard(true);
    runner.dispatch(testDispatch({ text: "second instruction" }));

    await waitFor(() => allClaudes.length === 2);
    expect(runner.getAgent()).not.toBe(streamingAgent);
    expect(streamingAgent.stdinData).not.toContain("second instruction");

    client.close();
  });
});
