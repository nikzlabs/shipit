import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { registerContainerOriginGuard } from "../api-container-guard.js";
import { registerSessionCrudRoutes } from "../api-routes-session-crud.js";
import type { ApiDeps } from "../api-routes.js";
import type { AgentMergeClaimStore } from "../agent-merge-claims.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import { ChatHistoryManager } from "../chat-history.js";
import { RepoStore } from "../repo-store.js";
import { SessionInboxStore } from "../session-inbox-store.js";
import { SessionManager } from "../sessions.js";
import type { DatabaseManager } from "../../shared/database.js";
import {
  StubAuthManager, TestClient, createTestCredentialStore, createTestDatabaseManager, createTestSession,
} from "./test-helpers.js";

const REPO = "https://github.com/owner/repo.git";
const REPO_ID = "github:owner/repo";

describe("Integration: agent merge per session (docs/362)", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let repoStore: RepoStore;
  let claims: AgentMergeClaimStore;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-agent-merge-"));
    sessionManager = new SessionManager(dbManager);
    repoStore = new RepoStore(dbManager);
    repoStore.add(REPO);
    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      sessionManager,
      repoStore,
      authManager: new StubAuthManager() as unknown as AuthManager,
      databaseManager: dbManager,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    port = Number(/:(\d+)$/.exec(await app.listen({ port: 0, host: "127.0.0.1" }))?.[1] ?? 0);
    claims = (app as unknown as { agentMergeClaims: AgentMergeClaimStore }).agentMergeClaims;
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const put = (id: string, mode: unknown) =>
    app.inject({ method: "PUT", url: `/api/sessions/${id}/agent-merge`, payload: { mode } });
  const patchRepo = (allowAgentMerge: boolean) =>
    app.inject({ method: "PATCH", url: `/api/repos/${encodeURIComponent(REPO)}`, payload: { allowAgentMerge } });
  const ask = async (id: string) =>
    (await app.inject({ method: "GET", url: `/api/sessions/${id}/settings/detail?key=project.allowAgentMerge` }))
      .json<{ value: unknown; effect: { state: string; detail?: string }; notes: string[] }>();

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

  async function sandbox(capabilities: Record<string, boolean>): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/sessions/sandbox", payload: { capabilities } });
    return res.json<{ session: { id: string } }>().session.id;
  }

  function arm(id: string, prNumber = 7): void {
    sessionManager.recordPrProvenance(id, prNumber, REPO_ID);
    expect(claims.arm({ sessionId: id, repoId: REPO_ID, prNumber, expectedSha: "sha", method: "merge" })).toBe(true);
  }

  it("refuses an unknown session and a value it does not know", async () => {
    expect((await put("nope", "deny")).statusCode).toBe(404);
    const id = await session();
    for (const mode of [undefined, true, "on"]) expect((await put(id, mode)).statusCode).toBe(400);
    expect(sessionManager.agentMergeSetBy(id)).toBeUndefined();
  });

  it("holds for the sessions below, now and later, and the nearest value wins", async () => {
    const root = await session();
    const child = await session(root);
    const other = await session();
    expect((await put(root, "allow")).json())
      .toEqual({ mode: "allow", setBy: { sessionId: root, title: "Test session", mode: "allow" } });
    const later = await session(child);
    for (const id of [child, later]) expect(sessionManager.agentMergeSetBy(id)?.sessionId).toBe(root);
    expect(sessionManager.agentMergeSetBy(other)).toBeUndefined();

    await put(child, "repository");
    expect(sessionManager.agentMergeSetBy(later)).toMatchObject({ sessionId: child, mode: "repository" });
    expect((await put(child, null)).json()).toMatchObject({ mode: null, setBy: { sessionId: root } });
    await put(root, null);
    expect(sessionManager.agentMergeSetBy(later)).toBeUndefined();
  });

  it("gives an agent that asks the answer for its own session", async () => {
    const root = await session();
    const child = await session(root);
    expect((await ask(child)).effect).toEqual({ state: "live" });

    await put(root, "allow");
    const allowed = await ask(child);
    expect(allowed).toMatchObject({ value: false, effect: { state: "excluded" } });
    expect(allowed.effect.detail).toContain("Agents may merge their own pull requests in this session");

    await patchRepo(true);
    await put(root, "deny");
    const denied = await ask(child);
    expect(denied).toMatchObject({ value: true, effect: { state: "excluded" } });
    expect(denied.effect.detail).toContain("may not merge");
    expect(denied.effect.detail).toContain("Only the user can change it");

    await put(child, "repository");
    expect(await ask(child)).toMatchObject({ value: true, effect: { state: "live" } });
  });

  it("answers in a sandbox from its own grant, which only a deny overrides", async () => {
    const granted = await sandbox({ git: true, dangerousGitHubOps: true });
    const plain = await sandbox({ git: true });
    await put(plain, "allow");
    expect((await ask(plain)).notes.join(" ")).toContain("may not merge in this sandbox");
    expect((await ask(granted)).notes.join(" ")).toContain("may merge in this sandbox");
    await put(granted, "deny");
    expect((await ask(granted)).notes.join(" ")).toContain("may not merge pull requests in this session");
  });

  it("ends the merge requests that lose their permission, and no other", async () => {
    await patchRepo(true);
    const root = await session();
    const child = await session(root);
    const exempt = await session(root);
    await put(exempt, "allow");
    const other = await session();
    for (const id of [child, exempt, other]) arm(id);

    await put(root, "deny");
    expect(claims.get(child)).toBeNull();
    expect(claims.get(exempt)).not.toBeNull();
    expect(claims.get(other)).not.toBeNull();
    const said = new ChatHistoryManager(dbManager).load(child).map((m) => m.text ?? "").join(" ");
    expect(said).toContain("agents may no longer merge in this session");
    expect(new SessionInboxStore(dbManager).unread(child)).toHaveLength(1);

    // The repository's switch ends only what the repository allowed.
    await patchRepo(false);
    expect(claims.get(other)).toBeNull();
    expect(claims.get(exempt)).not.toBeNull();
  });

  it("ends a request also when its notice cannot be stored, so that no later permission revives it", async () => {
    const id = await session();
    await put(id, "allow");
    arm(id);
    await patchRepo(true);
    const byRepository = await session();
    arm(byRepository, 8);
    const append = vi.spyOn(ChatHistoryManager.prototype, "append").mockImplementation(() => {
      throw new Error("disk full");
    });
    try {
      expect((await put(id, "deny")).statusCode).toBe(200);
      await patchRepo(false);
    } finally {
      append.mockRestore();
    }
    expect(claims.get(id)).toBeNull();
    expect(claims.get(byRepository)).toBeNull();
  });

  it("refuses a pool session, which would carry the value to whoever opens it next", async () => {
    const id = await session();
    sessionManager.setWarm(id, true);
    expect((await put(id, "allow")).statusCode).toBe(404);
    expect(sessionManager.agentMergeSetBy(id)).toBeUndefined();
  });

  it("answers as the merge gate does when one repository has two spellings", async () => {
    await patchRepo(true);
    repoStore.add("https://github.com/Owner/Repo");
    const id = await session();
    sessionManager.setRemoteUrl(id, "https://github.com/Owner/Repo");
    expect(await ask(id)).toMatchObject({ value: true, effect: { state: "live" } });
    // A spelling that has no row of its own.
    sessionManager.setRemoteUrl(id, "git@github.com:owner/repo.git");
    expect(await ask(id)).toMatchObject({ value: true, effect: { state: "live" } });
  });

  it("promises no merge where ShipIt cannot merge for an agent", async () => {
    const id = await session();
    sessionManager.setRemoteUrl(id, "https://gitlab.com/owner/repo.git");
    repoStore.add("https://gitlab.com/owner/repo.git");
    await put(id, "allow");
    expect((await ask(id)).effect.detail).toContain("Agents cannot merge in this session");
  });

  it("follows a session that moves to another parent", async () => {
    const coordinator = await sandbox({ sessions: true });
    await put(coordinator, "allow");
    const id = await session();
    const move = (parentSessionId: string | null) =>
      app.inject({ method: "PUT", url: `/api/sessions/${id}/parent`, payload: { parentSessionId } });
    await move(coordinator);
    expect(sessionManager.agentMergeSetBy(id)?.sessionId).toBe(coordinator);
    arm(id);
    await move(null);
    expect(sessionManager.agentMergeSetBy(id)).toBeUndefined();
    expect(claims.get(id)).toBeNull();
  });

  it("tells the open session's viewer what a session above it sets", async () => {
    const root = await session();
    const client = await TestClient.connect(port, await session(root));
    try {
      await client.receive();
      await put(root, "deny");
      for (;;) {
        const msg = await client.receiveType("session_details") as { agentMergeSetBy?: unknown };
        if (!msg.agentMergeSetBy) continue;
        expect(msg.agentMergeSetBy).toEqual({ sessionId: root, title: "Test session", mode: "deny" });
        break;
      }
    } finally {
      client.close();
    }
  });
});

describe("PUT /api/sessions/:id/agent-merge — who may call it (docs/362 req 5)", () => {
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
      app.inject({ method: "PUT", url: "/api/sessions/s1/agent-merge", payload: { mode: "allow" }, remoteAddress });
    try {
      for (const ip of ["172.18.0.5", "172.18.0.6"]) {
        expect((await call(ip)).statusCode).toBe(403);
        expect(sessionManager.agentMergeSetBy("s1")).toBeUndefined();
      }
      expect((await call("10.0.0.9")).statusCode).toBe(200);
      expect(sessionManager.agentMergeSetBy("s1")).toEqual({ sessionId: "s1", title: "Mine", mode: "allow" });
    } finally {
      await app.close();
      dbManager.close();
    }
  });
});
