import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { GitManager } from "../../shared/git.js";
import type { FastifyInstance } from "fastify";
import type { DatabaseManager } from "../../shared/database.js";
import {
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { GitHubAuthManager } from "../github-auth.js";
import { CredentialStore } from "../credential-store.js";
import { SecretStore } from "../secret-store.js";
import { initGlobalGitConfig } from "../git-config.js";

describe("Integration: Secrets API routes", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let dbManager: DatabaseManager;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-secrets-api-"));
    initGlobalGitConfig(tmpDir);

    app = await buildApp({
      createGitManager: (dir: string) => new GitManager(dir),
      databaseManager: dbManager,
      sessionManager: new SessionManager(dbManager),
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: new StubGitHubAuthManager() as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as any,
      credentialStore: new CredentialStore(tmpDir),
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
      // Ignore cleanup errors
    }
  });

  it("GET /api/secrets returns 400 without repoUrl", async () => {
    const res = await app.inject({ method: "GET", url: "/api/secrets" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("repoUrl");
  });

  it("GET /api/secrets returns empty keys for unknown repo", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/secrets?repoUrl=https://github.com/org/unknown",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ keys: [] });
  });

  it("GET /api/secrets returns key names only — never values", async () => {
    const repoUrl = "https://github.com/org/repo";
    await app.inject({
      method: "PUT",
      url: "/api/secrets",
      payload: { repoUrl, set: { API_KEY: "supersecret", DB_URL: "postgres://localhost" } },
    });

    const res = await app.inject({
      method: "GET",
      url: `/api/secrets?repoUrl=${encodeURIComponent(repoUrl)}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().keys.sort()).toEqual(["API_KEY", "DB_URL"]);
    expect(res.payload).not.toContain("supersecret");
    expect(res.json()).not.toHaveProperty("secrets");
  });

  it("PUT /api/secrets returns 400 without repoUrl", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/secrets",
      payload: { set: {} },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("repoUrl");
  });

  it("PUT /api/secrets accepts an empty body (clears nothing new)", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/secrets",
      payload: { repoUrl: "https://github.com/org/repo" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().saved).toBe(true);
  });

  it("PUT /api/secrets rejects a non-object set", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/secrets",
      payload: { repoUrl: "https://github.com/org/repo", set: "nope" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("set");
  });

  it("PUT /api/secrets saves typed values and GET lists their names", async () => {
    const repoUrl = "https://github.com/org/repo";

    const putRes = await app.inject({
      method: "PUT",
      url: "/api/secrets",
      payload: {
        repoUrl,
        set: { API_KEY: "test123", DB_URL: "postgres://localhost" },
      },
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json().saved).toBe(true);

    const getRes = await app.inject({
      method: "GET",
      url: `/api/secrets?repoUrl=${encodeURIComponent(repoUrl)}`,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().keys.sort()).toEqual(["API_KEY", "DB_URL"]);
  });

  it("PUT /api/secrets keeps existing values via `keep` without resending them", async () => {
    const repoUrl = "https://github.com/org/repo";

    await app.inject({
      method: "PUT",
      url: "/api/secrets",
      payload: { repoUrl, set: { KEEP_ME: "v1", ALSO: "v2" } },
    });

    await app.inject({
      method: "PUT",
      url: "/api/secrets",
      payload: { repoUrl, keep: ["KEEP_ME"], set: { NEW_ONE: "v3" } },
    });

    const res = await app.inject({
      method: "GET",
      url: `/api/secrets?repoUrl=${encodeURIComponent(repoUrl)}`,
    });
    expect(res.json().keys.sort()).toEqual(["KEEP_ME", "NEW_ONE"]);
    expect(res.json().keys).not.toContain("ALSO");
  });

  it.each([
    ["a NUL character", "a\0b", /NUL character/],
    ["an unpaired surrogate", "a\ud800b", /unpaired surrogate/],
  ])("PUT /api/secrets refuses a value with %s and saves nothing (planning#624)", async (_label, value, reason) => {
    const repoUrl = "https://github.com/org/repo";
    const res = await app.inject({
      method: "PUT",
      url: "/api/secrets",
      payload: { repoUrl, set: { GOOD: "ok", BAD: value } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/Secret "BAD" was not saved: its value/);
    expect(res.json().error).toMatch(reason);

    const list = await app.inject({
      method: "GET",
      url: `/api/secrets?repoUrl=${encodeURIComponent(repoUrl)}`,
    });
    expect(list.json().keys).toEqual([]);
  });

  const REPO = "https://github.com/org/repo";
  const put = (body: Record<string, unknown>) =>
    app.inject({ method: "PUT", url: "/api/secrets", payload: { repoUrl: REPO, ...body } });
  const stored = () => new SecretStore(dbManager).loadSecrets(REPO);

  it("PUT /api/secrets moves values to their new names via `rename`", async () => {
    await put({ set: { A: "a-value", B: "b-value", C: "c-value", D: "d-value" } });

    const res = await put({
      keep: ["C"],
      rename: [{ from: "A", to: "B" }, { from: "B", to: "A" }, { from: "D", to: "E" }],
    });

    expect(res.statusCode).toBe(200);
    expect(res.payload).not.toContain("-value");
    expect(stored()).toEqual({ A: "b-value", B: "a-value", C: "c-value", E: "d-value" });
  });

  it("PUT /api/secrets refuses a rename sent twice, so the original value survives", async () => {
    await put({ set: { A: "original" } });
    const body = { known: ["A"], rename: [{ from: "A", to: "B" }], set: { A: "replacement" } };

    expect((await put(body)).statusCode).toBe(200);
    expect((await put(body)).statusCode).toBe(400);
    expect(stored()).toEqual({ A: "replacement", B: "original" });
  });

  it.each([
    ["a name that is not stored", { rename: [{ from: "GONE", to: "NEW" }] }, /"GONE" was added, renamed or deleted/],
    ["a target that is kept", { keep: ["B"], rename: [{ from: "A", to: "B" }] }, /"B".*more than one/],
    ["a target that is set", { set: { B: "new" }, rename: [{ from: "A", to: "B" }] }, /"B".*more than one/],
    ["one target for two secrets", { rename: [{ from: "A", to: "N" }, { from: "B", to: "N" }] }, /"N".*more than one/],
    ["an empty target", { rename: [{ from: "A", to: "" }] }, /rename/],
    ["a malformed entry", { rename: ["A"] }, /rename/],
    ["a non-array", { rename: { A: "B" } }, /rename/],
    ["a kept name that is not stored", { keep: ["GONE"] }, /"GONE" was added, renamed or deleted/],
    ["a list that misses a stored name", { known: ["A"], keep: ["A"] }, /"B" was added, renamed or deleted/],
    ["a list with a name that is gone", { known: ["A", "B", "GONE"], keep: ["A", "B"] }, /"GONE" was added/],
    ["a malformed list of known names", { known: "A" }, /known/],
  ])("PUT /api/secrets refuses %s, and changes nothing", async (_case, body, reason) => {
    await put({ set: { A: "a-value", B: "b-value" } });

    const res = await put(body);

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(reason);
    expect(stored()).toEqual({ A: "a-value", B: "b-value" });
  });

  it("PUT /api/secrets overwrites a kept key when also present in `set`", async () => {
    const repoUrl = "https://github.com/org/repo";

    await app.inject({
      method: "PUT",
      url: "/api/secrets",
      payload: { repoUrl, set: { TOKEN: "old" } },
    });
    await app.inject({
      method: "PUT",
      url: "/api/secrets",
      payload: { repoUrl, keep: ["TOKEN"], set: { TOKEN: "new" } },
    });

    const res = await app.inject({
      method: "GET",
      url: `/api/secrets?repoUrl=${encodeURIComponent(repoUrl)}`,
    });
    expect(res.json().keys).toEqual(["TOKEN"]);
  });
});
