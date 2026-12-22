import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { GitManager } from "../../shared/git.js";
import type { FastifyInstance } from "fastify";
import type { DatabaseManager } from "../../shared/database.js";
import {
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { GitHubAuthManager } from "../github-auth.js";
import { CredentialStore } from "../credential-store.js";
import { initGlobalGitConfig } from "../git-config.js";
import type { GetIssueResult, TrackerInfo, TrackerIssue } from "../../shared/types.js";
import { expectInvalidShipitConfig } from "../../shared/shipit-config-test-guard.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function ghIssue(owner: string, repo: string, number: number, title: string) {
  return {
    id: number,
    number,
    title,
    html_url: `https://github.com/${owner}/${repo}/issues/${number}`,
    state: "open",
    labels: [],
    assignee: null,
  };
}

const DECLARE_PLANNING =
  "issues:\n  trackers:\n    - kind: github\n      repo: planning-owner/planning\n      name: planning\n";

const destinationsIds = (d: { destinations: { id: string }[] }): string[] =>
  d.destinations.map((x) => x.id);

describe("Integration: declared issue trackers (docs/248)", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let workspaceDir: string;
  let credentialStore: CredentialStore;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let githubAuthManager: StubGitHubAuthManager;
  let trackerFetch: ReturnType<typeof vi.fn>;
  let requestedUrls: string[];

  const writeConfig = (yaml: string) => {
    fs.writeFileSync(path.join(workspaceDir, "shipit.yaml"), yaml);
  };

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-declared-trackers-"));
    workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    initGlobalGitConfig(tmpDir);
    credentialStore = new CredentialStore(tmpDir);

    requestedUrls = [];
    trackerFetch = vi.fn(async (url: string) => {
      requestedUrls.push(url);
      if (url.includes("/repos/code-owner/app/issues/42")) {
        return jsonResponse(ghIssue("code-owner", "app", 42, "Code repo issue"));
      }
      if (url.includes("/repos/planning-owner/planning/issues/42")) {
        return jsonResponse(ghIssue("planning-owner", "planning", 42, "Planning issue"));
      }
      if (url.includes("/repos/code-owner/app/issues")) {
        return jsonResponse([ghIssue("code-owner", "app", 42, "Code repo issue")]);
      }
      if (url.includes("/repos/planning-owner/planning/issues")) {
        return jsonResponse([ghIssue("planning-owner", "planning", 42, "Planning issue")]);
      }
      if (url.includes("/repos/private-owner/notes/issues")) {
        return jsonResponse([ghIssue("private-owner", "notes", 7, "Undeclared but reachable")]);
      }
      if (url.includes("/repos/missing-owner/nope/issues")) {
        return jsonResponse({ message: "Not Found" }, 404);
      }
      return jsonResponse([]);
    });

    sessionManager = new SessionManager(dbManager);
    githubAuthManager = new StubGitHubAuthManager();
    app = await buildApp({
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: githubAuthManager as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as never,
      credentialStore,
      workspaceDir: tmpDir,
      serveStatic: false,
      trackerFetchImpl: trackerFetch as unknown as typeof fetch,
    });

    await githubAuthManager.setToken("ghp_test_token");
    sessionManager.track("sess", "Session", workspaceDir);
    sessionManager.setRemoteUrl("sess", "https://github.com/code-owner/app.git");
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* ignore */
    }
  });

  const trackers = async (): Promise<TrackerInfo[]> => {
    const res = await app.inject({ method: "GET", url: "/api/trackers?sessionId=sess" });
    expect(res.statusCode).toBe(200);
    return (res.json() as { trackers: TrackerInfo[] }).trackers;
  };

  const destinations = async (): Promise<{
    destinations: { id: string; name?: string; kind: string }[];
    warnings: string[];
  }> => {
    const res = await app.inject({ method: "GET", url: "/api/sessions/sess/issue/trackers" });
    expect(res.statusCode).toBe(200);
    return res.json() as { destinations: { id: string; name?: string; kind: string }[]; warnings: string[] };
  };

  it("renders a declared repository as its own tab", async () => {
    writeConfig(DECLARE_PLANNING);
    const list = await trackers();
    expect(list.map((t) => t.id)).toEqual(["github", "github:planning-owner/planning"]);
    const planning = list.find((t) => t.id === "github:planning-owner/planning")!;
    expect(planning.label).toBe("planning");
    expect(planning.name).toBe("planning");
    expect(planning.configured).toBe(true);
    expect(planning.binding).toEqual({
      key: "planning-owner/planning",
      name: "planning-owner/planning",
    });
  });

  it("shows no Linear tab for a repository that declares none, even with a credential", async () => {
    credentialStore.setLinearToken("lin_api_x");
    expect((await trackers()).map((t) => t.id)).toEqual(["github"]);
  });

  it("renders a declared linear team as its own tab (reqs 3–5)", async () => {
    credentialStore.setLinearToken("lin_api_x");
    writeConfig(
      "issues:\n  trackers:\n    - kind: linear\n      team: SHI\n      name: roadmap\n",
    );
    const list = await trackers();
    expect(list.map((t) => t.id)).toEqual(["github", "linear:SHI"]);
    const roadmap = list.find((t) => t.id === "linear:SHI")!;
    expect(roadmap).toMatchObject({ name: "roadmap", kind: "linear", configured: true });
  });

  it("renders two linear teams declared at once", async () => {
    credentialStore.setLinearToken("lin_api_x");
    writeConfig(
      "issues:\n  trackers:\n" +
        "    - kind: linear\n      team: SHI\n      name: roadmap\n" +
        "    - kind: linear\n      team: OPS\n      name: ops\n",
    );
    expect((await trackers()).map((t) => t.id)).toEqual(["github", "linear:SHI", "linear:OPS"]);
  });

  it("names the session's own repository without minting a duplicate tab", async () => {
    writeConfig("issues:\n  trackers:\n    - kind: github\n      repo: code-owner/app\n      name: code\n");
    const list = await trackers();
    expect(list.map((t) => t.id)).toEqual(["github:code-owner/app"]);
    expect(list[0].name).toBe("code");
    expect(destinationsIds(await destinations())).toContain("github");
  });

  it("shows only the session's own repository when nothing is declared", async () => {
    expect((await trackers()).map((t) => t.id)).toEqual(["github"]);
  });

  it("reflects an edited shipit.yaml on the next request, with no restart", async () => {
    writeConfig(DECLARE_PLANNING);
    expect((await trackers()).map((t) => t.id)).toContain("github:planning-owner/planning");
    writeConfig("issues:\n  trackers: []\n");
    expect((await trackers()).map((t) => t.id)).toEqual(["github"]);
  });

  it("ignores an unrecognized tracker kind instead of failing the tab list", async () => {
    writeConfig("issues:\n  trackers:\n    - kind: some-future-tracker\n      handle: x\n      name: future\n");
    expect((await trackers()).map((t) => t.id)).toEqual(["github"]);
  });

  it("degrades to no declared trackers when shipit.yaml is unparseable", async () => {
    expectInvalidShipitConfig(() => {
      writeConfig("issues:\n  trackers:\n  - kind: github\n   repo: broken indent\n");
    });
    expect((await trackers()).map((t) => t.id)).toEqual(["github"]);
  });

  const trackersResponse = async (): Promise<{
    trackers: TrackerInfo[];
    declarationsPending?: boolean;
  }> => {
    const res = await app.inject({ method: "GET", url: "/api/trackers?sessionId=sess" });
    expect(res.statusCode).toBe(200);
    return res.json() as { trackers: TrackerInfo[]; declarationsPending?: boolean };
  };

  it("reports declarations as pending while the session's checkout is missing", async () => {
    writeConfig(DECLARE_PLANNING);
    expect((await trackersResponse()).declarationsPending).toBeUndefined();

    fs.rmSync(workspaceDir, { recursive: true, force: true });
    const evicted = await trackersResponse();
    expect(evicted.declarationsPending).toBe(true);
    expect(evicted.trackers.map((t) => t.id)).toEqual(["github"]);

    fs.mkdirSync(workspaceDir, { recursive: true });
    writeConfig(DECLARE_PLANNING);
    const restored = await trackersResponse();
    expect(restored.declarationsPending).toBeUndefined();
    expect(restored.trackers.map((t) => t.id)).toContain("github:planning-owner/planning");
  });

  it("keeps reporting pending mid-restore, when the directory exists but the checkout doesn't", async () => {
    sessionManager.setDiskTier("sess", "evicted");
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    expect((await trackersResponse()).declarationsPending).toBe(true);

    fs.mkdirSync(workspaceDir, { recursive: true });
    const midClone = await trackersResponse();
    expect(midClone.declarationsPending).toBe(true);
    expect(midClone.trackers.map((t) => t.id)).toEqual(["github"]);

    // A clone can expose the base branch's config before checkout finishes.
    writeConfig("issues:\n  trackers: []\n");
    expect((await trackersResponse()).declarationsPending).toBe(true);

    writeConfig(DECLARE_PLANNING);
    sessionManager.setDiskTier("sess", "hot");
    const done = await trackersResponse();
    expect(done.declarationsPending).toBeUndefined();
    expect(done.trackers.map((t) => t.id)).toContain("github:planning-owner/planning");
  });

  it("does not report pending for a `light` session, which kept its checkout", async () => {
    writeConfig(DECLARE_PLANNING);
    sessionManager.setDiskTier("sess", "light");
    const res = await trackersResponse();
    expect(res.declarationsPending).toBeUndefined();
    expect(res.trackers.map((t) => t.id)).toContain("github:planning-owner/planning");
  });

  it("does not report pending for a repository that simply declares nothing", async () => {
    expect((await trackersResponse()).declarationsPending).toBeUndefined();
  });

  it("does not report pending with no session, or for an unknown session", async () => {
    for (const url of ["/api/trackers", "/api/trackers?sessionId=nope"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { declarationsPending?: boolean }).declarationsPending).toBeUndefined();
    }
  });

  it("surfaces declaration warnings on the destinations route the shim reads", async () => {
    writeConfig(
      "issues:\n  trackers:\n" +
        "    - kind: github\n      repo: planning-owner/planning\n      name: planning\n" +
        "    - kind: github\n      repo: other/other\n      name: planning\n" +
        "    - kind: jira\n      project: X\n      name: jira\n",
    );
    const { destinations: dests, warnings } = await destinations();
    expect(dests.map((d) => d.id)).toEqual(["github", "github:planning-owner/planning"]);
    expect(warnings.some((w) => w.includes("duplicate tracker name"))).toBe(true);
    expect(warnings.some((w) => w.includes("jira"))).toBe(true);
  });

  it("says so when shipit.yaml could not be parsed at all", async () => {
    expectInvalidShipitConfig(() => {
      writeConfig("issues:\n  trackers:\n  - kind: github\n   repo: broken indent\n");
    });
    const { warnings } = await destinations();
    expect(warnings.some((w) => w.includes("could not be parsed"))).toBe(true);
  });

  it("reads #42 from the declared repository, not the code repository", async () => {
    writeConfig(DECLARE_PLANNING);
    const res = await app.inject({
      method: "GET",
      url: "/api/issue?tracker=github%3Aplanning-owner%2Fplanning&id=42&sessionId=sess",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { issue: TrackerIssue };
    expect(body.issue.title).toBe("Planning issue");
    expect(body.issue.identifier).toBe("planning#42");
    expect(requestedUrls.some((u) => u.includes("/repos/code-owner/app/"))).toBe(false);
  });

  it("still reads #42 from the code repository for the bare `github` tracker", async () => {
    writeConfig(DECLARE_PLANNING);
    const res = await app.inject({
      method: "GET",
      url: "/api/issue?tracker=github&id=42&sessionId=sess",
    });
    expect(res.statusCode).toBe(200);
    const issue = (res.json() as { issue: TrackerIssue }).issue;
    expect(issue.title).toBe("Code repo issue");
    expect(issue.identifier).toBe("code-owner/app#42");
    expect(requestedUrls.some((u) => u.includes("/repos/planning-owner/"))).toBe(false);
  });

  describe("docs that point to the issue (docs/347)", () => {
    const writeDoc = (name: string, issue: string) =>
      fs.writeFileSync(path.join(workspaceDir, name), `---\nissue: ${issue}\n---\n# Doc\n`);
    const docsOf = (res: { json: () => unknown }) =>
      (res.json() as GetIssueResult).docs?.map((d) => d.path);
    const planningIssue = "tracker=github%3Aplanning-owner%2Fplanning&id=42";

    beforeEach(() => {
      writeConfig(DECLARE_PLANNING);
      writeDoc("by-name.md", "planning#42");
      writeDoc("by-repo.md", "Planning-Owner/planning#42");
      writeDoc("by-url.md", "https://github.com/planning-owner/planning/issues/42");
      writeDoc("in-a-list.md", "[planning#7, planning#42, code-owner/app#42]");
      writeDoc("other-number.md", "planning#4");
      writeDoc("code-repo.md", "code-owner/app#42");
      writeDoc("undeclared.md", "someone/else#42");
    });

    it("matches every written form of the issue, for the panel and for the agent", async () => {
      const expected = ["by-name.md", "by-repo.md", "by-url.md", "in-a-list.md"];
      const panel = await app.inject({ method: "GET", url: `/api/issue?${planningIssue}&sessionId=sess` });
      expect(docsOf(panel)).toEqual(expected);
      const agent = await app.inject({ method: "GET", url: `/api/sessions/sess/issue/view?${planningIssue}` });
      expect(docsOf(agent)).toEqual(expected);
    });

    it("keeps the same number in the code repository apart", async () => {
      const res = await app.inject({ method: "GET", url: "/api/issue?tracker=github&id=42&sessionId=sess" });
      expect(docsOf(res)).toEqual(["code-repo.md", "in-a-list.md"]);
    });

    it("matches a repository that declares itself, through its unnamed tracker", async () => {
      writeConfig("issues:\n  trackers:\n    - kind: github\n      repo: code-owner/app\n      name: app\n");
      writeDoc("self.md", "app#42");
      const res = await app.inject({ method: "GET", url: "/api/issue?tracker=github&id=42&sessionId=sess" });
      expect(docsOf(res)).toEqual(["code-repo.md", "in-a-list.md", "self.md"]);
    });

    it("answers with an empty list when no doc points to the issue", async () => {
      for (const f of fs.readdirSync(workspaceDir)) if (f.endsWith(".md")) fs.rmSync(path.join(workspaceDir, f));
      const res = await app.inject({ method: "GET", url: `/api/issue?${planningIssue}&sessionId=sess` });
      expect(docsOf(res)).toEqual([]);
    });

    it("leaves the docs out while the session's files are not on disk", async () => {
      sessionManager.setDiskTier("sess", "evicted");
      const res = await app.inject({ method: "GET", url: `/api/issue?tracker=github&id=42&sessionId=sess` });
      expect(res.statusCode).toBe(200);
      expect(docsOf(res)).toBeUndefined();
    });
  });

  it("lists each destination independently", async () => {
    writeConfig(DECLARE_PLANNING);
    const code = await app.inject({ method: "GET", url: "/api/issues?tracker=github&sessionId=sess" });
    const planning = await app.inject({
      method: "GET",
      url: "/api/issues?tracker=github%3Aplanning-owner%2Fplanning&sessionId=sess",
    });
    expect((code.json() as { issues: TrackerIssue[] }).issues[0].title).toBe("Code repo issue");
    expect((planning.json() as { issues: TrackerIssue[] }).issues[0].title).toBe("Planning issue");
  });

  it("refuses an UNDECLARED repository named on the operation", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/issues?tracker=github%3Aprivate-owner%2Fnotes&sessionId=sess",
    });
    expect(res.statusCode).toBe(404);
    expect(JSON.stringify(res.json())).toMatch(/not a tracker this repository declares/i);
    expect(requestedUrls.some((u) => u.includes("/repos/"))).toBe(false);
  });

  it("fails closed on an unreachable DECLARED repository, naming both possibilities", async () => {
    writeConfig("issues:\n  trackers:\n    - kind: github\n      repo: missing-owner/nope\n      name: gone\n");
    const res = await app.inject({
      method: "GET",
      url: "/api/issues?tracker=github%3Amissing-owner%2Fnope&sessionId=sess",
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    const message = JSON.stringify(res.json());
    expect(message).toContain("missing-owner/nope");
    expect(message).toMatch(/does not exist/i);
    expect(message).toMatch(/cannot access/i);
    expect(requestedUrls.some((u) => u.includes("/repos/code-owner/app/"))).toBe(false);
  });

  it("rejects a malformed tracker id rather than falling back to the code repo", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/issues?tracker=github%3Anot-a-slug&sessionId=sess",
    });
    expect(res.statusCode).toBe(404);
    expect(requestedUrls.some((u) => u.includes("/repos/"))).toBe(false);
  });

  it("refuses a create addressed at the unnamed own repository", async () => {
    writeConfig(DECLARE_PLANNING);
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions/sess/issue/create",
      payload: { tracker: "github", title: "Private planning item" },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toMatch(/must name the tracker it files into/i);
    expect(requestedUrls.some((u) => u.includes("/repos/"))).toBe(false);
  });

  it("refuses a label create addressed at the unnamed own repository", async () => {
    writeConfig(DECLARE_PLANNING);
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions/sess/issue/label/create",
      payload: { tracker: "github", name: "internal" },
    });
    expect(res.statusCode).toBe(400);
    expect(requestedUrls.some((u) => u.includes("/repos/"))).toBe(false);
  });

  it("refuses a write whose trackerName names a different destination than its tracker", async () => {
    writeConfig(DECLARE_PLANNING);
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions/sess/issue/comment",
      payload: { tracker: "github:code-owner/app", trackerName: "planning", id: "42", body: "hi" },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toMatch(/other than the one it was addressed through/i);
    expect(requestedUrls.some((u) => u.includes("/repos/"))).toBe(false);
  });

  it("refuses a write naming a trackerName this repository does not declare", async () => {
    writeConfig(DECLARE_PLANNING);
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions/sess/issue/comment",
      payload: { tracker: "github:planning-owner/planning", trackerName: "roadmap", id: "42", body: "hi" },
    });
    expect(res.statusCode).toBe(400);
    expect(requestedUrls.some((u) => u.includes("/repos/"))).toBe(false);
  });

  // No runner is attached, so a valid destination reaches the later 409 guard.
  it("lets a write whose trackerName and tracker agree past the coherence check", async () => {
    writeConfig(DECLARE_PLANNING);
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions/sess/issue/comment",
      payload: { tracker: "github:planning-owner/planning", trackerName: "planning", id: "42", body: "hi" },
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.stringify(res.json())).not.toMatch(/addressed through/i);
  });

  it("rejects the retired bare `linear` id rather than reading a stored team", async () => {
    credentialStore.setLinearToken("lin_api_x");
    const res = await app.inject({ method: "GET", url: "/api/issues?tracker=linear&sessionId=sess" });
    expect(res.statusCode).toBe(404);
  });
});
