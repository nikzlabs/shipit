import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { ArmedItem, TimerCard } from "../../shared/types.js";
import { SessionManager } from "../sessions.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "../github-auth.js";
import {
  createTestCredentialStore,
  createTestDatabaseManager,
  FakeClaudeProcess,
  StubAuthManager,
  StubGitHubAuthManager,
  TestClient,
} from "./test-helpers.js";

/** docs/354-session-timers — the routes, the turns, the lists and the notices, wired as in the app. */
describe("Integration: session timers", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let agents: FakeClaudeProcess[];
  let sessionId: string;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-timers-"));
    sessionManager = new SessionManager(dbManager);
    agents = [];
    app = await buildApp({
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      databaseManager: dbManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: new StubGitHubAuthManager() as unknown as GitHubAuthManager,
      credentialStore: createTestCredentialStore(tmpDir),
      agentFactory: () => {
        const agent = new FakeClaudeProcess();
        agents.push(agent);
        return agent as never;
      },
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (app.server.address() as { port: number }).port;
    const created = await app.inject({ method: "POST", url: "/api/_test/sessions", payload: { title: "Timers" } });
    sessionId = (created.json() as { sessionId: string }).sessionId;
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const agent of agents) if (agent.runCalled) agent.finish("done");
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const res = await app.inject({ method, url: `/api/sessions/${sessionId}${url}`, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  const history = async () => {
    const { body } = await call("GET", "/history");
    const messages = body.messages as { timerCard?: TimerCard }[];
    return {
      armed: body.armedItems as ArmedItem[],
      cards: messages.flatMap((m) => (m.timerCard ? [m.timerCard] : [])),
    };
  };
  const row = () => sessionManager.list().find((s) => s.id === sessionId);
  async function waitFor(fn: () => boolean, label: string): Promise<void> {
    await vi.waitFor(() => { if (!fn()) throw new Error(label); }, { timeout: 10_000, interval: 20 });
  }

  it("wakes the session, gives the note to the agent, and records it on the card", async () => {
    const set = await call("POST", "/timers", { in: "10m", note: "Check the deploy. Then test." });
    expect(set.status).toBe(200);
    let state = await history();
    expect(state.armed).toMatchObject([{ kind: "timer", title: "Check the deploy" }]);
    expect(state.cards).toHaveLength(1);
    expect(state.cards[0].ended).toBeUndefined();
    expect(row()?.timerDueAt).toBe(state.armed[0].dueAt);

    await app.timerRunner.runPass();
    expect(agents.filter((a) => a.runCalled)).toHaveLength(0);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60_000 });
    await app.timerRunner.runPass();
    await waitFor(() => agents.some((a) => a.runCalled), "the wake turn");
    expect(agents.find((a) => a.runCalled)!.lastPrompt).toContain("Run `shipit timer read`");
    // docs/322 req 10
    const { messages } = (await call("GET", "/history")).body as { messages: { role: string; fromShipIt?: boolean }[] };
    expect(messages.filter((m) => m.role === "user").map((m) => m.fromShipIt)).toEqual([true]);

    expect((await call("POST", "/timers/read", {})).body).toMatchObject({ timers: [{ note: "Check the deploy. Then test." }] });
    state = await history();
    expect(state.armed).toEqual([]);
    expect(state.cards.map((c) => c.ended)).toEqual(["fired"]);
    expect(row()?.timerDueAt).toBeUndefined();
  });

  it("disarms by the user's click, live on the page, and tells the agent in the prompt of its next turn", async () => {
    const client = await TestClient.connect(port, sessionId);
    try {
      // The list at the attach: a change before it reached no page.
      expect(await client.receiveType("armed_items")).toMatchObject({ items: [] });
      await call("POST", "/timers", { in: "2h", note: "Look again" });
      const listed = await client.receiveType("armed_items") as unknown as { items: ArmedItem[] };
      const [item] = listed.items;
      expect(item.title).toBe("Look again");

      expect(await call("POST", `/armed/timer/${item.id}/disarm`)).toMatchObject({ status: 200, body: { disarmed: true } });
      expect(await call("POST", `/armed/timer/${item.id}/disarm`)).toMatchObject({ status: 200, body: { disarmed: false } });
      expect(await client.receiveType("armed_items")).toMatchObject({ items: [] });
      expect(agents.filter((a) => a.runCalled)).toHaveLength(0);

      client.send({ type: "send_message", text: "go on", sessionId });
      await waitFor(() => agents.some((a) => a.runCalled), "the user's turn");
      const prompt = agents.find((a) => a.runCalled)!.lastPrompt;
      expect(prompt).toContain("The user disarmed what you had armed");
      expect(prompt).toContain('"Look again"');
    } finally {
      client.close();
    }
  });

  it("disarms the timers of a session that is archived (req 18)", async () => {
    await call("POST", "/timers", { in: "2h", note: "Look again" });
    sessionManager.archive(sessionId);
    expect(sessionManager.get(sessionId)?.timerDueAt).toBeUndefined();
    expect((await call("GET", "/timers")).status).toBe(400);
  });

  it("knows the user's zone from the browser that opened the event stream", async () => {
    expect((await call("POST", "/timers", { at: "2099-07-01 09:00", note: "n" })).body.error).toMatch(/time zone/);
    const stream = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/events?timeZone=Europe%2FZurich`, { signal: stream.signal });
    expect(res.status).toBe(200);
    stream.abort();
    const set = await call("POST", "/timers", { at: "2099-07-01 09:00", note: "n" });
    expect(set.body.timer).toMatchObject({ dueAt: "2099-07-01T07:00:00.000Z", due: "2099-07-01 09:00 (Europe/Zurich)" });
  });
});
