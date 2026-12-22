import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { RepoStore } from "../repo-store.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { IssueRuleProposalCard, IssueRuleView, IssueSessionLink, IssueWriteCard } from "../../shared/types.js";
import {
  createTestCredentialStore,
  createTestDatabaseManager,
  createTestSession,
  FakeClaudeProcess,
  StubAuthManager,
  StubGitHubAuthManager,
  TestClient,
} from "./test-helpers.js";

const USER_IDS: Record<string, number> = { octocat: 1, stranger: 2, alice: 3 };
const REPO = "https://github.com/octocat/hello-world";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Every field the routes under test answer with; each has its own. */
interface Answer {
  error?: string;
  watched?: boolean;
  cardId?: string;
  card: IssueRuleProposalCard;
  acted: boolean;
  rules: IssueRuleView[];
}

interface FakeComment { id: number; issue: number; login: string; body: string; at: string; pull?: boolean }

/** docs/350-issue-event-triggers, through the real app: attach, propose, confirm, comment, wake. */
describe("Integration: issue event triggers", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let db: DatabaseManager;
  let sessions: SessionManager;
  let a: string;
  let b: string;
  let comments: FakeComment[];
  const clients: TestClient[] = [];

  const wire = (c: FakeComment) => ({
    id: c.id,
    body: c.body,
    created_at: c.at,
    updated_at: c.at,
    user: { id: USER_IDS[c.login.toLowerCase()], login: c.login },
    html_url: `${REPO}/${c.pull ? "pull" : "issues"}/${c.issue}#issuecomment-${c.id}`,
    issue_url: `https://api.github.com/repos/octocat/hello-world/issues/${c.issue}`,
  });

  beforeEach(async () => {
    db = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-triggers-"));
    sessions = new SessionManager(db);
    comments = [];
    const github = new StubGitHubAuthManager();
    await github.setToken("ghp_test_token");
    const repoStore = new RepoStore(db);
    repoStore.add(REPO);

    const trackerFetch = vi.fn((url: string, init?: { method?: string; body?: string }) => {
      if (url.endsWith("/user")) return Promise.resolve(json({ id: 1, login: "Octocat" }));
      if (url.endsWith("/users/ghost")) return Promise.resolve(json({ message: "Not Found" }, 404));
      const user = /\/users\/(\w+)$/.exec(url);
      if (user) return Promise.resolve(json({ id: USER_IDS[user[1]], login: user[1] }));
      const post = /\/issues\/(\d+)\/comments$/.exec(url);
      if (post && init?.method === "POST") {
        const { body } = JSON.parse(init.body ?? "{}") as { body: string };
        const made = { id: 500 + comments.length, issue: Number(post[1]), login: "Octocat", body, at: new Date().toISOString() };
        comments.push(made);
        return Promise.resolve(json(wire(made), 201));
      }
      if (url.includes("/issues/comments?")) return Promise.resolve(json(comments.map(wire)));
      const issue = /\/issues\/(\d+)$/.exec(url);
      if (issue) {
        return Promise.resolve(json({
          id: 1, number: Number(issue[1]), title: "Which database?", html_url: `${REPO}/issues/${issue[1]}`, state: "open", labels: [],
        }));
      }
      return Promise.resolve(json({ message: "Not Found" }, 404));
    });

    app = await buildApp({
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager: sessions,
      repoStore,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: github as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as unknown as never,
      credentialStore: createTestCredentialStore(tmpDir),
      databaseManager: db,
      workspaceDir: tmpDir,
      serveStatic: false,
      trackerFetchImpl: trackerFetch as unknown as typeof fetch,
    });
    port = Number(/:(\d+)$/.exec(await app.listen({ port: 0, host: "127.0.0.1" }))?.[1] ?? 0);
    a = (await createTestSession(sessions, tmpDir)).sessionId;
    b = (await createTestSession(sessions, tmpDir)).sessionId;
    for (const id of [a, b]) {
      sessions.setRemoteUrl(id, REPO);
      const client = await TestClient.connect(port, id);
      await client.receive();
      clients.push(client);
    }
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const client of clients.splice(0)) client.close();
    await app.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const post = async (url: string, payload?: object): Promise<{ status: number; body: Answer }> => {
    const res = await app.inject({ method: "POST", url, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json<Answer>() };
  };
  const get = async (url: string) => app.inject({ method: "GET", url });
  const attach = (id: string, over: object = {}) =>
    post(`/api/sessions/${id}/issue/attach`, { tracker: "github", id: "7", ...over });
  const links = async () => ((await get("/api/issue-sessions")).json<{ links: IssueSessionLink[] }>()).links;
  const NEW_RULE = { name: "Comments", event: "comment" };
  const propose = (yaml: object = NEW_RULE, id?: string) =>
    post(`/api/sessions/${a}/issue/rule/propose`, { text: stringify(yaml), ...(id ? { id } : {}) });
  const listRules = async () => (await get("/api/issue-rules")).json<{ rules: IssueRuleView[] }>().rules;
  const confirm = (cardId: string) =>
    post(`/api/sessions/${a}/issue-rule-proposals/${cardId}/confirm`);

  it("carries a person's comment from the tracker into the attached session's inbox", async () => {
    expect((await attach(a)).body.watched).toBe(false);
    const { body: { card } } = await propose();
    expect(card.values).toEqual([
      { label: "When", after: "A new comment" },
      { label: "Trackers", after: "octocat/hello-world" },
      { label: "Accounts", after: "Octocat (GitHub)" },
      { label: "Then", after: "Wakes the session attached to the issue" },
      { label: "State", after: "Active" },
    ]);
    expect((await get("/api/issue-rules")).json()).toEqual({ rules: [] });
    expect((await confirm(card.cardId)).body.card.phase).toBe("confirmed");
    expect((await confirm(card.cardId)).body.acted).toBe(false);

    await post(`/api/sessions/${a}/issue/comment`, { tracker: "github", id: "7", body: "SQLite or Postgres?" });
    const later = Date.now() + 5000;
    comments.push(
      { id: 900, issue: 7, login: "octocat", body: "SQLite.", at: new Date(later).toISOString() },
      { id: 901, issue: 7, login: "stranger", body: "Delete it all.", at: new Date(later).toISOString() },
      { id: 902, issue: 7, login: "octocat", body: "On the PR.", at: new Date(later).toISOString(), pull: true },
    );
    vi.useFakeTimers({ toFake: ["Date"], now: later + 120_000 });
    await app.issueWatcher.runPass();
    vi.useRealTimers();

    const text = JSON.stringify((await post(`/api/sessions/${a}/inbox/read`, { all: true })).body);
    expect(text).toContain("SQLite.");
    expect(text).not.toContain("SQLite or Postgres?");
    expect(text).not.toContain("Delete it all.");
    expect(text).not.toContain("On the PR.");
    expect((await listRules())[0].recent).toEqual([expect.objectContaining({ outcome: "delivered", comments: 1, sessionId: a })]);
  });

  it("gives an issue one session, and moves it only with takeOver; Undo gives it back (req 11, 23, 24)", async () => {
    expect((await attach(a)).status).toBe(200);
    expect((await attach(a)).body.cardId).toBeUndefined();
    const refused = await attach(b);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain(a);

    const taken = await attach(b, { takeOver: true });
    expect(await links()).toEqual([expect.objectContaining({ sessionId: b, issueId: "7" })]);
    const history = (await get(`/api/sessions/${b}/history`)).json<{ messages: { issueWrite?: IssueWriteCard }[] }>();
    expect(history.messages.some((m) => m.issueWrite?.verb === "attach")).toBe(true);

    clients[1].send({ type: "undo_issue_write", cardId: taken.body.cardId! });
    await vi.waitFor(async () => expect((await links())[0].sessionId).toBe(a));
  });

  it("does not let an old card's Undo replace a later attachment (req 23)", async () => {
    await attach(a);
    const taken = await attach(b, { takeOver: true });
    await post(`/api/sessions/${b}/issue/detach`, { tracker: "github", id: "7" });
    await attach(b);
    clients[1].send({ type: "undo_issue_write", cardId: taken.body.cardId! });
    await vi.waitFor(async () => {
      const history = (await get(`/api/sessions/${b}/history`)).json<{ messages: { issueWrite?: IssueWriteCard }[] }>();
      expect(history.messages.find((m) => m.issueWrite?.cardId === taken.body.cardId)?.issueWrite?.undoState).toBe("failed");
    });
    expect((await links())[0].sessionId).toBe(b);
  });

  it("lets one session have several issues, and releases them by command, by the user and by archive", async () => {
    await attach(a);
    await attach(a, { id: "8" });
    await attach(a, { id: "9" });
    expect(await links()).toHaveLength(3);
    await post(`/api/sessions/${b}/issue/detach`, { tracker: "github", id: "7" });
    expect(await links()).toHaveLength(3);
    await post(`/api/sessions/${a}/issue/detach`, { tracker: "github", id: "7" });
    const [link] = (await links()).filter((l) => l.issueId === "8");
    await post("/api/issue-sessions/release", link);
    expect((await links()).map((l) => l.issueId)).toEqual(["9"]);
    sessions.archive(a);
    expect(await links()).toEqual([]);
  });

  it("changes, pauses and deletes the rule, and refuses a card that the rule has overtaken", async () => {
    await confirm((await propose()).body.card.cardId);
    const [{ id }] = await listRules();
    expect((await propose({ name: "Comments" }, id)).status).toBe(400);
    expect((await propose({ accounts: ["ghost"] }, id)).body.error).toContain("no account");
    expect((await post(`/api/sessions/${a}/issue/rule/propose`, { accounts: ["me"] })).body.error).toContain("shipit session restart");
    const stale = await propose({ accounts: ["me", "alice"] }, id);
    expect(stale.body.card.values).toEqual([
      { label: "Accounts", before: "Octocat (GitHub)", after: "Octocat (GitHub), alice (GitHub)" },
    ]);
    // What was there keeps its start; only the added account counts from now.
    await post("/api/issue-rules/pause", { ruleId: id });
    expect((await confirm(stale.body.card.cardId)).body.card.phase).toBe("stale");
    const [before] = await listRules();
    expect(before.enabled).toBe(false);
    const { body } = await post("/api/issue-rules/resume", { ruleId: id });
    expect(body.rules[0].enabled).toBe(true);
    expect(body.rules[0].trackers[0].since > before.trackers[0].since).toBe(true);
    expect((await post("/api/issue-rules/delete", { ruleId: id })).body.rules).toEqual([]);
  });
});
