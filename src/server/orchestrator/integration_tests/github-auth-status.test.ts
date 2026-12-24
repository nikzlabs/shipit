import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { GitHubAuthManager } from "../github-auth.js";


import type { FastifyInstance } from "fastify";
import {
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";

describe("Integration: GitHub auth status & tokens", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let credentialStore: ReturnType<typeof createTestCredentialStore>;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-gh-status-"));

    const sessionManager = new SessionManager(dbManager);

    const githubAuthManager = new StubGitHubAuthManager();

    credentialStore = createTestCredentialStore(tmpDir);

    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: githubAuthManager as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as any,
      workspaceDir: tmpDir,
      serveStatic: false,
    });

    await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  it("bootstrap returns unauthenticated GitHub status by default", async () => {
    const res = await app.inject({ method: "GET", url: "/api/bootstrap" });
    expect(res.statusCode).toBe(200);
    expect(res.json().githubStatus.authenticated).toBe(false);
  });

  const onboarded = async () =>
    (await app.inject({ method: "GET", url: "/api/bootstrap" })).json().githubStatus.onboarded as boolean;

  it("asks for the first-run GitHub step only until GitHub was connected once", async () => {
    expect(await onboarded()).toBe(false);
    credentialStore.stampGithubOnboardingCompleted();
    expect(await onboarded()).toBe(true);
  });

  it("skips the first-run GitHub step when the dogfood service says so", async () => {
    vi.stubEnv("SKIP_GITHUB_ONBOARDING", "1");
    expect(await onboarded()).toBe(true);
  });
});
