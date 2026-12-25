import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { DatabaseManager } from "../../shared/database.js";
import {
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";

describe("Integration: the user's own Present tab routes", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionId: string;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-present-route-"));
    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager: new SessionManager(dbManager),
      chatHistoryManager: new ChatHistoryManager(dbManager),
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => new FakeClaudeProcess() as never,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    await app.ready();
    const created = await app.inject({ method: "POST", url: "/api/_test/sessions", payload: { title: "Docs" } });
    ({ sessionId } = created.json<{ sessionId: string }>());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const present = (id: string, payload: object) =>
    app.inject({ method: "POST", url: `/api/sessions/${id}/present`, payload });

  function useRunner(runner: unknown) {
    vi.spyOn(app.runnerRegistry, "get").mockReturnValue(runner as never);
  }

  it("returns the entry the runner presented", async () => {
    const presentFile = vi.fn(async (file: string) => ({ presentId: "pres_1", filePath: file }));
    useRunner({ presentFile });
    const res = await present(sessionId, { file: "docs/plan.md" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ presentId: "pres_1", filePath: "docs/plan.md" });
  });

  it("answers 404 with the reason for a file that cannot be read", async () => {
    useRunner({ presentFile: async () => { throw new Error('Could not read file "x.md": ENOENT'); } });
    const res = await present(sessionId, { file: "x.md" });
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: string }>().error).toContain("Could not read file");
  });

  it("marks content whose file is gone, apart from a session that is not active", async () => {
    const url = `/api/sessions/${sessionId}/present/pres_1/content`;
    useRunner({ proxyPresentRaw: async () => { throw new Error("Presentation file is no longer on disk"); } });
    const gone = await app.inject({ method: "GET", url });
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toMatchObject({ code: "artifact_gone" });

    useRunner(undefined);
    const inactive = await app.inject({ method: "GET", url });
    expect(inactive.statusCode).toBe(404);
    expect(inactive.json()).not.toHaveProperty("code");
  });

  it("removes an entry by its id", async () => {
    const removePresentation = vi.fn(async (_id: string) => {});
    useRunner({ removePresentation });
    const res = await app.inject({ method: "DELETE", url: `/api/sessions/${sessionId}/present/pres_1` });
    expect(res.statusCode).toBe(200);
    expect(removePresentation).toHaveBeenCalledExactlyOnceWith("pres_1");
  });

  it("refuses a missing file, an unknown session, and a runner with no Present tab", async () => {
    expect((await present(sessionId, {})).statusCode).toBe(400);
    expect((await present("no-such-session", { file: "a.md" })).statusCode).toBe(404);
    useRunner({});
    expect((await present(sessionId, { file: "a.md" })).statusCode).toBe(501);
  });
});
