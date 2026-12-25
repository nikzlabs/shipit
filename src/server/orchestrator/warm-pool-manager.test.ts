import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseManager } from "../shared/database.js";
import { SessionManager } from "./sessions.js";
import { ChatHistoryManager } from "./chat-history.js";
import { RepoStore } from "./repo-store.js";
import { RepoGit } from "./repo-git.js";
import type { GitHubAuthManager } from "./github-auth.js";
import { createSessionDirFactory } from "./session-dir-factory.js";
import { createWarmPool } from "./warm-pool-manager.js";

const REPO = "https://github.com/acme/app.git";

describe("warmSessionForRepo: problems with the files it prepares", () => {
  let tmpDir: string;
  let remote: string;
  let dbManager: DatabaseManager;
  let chatHistory: ChatHistoryManager;
  let repoStore: RepoStore;
  let events: string[];

  const git = (cwd: string, ...args: string[]): string => execFileSync(
    "git",
    ["-c", "user.email=t@t.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  );

  beforeEach(() => {
    for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "warm-pool-"));
    remote = path.join(tmpDir, "remote");
    fs.mkdirSync(remote);
    git(remote, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(remote, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    git(remote, "add", ".");
    git(remote, "commit", "-q", "-m", "a");
    dbManager = new DatabaseManager(path.join(tmpDir, "test.db"));
    chatHistory = new ChatHistoryManager(dbManager);
    repoStore = new RepoStore(dbManager);
    repoStore.add(REPO);
    repoStore.setReady(REPO);
    events = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function warm(): Promise<string> {
    const cacheDir = path.join(tmpDir, "cache");
    git(tmpDir, "clone", "-q", "--bare", remote, cacheDir);
    const sessionManager = new SessionManager(dbManager);
    const pool = createWarmPool({
      repoStore,
      sessionManager,
      chatHistoryManager: chatHistory,
      createRepoGit: (dir) => new RepoGit(dir),
      githubAuthManager: { authenticated: false, markTokenInvalid: vi.fn() } as unknown as GitHubAuthManager,
      containerManager: null,
      credentialsDir: tmpDir,
      getBareCacheDir: () => cacheDir,
      getDepCacheDir: () => tmpDir,
      createSessionDir: createSessionDirFactory({ sessionsRoot: path.join(tmpDir, "sessions"), sessionManager }),
      sseBroadcast: (event) => { events.push(event); },
    });
    await pool.warmSessionForRepo(REPO);
    return repoStore.get(REPO)!.warmSessionId!;
  }

  it("leaves unresolved LFS content on the session, for the claim that opens it", async () => {
    vi.stubEnv("SHIPIT_GIT_LFS", "off");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", `url.${remote}.insteadOf`);
    vi.stubEnv("GIT_CONFIG_VALUE_0", REPO);
    const sessionId = await warm();
    expect(chatHistory.load(sessionId).map((m) => m.noticeId)).toEqual(["workspace-lfs"]);
    expect(events).toEqual(["repo_warm_ready"]);
  });

  it("reports no failed fetch, because the claim fetches again and answers for itself", async () => {
    fs.rmSync(path.join(remote, ".gitattributes"));
    git(remote, "commit", "-q", "-am", "no lfs");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", `url.${path.join(tmpDir, "gone")}.insteadOf`);
    vi.stubEnv("GIT_CONFIG_VALUE_0", REPO);
    const sessionId = await warm();
    expect(chatHistory.load(sessionId)).toEqual([]);
    expect(events).toEqual(["repo_warm_ready"]);
  });
});
