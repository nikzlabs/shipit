import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { GitManager } from "../../shared/git.js";
import type { CredentialStore } from "../credential-store.js";
import type { GitHubAuthManager } from "../github-auth.js";
import {
  TestClient,
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
  createTestSession,
} from "./test-helpers.js";
import type { DatabaseManager } from "../../shared/database.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Integration: issue write idempotency (planning#114)", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let credentialStore: CredentialStore;
  let sessionManager: SessionManager;
  let githubAuthManager: StubGitHubAuthManager;
  let sessionId: string;
  let commentPostCount: number;
  let commentPatchCount: number;
  let blockers: number[];
  let titles: string[];
  let postedBodies: (string | undefined)[];
  let trackerHold: Promise<void> | undefined;
  let failNextCommentPost: boolean;
  let admittedWrites: number;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-write-idemp-"));
    sessionManager = new SessionManager(dbManager);
    credentialStore = createTestCredentialStore(tmpDir);
    githubAuthManager = new StubGitHubAuthManager();
    await githubAuthManager.setToken("ghp_test_token");
    commentPostCount = 0;
    commentPatchCount = 0;
    blockers = [];
    titles = [];
    postedBodies = [];
    trackerHold = undefined;
    failNextCommentPost = false;
    admittedWrites = 0;

    const trackerFetch = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      if (/\/issues\/\d+\/comments$/.test(url) && init?.method === "POST") {
        commentPostCount += 1;
        const body = init.body ? (JSON.parse(init.body) as { body?: string }).body : "";
        postedBodies.push(body);
        const id = 9000 + commentPostCount;
        const fail = failNextCommentPost;
        failNextCommentPost = false;
        await trackerHold;
        if (fail) return jsonResponse({ message: "tracker is down" }, 500);
        return jsonResponse(
          {
            id,
            html_url: `https://github.com/octocat/hello-world/issues/42#issuecomment-${id}`,
            body,
          },
          201,
        );
      }
      if (url.endsWith("/user")) return jsonResponse({ login: "octocat" });
      const commentMatch = /\/issues\/comments\/(\d+)$/.exec(url);
      if (commentMatch) {
        if (init?.method === "PATCH") {
          commentPatchCount += 1;
          const body = init.body ? (JSON.parse(init.body) as { body?: string }).body : "";
          return jsonResponse({ id: Number(commentMatch[1]), body });
        }
        return jsonResponse({
          id: Number(commentMatch[1]),
          body: "the original text",
          issue_url: "https://api.github.com/repos/octocat/hello-world/issues/42",
          user: { login: "octocat" },
        });
      }
      if (/\/issues\/42\/(dependencies|relates_to)/.test(url)) {
        if (init?.method === "POST") {
          blockers.push((JSON.parse(init.body ?? "{}") as { issue_id: number }).issue_id);
          await trackerHold;
        }
        if (init?.method === "DELETE") blockers = blockers.filter((id) => !url.endsWith(`/${id}`));
        const listed = url.includes("/blocked_by?") ? blockers : [];
        return jsonResponse(listed.map((id) => ({ id, number: id, title: "Blocker", html_url: "https://github.com/octocat/hello-world/issues/7", state: "open" })));
      }
      const blocker = /\/issues\/([78])$/.exec(url);
      if (blocker) {
        const id = Number(blocker[1]);
        return jsonResponse({ id, number: id, title: "Blocker", html_url: `https://github.com/octocat/hello-world/issues/${id}`, state: "open" });
      }
      if (/\/issues\/\d+/.test(url)) {
        if (init?.method === "PATCH") titles.push((JSON.parse(init.body ?? "{}") as { title: string }).title);
        return jsonResponse({
          id: 1,
          number: 42,
          title: "An open issue",
          html_url: "https://github.com/octocat/hello-world/issues/42",
          state: "open",
          labels: ["P1"],
          body: "The GitHub body.",
          assignee: { login: "octocat" },
        });
      }
      return jsonResponse({ message: "Not Found" }, 404);
    });

    app = await buildApp({
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: githubAuthManager as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as unknown as never,
      credentialStore,
      databaseManager: dbManager,
      workspaceDir: tmpDir,
      serveStatic: false,
      trackerFetchImpl: trackerFetch as unknown as typeof fetch,
    });

    app.addHook("preHandler", async (request) => {
      if (request.url.includes("/issue/")) admittedWrites += 1;
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);

    const created = await createTestSession(sessionManager, tmpDir);
    sessionId = created.sessionId;
    sessionManager.setRemoteUrl(sessionId, "https://github.com/octocat/hello-world.git");
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* ignore */ }
  });

  async function writeCardsInHistory(): Promise<{ cardId: string }[]> {
    const history = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/history` });
    return (history.json() as { messages: { issueWrite?: { cardId: string } }[] }).messages
      .map((m) => m.issueWrite)
      .filter((c): c is { cardId: string } => Boolean(c));
  }

  it("marks an agent's comment with the saved prefix, and a changed prefix does not repeat a retry (docs/346)", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    const post = (body: string) =>
      app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/issue/comment`,
        payload: { tracker: "github", id: "42", body },
      });

    await post("looks good");
    const saved = await app.inject({ method: "PUT", url: "/api/settings", payload: { agentCommentPrefix: " Bot:\n" } });
    expect(saved.json()).toMatchObject({ agentCommentPrefix: " Bot:\n" });
    await post("looks good");
    await post("one more thing");

    expect(postedBodies).toEqual(["Agent: looks good", " Bot:\none more thing"]);
    client.close();
  });

  it("a replayed identical comment writes the tracker once and emits one card", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();

    const post = () =>
      app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/issue/comment`,
        payload: { tracker: "github", id: "42", body: "looks good" },
      });

    const first = await post();
    expect(first.statusCode).toBe(200);
    const firstCardId = (first.json() as { cardId: string }).cardId;

    for (let i = 0; i < 3; i++) {
      const replay = await post();
      expect(replay.statusCode).toBe(200);
      expect((replay.json() as { cardId: string }).cardId).toBe(firstCardId);
    }

    expect(commentPostCount).toBe(1);

    const cards = await writeCardsInHistory();
    expect(cards).toHaveLength(1);
    expect(cards[0].cardId).toBe(firstCardId);

    client.close();
  });

  async function sendOverlapping<T>(first: () => Promise<T>, second: () => Promise<T>): Promise<T[]> {
    let release = () => {};
    trackerHold = new Promise((resolve) => { release = resolve; });
    const admittedBefore = admittedWrites;
    const both = Promise.all([first(), second()]);
    await vi.waitFor(() => expect(admittedWrites).toBe(admittedBefore + 2));
    await new Promise((resolve) => setImmediate(resolve));
    release();
    return both;
  }

  const postComment = () =>
    app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/issue/comment`,
      payload: { tracker: "github", id: "42", body: "looks good" },
    });

  it("an identical comment sent while the first is still being written shares its result", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();

    const [first, second] = await sendOverlapping(postComment, postComment);

    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(second.json()).toEqual(first.json());
    expect(commentPostCount).toBe(1);
    expect(await writeCardsInHistory()).toHaveLength(1);
    client.close();
  });

  it("overlapping identical comments share a failure, which is not kept, so a retry writes", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();

    failNextCommentPost = true;
    const [first, second] = await sendOverlapping(postComment, postComment);

    for (const res of [first, second]) {
      expect(res.statusCode).toBe(502);
      expect((res.json() as { error: string }).error).toContain("tracker is down");
    }
    expect(commentPostCount).toBe(1);
    expect(await writeCardsInHistory()).toHaveLength(0);

    expect((await postComment()).statusCode).toBe(200);
    expect(commentPostCount).toBe(2);
    expect(await writeCardsInHistory()).toHaveLength(1);
    client.close();
  });

  it("an identical write shares the first one while the session is still being looked up", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    let finishSecondLookup = () => {};
    const secondLookup = new Promise<boolean>((resolve) => { finishSecondLookup = () => resolve(false); });
    const lookUp = vi.fn(() => secondLookup).mockResolvedValueOnce(false);
    const runner = app.runnerRegistry.get(sessionId)!;
    Object.defineProperty(runner, "waitingForWorkerStatus", { value: true, configurable: true });
    Object.defineProperty(runner, "resumeInFlightTurn", { value: lookUp, configurable: true });

    failNextCommentPost = true;
    const [first, second] = await sendOverlapping(async () => {
      const failed = await postComment();
      finishSecondLookup();
      return failed;
    }, postComment);

    expect([first.statusCode, second.statusCode]).toEqual([502, 502]);
    expect(lookUp).toHaveBeenCalledTimes(1);
    expect(commentPostCount).toBe(1);
    client.close();
  });

  it("counts the retry window from when a slow write finished", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    const realNow = Date.now.bind(Date);
    let minutesLater = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + minutesLater * 60_000);
    try {
      let release = () => {};
      trackerHold = new Promise((resolve) => { release = resolve; });
      const slow = postComment();
      await vi.waitFor(() => expect(commentPostCount).toBe(1));
      minutesLater = 9;
      release();
      expect((await slow).statusCode).toBe(200);
      minutesLater = 18;
      expect((await postComment()).statusCode).toBe(200);
      expect(commentPostCount).toBe(1);
    } finally {
      clock.mockRestore();
    }
    client.close();
  });

  it("unassigning and assigning a user named null are different writes", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    const assign = (assignee: string | null) =>
      app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/issue/assign`,
        payload: { tracker: "github", id: "42", assignee },
      });

    expect((await assign(null)).statusCode).toBe(200);
    expect((await assign("null")).statusCode).toBe(200);
    expect(await writeCardsInHistory()).toHaveLength(2);
    client.close();
  });

  it("a genuinely distinct comment still gets its own write + card", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();

    const first = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/issue/comment`,
      payload: { tracker: "github", id: "42", body: "looks good" },
    });
    expect(first.statusCode).toBe(200);

    const second = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/issue/comment`,
      payload: { tracker: "github", id: "42", body: "actually, one more thing" },
    });
    expect(second.statusCode).toBe(200);

    expect(commentPostCount).toBe(2);
    const cards = await writeCardsInHistory();
    expect(cards).toHaveLength(2);
    expect(cards[0].cardId).not.toBe(cards[1].cardId);

    client.close();
  });

  const editRelation = (op: "add" | "remove", blockerId = "7") =>
    app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/issue/edit`,
      payload: { tracker: "github", id: "42", relations: [{ op, type: "blocked_by", tracker: "github", id: blockerId }] },
    });

  it("overlapping relation edits share a write only when they name the same relation", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();

    const [first, second] = await sendOverlapping(() => editRelation("add"), () => editRelation("add"));
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(second.json()).toEqual(first.json());
    expect(blockers).toEqual([7]);

    expect((await editRelation("remove")).statusCode).toBe(200);
    const different = await sendOverlapping(() => editRelation("add", "7"), () => editRelation("add", "8"));
    expect(different.map((res) => res.statusCode)).toEqual([200, 200]);
    expect([...blockers].sort()).toEqual([7, 8]);
    client.close();
  });

  it("re-adding a relation after a removal writes again, and Undo on its card removes it (docs/348)", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();

    expect((await editRelation("add")).statusCode).toBe(200);
    expect(blockers).toEqual([7]);
    const repeat = await editRelation("add");
    expect(repeat.statusCode).toBe(409);
    expect((repeat.json() as { error: string }).error).toContain("Nothing to change");
    expect((await editRelation("remove")).statusCode).toBe(200);
    expect(blockers).toEqual([]);
    const again = await editRelation("add");
    expect(blockers).toEqual([7]);
    expect(await writeCardsInHistory()).toHaveLength(3);

    client.send({ type: "undo_issue_write", cardId: (again.json() as { cardId: string }).cardId });
    await vi.waitFor(() => expect(blockers).toEqual([]));

    client.close();
  });

  it("a relation edit that also changes the title outdates an earlier cached title edit", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    const send = (payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: `/api/sessions/${sessionId}/issue/edit`, payload: { tracker: "github", id: "42", ...payload } });
    await send({ title: "A" });
    await send({ title: "B", relations: [{ op: "add", type: "blocked_by", tracker: "github", id: "7" }] });
    await send({ title: "A" });
    expect(titles).toEqual(["A", "B", "A"]);
    client.close();
  });

  describe("a write that returns to an earlier value", () => {
    const send = (path: string, payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: `/api/sessions/${sessionId}/issue/${path}`, payload: { tracker: "github", id: "42", ...payload } });

    it.each([
      { path: "status", values: [{ status: "Closed" }, { status: "Open" }] },
      { path: "assign", values: [{ assignee: "me" }, { assignee: null }] },
      { path: "edit", values: [{ title: "A" }, { title: "B" }] },
      { path: "comment/edit", values: [{ commentId: "9001", body: "a" }, { commentId: "9001", body: "b" }] },
    ])("reaches the tracker again: $path", async ({ path: route, values: [a, b] }) => {
      const client = await TestClient.connect(port, sessionId);
      await client.receive();
      for (const value of [a, b, a]) expect((await send(route, value)).statusCode).toBe(200);
      const cards = await writeCardsInHistory();
      expect(new Set(cards.map((c) => c.cardId)).size).toBe(3);
      // A retry of the last write is still one write.
      await send(route, a);
      expect(await writeCardsInHistory()).toHaveLength(3);
      client.close();
    });

    it("reaches the tracker again after the user undid it on its card", async () => {
      const client = await TestClient.connect(port, sessionId);
      await client.receive();
      const first = await send("edit", { title: "A" });
      client.send({ type: "undo_issue_write", cardId: (first.json() as { cardId: string }).cardId });
      await vi.waitFor(() => expect(titles).toEqual(["A", "An open issue"]));
      await vi.waitFor(async () => expect(await writeCardsInHistory()).toMatchObject([{ undoState: "undone" }]));
      await send("edit", { title: "A" });
      expect(titles).toEqual(["A", "An open issue", "A"]);
      client.close();
    });
  });

  it("rejects a malformed relation or web link", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    const send = (payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: `/api/sessions/${sessionId}/issue/edit`, payload: { tracker: "github", id: "42", ...payload } });
    expect((await send({ relations: [{ op: "add", type: "duplicate", tracker: "github", id: "7" }] })).statusCode).toBe(400);
    expect((await send({ relations: { op: "add" } })).statusCode).toBe(400);
    expect((await send({ links: [{ op: "add", url: "javascript:alert(1)", title: "T" }] })).statusCode).toBe(400);
    expect((await send({ links: [{ op: "add", url: "https://x.test", title: " " }] })).statusCode).toBe(400);
    client.close();
  });

  const editComment = (commentId: string, body: string) =>
    app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/issue/comment/edit`,
      payload: { tracker: "github", id: "42", commentId, body },
    });

  it("a replayed identical comment edit rewrites once and emits one card", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();

    const first = await editComment("9001", "corrected");
    expect(first.statusCode).toBe(200);
    const firstCardId = (first.json() as { cardId: string }).cardId;

    for (let i = 0; i < 3; i++) {
      const replay = await editComment("9001", "corrected");
      expect(replay.statusCode).toBe(200);
      expect((replay.json() as { cardId: string }).cardId).toBe(firstCardId);
    }

    expect(commentPatchCount).toBe(1);
    const cards = await writeCardsInHistory();
    expect(cards).toHaveLength(1);
    expect(cards[0].cardId).toBe(firstCardId);

    client.close();
  });

  it("edits to DIFFERENT comments on the same issue are not collapsed", async () => {
    const client = await TestClient.connect(port, sessionId);
    await client.receive();

    expect((await editComment("9001", "corrected")).statusCode).toBe(200);
    expect((await editComment("9002", "corrected")).statusCode).toBe(200);

    expect(commentPatchCount).toBe(2);
    const cards = await writeCardsInHistory();
    expect(cards).toHaveLength(2);
    expect(cards[0].cardId).not.toBe(cards[1].cardId);

    // A retry of the first, after the second.
    await editComment("9001", "corrected");
    expect(commentPatchCount).toBe(2);

    client.close();
  });
});
