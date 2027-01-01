import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { registerContainerOriginGuard } from "../api-container-guard.js";
import { registerSessionCrudRoutes } from "../api-routes-session-crud.js";
import type { ApiDeps } from "../api-routes.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "../github-auth.js";
import { ChatHistoryManager } from "../chat-history.js";
import { RepoStore } from "../repo-store.js";
import { SessionManager } from "../sessions.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import {
  DEFAULT_MAX_ACTIVE_SPAWNED_SESSIONS, DEFAULT_MAX_SPAWNED_SESSIONS_PER_TURN,
} from "../services/child-sessions.js";
import {
  FakeClaudeProcess, StubAuthManager, StubGitHubAuthManager, TestClient, createTestCredentialStore,
  createTestDatabaseManager, createTestSession, pinGitToLocalTransports, seedRepoCacheWithLocalBare,
} from "./test-helpers.js";

const REPO = "https://github.com/acme/api.git";

describe("Integration: the limit of child sessions per session (docs/363)", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let restoreGit: () => void;

  beforeEach(async () => {
    restoreGit = pinGitToLocalTransports();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-child-limit-"));
    dbManager = createTestDatabaseManager();
    sessionManager = new SessionManager(dbManager);
    const repoStore = new RepoStore(dbManager);
    const credentialStore = createTestCredentialStore(tmpDir);
    seedRepoCacheWithLocalBare({ tmpDir, repoUrl: REPO, bare: true });
    repoStore.add(REPO);
    repoStore.setReady(REPO);
    repoStore.setTrusted(REPO, true);
    app = await buildApp({
      credentialStore,
      databaseManager: dbManager,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      repoStore,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: new StubGitHubAuthManager() as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as never,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    port = Number(/:(\d+)$/.exec(await app.listen({ port: 0, host: "127.0.0.1" }))?.[1] ?? 0);
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    restoreGit();
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const put = (id: string, limit: unknown) =>
    app.inject({ method: "PUT", url: `/api/sessions/${id}/child-limit`, payload: { limit } });
  const spawn = (id: string, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: "POST", url: `/api/sessions/${id}/spawn`, payload: { prompt: "Add it", title: "Child", ...payload },
    });

  async function session(parentId?: string): Promise<string> {
    const { sessionId } = await createTestSession(sessionManager, tmpDir);
    sessionManager.setRemoteUrl(sessionId, REPO);
    if (parentId) {
      sessionManager.setParentSession(
        sessionId, parentId, undefined, sessionManager.get(parentId)?.rootSessionId ?? parentId,
      );
    }
    return sessionId;
  }

  it("answers what was set and what holds, and refuses anything else", async () => {
    const id = await session();
    expect((await put(id, 24)).json()).toEqual({ limit: 24, inEffect: 24 });
    expect((await put(id, "unlimited")).json()).toEqual({ limit: "unlimited", inEffect: "unlimited" });
    for (const bad of [undefined, 0, -1, 1.5, "24", "none", true]) {
      expect((await put(id, bad)).statusCode).toBe(400);
    }
    expect(sessionManager.childLimit(id)).toBe("unlimited");
    expect((await put(id, null)).json()).toEqual({ limit: null, inEffect: DEFAULT_MAX_ACTIVE_SPAWNED_SESSIONS });
    expect((await put("nope", 3)).statusCode).toBe(404);
  });

  it("refuses a pool session, which would carry the value to whoever opens it next", async () => {
    const id = await session();
    sessionManager.setWarm(id, true);
    expect((await put(id, 3)).statusCode).toBe(404);
    expect(sessionManager.childLimit(id)).toBeUndefined();
  });

  it("holds for the next spawn, and the refusal carries the number", { timeout: 30_000 }, async () => {
    const parent = await session();
    const child = await session(parent);
    await put(parent, 1);
    const refused = await spawn(parent);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: "child_limit", limit: 1 });
    expect(refused.json<{ error: string }>().error).toContain("Only the user can change the limit");

    // The session below has the default, not its parent's number.
    await session(child);
    expect((await spawn(child)).statusCode).toBe(200);

    await put(parent, 2);
    expect((await spawn(parent)).statusCode).toBe(200);
    expect((await spawn(parent)).json()).toMatchObject({ code: "child_limit", limit: 2 });
  });

  it("answers with the refusal also when its card cannot be recorded", async () => {
    const parent = await session();
    await session(parent);
    await put(parent, 1);
    const client = await TestClient.connect(port, parent);
    const append = vi.spyOn(ChatHistoryManager.prototype, "append").mockImplementation(() => {
      throw new Error("database is locked");
    });
    try {
      await client.receive();
      const refused = await spawn(parent);
      expect(append).toHaveBeenCalled();
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toMatchObject({ code: "child_limit", limit: 1 });
    } finally {
      append.mockRestore();
      client.close();
    }
  });

  it("starts more than the default without a limit, and the cap per turn stays", { timeout: 30_000 }, async () => {
    const parent = await session();
    for (let i = 0; i < DEFAULT_MAX_ACTIVE_SPAWNED_SESSIONS; i++) await session(parent);
    expect((await spawn(parent)).json()).toMatchObject({
      code: "child_limit", limit: DEFAULT_MAX_ACTIVE_SPAWNED_SESSIONS,
    });
    await put(parent, "unlimited");
    expect((await spawn(parent)).statusCode).toBe(200);

    for (const child of sessionManager.findChildren(parent).slice(0, DEFAULT_MAX_SPAWNED_SESSIONS_PER_TURN)) {
      sessionManager.setSpawnedByTurn(child.id, "turn-1");
    }
    const perTurn = await spawn(parent, { spawnedByTurn: "turn-1" });
    expect(perTurn.statusCode).toBe(429);
    expect(perTurn.json()).not.toHaveProperty("limit");
  });

  it("holds when several spawns run at once, and leaves no session of the refused ones", { timeout: 30_000 }, async () => {
    const parent = await session();
    await put(parent, 2);
    const before = sessionManager.listAllIncludingWarm().length;
    const codes = (await Promise.all([spawn(parent), spawn(parent), spawn(parent), spawn(parent)]))
      .map((res) => res.statusCode).sort();
    expect(codes).toEqual([200, 200, 429, 429]);
    expect(sessionManager.findChildren(parent)).toHaveLength(2);
    // A claimed session that was not removed is still warm, and in no other list.
    expect(sessionManager.listAllIncludingWarm()).toHaveLength(before + 2);
  });

  it("holds the cap per turn when several spawns run at once", { timeout: 30_000 }, async () => {
    const parent = await session();
    await put(parent, "unlimited");
    for (let i = 1; i < DEFAULT_MAX_SPAWNED_SESSIONS_PER_TURN; i++) {
      sessionManager.setSpawnedByTurn(await session(parent), "turn-1");
    }
    const codes = (await Promise.all([
      spawn(parent, { spawnedByTurn: "turn-1" }), spawn(parent, { spawnedByTurn: "turn-1", detached: true }),
    ])).map((res) => res.statusCode).sort();
    expect(codes).toEqual([200, 429]);
  });

  it("tells the open session's viewer", async () => {
    const id = await session();
    const client = await TestClient.connect(port, id);
    try {
      await client.receive();
      await put(id, 24);
      for (;;) {
        const msg = await client.receiveType("session_details") as { childLimit?: unknown };
        if (msg.childLimit === undefined) continue;
        expect(msg.childLimit).toBe(24);
        break;
      }
    } finally {
      client.close();
    }
  });
});

