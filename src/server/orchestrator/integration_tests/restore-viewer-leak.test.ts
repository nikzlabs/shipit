import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import type * as SessionService from "../services/session.js";
import type { DatabaseManager } from "../../shared/database.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
  createTestSession,
} from "./test-helpers.js";

const gate = vi.hoisted(() => ({ entered: false, hold: undefined as Promise<void> | undefined }));

vi.mock("../services/session.js", async (importOriginal) => ({
  ...await importOriginal<typeof SessionService>(),
  restoreSessionWorkspace: async () => {
    gate.entered = true;
    await gate.hold;
  },
}));

describe("Integration: a socket that closes while its session's workspace is restored", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let sessionId: string;
  let release: () => void;

  beforeEach(async () => {
    gate.entered = false;
    gate.hold = new Promise((resolve) => { release = resolve; });
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-viewer-"));
    sessionManager = new SessionManager(dbManager);
    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => new FakeClaudeProcess() as unknown as never,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
  });

  afterEach(async () => {
    release();
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const viewers = (): number | undefined => app.runnerRegistry.get(sessionId)?.viewerCount;

  async function openWhileRestoring(): Promise<TestClient> {
    ({ sessionId } = await createTestSession(sessionManager, tmpDir));
    sessionManager.setRemoteUrl(sessionId, "https://github.com/octocat/hello-world.git");
    const client = await TestClient.connect(port, sessionId);
    await vi.waitFor(() => expect(gate.entered).toBe(true));
    return client;
  }

  it("leaves no viewer on the runner", async () => {
    const client = await openWhileRestoring();
    client.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await vi.waitFor(() => expect(viewers()).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(viewers()).toBe(0);
  });

  it("attaches a socket that stayed open", async () => {
    const client = await openWhileRestoring();
    release();
    await vi.waitFor(() => expect(viewers()).toBe(1));
    client.close();
    await vi.waitFor(() => expect(viewers()).toBe(0));
  });
});
