import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import { SessionManager } from "../sessions.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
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
let sessions: SessionManager;

beforeEach(async () => {
  db = createTestDatabaseManager();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-hosted-"));
  sessions = new SessionManager(db);
  app = await buildApp({
    createGitManager: (dir: string) => new GitManager(dir),
    sessionManager: sessions,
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

it("gives an attaching viewer the current list, not a buffered older state", async () => {
  const created = await app.inject({ method: "POST", url: "/api/_test/sessions", payload: { title: "Hosted" } });
  const { sessionId } = created.json<{ sessionId: string }>();
  fs.writeFileSync(
    path.join(sessions.get(sessionId)!.workspaceDir!, "shipit.yaml"),
    "hosted-previews:\n  planning:\n    url: https://p.example\n",
  );
  const first = await TestClient.connect(port, sessionId);
  await first.receiveType("hosted_previews");

  const runner = app.runnerRegistry.get(sessionId)!;
  runner.emitMessage({ type: "hosted_previews", sessionId, previews: [] });
  runner.emitMessage({ type: "compose_not_configured", sessionId });
  expect(runner.getTurnEventBuffer().map((m) => m.type)).toContain("compose_not_configured");
  first.close();

  const second = await TestClient.connect(port, sessionId);
  const seen: string[] = [];
  for (;;) {
    const msg = await second.receive(3000) as { type: string; previews?: unknown };
    seen.push(msg.type);
    if (msg.type === "hosted_previews") {
      expect(msg.previews).toEqual([{ name: "planning", url: "https://p.example/" }]);
      break;
    }
  }
  expect(seen).not.toContain("compose_not_configured");
  second.close();
});
