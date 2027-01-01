import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import { registerContainerOriginGuard } from "../api-container-guard.js";
import { registerSessionCrudRoutes } from "../api-routes-session-crud.js";
import { registerSessionSpawnRoutes } from "../api-routes-session-spawn.js";
import type { ApiDeps } from "../api-routes.js";
import type { CredentialStore } from "../credential-store.js";
import { ChatHistoryManager } from "../chat-history.js";
import { SessionManager } from "../sessions.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
  createTestSession,
  recordSse,
  waitFor,
  waitForClaude,
} from "./test-helpers.js";

describe("Integration: marking a session done (docs/316-done-sessions-return-memory reqs 13-16)", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let last: FakeClaudeProcess = null as never;
  let id: string;
  let credentialStore: CredentialStore;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-session-done-"));
    sessionManager = new SessionManager(dbManager);
    last = null as never;
    credentialStore = createTestCredentialStore(tmpDir);
    credentialStore.setLiveSteering(false);
    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => (last = new FakeClaudeProcess()) as never,
      databaseManager: dbManager,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    port = Number(/:(\d+)$/.exec(await app.listen({ port: 0, host: "127.0.0.1" }))?.[1] ?? 0);
    id = (await createTestSession(sessionManager, tmpDir, "Child")).sessionId;
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const call = (method: "PUT" | "POST", url: string, payload: Record<string, unknown>) =>
    app.inject({ method, url: `/api/sessions/${url}`, payload });
  const markedAt = (): string | undefined => sessionManager.get(id)?.markedDoneAt;
  const startTurn = async (text: string): Promise<FakeClaudeProcess> => {
    const before = last;
    expect((await call("POST", `${id}/agent/dispatch`, { text })).statusCode).toBe(200);
    return waitForClaude(() => last, before);
  };
  const finish = (claude: FakeClaudeProcess): void => {
    claude.emit("event", { type: "result", subtype: "success", session_id: "cli" });
    claude.emit("done", 0);
  };

  it("an agent marks its own session: it takes effect after the turn, and the next turn ends it", async () => {
    const first = await startTurn("work");
    const res = await call("POST", `${id}/done`, { done: true });
    expect(res.json()).toEqual({ sessionId: id, done: true, effective: "turn-end" });
    expect(markedAt()).toBeUndefined();
    finish(first);
    await waitFor(() => markedAt() !== undefined, "the mark");

    await startTurn("one more thing");
    expect(markedAt()).toBeUndefined();
  });

  it.each([false, true])("also in a turn that a typed message started (live steering %s)", async (liveSteering) => {
    credentialStore.setLiveSteering(liveSteering);
    const client = await TestClient.connect(port);
    await client.receive();
    client.send({ type: "send_message", text: "work", sessionId: id });
    const claude = await waitForClaude(() => last);
    expect((await call("POST", `${id}/done`, { done: true })).json()).toMatchObject({ effective: "turn-end" });
    finish(claude);
    await waitFor(() => markedAt() !== undefined, "the mark");
    client.close();
  });

  it("a message that waits for the turn's end cancels the mark", async () => {
    const first = await startTurn("work");
    await call("POST", `${id}/done`, { done: true });
    await call("POST", `${id}/agent/dispatch`, { text: "and another" });
    finish(first);
    const second = await waitForClaude(() => last, first);
    finish(second);
    await vi.waitFor(async () => {
      expect((await app.inject({ url: `/api/sessions/${id}/status` })).json()).toMatchObject({ running: false });
    });
    await new Promise((r) => { setTimeout(r, 200); });
    expect(markedAt()).toBeUndefined();
  });

  it("an API client sets it, reads it in the list, and takes it back", async () => {
    const sse = await recordSse(port);
    try {
      expect((await call("PUT", `${id}/done`, { done: true })).json()).toMatchObject({ done: true, effective: "now" });
      const row = async () =>
        (await app.inject({ url: "/api/sessions/all" })).json<{ sessions: { id: string; markedDoneAt?: string }[] }>()
          .sessions.find((s) => s.id === id);
      expect((await row())?.markedDoneAt).toBe(markedAt());
      await waitFor(() => sse.events.some((e) => e.event === "session_list" && JSON.stringify(e.data).includes("markedDoneAt")), "the live list");
      expect((await call("PUT", `${id}/done`, { done: false })).json()).toMatchObject({ done: false });
      expect((await row())?.markedDoneAt).toBeUndefined();
    } finally {
      sse.close();
    }
    expect((await call("PUT", `${id}/done`, {})).statusCode).toBe(400);
    expect((await call("PUT", "nope/done", { done: true })).statusCode).toBe(404);
  });

  it("a file that the user saves makes the session active again", async () => {
    await call("PUT", `${id}/done`, { done: true });
    expect(markedAt()).toBeDefined();
    fs.writeFileSync(path.join(sessionManager.get(id)!.workspaceDir!, "note.txt"), "before");
    expect((await call("PUT", `${id}/files/note.txt`, { content: "x" })).statusCode).toBe(200);
    expect(markedAt()).toBeUndefined();
  });

  it("a rebase with no turn makes the session active again", async () => {
    await call("PUT", `${id}/done`, { done: true });
    const client = await TestClient.connect(port, id);
    app.runnerRegistry.get(id)!.emitMessage({ type: "rebase_complete", sessionId: id, forcePushed: true });
    expect(markedAt()).toBeUndefined();
    client.close();
  });

  it("a message in its inbox makes the session active again", async () => {
    const parent = (await createTestSession(sessionManager, tmpDir, "Parent")).sessionId;
    sessionManager.setParentSession(id, parent);
    await call("PUT", `${id}/done`, { done: true });
    expect((await call("POST", `${parent}/children/${id}/message`, { text: "more work" })).statusCode).toBe(200);
    expect(markedAt()).toBeUndefined();
  });

  it("a message that cannot start after it waited cancels the mark", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    client.send({ type: "send_message", text: "work", sessionId: id });
    const claude = await waitForClaude(() => last);
    const gone = path.join(sessionManager.get(id)!.workspaceDir!, "gone.txt");
    fs.writeFileSync(gone, "x");
    await call("POST", `${id}/done`, { done: true });
    client.send({ type: "send_message", text: "and this", sessionId: id, files: [{ path: "gone.txt" }] });
    await client.receiveUntil((m) => m.type === "message_queued");
    fs.rmSync(gone);
    finish(claude);
    await client.receiveType("error", 5000);
    await new Promise((r) => { setTimeout(r, 300); });
    expect(markedAt()).toBeUndefined();
    client.close();
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["bug_report", { phase: "draft" }, { phase: "filed" }],
    ["permission_prompt", { phase: "pending" }, { phase: "approved" }],
    ["egress_prompt", { phase: "pending" }, { phase: "denied" }],
    ["settings_proposal", { phase: "pending" }, { phase: "declined" }],
    ["schedule_proposal", { phase: "pending" }, { phase: "declined" }],
    ["issue_rule_proposal", { phase: "pending" }, { phase: "declined" }],
    ["schedule_notes_access", { phase: "pending" }, { phase: "allowed" }],
    ["repo_session_proposal", {}, { state: "started" }],
    ["session_message_proposal", { state: "failed" }, { state: "delivered" }],
    ["release_card", { phase: "proposed" }, { phase: "published" }],
  ])("is refused while a card waits for the user: %s", async (column, waiting, decided) => {
    new ChatHistoryManager(dbManager).append(id, { role: "assistant", text: "" });
    const store = (card: Record<string, unknown>) =>
      dbManager.db.prepare(`UPDATE messages SET ${column} = ? WHERE session_id = ?`).run(JSON.stringify(card), id);
    store(waiting);
    expect((await call("PUT", `${id}/done`, { done: true })).statusCode).toBe(409);
    store(decided);
    expect((await call("PUT", `${id}/done`, { done: true })).statusCode).toBe(200);
  });

  it("a parent marks only a session that it started, and is told why it cannot", async () => {
    const parent = (await createTestSession(sessionManager, tmpDir, "Parent")).sessionId;
    expect((await call("POST", `${parent}/children/${id}/done`, { done: true })).statusCode).toBe(404);
    sessionManager.setParentSession(id, parent);
    const claude = await startTurn("work");
    const busy = await call("POST", `${parent}/children/${id}/done`, { done: true });
    expect(busy.statusCode).toBe(409);
    expect(busy.json<{ error: string }>().error).toContain("its agent is working");
    finish(claude);
    await vi.waitFor(async () => {
      expect((await call("POST", `${parent}/children/${id}/done`, { done: true })).statusCode).toBe(200);
    });
    expect(markedAt()).toBeDefined();
  });

  it("an agent cannot call the client's route", async () => {
    const AGENT_IP = "172.18.0.5";
    const unmark = vi.fn(() => ({ sessionId: id, done: false, effective: "now" }));
    const guarded = Fastify();
    registerContainerOriginGuard(guarded, {
      containerManager: {
        getSessionByContainerIp: (ip) => (ip === AGENT_IP ? { sessionId: id } : undefined),
        getSessionByAnyContainerIp: () => Promise.resolve(undefined),
      },
    });
    const deps = { sessionManager, doneMarks: { unmark } } as unknown as ApiDeps;
    await registerSessionCrudRoutes(guarded, deps);
    await registerSessionSpawnRoutes(guarded, deps);
    const from = (method: "PUT" | "POST", remoteAddress: string) =>
      guarded.inject({ method, url: `/api/sessions/${id}/done`, payload: { done: false }, remoteAddress });
    expect((await from("PUT", AGENT_IP)).statusCode).toBe(403);
    expect(unmark).not.toHaveBeenCalled();
    expect((await from("POST", AGENT_IP)).statusCode).toBe(200);
    expect((await from("PUT", "172.30.0.9")).statusCode).toBe(200);
    await guarded.close();
  });
});
