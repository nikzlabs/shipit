import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { restoreSessionWorkspace } from "./session.js";
import { ServiceError } from "./types.js";
import { RepoGit } from "../repo-git.js";
import { SessionManager } from "../sessions.js";
import { DatabaseManager } from "../../shared/database.js";
import { createTestDatabaseManager, StubGitHubAuthManager } from "../integration_tests/test-helpers.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { RepoStore } from "../repo-store.js";

const unreadable = vi.hoisted(() => ({ path: null as string | null }));
vi.mock("../checkout-durability.js", async (load) => {
  // eslint-disable-next-line no-restricted-syntax -- Vitest partial-module mock typing
  const real = await load<typeof import("../checkout-durability.js")>();
  return {
    ...real,
    pathState: (p: string) => p === unreadable.path ? Promise.resolve("unknown" as const) : real.pathState(p),
  };
});

let tmpDir: string;
let seedDir: string;
let remoteDir: string;
let remoteUrl: string;
let cacheDir: string;
let dbManager: DatabaseManager;
let sessionManager: SessionManager;

const githubAuthManager = new StubGitHubAuthManager() as unknown as GitHubAuthManager;
const repoStore = { add() {}, setReady() {} } as unknown as RepoStore;

function createRepoGit(dir: string): RepoGit {
  return new RepoGit(dir);
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-restore-ws-"));
  seedDir = path.join(tmpDir, "seed");
  fs.mkdirSync(seedDir, { recursive: true });
  execSync("git init -b main", { cwd: seedDir, stdio: "ignore" });
  execSync("git config user.email test@example.com", { cwd: seedDir, stdio: "ignore" });
  execSync("git config user.name Test", { cwd: seedDir, stdio: "ignore" });
  fs.writeFileSync(path.join(seedDir, "README.md"), "# test\n");
  execSync("git add . && git commit -m init --no-gpg-sign", { cwd: seedDir, stdio: "ignore" });
  remoteDir = path.join(tmpDir, "remote.git");
  execSync(`git clone --bare ${seedDir} ${remoteDir}`, { stdio: "ignore" });
  remoteUrl = `file://${remoteDir}`;

  cacheDir = path.join(tmpDir, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  await createRepoGit(cacheDir).cloneBare(remoteUrl);

  dbManager = createTestDatabaseManager();
  sessionManager = new SessionManager(dbManager);
});

