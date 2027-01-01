import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { registerContainerOriginGuard } from "../api-container-guard.js";
import { registerSessionCrudRoutes } from "../api-routes-session-crud.js";
import { registerSessionSpawnRoutes } from "../api-routes-session-spawn.js";
import type { ApiDeps } from "../api-routes.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { SessionInfo } from "../../shared/types.js";
import { clearSessionReportRateLimits } from "../services/session-report.js";
import { buildInboxNotice, INBOX_TURN_TEXT } from "../services/session-inbox-notice.js";
import {
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
  createTestSession,
  recordSse,
  waitFor,
  waitForClaude,
} from "./test-helpers.js";

describe("Integration: an API client links sessions", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let agents: FakeClaudeProcess[];

  beforeEach(async () => {
    clearSessionReportRateLimits();
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-session-parent-"));
    sessionManager = new SessionManager(dbManager);
    agents = [];
    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => {
        const agent = new FakeClaudeProcess();
        agents.push(agent);
        return agent as never;
      },
      databaseManager: dbManager,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    port = Number(/:(\d+)$/.exec(await app.listen({ port: 0, host: "127.0.0.1" }))?.[1] ?? 0);
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* ignore cleanup errors */ }
  });

  const request = (method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) =>
    app.inject({ method, url: `/api/sessions/${url}`, ...(payload ? { payload } : {}) });
  const move = (id: string, parentSessionId: unknown) => request("PUT", `${id}/parent`, { parentSessionId });
  const errorOf = (res: { json: () => unknown }): string => (res.json() as { error: string }).error;
  const linkOf = (id: string) => {
    const { parentSessionId, rootSessionId } = sessionManager.get(id)!;
    return { parentSessionId, rootSessionId };
  };
  const childIds = async (id: string) =>
    (await request("GET", `${id}/children`)).json<{ children: { id: string }[] }>().children.map((c) => c.id);

  const session = async (title: string) => (await createTestSession(sessionManager, tmpDir, title)).sessionId;

  async function coordinator(sessions = true): Promise<string> {
    const res = await request("POST", "sandbox", { capabilities: { sessions } });
    return res.json<{ session: { id: string } }>().session.id;
  }

  function link(child: string, parent: string): void {
    sessionManager.setParentSession(child, parent, undefined, sessionManager.get(parent)?.rootSessionId ?? parent);
  }

  describe("PUT /api/sessions/:id/parent (docs/361-session-parent)", () => {
    it("makes a session a child with all commands of one, and the sessions below it come along", async () => {
      const top = await coordinator();
      const middle = await coordinator();
      link(middle, top);
      const [moved, below, deeper] = [await session("Moved"), await session("Below"), await session("Deeper")];
      link(below, moved);
      link(deeper, below);
      const sse = await recordSse(port);

      const res = await move(moved, middle);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ parentSessionId: middle, rootSessionId: top });
      expect(linkOf(moved)).toEqual({ parentSessionId: middle, rootSessionId: top });
      expect(linkOf(below)).toEqual({ parentSessionId: moved, rootSessionId: top });
      expect(linkOf(deeper)).toEqual({ parentSessionId: below, rootSessionId: top });
      await waitFor(() => sse.events.some((e) => e.event === "session_list"
        && (e.data as { sessions: SessionInfo[] }).sessions.some((s) => s.id === moved && s.parentSessionId === middle)),
      "the session list tells the browser");
      sse.close();

      expect(await childIds(middle)).toEqual([moved]);
      expect((await request("GET", `${middle}/children/${moved}`)).json().child).toMatchObject({ id: moved, title: "Moved" });
      expect((await request("GET", `${middle}/children/${moved}?wait=true&timeout=5`)).json()).toMatchObject({ outcome: "idle" });
      expect((await request("POST", `${middle}/children/${moved}/notify-on-merge`)).json()).toMatchObject({ armed: true });
      expect((await request("POST", `${middle}/children/${moved}/message`, { text: "Hello." })).statusCode).toBe(200);
      const report = await request("POST", `${moved}/report`, { body: "Done." });
      expect(report.json().recipients).toEqual([expect.objectContaining({ sessionId: middle })]);
    });

    it("moves a session that has a parent, and the former parent loses its commands and its watch", async () => {
      const [first, second, child] = [await coordinator(), await coordinator(), await session("Child")];
      await move(child, first);
      await request("POST", `${first}/children/${child}/notify-on-merge`);
      expect(sessionManager.armedChildWatches(first)).toHaveLength(1);
      // The same parent again changes nothing.
      expect((await move(child, first)).statusCode).toBe(200);
      expect(sessionManager.armedChildWatches(first)).toHaveLength(1);

      expect((await move(child, second)).json()).toEqual({ parentSessionId: second, rootSessionId: second });
      expect(await childIds(first)).toEqual([]);
      expect(await childIds(second)).toEqual([child]);
      expect(sessionManager.armedChildWatches(first)).toEqual([]);
      expect((await request("POST", `${first}/children/${child}/message`, { text: "Hi" })).statusCode).toBe(404);

      // The former parent's agent learns of it with its next turn.
      await request("POST", `${first}/inbox`, { from: second, text: "Wake up." });
      const agent = await waitForClaude(() => agents.at(-1) ?? null);
      expect(agent.lastPrompt).toContain(`shipit session notify-on-merge ${child}`);
    });

    it("takes a session out with null, and the sessions below it get it as their root", async () => {
      const [parent, child, below] = [await coordinator(), await session("Child"), await session("Below")];
      link(below, child);
      await move(child, parent);
      expect((await move(child, null)).json()).toEqual({ parentSessionId: null, rootSessionId: null });
      expect(linkOf(child)).toEqual({ parentSessionId: undefined, rootSessionId: undefined });
      expect(linkOf(below)).toEqual({ parentSessionId: child, rootSessionId: child });
      expect((await request("POST", `${child}/report`, { body: "x" })).statusCode).toBe(400);
      expect((await move(child, null)).statusCode).toBe(200);
    });

    it("refuses an unknown or archived session, itself, a loop, and a parent without the grant", async () => {
      const [parent, child] = [await coordinator(), await session("Child")];
      const [noGrant, repository, archived, archivedParent] = [
        await coordinator(false), await session("Repository"), await session("Archived"), await coordinator(),
      ];
      sessionManager.archive(archived);
      sessionManager.archive(archivedParent);
      const inner = await coordinator();
      link(child, parent);
      link(inner, child);
      const pool = await session("Pool");
      sessionManager.setWarm(pool, true);
      const cases: [string, unknown, number, RegExp][] = [
        ["nope", parent, 404, /Session not found/],
        [child, "nope", 404, /Parent session not found/],
        [pool, parent, 404, /Session not found/],
        [archived, parent, 400, /Session is archived/],
        [archived, null, 400, /Session is archived/],
        [child, archivedParent, 400, /Parent session is archived/],
        [parent, parent, 400, /its own parent/],
        [parent, inner, 400, /loop/],
        [child, noGrant, 400, /Start sessions in your repositories/],
        [child, repository, 400, /must be a sandbox/],
        [child, undefined, 400, /session id or null/],
        [child, "", 400, /session id or null/],
        [child, 7, 400, /session id or null/],
      ];
      for (const [id, to, status, message] of cases) {
        const res = await move(id, to);
        expect(res.statusCode, `${id} under ${String(to)}`).toBe(status);
        expect(errorOf(res)).toMatch(message);
      }
      expect(linkOf(child)).toEqual({ parentSessionId: parent, rootSessionId: parent });
      expect(linkOf(parent)).toEqual({ parentSessionId: undefined, rootSessionId: undefined });
    });

    it("leaves a child alone that moved away while its former parent is archived", async () => {
      const [first, second] = [await coordinator(), await coordinator()];
      const children = [await session("One"), await session("Two")];
      for (const id of children) await move(id, first);
      const [earlier, later] = sessionManager.findChildren(first).map((c) => c.id) as [string, string];
      const archive = sessionManager.archive.bind(sessionManager);
      sessionManager.archive = (id, ...rest) => {
        if (id === earlier) sessionManager.moveToParent(later, second);
        return archive(id, ...rest);
      };
      await app.inject({ method: "DELETE", url: `/api/sessions/${first}` });
      expect(sessionManager.get(earlier)?.userArchived).toBe(true);
      expect(sessionManager.get(later)?.userArchived).toBeUndefined();
      expect(linkOf(later)).toEqual({ parentSessionId: second, rootSessionId: second });
    });

    it("gives a moved session the agent card switch of its new parents (docs/359-agent-cards-per-session req 3)", async () => {
      const [parent, child, below] = [await coordinator(), await session("Child"), await session("Below")];
      link(below, child);
      sessionManager.setAgentCardsOff(parent, true);
      await move(child, parent);
      expect(sessionManager.agentCardsOffBy(below)?.sessionId).toBe(parent);

      const card = { status: "s", needsYou: [], actions: [], fresh: true, writeSeq: 1, turnSeq: 1 };
      sessionManager.setSessionStatus(below, card);
      await move(child, null);
      expect(sessionManager.agentCardsOffBy(below)).toBeUndefined();
      expect(sessionManager.get(below)?.sessionStatus?.fresh).toBe(false);
    });
  });

  describe("POST /api/sessions/:id/inbox (docs/328-session-message-inbox req 8)", () => {
    const send = (id: string, from: unknown, text: unknown) => request("POST", `${id}/inbox`, { from, text });

    it("stores the text as the other agent's, and wakes the session as for any message", async () => {
      const [from, to] = [await session("Coordinator B"), await session("Coordinator A")];
      const res = await send(to, from, "  The schema is ready.\n");
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ told: "started" });
      const agent = await waitForClaude(() => agents[0] ?? null);
      expect(agent.lastPrompt).toContain(buildInboxNotice(1));
      expect(agent.lastPrompt.endsWith(INBOX_TURN_TEXT)).toBe(true);
      expect(agent.lastPrompt).not.toContain("The schema is ready.");

      const { messages } = (await request("POST", `${to}/inbox/read`, {})).json<{ messages: { text: string; from: unknown }[] }>();
      expect(messages).toHaveLength(1);
      expect(messages[0]!.from).toEqual({ sessionId: from, sessionTitle: "Coordinator B", relation: "other" });
      expect(messages[0]!.text.trim()).toBe(
        `[Agent message from OTHER session "Coordinator B" (${from})]\nThe schema is ready.`,
      );

      const rows = app.chatHistoryManager.load(to);
      expect(rows.filter((m) => m.sessionReport).map((m) => m.sessionReport)).toEqual([
        expect.objectContaining({ fromSessionId: from, relation: "other", body: "The schema is ready." }),
      ]);
      expect(rows.some((m) => m.role === "user" && m.text.includes("The schema is ready."))).toBe(false);
    });

    it("refuses an unknown or archived session, itself, an empty text and one that is too long", async () => {
      const [from, to, archived, pool] = [
        await session("From"), await session("To"), await session("Archived"), await session("Pool"),
      ];
      sessionManager.archive(archived);
      sessionManager.setWarm(pool, true);
      const cases: [string, unknown, unknown, number][] = [
        ["nope", from, "x", 404],
        [pool, from, "x", 404],
        [to, "nope", "x", 404],
        [archived, from, "x", 400],
        [to, archived, "x", 400],
        [to, to, "x", 400],
        [to, undefined, "x", 400],
        [to, from, " \n", 400],
        [to, from, undefined, 400],
        [to, from, 7, 400],
        [to, from, "x".repeat(50_001), 400],
      ];
      for (const [id, sender, text, status] of cases) {
        expect((await send(id, sender, text)).statusCode, `${id} from ${String(sender)}`).toBe(status);
      }
      for (const id of [to, archived]) {
        expect((await request("POST", `${id}/inbox/read`, { all: true })).json().messages).toEqual([]);
      }
      expect(agents).toHaveLength(0);
      expect((await send(to, from, "x".repeat(50_000))).statusCode).toBe(200);
    });
  });
});

