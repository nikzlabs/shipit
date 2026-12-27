import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import type { FastifyInstance } from "fastify";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
  recordSse,
  type SseEvent,
} from "./test-helpers.js";
import type { CredentialStore } from "../credential-store.js";
import { DatabaseManager } from "../../shared/database.js";

interface EventLog { events: SseEvent[] }

function lifecycle(log: EventLog, sessionId: string): string[] {
  return log.events
    .filter((e) => (e.event === "session_agent_started" || e.event === "session_agent_finished")
      && (e.data as { sessionId?: string }).sessionId === sessionId)
    .map((e) => (e.event === "session_agent_started" ? "started" : "finished"));
}

describe("Integration: a CLI-started turn on the global SSE (docs/267)", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let credentialStore: CredentialStore;
  let lastClaude: FakeClaudeProcess = null as never;
  let dbManager: DatabaseManager;
  let sse: Awaited<ReturnType<typeof recordSse>> | null = null;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    lastClaude = null as never;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-wake-sse-"));
    credentialStore = createTestCredentialStore(tmpDir);
    credentialStore.setLiveSteering(true);

    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager: new SessionManager(dbManager),
      chatHistoryManager: new ChatHistoryManager(dbManager),
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => {
        lastClaude = new FakeClaudeProcess();
        return lastClaude as never;
      },
      workspaceDir: tmpDir,
      serveStatic: false,
    });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
  });

  afterEach(async () => {
    sse?.close();
    sse = null;
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* ignore cleanup errors */ }
  });

  const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

  async function waitForLifecycle(
    log: EventLog,
    sessionId: string,
    length: number,
    timeoutMs = 4000,
  ): Promise<string[]> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (lifecycle(log, sessionId).length >= length) return lifecycle(log, sessionId);
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(
      `timed out waiting for ${length} lifecycle frames; saw ${JSON.stringify(lifecycle(log, sessionId))}`,
    );
  }

  it("announces a self-woken turn and retracts it when that turn ends", async () => {
    sse = await recordSse(port);
    const client = await TestClient.connect(port);
    await client.receive();
    const sessionId = client.sessionId;

    client.send({ type: "send_message", text: "Run the consult in the background" });
    const claude = await waitForClaude(() => lastClaude);
    expect(claude.lastUseStreaming).toBe(true);
    claude.initSession("wake-sse-session");
    claude.emit("event", { type: "result", subtype: "success", session_id: "wake-sse-session" });
    expect(await waitForLifecycle(sse, sessionId, 2)).toEqual(["started", "finished"]);

    claude.emit("event", {
      type: "agent_self_wake",
      taskId: "bg-1",
      summary: "reviewer finished",
      status: "completed",
    });
    expect(await waitForLifecycle(sse, sessionId, 3)).toEqual(["started", "finished", "started"]);

    claude.emit("event", { type: "result", subtype: "success", session_id: "wake-sse-session" });
    expect(await waitForLifecycle(sse, sessionId, 4))
      .toEqual(["started", "finished", "started", "finished"]);

    client.close();
  });

  it("announces a turn the CLI started from a late steer, where assistant output is the only signal", async () => {
    sse = await recordSse(port);
    const client = await TestClient.connect(port);
    await client.receive();
    const sessionId = client.sessionId;

    client.send({ type: "send_message", text: "Turn one" });
    const claude = await waitForClaude(() => lastClaude);
    claude.initSession("wake-sse-steer");
    claude.emit("event", { type: "result", subtype: "success", session_id: "wake-sse-steer" });
    expect(await waitForLifecycle(sse, sessionId, 2)).toEqual(["started", "finished"]);

    claude.emit("event", { type: "assistant", message: { content: [{ type: "text", text: "renaming it" }] } });
    expect(await waitForLifecycle(sse, sessionId, 3)).toEqual(["started", "finished", "started"]);

    claude.emit("event", { type: "result", subtype: "success", session_id: "wake-sse-steer" });
    expect(await waitForLifecycle(sse, sessionId, 4))
      .toEqual(["started", "finished", "started", "finished"]);

    client.close();
  });

  it("retracts the announcement when the adopted turn's process dies without a result", async () => {
    sse = await recordSse(port);
    const client = await TestClient.connect(port);
    await client.receive();
    const sessionId = client.sessionId;

    client.send({ type: "send_message", text: "Run the consult in the background" });
    const claude = await waitForClaude(() => lastClaude);
    claude.initSession("wake-sse-crash");
    claude.emit("event", { type: "result", subtype: "success", session_id: "wake-sse-crash" });
    await waitForLifecycle(sse, sessionId, 2);

    claude.emit("event", { type: "agent_self_wake", taskId: "bg-1", status: "completed" });
    expect(await waitForLifecycle(sse, sessionId, 3)).toEqual(["started", "finished", "started"]);

    claude.emit("done", 1);
    expect(await waitForLifecycle(sse, sessionId, 4))
      .toEqual(["started", "finished", "started", "finished"]);

    client.close();
  });

  it("announces one start per adopted turn, however many notifications it produces", async () => {
    sse = await recordSse(port);
    const client = await TestClient.connect(port);
    await client.receive();
    const sessionId = client.sessionId;

    client.send({ type: "send_message", text: "Kick off three jobs" });
    const claude = await waitForClaude(() => lastClaude);
    claude.initSession("wake-sse-burst");
    claude.emit("event", { type: "result", subtype: "success", session_id: "wake-sse-burst" });
    await waitForLifecycle(sse, sessionId, 2);

    for (const taskId of ["bg-1", "bg-2", "bg-3"]) {
      claude.emit("event", { type: "agent_self_wake", taskId, status: "completed" });
      await settle(30);
    }
    claude.emit("event", { type: "assistant", message: { content: [{ type: "text", text: "on it" }] } });
    await settle();

    expect(lifecycle(sse, sessionId)).toEqual(["started", "finished", "started"]);

    client.close();
  });
});
