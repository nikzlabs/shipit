import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Session naming must not start a provider CLI.
vi.mock("../session-namer.js", () => ({
  generateSessionName: vi.fn().mockResolvedValue({ name: null }),
}));

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { RepoStore } from "../repo-store.js";
import { IssueRuleStore } from "../issue-rule-store.js";
import { GitManager } from "../../shared/git.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { IssueRuleView, IssueSessionLink } from "../../shared/types.js";
import {
  FakeClaudeProcess,
  StubAuthManager,
  StubGitHubAuthManager,
  createTestCredentialStore,
  createTestDatabaseManager,
  seedRepoCacheWithLocalBare,
} from "./test-helpers.js";

const REPO = "https://github.com/owner/issue-rules-test.git";
const API = "/repos/owner/issue-rules-test";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** docs/350-issue-event-triggers reqs 31-48, on a real session start: a label on an issue becomes a session at work. */
describe("Integration: an issue rule that starts sessions", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let db: DatabaseManager;
  let sessions: SessionManager;
  let rules: IssueRuleStore;
  let agents: FakeClaudeProcess[];
  let gitPrompt: string | undefined;
  let writes: string[];
  const labelledAt = new Date(Date.now() - 120_000).toISOString();

  beforeEach(async () => {
    gitPrompt = process.env.GIT_TERMINAL_PROMPT;
    process.env.GIT_TERMINAL_PROMPT = "0";
    db = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-rule-start-"));
    sessions = new SessionManager(db);
    rules = new IssueRuleStore(db);
    agents = [];
    writes = [];
    // Set GIT_CONFIG_GLOBAL before the seed helper writes its local fetch redirect.
    const credentialStore = createTestCredentialStore(tmpDir);
    seedRepoCacheWithLocalBare({ tmpDir, repoUrl: REPO, seedFiles: { "README.md": "# test\n" } });
    const repoStore = new RepoStore(db);
    repoStore.add(REPO);
    repoStore.setReady(REPO);
    repoStore.setTrusted(REPO, true);
    const github = new StubGitHubAuthManager();
    await github.setToken("ghp_test_token");

    const issue = (n: string) => ({
      id: 1, number: Number(n), title: `Bug ${n}`, html_url: `https://github.com/owner/issue-rules-test/issues/${n}`,
      state: "open", labels: [{ name: "agent" }],
    });
    const trackerFetch = (url: string, init?: { method?: string }) => {
      const one = /\/issues\/(\d+)$/.exec(url);
      if (one && init?.method === "PATCH") writes.push(one[1]);
      if (one) return Promise.resolve(json(issue(one[1])));
      if (url.includes(`${API}/issues/events?`)) {
        return Promise.resolve(json([7, 8].map((n) => ({
          id: n, event: "labeled", created_at: labelledAt, actor: { id: 1, login: "octocat" }, label: { name: "agent" }, issue: { number: n },
        }))));
      }
      return Promise.resolve(json({ message: "Not Found" }, 404));
    };

    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager: sessions,
      repoStore,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: github as unknown as GitHubAuthManager,
      agentFactory: () => {
        const agent = new FakeClaudeProcess();
        agents.push(agent);
        return agent as never;
      },
      databaseManager: db,
      workspaceDir: tmpDir,
      serveStatic: false,
      trackerFetchImpl: trackerFetch as unknown as typeof fetch,
    });
  });

  afterEach(async () => {
    await app.close();
    db.close();
    if (gitPrompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
    else process.env.GIT_TERMINAL_PROMPT = gitPrompt;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("starts one session at a time for two labelled issues, and lets the next start when the first is done", { timeout: 40_000 }, async () => {
    const since = new Date(Date.now() - 600_000).toISOString();
    const ruleId = rules.save({
      repoUrl: REPO,
      name: "Agent label",
      event: { kind: "label", label: "agent", change: "added" },
      filters: { labels: [], statuses: [] },
      start: { maxWorking: 1, spec: { target: { kind: "repo", repoUrl: REPO }, params: { agent: "claude" }, prompt: "Fix this issue." } },
      trackers: [{ id: "github:owner/issue-rules-test", key: "owner/issue-rules-test", since }],
      accounts: [{ kind: "github", id: "1", name: "octocat", since }],
      enabled: true,
    });

    await app.issueWatcher.runPass();
    await vi.waitFor(() => expect(agents.some((a) => a.runCalled)).toBe(true), 15_000);
    const [first, ...others] = sessions.sessionIdsOfIssueRule(ruleId);
    expect(others).toEqual([]);
    expect(agents[0].lastPrompt).toContain("Fix this issue.");
    expect(agents[0].lastPrompt).toContain("owner/issue-rules-test#7");
    expect(sessions.get(first)).toMatchObject({ remoteUrl: REPO, title: "owner/issue-rules-test#7: Bug 7", issueRuleId: ruleId });
    // Open is as started as GitHub gets, and a write could reopen an issue that is closed just now.
    expect(writes).toEqual([]);
    const { links } = (await app.inject({ url: "/api/issue-sessions" })).json<{ links: IssueSessionLink[] }>();
    expect(links).toEqual([expect.objectContaining({ issueId: "7", sessionId: first })]);
    const view = async () => (await app.inject({ url: "/api/issue-rules" })).json<{ rules: IssueRuleView[] }>().rules[0];
    expect(await view()).toMatchObject({ waiting: 1, recent: [{ outcome: "started", sessionId: first }] });

    await app.issueWatcher.runPass();
    expect(sessions.sessionIdsOfIssueRule(ruleId)).toHaveLength(1);

    // Recovery after a restart finds the prompt in the chat by its text.
    const { messages } = (await app.inject({ url: `/api/sessions/${first}/history` })).json<{ messages: { role: string; text: string; fromShipIt?: boolean }[] }>();
    expect(messages.find((m) => m.role === "user")).toMatchObject({ text: rules.starts()[0].prompt, fromShipIt: true });

    agents[0].finish();
    await vi.waitFor(() => expect(rules.starts()).toEqual([]), 10_000);
    await vi.waitFor(async () => {
      await app.issueWatcher.runPass();
      expect(sessions.sessionIdsOfIssueRule(ruleId)).toHaveLength(2);
    }, { timeout: 15_000, interval: 200 });
    expect((await view()).waiting).toBe(0);
  });
});