describe("PUT /api/sessions/:id/child-limit — who may call it (docs/363 req 5)", () => {
  it("refuses the session's own agent and Compose containers, and serves the user's side", async () => {
    const dbManager = createTestDatabaseManager();
    const sessionManager = new SessionManager(dbManager);
    sessionManager.track("s1", "Mine");
    const app = Fastify({ logger: false });
    registerContainerOriginGuard(app, {
      containerManager: {
        getSessionByContainerIp: (ip) => (ip === "172.18.0.5" ? { sessionId: "s1" } : undefined),
        getSessionByAnyContainerIp: async (ip) => (ip === "172.18.0.6" ? { sessionId: "s1" } : undefined),
      },
    });
    await registerSessionCrudRoutes(app, { sessionManager } as unknown as ApiDeps);
    const call = (remoteAddress: string) =>
      app.inject({ method: "PUT", url: "/api/sessions/s1/child-limit", payload: { limit: "unlimited" }, remoteAddress });
    try {
      for (const ip of ["172.18.0.5", "172.18.0.6"]) {
        expect((await call(ip)).statusCode).toBe(403);
        expect(sessionManager.childLimit("s1")).toBeUndefined();
      }
      expect((await call("10.0.0.9")).statusCode).toBe(200);
      expect(sessionManager.childLimit("s1")).toBe("unlimited");
    } finally {
      await app.close();
      dbManager.close();
    }
  });
});