afterEach(() => {
  dbManager.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function pushBranch(branch: string, content: string): string {
  execSync(`git checkout -b ${branch}`, { cwd: seedDir, stdio: "ignore" });
  fs.writeFileSync(path.join(seedDir, "FEATURE.md"), content);
  execSync("git add . && git commit -m feature --no-gpg-sign", { cwd: seedDir, stdio: "ignore" });
  const head = execSync("git rev-parse HEAD", { cwd: seedDir }).toString().trim();
  execSync(`git push ${remoteUrl} ${branch}:${branch} --force`, { cwd: seedDir, stdio: "ignore" });
  execSync("git checkout main", { cwd: seedDir, stdio: "ignore" });
  return head;
}

describe("restoreSessionWorkspace (planning#181)", () => {
  it("re-clones a missing evicted workspace and checks out the COMMITTED branch", async () => {
    const branch = "shipit/feature-abc";
    const branchHead = pushBranch(branch, "# committed feature work\n");

    const id = "sess-1";
    const workspaceDir = path.join(tmpDir, "workspace");
    sessionManager.track(id, "Restore me", workspaceDir);
    sessionManager.setRemoteUrl(id, remoteUrl);
    sessionManager.setBranch(id, branch);
    dbManager.db.prepare("UPDATE sessions SET disk_tier = 'evicted' WHERE id = ?").run(id);
    expect(fs.existsSync(workspaceDir)).toBe(false);

    const restored = await restoreSessionWorkspace(
      sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id,
    );

    expect(restored).toBe(true);
    expect(fs.existsSync(path.join(workspaceDir, ".git"))).toBe(true);
    const currentBranch = execSync("git rev-parse --abbrev-ref HEAD", { cwd: workspaceDir }).toString().trim();
    expect(currentBranch).toBe(branch);
    const head = execSync("git rev-parse HEAD", { cwd: workspaceDir }).toString().trim();
    expect(head).toBe(branchHead);
    expect(fs.existsSync(path.join(workspaceDir, "FEATURE.md"))).toBe(true);
    expect(sessionManager.get(id)?.diskTier).toBe("hot");
  });

  it.each([
    { remote: "still has", rewritten: false },
    { remote: "lost", rewritten: true },
  ])("keeps the verified commit only when GitHub $remote it", async ({ rewritten }) => {
    const branch = "shipit/verified";
    const sha = pushBranch(branch, "# verified\n");
    if (rewritten) execSync(`git push ${remoteUrl} main:${branch} --force`, { cwd: seedDir, stdio: "ignore" });
    const id = "sess-verified";
    sessionManager.track(id, "Verified", path.join(tmpDir, "workspace-verified"));
    sessionManager.setRemoteUrl(id, remoteUrl);
    sessionManager.setBranch(id, branch);
    sessionManager.setDiskTier(id, "evicted");
    sessionManager.recordPublishedBranch(id, { branch, sha });

    await restoreSessionWorkspace(
      sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id,
    );

    expect(sessionManager.publishedBranch(id)).toEqual(rewritten ? { branch, sha } : undefined);
  });

  it("restarts the disk-idle clock before it clones from the cache the disk janitor could reclaim", async () => {
    const id = "sess-dormant";
    const workspaceDir = path.join(tmpDir, "workspace-dormant");
    const longAgo = new Date(Date.now() - 46 * 86_400_000).toISOString();
    sessionManager.track(id, "Dormant", workspaceDir);
    sessionManager.setRemoteUrl(id, remoteUrl);
    sessionManager.setBranch(id, "main");
    sessionManager.setLastViewedAt(id, longAgo);
    dbManager.db.prepare("UPDATE sessions SET disk_tier = 'evicted', last_used_at = ? WHERE id = ?").run(longAgo, id);

    let viewedAtClone: string | undefined;
    const recordingRepoGit = (dir: string): RepoGit => {
      const git = createRepoGit(dir);
      const cloneFromCache = git.cloneFromCache.bind(git);
      git.cloneFromCache = (...args) => {
        viewedAtClone = sessionManager.get(id)?.lastViewedAt;
        return cloneFromCache(...args);
      };
      return git;
    };

    const restored = await restoreSessionWorkspace(
      sessionManager, recordingRepoGit, () => cacheDir, githubAuthManager, repoStore, id,
    );

    expect(restored).toBe(true);
    expect(Date.parse(viewedAtClone!)).toBeGreaterThan(Date.parse(longAgo));
  });

  it("docs/298: withdraws a broken-workspace marker the fresh clone cannot still have", async () => {
    const id = "sess-marked";
    const workspaceDir = path.join(tmpDir, "workspace-marked");
    sessionManager.track(id, "Broken", workspaceDir);
    sessionManager.setRemoteUrl(id, remoteUrl);
    sessionManager.setBranch(id, "main");
    dbManager.db.prepare("UPDATE sessions SET disk_tier = 'evicted' WHERE id = ?").run(id);
    expect(sessionManager.setWorkspaceBlock(id, "no-repository")).toBe(true);

    const restored = await restoreSessionWorkspace(
      sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id,
    );

    expect(restored).toBe(true);
    expect(sessionManager.get(id)?.workspaceBlock).toBeUndefined();
  });

  it("recreates the branch off the default branch when it was never pushed", async () => {
    const id = "sess-2";
    const workspaceDir = path.join(tmpDir, "workspace2");
    sessionManager.track(id, "Lost branch", workspaceDir);
    sessionManager.setRemoteUrl(id, remoteUrl);
    sessionManager.setBranch(id, "shipit/never-pushed");
    dbManager.db.prepare("UPDATE sessions SET disk_tier = 'evicted' WHERE id = ?").run(id);

    const restored = await restoreSessionWorkspace(
      sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id,
    );

    expect(restored).toBe(true);
    const currentBranch = execSync("git rev-parse --abbrev-ref HEAD", { cwd: workspaceDir }).toString().trim();
    expect(currentBranch).toBe("shipit/never-pushed");
    expect(sessionManager.get(id)?.diskTier).toBe("hot");
  });

  // docs/312-base-branch-push-protection: a fetch advances origin/* and never a local
  // branch, so a checkout ShipIt hands back to a session can be holding a `main` from
  // hours ago. Publishing that ref is what rewound a user's base branch.
  it("heals a local default branch frozen at clone time when the checkout is reused", async () => {
    const id = "sess-stale-default";
    const workspaceDir = path.join(tmpDir, "workspace-stale");
    await createRepoGit(cacheDir).cloneFromCache(workspaceDir, remoteUrl);
    execSync("git checkout -q -b shipit/stale", { cwd: workspaceDir, stdio: "ignore" });

    fs.writeFileSync(path.join(seedDir, "README.md"), "# base moved on\n");
    execSync("git add . && git commit -m advance --no-gpg-sign", { cwd: seedDir, stdio: "ignore" });
    execSync(`git push ${remoteUrl} main:main`, { cwd: seedDir, stdio: "ignore" });
    execSync("git fetch origin", { cwd: workspaceDir, stdio: "ignore" });
    const rev = (ref: string): string =>
      execSync(`git rev-parse ${ref}`, { cwd: workspaceDir }).toString().trim();
    expect(rev("main")).not.toBe(rev("origin/main"));

    sessionManager.track(id, "Stale default", workspaceDir);
    sessionManager.setRemoteUrl(id, remoteUrl);
    sessionManager.setBranch(id, "shipit/stale");

    const restored = await restoreSessionWorkspace(
      sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id,
    );

    expect(restored).toBe(false);
    expect(rev("main")).toBe(rev("origin/main"));
    expect(execSync("git rev-parse --abbrev-ref HEAD", { cwd: workspaceDir }).toString().trim())
      .toBe("shipit/stale");
  });

  it("is a no-op when the workspace is present and the session is not evicted", async () => {
    const id = "sess-3";
    const workspaceDir = path.join(tmpDir, "workspace3");
    await createRepoGit(cacheDir).cloneFromCache(workspaceDir, remoteUrl);
    sessionManager.track(id, "Healthy", workspaceDir);
    sessionManager.setRemoteUrl(id, remoteUrl);

    const restored = await restoreSessionWorkspace(
      sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id,
    );

    expect(restored).toBe(false);
  });

  it("flips an evicted session back to hot without re-cloning when the checkout survived", async () => {
    const id = "sess-4";
    const workspaceDir = path.join(tmpDir, "workspace4");
    await createRepoGit(cacheDir).cloneFromCache(workspaceDir, remoteUrl);
    sessionManager.track(id, "Survived eviction rm", workspaceDir);
    sessionManager.setRemoteUrl(id, remoteUrl);
    dbManager.db.prepare("UPDATE sessions SET disk_tier = 'evicted' WHERE id = ?").run(id);

    const restored = await restoreSessionWorkspace(
      sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id,
    );

    expect(restored).toBe(false);
    expect(sessionManager.get(id)?.diskTier).toBe("hot");
  });

  describe("a checkout whose repository cannot be used", () => {
    async function hotSessionWithUnsavedFile(id: string): Promise<string> {
      const workspaceDir = path.join(tmpDir, id);
      await createRepoGit(cacheDir).cloneFromCache(workspaceDir, remoteUrl);
      fs.writeFileSync(path.join(workspaceDir, "UNSAVED.txt"), "only here");
      sessionManager.track(id, "Unsaved", workspaceDir);
      sessionManager.setRemoteUrl(id, remoteUrl);
      return workspaceDir;
    }
    const restore = (id: string): Promise<boolean> => restoreSessionWorkspace(
      sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id,
    );

    it("keeps the files when the repository is gone, and opens the session on them", async () => {
      const workspaceDir = await hotSessionWithUnsavedFile("sess-no-git");
      fs.rmSync(path.join(workspaceDir, ".git"), { recursive: true, force: true });

      expect(await restore("sess-no-git")).toBe(false);
      expect(fs.readFileSync(path.join(workspaceDir, "UNSAVED.txt"), "utf8")).toBe("only here");
    });

    it("keeps the files and reports a failure when the repository cannot be read", async () => {
      const workspaceDir = await hotSessionWithUnsavedFile("sess-eio");
      unreadable.path = path.join(workspaceDir, ".git");
      try {
        await expect(restore("sess-eio")).rejects.toBeInstanceOf(ServiceError);
      } finally {
        unreadable.path = null;
      }
      expect(fs.existsSync(path.join(workspaceDir, "UNSAVED.txt"))).toBe(true);
      expect(await restore("sess-eio")).toBe(false);
    });

    it("keeps a repository path that is a broken link", async () => {
      const workspaceDir = await hotSessionWithUnsavedFile("sess-link");
      const gitDir = path.join(workspaceDir, ".git");
      fs.rmSync(gitDir, { recursive: true, force: true });
      fs.symlinkSync(".git", gitDir);

      await restore("sess-link").catch(() => undefined);
      expect(fs.existsSync(path.join(workspaceDir, "UNSAVED.txt"))).toBe(true);
    });

    it("still replaces an empty directory, and what an eviction left behind", async () => {
      const empty = path.join(tmpDir, "sess-empty");
      fs.mkdirSync(empty);
      sessionManager.track("sess-empty", "Empty", empty);
      sessionManager.setRemoteUrl("sess-empty", remoteUrl);
      expect(await restore("sess-empty")).toBe(true);
      expect(fs.existsSync(path.join(empty, "README.md"))).toBe(true);

      const remnant = path.join(tmpDir, "sess-remnant");
      fs.mkdirSync(remnant);
      fs.writeFileSync(path.join(remnant, "left.txt"), "already pushed");
      sessionManager.track("sess-remnant", "Remnant", remnant);
      sessionManager.setRemoteUrl("sess-remnant", remoteUrl);
      dbManager.db.prepare("UPDATE sessions SET disk_tier = 'evicted' WHERE id = ?").run("sess-remnant");
      expect(await restore("sess-remnant")).toBe(true);
      expect(fs.existsSync(path.join(remnant, "README.md"))).toBe(true);
    });
  });

  it("de-dupes concurrent restores onto one clone (no rm/clone race)", async () => {
    const branch = "shipit/concurrent";
    const branchHead = pushBranch(branch, "# concurrent restore\n");

    const id = "sess-concurrent";
    const workspaceDir = path.join(tmpDir, "workspace-concurrent");
    sessionManager.track(id, "Concurrent", workspaceDir);
    sessionManager.setRemoteUrl(id, remoteUrl);
    sessionManager.setBranch(id, branch);
    dbManager.db.prepare("UPDATE sessions SET disk_tier = 'evicted' WHERE id = ?").run(id);

    const [a, b] = await Promise.all([
      restoreSessionWorkspace(sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id),
      restoreSessionWorkspace(sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id),
    ]);

    expect(a).toBe(b);
    expect(fs.existsSync(path.join(workspaceDir, ".git"))).toBe(true);
    const head = execSync("git rev-parse HEAD", { cwd: workspaceDir }).toString().trim();
    expect(head).toBe(branchHead);
  });

  it("throws a terminal ServiceError when a no-remote session's workspace is gone", async () => {
    const id = "sess-5";
    const workspaceDir = path.join(tmpDir, "workspace5");
    sessionManager.track(id, "No remote", workspaceDir);

    await expect(
      restoreSessionWorkspace(
        sessionManager, createRepoGit, () => cacheDir, githubAuthManager, repoStore, id,
      ),
    ).rejects.toBeInstanceOf(ServiceError);
  });
});
