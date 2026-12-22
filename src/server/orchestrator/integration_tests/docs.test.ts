import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";


import type { FastifyInstance } from "fastify";
import {
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";
import type { DocEntry } from "../../shared/types.js";

describe("Integration: Docs", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let sessionId: string;
  let sessionDir: string;
  let dbManager: DatabaseManager;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-docs-"));

    sessionId = crypto.randomUUID();
    sessionDir = path.join(tmpDir, "sessions", sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "README.md"), "# Hello\nWorld");

    const sessionManager = new SessionManager(dbManager);
    sessionManager.track(sessionId, "Test session", sessionDir);

    const credentialStore = createTestCredentialStore(tmpDir);

    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => new FakeClaudeProcess() as any,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore cleanup errors.
    }
  });

  it("list_docs returns DocEntry array", async () => {
    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/docs` });
    expect(res.statusCode).toBe(200);
    const { docs } = res.json() as { docs: DocEntry[] };
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ path: "README.md", title: "README" });
    expect(docs[0].issues).toBeUndefined();
  });

  it("returns the issue pointer from frontmatter", async () => {
    const featureDir = path.join(sessionDir, "docs", "001-my-feature");
    fs.mkdirSync(featureDir, { recursive: true });
    fs.writeFileSync(
      path.join(featureDir, "plan.md"),
      "---\nissue: https://linear.app/example/issue/TRACKER-28/decouple\n---\n# My Feature\n\nDescription.",
    );

    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/docs` });
    expect(res.statusCode).toBe(200);
    const { docs } = res.json() as { docs: DocEntry[] };
    const tracked = docs.find((d) => d.issues !== undefined);
    expect(tracked).toMatchObject({
      path: "docs/001-my-feature/plan.md",
      issues: ["https://linear.app/example/issue/TRACKER-28/decouple"],
      title: "My Feature",
    });
  });

  it("get_doc returns file content", async () => {
    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/docs/README.md` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.path).toBe("README.md");
    expect(body.content).toBe("# Hello\nWorld");
  });

  it("get_doc opens a file with a # in its name", async () => {
    fs.writeFileSync(path.join(sessionDir, "issue-#42.md"), "# 42");
    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/docs/issue-%2342.md` });
    expect(res.json()).toMatchObject({ path: "issue-#42.md", content: "# 42" });
  });

  it("get_doc rejects path traversal", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/docs/..%2F..%2Fetc%2Fpasswd`,
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  it("get_doc returns error for non-existent file", async () => {
    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/docs/does-not-exist.md` });
    expect(res.statusCode).toBe(404);
  });
});
