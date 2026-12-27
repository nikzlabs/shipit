import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Prevent session naming from starting a provider CLI.
vi.mock("../session-namer.js", () => ({
  generateSessionName: vi.fn().mockResolvedValue({ name: null }),
}));

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { RepoStore } from "../repo-store.js";
import { RepoGit } from "../repo-git.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "../github-auth.js";
import {
  TestClient,
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
  getRepoCacheDir,
  seedRepoCacheWithLocalBare,
} from "./test-helpers.js";
import { waitFor } from "./container-test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";
import {
  INSTALL_MARKER_FILE,
  sessionSharedStateDir,
  sessionStateDirForWorkspace,
} from "../session-state-dir.js";

const REPO_URL = "https://github.com/owner/test-repo.git";

function installMarkerPath(workspaceDir: string): string {
  return path.join(
    sessionSharedStateDir(sessionStateDirForWorkspace(workspaceDir)),
    INSTALL_MARKER_FILE,
  );
}

describe("Integration: warm session lifecycle", () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let port: number;
  let sessionManager: SessionManager;
  let repoStore: RepoStore;
  let lastClaude: FakeClaudeProcess;
  let origGitTerminalPrompt: string | undefined;
  let dbManager: DatabaseManager;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    lastClaude = null as any;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-warm-session-"));
    sessionManager = new SessionManager(dbManager);
    repoStore = new RepoStore(dbManager);

    origGitTerminalPrompt = process.env.GIT_TERMINAL_PROMPT;
    process.env.GIT_TERMINAL_PROMPT = "0";

    const credentialStore = createTestCredentialStore(tmpDir);

    // Seed before startup warming; the helper redirects fetches to a local repo.
    seedRepoCacheWithLocalBare({ tmpDir, repoUrl: REPO_URL });

    repoStore.add(REPO_URL);
    repoStore.setReady(REPO_URL);
    repoStore.setTrusted(REPO_URL, true);

    app = await buildApp({
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      repoStore,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: new StubGitHubAuthManager() as unknown as GitHubAuthManager,
      credentialStore,
      agentFactory: () => {
        lastClaude = new FakeClaudeProcess();
        return lastClaude as any;
      },
      workspaceDir: tmpDir,
      serveStatic: false,
    });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const match = /:(\d+)$/.exec(address);
    port = match ? Number(match[1]) : 0;
  });

  afterEach(async () => {
    // Close the app before the DB to cancel startup warming that uses the DB.
    if (origGitTerminalPrompt === undefined) {
      delete process.env.GIT_TERMINAL_PROMPT;
    } else {
      process.env.GIT_TERMINAL_PROMPT = origGitTerminalPrompt;
    }
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore cleanup errors
    }
  });

  async function waitForWarmId(): Promise<string> {
    await waitFor(() => !!repoStore.get(REPO_URL)?.warmSessionId, 10000, "warm session");
    return repoStore.get(REPO_URL)!.warmSessionId!;
  }

  const claim = async (payload?: { tabId: string }) => app.inject({
    method: "POST", url: `/api/repos/${encodeURIComponent(REPO_URL)}/claim-session`, payload,
  });

  describe("warmSessionForRepo", () => {
    it("leaves no session when the repository is removed during a pool clone that a claim waits for", async () => {
      await waitForWarmId();
      const known = new Set(sessionManager.findAllByRemoteUrl(REPO_URL).map((s) => s.id));
      const clone = RepoGit.prototype.cloneFromCache;
      let waitingClaim: ReturnType<typeof claim> | undefined;
      let refill: { id: string; dir: string } | undefined;
      const spy = vi.spyOn(RepoGit.prototype, "cloneFromCache").mockImplementationOnce(async function (this: RepoGit, dir, url) {
        await clone.call(this, dir, url);
        refill = { id: sessionManager.findAllByRemoteUrl(REPO_URL).find((s) => !known.has(s.id))!.id, dir };
        waitingClaim = claim();
        await new Promise((r) => setTimeout(r, 50));
        repoStore.remove(REPO_URL);
      });
      await claim();

      await waitFor(() => refill !== undefined, 10000, "refill clone");
      await waitFor(() => sessionManager.get(refill!.id) === undefined, 10000, "refill dropped");
      await waitFor(() => !fs.existsSync(refill!.dir), 5000, "refill files removed");
      expect((await waitingClaim!).statusCode).toBe(404);
      // It got as far as its own clone, so the 404 is not the check at its start.
      expect(spy).toHaveBeenCalledTimes(2);
      expect(sessionManager.findAllByRemoteUrl(REPO_URL).filter((s) => !known.has(s.id))).toEqual([]);
      spy.mockRestore();
    });

    it("creates a warm session on startup for a ready repo", async () => {
      await waitForWarmId();

      const repo = repoStore.get(REPO_URL)!;
      expect(repo.warmSessionId).toBeDefined();

      const session = sessionManager.get(repo.warmSessionId!);
      expect(session).toBeDefined();
      expect(session!.warm).toBe(true);
      expect(session!.remoteUrl).toBe(REPO_URL);

      const visibleSessions = sessionManager.list();
      expect(visibleSessions.find((s) => s.id === repo.warmSessionId)).toBeUndefined();
    }, 15000);

    it("warm session has a cloned directory with repo files", async () => {
      await waitForWarmId();

      const session = sessionManager.get(repoStore.get(REPO_URL)!.warmSessionId!)!;
      expect(session.workspaceDir).toBeDefined();

      const stat = await fsp.stat(session.workspaceDir!);
      expect(stat.isDirectory()).toBe(true);

      const readme = path.join(session.workspaceDir!, "README.md");
      const content = await fsp.readFile(readme, "utf-8");
      expect(content).toBe("# test\n");
    }, 15000);
  });

  describe("claim-session with warm session", () => {
    it("claims the pre-created warm session", async () => {
      const warmSessionId = await waitForWarmId();

      const res = await claim();

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.sessionId).toBe(warmSessionId);
      expect(body.sessionDir).toBeDefined();

      expect(repoStore.get(REPO_URL)!.warmSessionId).not.toBe(warmSessionId);
    }, 15000);

    it("resets createdAt so workspace files don't appear modified-in-session", async () => {
      const warmSessionId = await waitForWarmId();
      const warmCreatedAt = sessionManager.get(warmSessionId)!.createdAt;

      // Separate timestamps across millisecond clock ticks.
      await new Promise((r) => setTimeout(r, 5));

      const res = await claim();
      expect(res.statusCode).toBe(200);

      const claimedCreatedAt = sessionManager.get(warmSessionId)!.createdAt;
      expect(claimedCreatedAt > warmCreatedAt).toBe(true);

      const workspaceDir = sessionManager.get(warmSessionId)!.workspaceDir!;
      const readmeMtime = fs.statSync(path.join(workspaceDir, "README.md")).mtime.toISOString();
      expect(readmeMtime <= claimedCreatedAt).toBe(true);
    }, 15000);

    // Test mode disables the prefetcher; its missing-cache path is tested separately.
    it("still claims when the bare cache was reclaimed underneath it", async () => {
      await waitForWarmId();

      const cacheDir = getRepoCacheDir(tmpDir, REPO_URL);
      fs.rmSync(cacheDir, { recursive: true, force: true });
      expect(fs.existsSync(cacheDir)).toBe(false);

      const res = await claim();

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.sessionId).toBeTruthy();
      expect(fs.existsSync(path.join(body.workspaceDir, ".git"))).toBe(true);
    }, 20000);

    // Over a real socket: inject() never destroys the request stream, so it cannot see a false cancel.
    it("claims over a real connection when no warm session is ready", async () => {
      await waitForWarmId();
      repoStore.setWarmSessionId(REPO_URL, undefined);

      const res = await fetch(`http://127.0.0.1:${port}/api/repos/${encodeURIComponent(REPO_URL)}/claim-session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ tabId: "real-socket-tab" }),
      });

      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toBe("");
      const { sessionId, workspaceDir } = JSON.parse(body) as { sessionId: string; workspaceDir: string };
      expect(sessionId).toBeTruthy();
      expect(fs.existsSync(path.join(workspaceDir, ".git"))).toBe(true);
    }, 20000);

    it("stamps the repo's lastUsedAt on claim, not only on graduation", async () => {
      await waitForWarmId();
      const before = repoStore.get(REPO_URL)!.lastUsedAt;
      await new Promise((r) => setTimeout(r, 5));

      const res = await claim();
      expect(res.statusCode).toBe(200);

      expect(repoStore.get(REPO_URL)!.lastUsedAt > before).toBe(true);
    }, 15000);

    it("triggers re-warming after claim", async () => {
      const firstWarmId = await waitForWarmId();

      await claim();

      await waitFor(
        () => {
          const repo = repoStore.get(REPO_URL);
          return !!repo?.warmSessionId && repo.warmSessionId !== firstWarmId;
        },
        10000,
        "second warm session",
      );

      const newWarmId = repoStore.get(REPO_URL)!.warmSessionId!;
      expect(newWarmId).not.toBe(firstWarmId);

      const newSession = sessionManager.get(newWarmId);
      expect(newSession).toBeDefined();
      expect(newSession!.warm).toBe(true);
    }, 25000);

    it("rapid back-to-back claims each yield a usable session (docs/144 fix #1)", async () => {
      await waitForWarmId();

      const N = 5;
      const responses = await Promise.all(
        Array.from({ length: N }, () => claim()),
      );

      for (const res of responses) {
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.sessionId).toBeTruthy();
        expect(body.sessionDir).toBeTruthy();

        const session = sessionManager.get(body.sessionId);
        expect(session?.workspaceDir).toBeTruthy();
        expect(fs.existsSync(session!.workspaceDir!)).toBe(true);
        expect(fs.existsSync(path.join(session!.workspaceDir!, "README.md"))).toBe(true);
      }
    }, 30000);

    it("does not recycle an abandoned draft that carries a network mode (docs/285 req 8)", async () => {
      await waitForWarmId();

      const first = (await claim({ tabId: "tab-a" })).json();
      await app.inject({
        method: "PUT",
        url: `/api/egress/session/${first.sessionId}`,
        payload: { override: false },
      });

      // The same tab claims again, so only the carried setting refuses the draft.
      const second = (await claim({ tabId: "tab-a" })).json();
      expect(second.sessionId).not.toBe(first.sessionId);

      const fresh = (await app.inject({
        method: "GET",
        url: `/api/egress/session/${second.sessionId}`,
      })).json();
      expect(fresh.override).toBeNull();
      const abandoned = (await app.inject({
        method: "GET",
        url: `/api/egress/session/${first.sessionId}`,
      })).json();
      expect(abandoned.override).toBe(false);
    }, 30000);

    it("does not recycle an abandoned draft that carries SSH grants (docs/285 req 12)", async () => {
      await waitForWarmId();

      const host = (await app.inject({
        method: "POST",
        url: "/api/ssh-hosts",
        payload: { label: "prod", address: "10.0.0.5", user: "deploy", port: 22 },
      })).json().host;
      const first = (await claim({ tabId: "tab-a" })).json();
      const grant = await app.inject({
        method: "PUT",
        url: `/api/sessions/${first.sessionId}/ssh-hosts`,
        payload: { granted: [host.id] },
      });
      expect(grant.statusCode).toBe(200);

      // The same tab claims again, so only the carried setting refuses the draft.
      const second = (await claim({ tabId: "tab-a" })).json();
      expect(second.sessionId).not.toBe(first.sessionId);
      const fresh = (await app.inject({
        method: "GET",
        url: `/api/sessions/${second.sessionId}/ssh-hosts`,
      })).json();
      expect(fresh.granted).toEqual([]);
    }, 30000);

    it("reuses a draft only for the tab it was given to (docs/285 req 13)", async () => {
      await waitForWarmId();
      const claimForTab = async (tabId: string): Promise<string> =>
        (await claim({ tabId })).json().sessionId;

      const [a1, a2] = await Promise.all([claimForTab("tab-a"), claimForTab("tab-a")]);
      expect(a2).toBe(a1);

      const b = await claimForTab("tab-b");
      expect(b).not.toBe(a1);
      expect(await claimForTab("tab-a")).toBe(a1);
    }, 30000);

    it("claim → graduate → claim yields a fresh, distinct usable session (docs/144 fix #1)", async () => {
      await waitForWarmId();

      const claim1 = await claim();
      expect(claim1.statusCode).toBe(200);
      const first = claim1.json().sessionId as string;

      const client = await TestClient.connect(port, first);
      await client.receive();
      client.send({ type: "send_message", text: "Build something", sessionId: first });
      await waitForClaude(() => lastClaude);
      expect(sessionManager.get(first)!.warm).not.toBe(true);
      lastClaude.finish("test-session");
      client.close();

      await waitFor(
        () => {
          const w = repoStore.get(REPO_URL)?.warmSessionId;
          return !!w && w !== first;
        },
        10000,
        "replenished warm session",
      );
      const claim2 = await claim();
      expect(claim2.statusCode).toBe(200);
      const second = claim2.json().sessionId as string;

      expect(second).not.toBe(first);
      const session = sessionManager.get(second);
      expect(fs.existsSync(path.join(session!.workspaceDir!, "README.md"))).toBe(true);
    }, 30000);
  });

  describe("claim-session leaves the install marker for the worker to judge", () => {
    it("preserves install marker when no new commits were fetched", async () => {
      const warmSessionId = await waitForWarmId();
      const warmSession = sessionManager.get(warmSessionId)!;
      const workspaceDir = warmSession.workspaceDir!;

      const marker = installMarkerPath(workspaceDir);
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, new Date().toISOString());
      expect(fs.existsSync(marker)).toBe(true);

      const res = await claim();

      expect(res.statusCode).toBe(200);
      expect(fs.existsSync(marker)).toBe(true);
    }, 15000);

    // Deleting it forced a reinstall whose gate stopped the pre-started preview (docs/288); the
    // worker's stamp already reinstalls when the new HEAD's dependencies differ.
    it("keeps the install marker when the claim moves HEAD", async () => {
      const warmSessionId = await waitForWarmId();
      const warmSession = sessionManager.get(warmSessionId)!;
      const workspaceDir = warmSession.workspaceDir!;

      const marker = installMarkerPath(workspaceDir);
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, new Date().toISOString());
      expect(fs.existsSync(marker)).toBe(true);

      const repoDir = getRepoCacheDir(tmpDir, REPO_URL);
      execSync(`git remote set-url origin ${repoDir}`, {
        cwd: workspaceDir,
        stdio: "ignore",
      });

      fs.writeFileSync(path.join(repoDir, "new-file.txt"), "new content\n");
      execSync("git add . && git commit -m 'new commit' --no-gpg-sign", {
        cwd: repoDir,
        stdio: "ignore",
      });

      const res = await claim();

      expect(res.statusCode).toBe(200);
      expect(res.json().sessionId).toBe(warmSessionId);
      expect(fs.existsSync(path.join(workspaceDir, "new-file.txt"))).toBe(true);
      expect(fs.existsSync(marker)).toBe(true);
    }, 15000);
  });

  describe("graduation on first message", () => {
    it("graduates warm session when user sends first message", async () => {
      const warmSessionId = await waitForWarmId();

      const claimRes = await claim();
      expect(claimRes.statusCode).toBe(200);

      const client = await TestClient.connect(port, warmSessionId);
      await client.receive();
      await new Promise((r) => setTimeout(r, 200));

      expect(sessionManager.get(warmSessionId)!.warm).toBe(true);

      client.send({ type: "send_message", text: "Build a landing page", sessionId: warmSessionId });
      await waitForClaude(() => lastClaude);

      const graduated = sessionManager.get(warmSessionId)!;
      expect(graduated.warm).not.toBe(true);

      const visibleSessions = sessionManager.list();
      expect(visibleSessions.find((s) => s.id === warmSessionId)).toBeDefined();

      const bootstrapRes = await app.inject({ method: "GET", url: "/api/bootstrap" });
      const listed = bootstrapRes.json().sessions as any[];
      expect(listed.find((s: any) => s.id === warmSessionId)).toBeDefined();

      lastClaude.finish("test-session");
      client.close();
    }, 15000);

    it("does not trigger graduation for non-warm sessions", async () => {
      const sessionDir = path.join(tmpDir, "sessions", "normal-session");
      fs.mkdirSync(sessionDir, { recursive: true });
      const git = new GitManager(sessionDir);
      await git.init();
      sessionManager.track("normal-session", "Normal session", sessionDir);

      const client = await TestClient.connect(port, "normal-session");
      await client.receive();
      await new Promise((r) => setTimeout(r, 200));

      client.send({ type: "send_message", text: "Hello", sessionId: "normal-session" });
      await waitForClaude(() => lastClaude);

      const session = sessionManager.get("normal-session");
      expect(session!.warm).toBeUndefined();

      lastClaude.finish("test-session");
      client.close();
    });
  });
});
