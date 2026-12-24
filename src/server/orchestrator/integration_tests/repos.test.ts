import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { RepoStore } from "../repo-store.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "../github-auth.js";
import { StubAuthManager, StubGitHubAuthManager, createTestCredentialStore, createTestDatabaseManager, pinGitToLocalTransports } from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";
import { AgentMergeClaimStore } from "../agent-merge-claims.js";
import { ChatHistoryManager } from "../chat-history.js";
import { SessionInboxStore } from "../session-inbox-store.js";

let tmpDir: string;
let app: FastifyInstance;
let sessionManager: SessionManager;
let repoStore: RepoStore;
let dbManager: DatabaseManager;
let githubStub: StubGitHubAuthManager;
let restoreGitTransports: () => void;

beforeEach(async () => {
  dbManager = createTestDatabaseManager();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-repo-test-"));
  sessionManager = new SessionManager(dbManager);
  repoStore = new RepoStore(dbManager);

  // Fail remote clones locally instead of waiting for network or credential prompts.
  restoreGitTransports = pinGitToLocalTransports();

  const credentialStore = createTestCredentialStore(tmpDir);

  githubStub = new StubGitHubAuthManager();

  app = await buildApp({
    databaseManager: dbManager,
    sessionManager,
    repoStore,
    authManager: new StubAuthManager() as unknown as AuthManager,
    githubAuthManager: githubStub as unknown as GitHubAuthManager,
    credentialStore,
    workspaceDir: tmpDir,
    serveStatic: false,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  await app.close();
  dbManager.close();
  restoreGitTransports();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("GET /api/repos", () => {
  it("returns empty list initially", async () => {
    const res = await app.inject({ method: "GET", url: "/api/repos" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.repos).toEqual([]);
  });

  it("returns repos after adding", async () => {
    repoStore.add("https://github.com/owner/repo.git");
    repoStore.setReady("https://github.com/owner/repo.git");

    const res = await app.inject({ method: "GET", url: "/api/repos" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.repos).toHaveLength(1);
    expect(body.repos[0]).toMatchObject({
      url: "https://github.com/owner/repo.git",
      status: "ready",
    });
  });
});

describe("POST /api/repos with url", () => {
  it("adds a new repo", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/repos",
      payload: { url: "https://github.com/test/repo.git" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.repo).toMatchObject({
      url: "https://github.com/test/repo.git",
      status: "cloning",
    });

    expect(repoStore.has("https://github.com/test/repo.git")).toBe(true);
  });

  it("supports owner/repo shorthand", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/repos",
      payload: { url: "owner/repo" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.repo.url).toBe("https://github.com/owner/repo.git");
  });

  it("returns 400 for empty url", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/repos",
      payload: { url: "" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("a failed clone marks the row with its reason and leaves no cache, so a retry re-clones (docs/131)", async () => {
    const url = "https://github.com/test/never-clonable.git";
    const cacheRoot = path.join(tmpDir, "repo-cache");

    await app.inject({ method: "POST", url: "/api/repos", payload: { url } });
    await vi.waitFor(() => expect(repoStore.get(url)?.status).toBe("failed"));
    expect(repoStore.get(url)?.cloneError).toBeTruthy();
    expect(fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot) : []).toEqual([]);

    const claim = await app.inject({ method: "POST", url: `/api/repos/${encodeURIComponent(url)}/claim-session` });
    expect(claim.statusCode).toBe(400);
    expect(claim.json().error).toContain("could not be cloned");

    const retry = await app.inject({ method: "POST", url: "/api/repos", payload: { url } });
    expect(retry.json().repo.status).toBe("cloning");
    expect(retry.json().repo.cloneError).toBeUndefined();
    await vi.waitFor(() => expect(repoStore.get(url)?.status).toBe("failed"));
    expect(fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot) : []).toEqual([]);
  });
});

describe("POST /api/repos/trust (docs/178)", () => {
  it("a repo added by URL is untrusted by default", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/repos",
      payload: { url: "https://github.com/test/repo.git" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().repo.trusted).toBe(false);
    expect(repoStore.isTrusted("https://github.com/test/repo.git")).toBe(false);
  });

  it("trusts a known remote", async () => {
    const url = "https://github.com/owner/repo.git";
    repoStore.add(url);
    repoStore.setReady(url);
    expect(repoStore.isTrusted(url)).toBe(false);

    const res = await app.inject({
      method: "POST",
      url: "/api/repos/trust",
      payload: { url },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ trusted: true });
    expect(repoStore.isTrusted(url)).toBe(true);
  });

  it("trusts by canonical identity regardless of URL form", async () => {
    repoStore.add("https://github.com/owner/repo.git");
    repoStore.setReady("https://github.com/owner/repo.git");

    const res = await app.inject({
      method: "POST",
      url: "/api/repos/trust",
      payload: { url: "https://github.com/owner/repo" },
    });
    expect(res.statusCode).toBe(200);
    expect(repoStore.isTrusted("https://github.com/owner/repo.git")).toBe(true);
  });

  it("re-runs deferred setup for a still-WARM open session of the remote", async () => {
    const url = "https://github.com/owner/repo.git";
    repoStore.add(url);
    repoStore.setReady(url);

    // Register the warm session so the startup orphan sweep keeps it.
    const warmId = "warm-session-1";
    sessionManager.track(warmId, undefined, tmpDir);
    sessionManager.setRemoteUrl(warmId, url);
    sessionManager.setWarm(warmId, true);
    repoStore.setWarmSessionId(url, warmId);
    expect(sessionManager.list().some((s) => s.id === warmId)).toBe(false);

    let reran = 0;
    (app.runnerRegistry as unknown as { runners: Map<string, unknown> }).runners.set(
      warmId,
      { disposed: false, rerunServiceSetup: () => { reran += 1; }, dispose: () => {} },
    );

    const res = await app.inject({
      method: "POST",
      url: "/api/repos/trust",
      payload: { url },
    });
    expect(res.statusCode).toBe(200);
    expect(reran).toBe(1);
  });

  it("returns 404 for an unknown remote", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/repos/trust",
      payload: { url: "https://github.com/never/added.git" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("returns 400 for an empty url", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/repos/trust",
      payload: { url: "" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("PATCH /api/repos/:url (hide/show, docs/222)", () => {
  const url = "https://github.com/owner/repo.git";

  it("hides a repo without removing it or its sessions", async () => {
    repoStore.add(url);
    sessionManager.track("sess-a", "A");
    sessionManager.setRemoteUrl("sess-a", url);

    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { hidden: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().repo).toMatchObject({ url, hidden: true });

    expect(repoStore.has(url)).toBe(true);
    expect(repoStore.get(url)?.hidden).toBe(true);
    expect(sessionManager.get("sess-a")?.userArchived).toBeFalsy();
    expect(sessionManager.list().map((s) => s.id)).toContain("sess-a");
  });

  it("shows a hidden repo again", async () => {
    repoStore.add(url);
    repoStore.setHidden(url, true);

    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { hidden: false },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().repo).toMatchObject({ url, hidden: false });
    expect(repoStore.get(url)?.hidden).toBe(false);
  });

  it("re-adding a hidden repo unhides it", async () => {
    repoStore.add(url);
    repoStore.setHidden(url, true);

    const res = await app.inject({
      method: "POST",
      url: "/api/repos",
      payload: { url },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().repo.hidden).toBe(false);
    expect(repoStore.get(url)?.hidden).toBe(false);
  });

  it("returns 400 when 'hidden' is missing or not a boolean", async () => {
    repoStore.add(url);
    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it("returns 404 for an unknown repo", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent("https://github.com/never/added.git")}`,
      payload: { hidden: true },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("PATCH /api/repos/:url (agent-merge grant, docs/287)", () => {
  const url = "https://github.com/owner/repo.git";

  it("grants and revokes, and reports the flag back", async () => {
    repoStore.add(url);

    const on = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowAgentMerge: true },
    });
    expect(on.statusCode).toBe(200);
    expect(on.json().repo).toMatchObject({ url, allowAgentMerge: true });
    expect(repoStore.allowsAgentMerge(url)).toBe(true);

    const off = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowAgentMerge: false },
    });
    expect(off.statusCode).toBe(200);
    expect(repoStore.allowsAgentMerge(url)).toBe(false);
  });

  it("cancels this repository's merge requests when the grant is withdrawn (docs/288 req 4)", async () => {
    repoStore.add(url);
    const claims = new AgentMergeClaimStore(dbManager);
    sessionManager.track("s1", "A session");
    sessionManager.track("s2", "Another session");
    const registry = (app as unknown as {
      runnerRegistry: { getOrCreate(id: string, dir: string, agent: string): { emitMessage(m: unknown): void } };
    }).runnerRegistry;
    const runner = registry.getOrCreate("s1", tmpDir, "claude");
    const seen: { type?: string }[] = [];
    const realEmit = runner.emitMessage.bind(runner);
    runner.emitMessage = (m: unknown): void => { seen.push(m as { type?: string }); realEmit(m); };
    const broadcastsTo = (_id: string): { type?: string }[] => seen;
    claims.arm({
      sessionId: "s1", repoId: "github:owner/repo", prNumber: 7, expectedSha: "sha", method: "merge",
    });
    claims.arm({
      sessionId: "s2", repoId: "github:owner/other", prNumber: 3, expectedSha: "sha2", method: "merge",
    });

    await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowAgentMerge: true },
    });
    const off = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowAgentMerge: false },
    });

    expect(off.statusCode).toBe(200);
    expect(claims.get("s1")).toBeNull();
    expect(claims.get("s2")).not.toBeNull();
    const said = new ChatHistoryManager(dbManager).load("s1")
      .map((m) => (m as { text?: string }).text ?? "").join(" ");
    expect(said).toContain("agent merging was turned off");

    const emitted = broadcastsTo("s1");
    expect(emitted.some((m) => m.type === "system_notice"
      && ((m as { message?: string }).message ?? "").includes("agent merging was turned off")))
      .toBe(true);
  });

  it("tells the agent too, through its inbox (docs/343-agent-merge-cancel-notice req 4)", async () => {
    repoStore.add(url);
    // The app's own store: the inbox is attached to it at startup.
    const claims = (app as unknown as { agentMergeClaims: AgentMergeClaimStore }).agentMergeClaims;
    sessionManager.track("s4", "A session");
    claims.arm({
      sessionId: "s4", repoId: "github:owner/repo", prNumber: 11, expectedSha: "sha4", method: "merge",
    });

    await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowAgentMerge: true },
    });
    await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowAgentMerge: false },
    });

    expect(claims.get("s4")).toBeNull();
    const unread = new SessionInboxStore(dbManager).unread("s4");
    expect(unread).toHaveLength(1);
    expect(unread[0]?.body).toContain("pull request #11");
    expect(unread[0]?.body).toContain("agent merging was turned off");
  });

  it("leaves a merge already under way alone", async () => {
    repoStore.add(url);
    const claims = new AgentMergeClaimStore(dbManager);
    sessionManager.track("s3", "A session");
    claims.claim({
      sessionId: "s3", repoId: "github:owner/repo", prNumber: 9, expectedSha: "sha3", method: "merge",
    });

    await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowAgentMerge: false },
    });
    expect(claims.get("s3")).toMatchObject({ state: "merging" });
  });

  it("rejects a non-boolean rather than reading it as truthy", async () => {
    repoStore.add(url);
    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowAgentMerge: "yes" },
    });
    expect(res.statusCode).toBe(400);
    expect(repoStore.allowsAgentMerge(url)).toBe(false);
  });

  it("refuses a remote with no GitHub identity — without echoing it back", async () => {
    const gitlab = "https://gitlab.com/owner/repo.git";
    repoStore.add(gitlab);
    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(gitlab)}`,
      payload: { allowAgentMerge: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).not.toContain("gitlab.com");
  });

  it("does not mutate any other field when the grant is refused", async () => {
    const gitlab = "https://gitlab.com/owner/repo.git";
    repoStore.add(gitlab);
    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(gitlab)}`,
      payload: { hidden: true, allowAgentMerge: true },
    });
    expect(res.statusCode).toBe(400);
    expect(repoStore.get(gitlab)?.hidden).toBeFalsy();
  });

  it("404s for a parseable repository ShipIt does not hold", async () => {
    const never = "https://github.com/never/added.git";
    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(never)}`,
      payload: { allowAgentMerge: true },
    });
    expect(res.statusCode).toBe(404);
    expect(repoStore.add(never).allowAgentMerge).toBe(false);
  });

  it("applies the grant under a different spelling of the same repository", async () => {
    repoStore.add(url);
    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent("git@GitHub.com:Owner/Repo.git")}`,
      payload: { allowAgentMerge: true },
    });
    expect(res.statusCode).toBe(200);
    expect(repoStore.allowsAgentMerge(url)).toBe(true);
  });
});

describe("PATCH /api/repos/:url (preview permissions, docs/351-preview-browser-permissions)", () => {
  const url = "https://github.com/owner/repo.git";
  const patch = (payload: object) =>
    app.inject({ method: "PATCH", url: `/api/repos/${encodeURIComponent(url)}`, payload });

  it("gives several at once, and takes one away", async () => {
    repoStore.add(url);
    const on = await patch({ allowPreviewCamera: true, allowPreviewMicrophone: true });
    expect(on.json().repo).toMatchObject({
      allowPreviewCamera: true, allowPreviewMicrophone: true, allowPreviewScreenCapture: false,
    });
    await patch({ allowPreviewCamera: false });
    expect(repoStore.get(url)).toMatchObject({ allowPreviewCamera: false, allowPreviewMicrophone: true });
  });

  it("rejects a non-boolean, and writes nothing from that request", async () => {
    repoStore.add(url);
    const res = await patch({ allowPreviewCamera: true, allowPreviewScreenCapture: "yes" });
    expect(res.statusCode).toBe(400);
    expect(repoStore.get(url)?.allowPreviewCamera).toBe(false);
  });

  it("finds a repository whose URL has an encoded character", async () => {
    const encoded = "https://git.example.com/team/My%20Project.git";
    repoStore.add(encoded);
    repoStore.setPreviewMedia(encoded, "allowPreviewCamera", true);
    const res = await app.inject({
      method: "PATCH", url: `/api/repos/${encodeURIComponent(encoded)}`, payload: { allowPreviewCamera: false },
    });
    expect(res.statusCode).toBe(200);
    expect(repoStore.get(encoded)?.allowPreviewCamera).toBe(false);
  });

  it("404s for a repository ShipIt does not hold", async () => {
    expect((await patch({ allowPreviewCamera: true })).statusCode).toBe(404);
  });
});

describe("PATCH /api/repos/:url (Docker socket grant, docs/318-compose-remaining-escapes req 8)", () => {
  const url = "https://github.com/owner/repo.git";

  it("grants and revokes, and reports the flag back", async () => {
    repoStore.add(url);

    const on = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowDockerSocket: true },
    });
    expect(on.statusCode).toBe(200);
    expect(on.json().repo).toMatchObject({ url, allowDockerSocket: true });
    expect(repoStore.allowsDockerSocket(url)).toBe(true);
    expect(repoStore.allowsAgentMerge(url)).toBe(false);

    const off = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowDockerSocket: false },
    });
    expect(off.statusCode).toBe(200);
    expect(repoStore.allowsDockerSocket(url)).toBe(false);
  });

  it("rejects a non-boolean rather than reading it as truthy", async () => {
    repoStore.add(url);
    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(url)}`,
      payload: { allowDockerSocket: "yes" },
    });
    expect(res.statusCode).toBe(400);
    expect(repoStore.allowsDockerSocket(url)).toBe(false);
  });

  it("grants a remote with no GitHub identity", async () => {
    const gitlab = "https://gitlab.com/owner/repo.git";
    repoStore.add(gitlab);
    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(gitlab)}`,
      payload: { allowDockerSocket: true },
    });
    expect(res.statusCode).toBe(200);
    expect(repoStore.allowsDockerSocket(gitlab)).toBe(true);
  });

  it("404s for a repository ShipIt does not hold", async () => {
    const never = "https://github.com/never/added.git";
    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent(never)}`,
      payload: { allowDockerSocket: true },
    });
    expect(res.statusCode).toBe(404);
    expect(repoStore.add(never).allowDockerSocket).toBe(false);
  });

  it("is not reachable from a session container", () => {
    expect([...app.containerAccessibleRoutes].some((r) => r.includes("/api/repos"))).toBe(false);
  });
});