describe("the two routes — who may call them (docs/361-session-parent req 7, docs/328-session-message-inbox req 8)", () => {
  const AGENT_IP = "172.18.0.5";
  const SERVICE_IP = "172.18.0.6";
  const CLIENT_IP = "10.0.0.9";

  it("refuses an agent container and a Compose container, and serves the user's side", async () => {
    const dbManager = createTestDatabaseManager();
    const sessionManager = new SessionManager(dbManager);
    for (const id of ["s1", "s2", "sandbox"]) sessionManager.track(id, id, `/tmp/${id}`);
    sessionManager.setKind("sandbox", "sandbox");
    sessionManager.setCapabilities("sandbox", { git: false, docker: false, network: true, dangerousGitHubOps: false, sessions: true });
    const posted: string[] = [];
    const app = Fastify({ logger: false });
    registerContainerOriginGuard(app, {
      containerManager: {
        getSessionByContainerIp: (ip) => (ip === AGENT_IP ? { sessionId: "s1" } : undefined),
        getSessionByAnyContainerIp: async (ip) => (ip === SERVICE_IP ? { sessionId: "s1" } : undefined),
      },
    });
    const deps = {
      sessionManager,
      runnerRegistry: { get: () => undefined },
      chatHistoryManager: { append: () => undefined },
      sessionInbox: { post: async (to: SessionInfo) => { posted.push(to.id); return { told: "later" }; } },
      sseBroadcast: () => undefined,
    } as unknown as ApiDeps;
    await registerSessionCrudRoutes(app, deps);
    await registerSessionSpawnRoutes(app, deps);

    const calls = (remoteAddress: string) => Promise.all([
      app.inject({ method: "PUT", url: "/api/sessions/s1/parent", payload: { parentSessionId: "sandbox" }, remoteAddress }),
      app.inject({ method: "POST", url: "/api/sessions/s1/inbox", payload: { from: "s2", text: "x" }, remoteAddress }),
    ]);
    try {
      for (const ip of [AGENT_IP, SERVICE_IP]) {
        expect((await calls(ip)).map((r) => r.statusCode)).toEqual([403, 403]);
      }
      expect(sessionManager.get("s1")?.parentSessionId).toBeUndefined();
      expect(posted).toEqual([]);
      expect((await calls(CLIENT_IP)).map((r) => r.statusCode)).toEqual([200, 200]);
      expect(sessionManager.get("s1")?.parentSessionId).toBe("sandbox");
      expect(posted).toEqual(["s1"]);
    } finally {
      await app.close();
      dbManager.close();
    }
  });
});
