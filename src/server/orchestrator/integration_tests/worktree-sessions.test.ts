import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";

import type { FastifyInstance } from "fastify";
import type { WsSessionForked } from "../../shared/types.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";

describe("Integration: Session clones", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let sessionManager: SessionManager;
  let lastClaude: FakeClaudeProcess | null;
  let dbManager: DatabaseManager;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-session-clone-"));
    lastClaude = null;

    sessionManager = new SessionManager(dbManager);

    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => {
        lastClaude = new FakeClaudeProcess();
        return lastClaude as any;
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

  async function createAndActivateSession(
    client: TestClient,
    title: string,
  ): Promise<string> {
    client.send({ type: "send_message", text: title });

    const claude = await waitForClaude(() => lastClaude);
    claude.emit("event", {
      type: "system",
      subtype: "init",
      session_id: "test-session",
      tools: ["Write"],
    });
    claude.finish("test-session");

    let sessionId = "";
    try {
      while (true) {
        const msg = await client.receive(500);
        if (msg.type === "session_started") {
          sessionId = (msg as any).session.id;
        }
      }
    } catch {
      // Timeout — no more messages
    }

    if (!sessionId) {
      const sessions = sessionManager.list();
      if (sessions.length > 0) {
        sessionId = sessions[0].id;
      }
    }

    return sessionId;
  }

  it("list sibling sessions returns 404 for nonexistent session", async () => {
    const res = await app.inject({ method: "GET", url: "/api/sessions/nonexistent/worktrees" });
    expect(res.statusCode).toBe(404);
  });

  it("list sibling sessions returns empty for session without remoteUrl", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    const sessionId = await createAndActivateSession(client, "Parent");

    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/worktrees` });
    expect(res.statusCode).toBe(200);
    const worktrees = res.json().worktrees;
    expect(worktrees.length).toBe(0);

    client.close();
  });

  it("archiving a forked session with no remote keeps its workspace", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    const parentId = await createAndActivateSession(client, "Parent");
    client.close();

    const parentClient = await TestClient.connect(port, parentId);
    await parentClient.receiveType("preview_status");
    parentClient.send({ type: "rewind_at_gap", gapPosition: 0, action: "fork", sessionName: "To archive" });
    const { childSessionId: childId } = await parentClient.receiveType("session_forked") as WsSessionForked;
    parentClient.close();
    const childSession = sessionManager.get(childId);
    const childDir = childSession!.workspaceDir!;

    const archiveRes = await app.inject({ method: "DELETE", url: `/api/sessions/${childId}` });
    expect(archiveRes.statusCode).toBe(200);

    const child = sessionManager.get(childId);
    expect(child?.archived).toBe(true);

    // With no remote, unarchive cannot restore a deleted workspace.
    expect(fs.existsSync(childDir)).toBe(true);
  }, 15_000);
});