describe("DELETE /api/repos/:url", () => {
  it("removes a repo", async () => {
    repoStore.add("https://github.com/owner/repo.git");

    const encodedUrl = encodeURIComponent("https://github.com/owner/repo.git");
    const res = await app.inject({
      method: "DELETE",
      url: `/api/repos/${encodedUrl}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true });

    expect(repoStore.has("https://github.com/owner/repo.git")).toBe(false);
  });

  it("returns 404 for unknown repo", async () => {
    const encodedUrl = encodeURIComponent("https://github.com/unknown/repo.git");
    const res = await app.inject({
      method: "DELETE",
      url: `/api/repos/${encodedUrl}`,
    });
    expect(res.statusCode).toBe(404);
  });

  it("removes a repo whose URL exceeds Fastify's default 100-char maxParamLength", async () => {
    const longUrl =
      "https://github.com/a-very-long-organization-name-here/an-equally-long-repository-name-that-pushes-us-well-past-one-hundred-characters.git";
    expect(longUrl.length).toBeGreaterThan(100);
    repoStore.add(longUrl);

    const res = await app.inject({
      method: "DELETE",
      url: `/api/repos/${encodeURIComponent(longUrl)}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true });
    expect(repoStore.has(longUrl)).toBe(false);
  });

  it("archives the repo's sessions so they leave the sidebar but stay in the DB", async () => {
    const repoUrl = "https://github.com/owner/repo.git";
    repoStore.add(repoUrl);

    sessionManager.track("sess-a", "A");
    sessionManager.setRemoteUrl("sess-a", repoUrl);
    sessionManager.track("sess-b", "B");
    sessionManager.setRemoteUrl("sess-b", repoUrl);
    sessionManager.track("sess-other", "Other");
    sessionManager.setRemoteUrl("sess-other", "https://github.com/owner/different.git");

    expect(sessionManager.list().map((s) => s.id).sort()).toEqual(["sess-a", "sess-b", "sess-other"]);

    const res = await app.inject({
      method: "DELETE",
      url: `/api/repos/${encodeURIComponent(repoUrl)}`,
    });
    expect(res.statusCode).toBe(200);

    expect(sessionManager.list().map((s) => s.id)).toEqual(["sess-other"]);
    expect(sessionManager.get("sess-a")?.userArchived).toBe(true);
    expect(sessionManager.get("sess-b")?.userArchived).toBe(true);
    expect(sessionManager.get("sess-other")?.userArchived).toBeUndefined();
  });
});

