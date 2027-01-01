import { describe, it, expect, afterEach, vi } from "vitest";

vi.mock("../session-namer.js", () => ({
  generateSessionName: vi.fn().mockResolvedValue({ name: null }),
}));

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { DatabaseManager } from "../../shared/database.js";
import {
  FakeClaudeProcess,
  StubAuthManager,
  StubGitHubAuthManager,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";

// docs/357-interrupted-turn-notice — the boot sweep runs inside buildApp, before it returns.
describe("Integration: a turn cut off by a restart (docs/357)", () => {
  let app: FastifyInstance | undefined;
  let dbManager: DatabaseManager;
  let tmpDir: string;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("puts a notice in the child's chat and in its parent's inbox", async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-interrupted-"));
    const sessionManager = new SessionManager(dbManager);
    const parent = sessionManager.track("parent-1", "Coordinator", path.join(tmpDir, "parent"));
    const child = sessionManager.track("child-1", "Fix the bug", path.join(tmpDir, "child"));
    sessionManager.setParentSession(child.id, parent.id);
    // What the orchestrator that went down left: a finished user row, then the turn's open rows.
    const earlier = new ChatHistoryManager(dbManager);
    earlier.append(child.id, { role: "user", text: "fix it" });
    earlier.replaceInProgress(child.id, [{ role: "assistant", text: "Running the tests", inProgress: true }]);

    app = await buildApp({
      databaseManager: dbManager,
      sessionManager,
      credentialStore: createTestCredentialStore(tmpDir),
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: new StubGitHubAuthManager() as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as never,
      workspaceDir: tmpDir,
      serveStatic: false,
    });

    const rows = new ChatHistoryManager(dbManager).load(child.id);
    expect(rows.map((m) => m.text.slice(0, 40))).toEqual([
      "fix it",
      "Running the tests",
      "This turn was interrupted by a restart o",
    ]);
    expect(rows.some((m) => m.inProgress)).toBe(false);
    expect(rows[2]).toMatchObject({ notice: true, noticeLevel: "warn" });
    expect(sessionManager.get(child.id)?.lastTurnErrored).toBe(true);

    const inbox = await app.inject({ method: "POST", url: `/api/sessions/${parent.id}/inbox/read`, payload: {} });
    expect(inbox.statusCode).toBe(200);
    const messages = inbox.json().messages as { text: string }[];
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toContain("Child session stopped mid-turn: Fix the bug (child-1)");
    expect(new ChatHistoryManager(dbManager).load(parent.id)).toEqual([]);
  });
});
