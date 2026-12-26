import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { CredentialStore } from "../credential-store.js";
import type { DatabaseManager } from "../../shared/database.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";

const ROUTE = "cred_a";

describe("Integration: a typed turn updates the status of the credential it used (planning#358)", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let credentialStore: CredentialStore;
  let dbManager: DatabaseManager;
  let claude: FakeClaudeProcess | null;

  beforeEach(async () => {
    claude = null;
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "typed-turn-credential-"));
    credentialStore = createTestCredentialStore(tmpDir);
    credentialStore.upsertCredentialRouteWithSecret({
      id: ROUTE, serviceId: "anthropic", billingMode: "sub", via: "string", label: "Key",
      isPrimary: true, status: "ready", createdAt: 0, updatedAt: 0,
    }, "not-a-real-token");
    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager: new SessionManager(dbManager),
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => {
        claude = new FakeClaudeProcess();
        return claude as never;
      },
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    port = Number(/:(\d+)$/.exec(await app.listen({ port: 0, host: "127.0.0.1" }))![1]);
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const status = () => credentialStore.getCredentialRoute(ROUTE)?.status;

  async function type(): Promise<{ client: TestClient; agent: FakeClaudeProcess }> {
    const client = await TestClient.connect(port);
    await client.receive();
    client.send({ type: "send_message", text: "go" });
    return { client, agent: await waitForClaude(() => claude!) };
  }

  it("marks a refused credential", async () => {
    const { client, agent } = await type();
    agent.emit("auth_required");
    await expect.poll(status).toBe("auth_failed");
    client.close();
  });

  it("clears the mark when a turn succeeds with it", async () => {
    credentialStore.markCredentialRouteAuthFailed(ROUTE);
    const { client, agent } = await type();
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli" });
    await expect.poll(status).toBe("ready");
    client.close();
  });
});