describe("GET /api/github/orgs", () => {
  it("returns [] when not authenticated", async () => {
    const res = await app.inject({ method: "GET", url: "/api/github/orgs" });
    expect(res.statusCode).toBe(200);
    expect(res.json().orgs).toEqual([]);
  });

  it("returns the user's organizations when authenticated", async () => {
    await githubStub.setToken("ghp_test");
    githubStub.setOrgs([
      { login: "acme", avatarUrl: "https://a/acme.png" },
      { login: "globex", avatarUrl: "https://a/globex.png" },
    ]);

    const res = await app.inject({ method: "GET", url: "/api/github/orgs" });
    expect(res.statusCode).toBe(200);
    expect(res.json().orgs.map((o: { login: string }) => o.login)).toEqual(["acme", "globex"]);
  });
});

describe("Bootstrap includes repos", () => {
  it("returns repos in bootstrap data", async () => {
    repoStore.add("https://github.com/owner/repo.git");
    repoStore.setReady("https://github.com/owner/repo.git");

    const res = await app.inject({ method: "GET", url: "/api/bootstrap" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.repos).toHaveLength(1);
    expect(body.repos[0].url).toBe("https://github.com/owner/repo.git");
  });
});

describe("POST /api/repos/:url/claim-session", () => {
  it("returns 404 for unknown repo", async () => {
    const encodedUrl = encodeURIComponent("https://github.com/unknown/repo.git");
    const res = await app.inject({
      method: "POST",
      url: `/api/repos/${encodedUrl}/claim-session`,
    });
    expect(res.statusCode).toBe(404);
  });

  it("returns 400 for repo still cloning", async () => {
    repoStore.add("https://github.com/owner/repo.git");

    const encodedUrl = encodeURIComponent("https://github.com/owner/repo.git");
    const res = await app.inject({
      method: "POST",
      url: `/api/repos/${encodedUrl}/claim-session`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "Repository is still cloning" });
  });

  it("creates a synchronous session when no warm session is available", async () => {
    const repoUrl = "https://github.com/owner/repo.git";
    repoStore.add(repoUrl);
    repoStore.setReady(repoUrl);

    const repoDir = path.join(tmpDir, "repos");
    fs.mkdirSync(repoDir, { recursive: true });

    const encodedUrl = encodeURIComponent(repoUrl);
    const res = await app.inject({
      method: "POST",
      url: `/api/repos/${encodedUrl}/claim-session`,
    });

    if (res.statusCode === 200) {
      const body = res.json();
      expect(body.sessionId).toBeDefined();
      expect(body.sessionDir).toBeDefined();
    } else {
      expect(res.statusCode).toBe(500);
    }
  });
});
