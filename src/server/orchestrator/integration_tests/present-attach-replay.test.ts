import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import { PresentStore } from "../present-store.js";
import {
  createTestCredentialStore,
  createTestDatabaseManager,
  FakeClaudeProcess,
  StubAuthManager,
  TestClient,
} from "./test-helpers.js";

let app: FastifyInstance;
let port: number;
let tmpDir: string;
let db: DatabaseManager;

beforeEach(async () => {
  db = createTestDatabaseManager();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-present-replay-"));
  app = await buildApp({
    createGitManager: (dir: string) => new GitManager(dir),
    databaseManager: db,
    authManager: new StubAuthManager() as unknown as AuthManager,
    credentialStore: createTestCredentialStore(tmpDir),
    agentFactory: () => new FakeClaudeProcess() as never,
    workspaceDir: tmpDir,
    serveStatic: false,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as { port: number }).port;
});

afterEach(async () => {
  await app.close();
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// The full buffer drops events from its middle, so either half of a pair can be missing.
it("replays only the buffered present events that still hold", async () => {
  const created = await app.inject({ method: "POST", url: "/api/_test/sessions", payload: { title: "Present" } });
  const { sessionId } = created.json<{ sessionId: string }>();
  const first = await TestClient.connect(port, sessionId);
  await first.receiveType("armed_items");

  const entry = (presentId: string) => ({
    presentId,
    mimeType: "text/html",
    filePath: `${presentId}.html`,
    createdAt: "2026-12-01T00:00:00.000Z",
  });
  new PresentStore(db).record({ ...entry("shown"), sessionId, resolvedPath: "shown.html" });
  const runner = app.runnerRegistry.get(sessionId)!;
  runner.emitMessage({ type: "present_content", sessionId, ...entry("removed") });
  runner.emitMessage({ type: "present_cleared", sessionId, presentId: "shown" });
  runner.emitMessage({ type: "present_cleared", sessionId });
  runner.emitMessage({ type: "present_content", sessionId, ...entry("shown"), createdAt: "2026-11-30T00:00:00.000Z" });
  runner.emitMessage({ type: "present_content", sessionId, ...entry("shown") });
  runner.emitMessage({ type: "present_cleared", sessionId, presentId: "removed" });
  first.close();

  const second = await TestClient.connect(port, sessionId);
  const replayed: unknown[] = [];
  for (;;) {
    const msg = await second.receive(3000) as { type: string; presentId?: string };
    if (msg.type.startsWith("present_")) replayed.push([msg.type, msg.presentId]);
    if (msg.type === "armed_items") break;
  }
  expect(replayed).toEqual([["present_content", "shown"], ["present_cleared", "removed"]]);
  second.close();
});
