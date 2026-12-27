import { expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { RepoStore } from "../repo-store.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "../github-auth.js";
import {
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
  seedRepoCacheWithLocalBare,
} from "./test-helpers.js";

export interface SpawnTestApp {
  app: FastifyInstance;
  port: number;
  sessionManager: SessionManager;
  spawnedAgents: FakeClaudeProcess[];
  createParent: (title?: string) => Promise<string>;
  spawnChild: (parentId: string, child: { prompt: string; title: string }) => Promise<string>;
  close: () => Promise<void>;
}

/** An app that can spawn children of `repoUrl`. The test file must mock `../session-namer.js` itself. */
export async function createSpawnTestApp(
  repoUrl: string,
  githubAuth = new StubGitHubAuthManager(),
): Promise<SpawnTestApp> {
  const dbManager = createTestDatabaseManager();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-spawn-app-"));
  const origGitTerminalPrompt = process.env.GIT_TERMINAL_PROMPT;
  process.env.GIT_TERMINAL_PROMPT = "0";
  const spawnedAgents: FakeClaudeProcess[] = [];

  const sessionManager = new SessionManager(dbManager);
  const repoStore = new RepoStore(dbManager);
  const credentialStore = createTestCredentialStore(tmpDir);
  seedRepoCacheWithLocalBare({ tmpDir, repoUrl, seedFiles: { "README.md": "# x\n" } });
  repoStore.add(repoUrl);
  repoStore.setReady(repoUrl);
  repoStore.setTrusted(repoUrl, true);

  const app = await buildApp({
    credentialStore,
    createGitManager: (dir: string) => new GitManager(dir),
    sessionManager,
    repoStore,
    authManager: new StubAuthManager() as unknown as AuthManager,
    githubAuthManager: githubAuth as unknown as GitHubAuthManager,
    agentFactory: () => {
      const a = new FakeClaudeProcess();
      spawnedAgents.push(a);
      return a as never;
    },
    workspaceDir: tmpDir,
    serveStatic: false,
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);

  async function createParent(title = "Parent"): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/_test/sessions", payload: { title } });
    expect(res.statusCode).toBe(200);
    const { sessionId, workspaceDir } = res.json<{ sessionId: string; workspaceDir: string }>();
    fs.writeFileSync(path.join(workspaceDir, "README.md"), "# Parent\n");
    execSync("git add README.md && git -c user.email=t@t.com -c user.name=T commit -m init", { cwd: workspaceDir });
    sessionManager.setRemoteUrl(sessionId, repoUrl);
    return sessionId;
  }

  async function spawnChild(parentId: string, child: { prompt: string; title: string }): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${parentId}/spawn`,
      payload: { ...child, spawnedByTurn: "turn-1" },
    });
    expect(res.statusCode).toBe(200);
    return res.json<{ sessionId: string }>().sessionId;
  }

  async function close(): Promise<void> {
    try {
      await app.close();
    } finally {
      dbManager.close();
      if (origGitTerminalPrompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
      else process.env.GIT_TERMINAL_PROMPT = origGitTerminalPrompt;
    }
    await new Promise((r) => setTimeout(r, 50));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* ignore */ }
  }

  return { app, port, sessionManager, spawnedAgents, createParent, spawnChild, close };
}
