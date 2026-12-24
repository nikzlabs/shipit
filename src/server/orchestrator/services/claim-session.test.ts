import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseManager } from "../../shared/database.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { RepoStore } from "../repo-store.js";
import { ChatHistoryManager } from "../chat-history.js";
import { RepoGit as RealRepoGit } from "../repo-git.js";
import type { RepoGit } from "../repo-git.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { SessionContainerManager } from "../session-container.js";
import { createClaimSessionService } from "./claim-session.js";
import { createSessionDirFactory } from "../session-dir-factory.js";

describe("createClaimSessionService", () => {
  let tmpDir: string;
  let dbManager: DatabaseManager | null = null;

  afterEach(() => {
    dbManager?.close();
    dbManager = null;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stamps the repo as used before re-cloning a reclaimed cache, never lists the cloning row, and leaves no session when the clone fails", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-session-"));
    dbManager = new DatabaseManager(path.join(tmpDir, "test.db"));
    const sessionManager = new SessionManager(dbManager);
    const repoStore = new RepoStore(dbManager);
    const url = "https://github.com/example/dormant.git";
    const longAgo = new Date(Date.now() - 46 * 86_400_000).toISOString();
    repoStore.add(url);
    repoStore.setReady(url);
    dbManager.db.prepare("UPDATE repos SET last_used_at = ? WHERE url = ?").run(longAgo, url);

    let lastUsedAtDuringClone: string | undefined;
    let rowsDuringClone: string[] | undefined;
    let listedDuringClone: string[] | undefined;
    const service = createClaimSessionService({
      sessionManager,
      repoStore,
      createGitManager: () => { throw new Error("not reached"); },
      createRepoGit: () => ({
        cloneBare: () => {
          lastUsedAtDuringClone = repoStore.get(url)!.lastUsedAt;
          rowsDuringClone = sessionManager.listAllIncludingWarm().map((s) => s.id);
          listedDuringClone = sessionManager.list().map((s) => s.id);
          return Promise.reject(new Error("fetch-pack: invalid index-pack output"));
        },
      }) as unknown as RepoGit,
      githubAuthManager: { authenticated: false } as unknown as GitHubAuthManager,
      getSharedRepoDir: () => path.join(tmpDir, "repo-cache", "dormant"),
      createSessionDirFull: createSessionDirFactory({ sessionsRoot: path.join(tmpDir, "sessions"), sessionManager }),
      chatHistoryManager: { setNotice: () => {} },
    });

    await expect(service.claim(url)).rejects.toThrow("invalid index-pack output");

    expect(lastUsedAtDuringClone).toBeDefined();
    expect(Date.parse(lastUsedAtDuringClone!)).toBeGreaterThan(Date.parse(longAgo));
    // Any session list built during the clone feeds the sidebar, which must not show the row.
    expect(rowsDuringClone).toHaveLength(1);
    expect(listedDuringClone).toEqual([]);
    expect(sessionManager.listAllIncludingWarm()).toEqual([]);
  });

  it("never takes the warm session when told to skip it, whose standby lacks a run's notes mount", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-session-"));
    dbManager = new DatabaseManager(path.join(tmpDir, "test.db"));
    const sessionManager = new SessionManager(dbManager);
    const repoStore = new RepoStore(dbManager);
    const url = "https://github.com/example/app.git";
    repoStore.add(url);
    repoStore.setReady(url);
    const warmWorkspace = path.join(tmpDir, "sessions", "warm-1", "workspace");
    fs.mkdirSync(warmWorkspace, { recursive: true });
    sessionManager.track("warm-1", "Warm session", warmWorkspace);
    repoStore.setWarmSessionId(url, "warm-1");

    let slowClones = 0;
    const service = createClaimSessionService({
      sessionManager,
      repoStore,
      // The warm path's refresh fails soft, so a claim of the warm session still succeeds.
      createGitManager: () => { throw new Error("no git here"); },
      createRepoGit: () => ({ cloneBare: () => Promise.reject(new Error("no clone here")) }) as unknown as RepoGit,
      githubAuthManager: { authenticated: false } as unknown as GitHubAuthManager,
      getSharedRepoDir: () => path.join(tmpDir, "repo-cache", "app"),
      createSessionDirFull: (title, opts) => {
        slowClones += 1;
        const workspaceDir = path.join(tmpDir, "sessions", "fresh", "workspace");
        sessionManager.track("fresh", title, workspaceDir, opts);
        return Promise.resolve({ appSessionId: "fresh", sessionDir: path.dirname(workspaceDir), workspaceDir });
      },
      chatHistoryManager: { setNotice: () => {} },
    });

    await expect(service.claim(url, { skipReuse: true, skipWarm: true })).rejects.toThrow("no clone here");
    expect(slowClones).toBe(1);
    expect(repoStore.get(url)!.warmSessionId).toBe("warm-1");

    const warm = await service.claim(url, { skipReuse: true });
    expect([warm.sessionId, warm.claimPath, slowClones]).toEqual(["warm-1", "warm", 1]);
  });

  it("brings the warm clone up to the cache's default branch, and never a session a claim took (docs/288 req 13)", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-session-"));
    dbManager = new DatabaseManager(path.join(tmpDir, "test.db"));
    const sessionManager = new SessionManager(dbManager);
    const repoStore = new RepoStore(dbManager);
    const url = "https://github.com/example/app.git";
    repoStore.add(url);
    repoStore.setReady(url);

    const git = (cwd: string, ...args: string[]): string => execFileSync(
      "git",
      ["-c", "user.email=t@t.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
      { cwd, encoding: "utf8" },
    ).trim();
    const remote = path.join(tmpDir, "remote");
    fs.mkdirSync(remote);
    git(remote, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(remote, "a.txt"), "a\n");
    git(remote, "add", ".");
    git(remote, "commit", "-q", "-m", "a");
    const cacheDir = path.join(tmpDir, "repo-cache", "app");
    git(tmpDir, "clone", "-q", "--bare", remote, cacheDir);
    const warmWorkspace = path.join(tmpDir, "sessions", "warm-1", "workspace");
    git(tmpDir, "clone", "-q", remote, warmWorkspace);
    git(warmWorkspace, "checkout", "-q", "-b", "shipit/warm");
    sessionManager.track("warm-1", "Warm session", warmWorkspace);
    repoStore.setWarmSessionId(url, "warm-1");

    const service = createClaimSessionService({
      sessionManager,
      repoStore,
      createGitManager: (dir) => new GitManager(dir),
      createRepoGit: () => { throw new Error("not reached"); },
      githubAuthManager: { authenticated: false, markTokenInvalid: vi.fn() } as unknown as GitHubAuthManager,
      getSharedRepoDir: () => cacheDir,
      createSessionDirFull: () => { throw new Error("not reached"); },
      chatHistoryManager: { setNotice: () => {} },
    });

    expect(await service.refreshWarm(url, "warm-1")).toEqual({ headChanged: false });

    fs.writeFileSync(path.join(remote, "b.txt"), "b\n");
    git(remote, "add", ".");
    git(remote, "commit", "-q", "-m", "b");
    git(cacheDir, "fetch", "-q", remote, "+refs/heads/*:refs/heads/*");

    expect(await service.refreshWarm(url, "warm-1")).toEqual({ headChanged: true });
    expect(git(warmWorkspace, "rev-parse", "HEAD")).toBe(git(remote, "rev-parse", "HEAD"));
    expect(git(warmWorkspace, "branch", "--show-current")).toBe("shipit/warm");

    repoStore.setWarmSessionId(url, undefined);
    expect(await service.refreshWarm(url, "warm-1")).toBeNull();
  });

  it("makes a claim wait for a warm refresh in progress, so git never runs twice in one clone", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-session-"));
    dbManager = new DatabaseManager(path.join(tmpDir, "test.db"));
    const sessionManager = new SessionManager(dbManager);
    const repoStore = new RepoStore(dbManager);
    const url = "https://github.com/example/app.git";
    repoStore.add(url);
    repoStore.setReady(url);
    const warmWorkspace = path.join(tmpDir, "sessions", "warm-1", "workspace");
    fs.mkdirSync(warmWorkspace, { recursive: true });
    sessionManager.track("warm-1", "Warm session", warmWorkspace);
    repoStore.setWarmSessionId(url, "warm-1");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    let releaseRefresh = (): void => {};
    const refreshHeld = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const service = createClaimSessionService({
      sessionManager,
      repoStore,
      createGitManager: () => ({
        getHeadHash: async () => { await refreshHeld; return "head"; },
      }) as unknown as GitManager,
      createRepoGit: () => { throw new Error("not reached"); },
      githubAuthManager: { authenticated: false } as unknown as GitHubAuthManager,
      getSharedRepoDir: () => path.join(tmpDir, "no-cache"),
      createSessionDirFull: () => { throw new Error("not reached"); },
      chatHistoryManager: { setNotice: () => {} },
    });

    const refresh = service.refreshWarm(url, "warm-1");
    const claim = service.claim(url);
    await new Promise((r) => setTimeout(r, 20));
    expect(repoStore.get(url)!.warmSessionId).toBe("warm-1");

    releaseRefresh();
    expect(await refresh).toEqual({ headChanged: false });
    expect((await claim).sessionId).toBe("warm-1");
  });

  it("reports the claimed session's pre-started preview on its timing line (docs/288 req 11)", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-session-"));
    dbManager = new DatabaseManager(path.join(tmpDir, "test.db"));
    const sessionManager = new SessionManager(dbManager);
    const repoStore = new RepoStore(dbManager);
    const url = "https://github.com/example/app.git";
    repoStore.add(url);
    repoStore.setReady(url);
    const warmWorkspace = path.join(tmpDir, "sessions", "warm-1", "workspace");
    fs.mkdirSync(warmWorkspace, { recursive: true });
    sessionManager.track("warm-1", "Warm session", warmWorkspace);
    repoStore.setWarmSessionId(url, "warm-1");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const asked: string[] = [];

    const service = createClaimSessionService({
      sessionManager,
      repoStore,
      createGitManager: () => { throw new Error("no git here"); },
      createRepoGit: () => { throw new Error("not reached"); },
      githubAuthManager: { authenticated: false } as unknown as GitHubAuthManager,
      getSharedRepoDir: () => path.join(tmpDir, "repo-cache", "app"),
      createSessionDirFull: () => { throw new Error("not reached"); },
      chatHistoryManager: { setNotice: () => {} },
      previewState: (sessionId) => { asked.push(sessionId); return "running"; },
    });

    await service.claim(url);

    expect(asked).toEqual(["warm-1"]);
    const timing = log.mock.calls.map(([m]) => String(m)).find((m) => m.startsWith("[timing] claim-session"));
    expect(timing).toContain("path=warm");
    expect(timing).toContain("preview=running");
  });

  it("still returns the session when a step after the allocation fails, because no caller could remove it", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-session-"));
    dbManager = new DatabaseManager(path.join(tmpDir, "test.db"));
    const sessionManager = new SessionManager(dbManager);
    const repoStore = new RepoStore(dbManager);
    const url = "https://github.com/example/app.git";
    repoStore.add(url);
    repoStore.setReady(url);
    const warmWorkspace = path.join(tmpDir, "sessions", "warm-1", "workspace");
    fs.mkdirSync(warmWorkspace, { recursive: true });
    sessionManager.track("warm-1", "Warm session", warmWorkspace);
    repoStore.setWarmSessionId(url, "warm-1");
    vi.spyOn(sessionManager, "markStarted").mockImplementation(() => {
      throw new Error("database is locked");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const service = createClaimSessionService({
      sessionManager,
      repoStore,
      createGitManager: () => { throw new Error("no git here"); },
      createRepoGit: () => { throw new Error("not reached"); },
      githubAuthManager: { authenticated: false } as unknown as GitHubAuthManager,
      getSharedRepoDir: () => path.join(tmpDir, "repo-cache", "app"),
      createSessionDirFull: () => { throw new Error("not reached"); },
      chatHistoryManager: { setNotice: () => {} },
      shouldSkipClaimFetch: () => { throw new Error("repository store is closed"); },
      containerManager: {
        isTrackedContainerRunning: () => Promise.reject(new Error("docker is down")),
      } as unknown as SessionContainerManager,
    });

    try {
      // The pool's pointer is gone by then, so a rejection here would strand the session.
      const claimed = await service.claim(url, { skipReuse: true });

      expect([claimed.sessionId, claimed.claimPath]).toEqual(["warm-1", "warm"]);
      expect(repoStore.get(url)!.warmSessionId).toBeUndefined();
      expect(logged).toHaveBeenCalledWith(expect.any(String), "repository store is closed");
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("warm-1"), "database is locked");
    } finally {
      logged.mockRestore();
    }
  });

  describe("problems with the files a session starts from", () => {
    const url = "https://github.com/example/app.git";
    let remote: string;
    let warmWorkspace: string;
    let chatHistory: ChatHistoryManager;
    let repoStore: RepoStore;
    let cacheIsRecent: boolean;

    const git = (cwd: string, ...args: string[]): string => execFileSync(
      "git",
      ["-c", "user.email=t@t.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
      { cwd, encoding: "utf8" },
    ).trim();
    const rows = (sessionId: string) => chatHistory.load(sessionId).map((m) => [m.noticeId, m.noticeLevel]);

    beforeEach(() => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ["Date"] });
      cacheIsRecent = false;
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-session-"));
      remote = path.join(tmpDir, "remote");
      fs.mkdirSync(remote);
      git(remote, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(remote, "a.txt"), "a\n");
      git(remote, "add", ".");
      git(remote, "commit", "-q", "-m", "a");
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    /** A later press of New session, not the second claim that one press sends. */
    const claimLater = (service: ReturnType<typeof setup>) => {
      vi.setSystemTime(Date.now() + 60_000);
      return service.claim(url, { tabId: "tab" });
    };

    function setup(waitForWarmSession: () => undefined = () => undefined) {
      dbManager = new DatabaseManager(path.join(tmpDir, "test.db"));
      const sessionManager = new SessionManager(dbManager);
      chatHistory = new ChatHistoryManager(dbManager);
      repoStore = new RepoStore(dbManager);
      repoStore.add(url);
      repoStore.setReady(url);
      const cacheDir = path.join(tmpDir, "repo-cache", "app");
      git(tmpDir, "clone", "-q", "--bare", remote, cacheDir);
      warmWorkspace = path.join(tmpDir, "sessions", "warm-1", "workspace");
      git(tmpDir, "clone", "-q", remote, warmWorkspace);
      sessionManager.track("warm-1", "Warm session", warmWorkspace, { warm: true });
      sessionManager.setRemoteUrl("warm-1", url);
      repoStore.setWarmSessionId(url, "warm-1");
      return createClaimSessionService({
        sessionManager,
        repoStore,
        createGitManager: (dir) => new GitManager(dir),
        createRepoGit: (dir) => new RealRepoGit(dir),
        githubAuthManager: { authenticated: false, markTokenInvalid: vi.fn() } as unknown as GitHubAuthManager,
        getSharedRepoDir: () => cacheDir,
        createSessionDirFull: createSessionDirFactory({ sessionsRoot: path.join(tmpDir, "sessions"), sessionManager }),
        chatHistoryManager: chatHistory,
        shouldSkipClaimFetch: () => cacheIsRecent,
        waitForWarmSession,
      });
    }

    it("says once in the draft's chat that its code may be old, until a later claim gets the latest", async () => {
      const service = setup();
      git(warmWorkspace, "remote", "set-url", "origin", path.join(tmpDir, "gone"));

      expect((await service.claim(url, { tabId: "tab" })).sessionId).toBe("warm-1");
      expect((await claimLater(service)).claimPath).toBe("reuse");
      expect(rows("warm-1")).toEqual([["workspace-stale-code", "warn"]]);
      expect(chatHistory.load("warm-1")[0].text).toContain(`could not get the latest commits of ${url}`);

      git(warmWorkspace, "remote", "set-url", "origin", remote);
      await claimLater(service);
      expect(rows("warm-1")).toEqual([]);
    });

    it("leaves the chat alone on the second claim of one press, whose page may already show it", async () => {
      const service = setup();
      git(warmWorkspace, "remote", "set-url", "origin", path.join(tmpDir, "gone"));
      await service.claim(url, { tabId: "tab" });
      git(warmWorkspace, "remote", "set-url", "origin", remote);

      expect((await service.claim(url, { tabId: "tab" })).sessionId).toBe("warm-1");
      expect(rows("warm-1")).toHaveLength(1);
    });

    it("also leaves it alone when that second claim had to wait long for the pool to refill", async () => {
      const service = setup(() => { vi.setSystemTime(Date.now() + 10_000); return undefined; });
      git(warmWorkspace, "remote", "set-url", "origin", path.join(tmpDir, "gone"));
      await service.claim(url, { tabId: "tab" });
      git(warmWorkspace, "remote", "set-url", "origin", remote);

      await service.claim(url, { tabId: "tab" });
      expect(rows("warm-1")).toHaveLength(1);
    });

    it("keeps the row while the files are behind, also when the clone's refs are current", async () => {
      const service = setup();
      fs.writeFileSync(path.join(remote, "a.txt"), "b\n");
      git(remote, "commit", "-q", "-am", "b");
      git(path.join(tmpDir, "repo-cache", "app"), "fetch", "-q", remote, "+refs/heads/*:refs/heads/*");
      const reset = vi.spyOn(GitManager.prototype, "rollback").mockRejectedValue(new Error("index.lock exists"));
      cacheIsRecent = true;

      await service.claim(url, { tabId: "tab" });
      await claimLater(service);
      expect(rows("warm-1")).toEqual([["workspace-stale-code", "warn"]]);

      reset.mockRestore();
      await claimLater(service);
      expect(rows("warm-1")).toEqual([]);
    });

    it("drops the row when the clone already matches a cache fetched moments ago", async () => {
      const service = setup();
      git(warmWorkspace, "remote", "set-url", "origin", path.join(tmpDir, "gone"));
      await service.claim(url, { tabId: "tab" });
      expect(rows("warm-1")).toHaveLength(1);

      cacheIsRecent = true;
      await claimLater(service);
      expect(rows("warm-1")).toEqual([]);
    });

    it.each([false, true])("says it for a session cloned on the spot too (cache fetched recently: %s)", async (recent) => {
      const service = setup();
      cacheIsRecent = recent;
      git(path.join(tmpDir, "repo-cache", "app"), "remote", "set-url", "origin", path.join(tmpDir, "gone"));
      // The clone's origin is the repository's address, which does not answer here.
      vi.stubEnv("GIT_CONFIG_COUNT", "1");
      vi.stubEnv("GIT_CONFIG_KEY_0", `url.${path.join(tmpDir, "gone")}.insteadOf`);
      vi.stubEnv("GIT_CONFIG_VALUE_0", url);

      const claimed = await service.claim(url, { skipReuse: true, skipWarm: true });

      expect(claimed.claimPath).toBe("slow-clone");
      expect(rows(claimed.sessionId)).toEqual([["workspace-stale-code", "warn"]]);
    });

    it("says that Git LFS files are stubs, and nothing about the code when that is current", async () => {
      fs.writeFileSync(path.join(remote, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
      git(remote, "add", ".");
      git(remote, "commit", "-q", "-m", "lfs");
      vi.stubEnv("SHIPIT_GIT_LFS", "off");
      const service = setup();

      await service.claim(url, { tabId: "tab" });
      await claimLater(service);

      expect(rows("warm-1")).toEqual([["workspace-lfs", "warn"]]);
      expect(chatHistory.load("warm-1")[0].text).toContain("keeps in Git LFS are small placeholders");
    });
  });
});
