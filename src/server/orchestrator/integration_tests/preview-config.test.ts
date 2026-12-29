import { describe, it, expect, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  StubGitHubAuthManager,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";

describe("Integration: Preview config and session-switch cleanup", () => {
  let tmpDir: string;
  let port: number;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "preview-cfg-"));
    sessionManager = new SessionManager(dbManager);

    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      workspaceDir: tmpDir,
      serveStatic: false,
      authManager: new StubAuthManager() as any,
      githubAuthManager: new StubGitHubAuthManager() as any,
      sessionManager,
      agentFactory: () => new FakeClaudeProcess() as any,
    });

    await app.listen({ port: 0 });
    const addr = app.server.address();
    port = typeof addr === "object" && addr ? addr.port : 0;
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("sends preview_status on initial connect", async () => {
    const client = await TestClient.connect(port);
    const msg = await client.receiveType("preview_status");
    expect((msg as any).running).toBe(false);
    client.close();
  });

  it("clears on connect a Compose error that the browser kept from before", async () => {
    const client = await TestClient.connect(port);
    expect(await client.receiveType("compose_error")).toMatchObject({ message: "" });
    client.close();
  });
});
