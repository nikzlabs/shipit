// The archive, its git remote and the poller are real; only GitHub's answers are not.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { archiveSession } from "./services/session.js";
import { GitManager } from "../shared/git.js";
import { SessionManager } from "./sessions.js";
import type { DatabaseManager } from "../shared/database.js";
import { createTestDatabaseManager } from "./integration_tests/test-helpers.js";
import { initGlobalGitConfig, setGitIdentity } from "./git-config.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import { PrStatusPoller } from "./pr-status-poller.js";
import { HOLD_SETTLE_MS } from "./auto-merge-manager.js";
import { makeGitHubAuth, makeGraphQLPrNode } from "./pr-poller-test-helpers.js";

const BRANCH = "shipit/abc-feature";
const REPO_URL = "https://github.com/owner/repo";

let tmpDir: string;
let dbManager: DatabaseManager;
let sessionManager: SessionManager;
let runnerRegistry: SessionRunnerRegistry;
let origGitConfigGlobal: string | undefined;
let workspaceDir: string;
let poller: PrStatusPoller | undefined;

const git = (cmd: string, cwd = workspaceDir): string =>
  execSync(`git ${cmd}`, { cwd, stdio: "pipe" }).toString().trim();

function commit(file: string): string {
  fs.writeFileSync(path.join(workspaceDir, file), file);
  git("add -A");
  git(`commit -m "add ${file}"`);
  return git("rev-parse HEAD");
}

const archive = () => archiveSession(
  sessionManager, runnerRegistry, () => path.join(tmpDir, "cache"), "s1",
  undefined, undefined, undefined, (dir) => new GitManager(dir),
);

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "archived-auto-merge-"));
  origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = path.join(tmpDir, ".gitconfig");
  initGlobalGitConfig(tmpDir);
  setGitIdentity("Test", "test@test.com");
  dbManager = createTestDatabaseManager();
  sessionManager = new SessionManager(dbManager);
  runnerRegistry = {
    ids: () => [], get: vi.fn(() => undefined), getOrCreate: vi.fn(), dispose: vi.fn(),
  } as unknown as SessionRunnerRegistry;

  const remoteDir = path.join(tmpDir, "remote.git");
  execSync(`git init --bare --initial-branch=main ${remoteDir}`, { stdio: "pipe" });
  const seed = path.join(tmpDir, "seed");
  execSync(`git clone ${remoteDir} ${seed}`, { stdio: "pipe" });
  git("commit --allow-empty -m init", seed);
  git("push origin HEAD:main", seed);

  workspaceDir = path.join(tmpDir, "s1", "workspace");
  fs.mkdirSync(path.dirname(workspaceDir), { recursive: true });
  execSync(`git clone ${remoteDir} workspace`, { cwd: path.dirname(workspaceDir), stdio: "pipe" });
  git(`checkout -b ${BRANCH}`);
  sessionManager.track("s1", "Archive test", workspaceDir);
  sessionManager.setRemoteUrl("s1", REPO_URL);
  sessionManager.setBranch("s1", BRANCH);
});

afterEach(() => {
  poller?.destroy();
  poller = undefined;
  vi.useRealTimers();
  dbManager.close();
  if (origGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** The PR as GitHub reports it, with managed auto-merge on. */
function armedPoller(node: Record<string, unknown>) {
  const githubAuth = makeGitHubAuth({
    data: { repository: { pullRequests: { nodes: [makeGraphQLPrNode(node)] } } },
  });
  const ensureRunner = vi.fn(async () => undefined);
  const persistNotice = vi.fn();
  poller = new PrStatusPoller({
    githubAuth,
    sessionManager,
    sseBroadcast: vi.fn(),
    runnerRegistry,
    createGitManager: (dir) => new GitManager(dir),
    isAutoFixEnabled: () => true,
    isAutoResolveEnabled: () => true,
    ensureRunner,
    persistNotice,
  });
  poller.trackSession("s1", REPO_URL);
  poller.setAutoMergeEnabled("s1", true);
  poller.setAutoMergeManaged("s1", true, { managedReason: "session-live" });
  return { poller, ensureRunner, persistNotice, merge: vi.mocked(githubAuth.mergePullRequest) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Two polls, with the settle time of a hold between them. */
async function pollPastSettle(p: PrStatusPoller): Promise<void> {
  await p.forceRefreshSession("s1");
  await settle();
  const later = Date.now() + HOLD_SETTLE_MS;
  const now = vi.spyOn(Date, "now").mockImplementation(() => later);
  try {
    await p.forceRefreshSession("s1");
    await settle();
  } finally {
    now.mockRestore();
  }
}

const FAILED_CHECKS = (oid: string) => ({
  commits: { nodes: [{ commit: { oid, statusCheckRollup: { state: "FAILURE", contexts: { nodes: [
    { databaseId: 7, name: "test", status: "COMPLETED", conclusion: "FAILURE" },
  ] } } } }] },
});

describe("a pull request that waits for managed auto-merge when its session is archived", () => {
  it("merges the commit that archive put on GitHub", async () => {
    const head = commit("work.txt");
    await archive();
    expect(fs.existsSync(workspaceDir)).toBe(false);

    const { poller: p, merge } = armedPoller({ headRefOid: head });
    await p.forceRefreshSession("s1");

    await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
    // Pinned, so GitHub refuses a head that moves after the poll.
    expect(merge.mock.calls[0]?.[4]).toBe(head);
  });

  it("does not merge another commit, and tells the user", async () => {
    commit("work.txt");
    await archive();

    const { poller: p, merge, persistNotice } = armedPoller({ headRefOid: "f".repeat(40) });
    await p.forceRefreshSession("s1");
    await settle();
    // GitHub can still show the head from before the archive's own push.
    expect(persistNotice).not.toHaveBeenCalled();
    await pollPastSettle(p);

    expect(merge).not.toHaveBeenCalled();
    expect(persistNotice).toHaveBeenCalledExactlyOnceWith("s1", expect.stringContaining("changed after"));
  });

  it("does not merge when the checkout was on another branch, and tells the user", async () => {
    commit("work.txt");
    git(`push origin ${BRANCH}`);
    git("checkout -b side");
    const head = commit("side.txt");
    await archive();

    const { poller: p, merge, persistNotice } = armedPoller({ headRefOid: head });
    await pollPastSettle(p);

    expect(merge).not.toHaveBeenCalled();
    expect(persistNotice).toHaveBeenCalledTimes(1);
  });

  it("does not merge while a kept checkout holds commits that are not on GitHub, and tells the user", async () => {
    const pushed = commit("work.txt");
    git(`push origin ${BRANCH}`);
    commit("later.txt");
    fs.rmSync(path.join(tmpDir, "remote.git"), { recursive: true, force: true });
    await archive();
    expect(fs.existsSync(workspaceDir)).toBe(true);

    const { poller: p, merge, persistNotice } = armedPoller({ headRefOid: pushed });
    await pollPastSettle(p);

    expect(merge).not.toHaveBeenCalled();
    expect(persistNotice).toHaveBeenCalledExactlyOnceWith("s1", expect.stringContaining("could not confirm"));
  });

  it("does not merge while a kept checkout holds an unfinished merge, though its branch is on GitHub", async () => {
    fs.writeFileSync(path.join(workspaceDir, "clash.txt"), "branch");
    git("add -A");
    git("commit -m branch");
    const pushed = git("rev-parse HEAD");
    git(`push origin ${BRANCH}`);
    git("checkout -b side HEAD~1");
    fs.writeFileSync(path.join(workspaceDir, "clash.txt"), "side");
    git("add -A");
    git("commit -m side");
    git(`checkout ${BRANCH}`);
    expect(() => git("merge side")).toThrow();
    await archive();
    expect(fs.existsSync(workspaceDir)).toBe(true);

    const { poller: p, merge, persistNotice } = armedPoller({ headRefOid: pushed });
    await pollPastSettle(p);

    expect(merge).not.toHaveBeenCalled();
    expect(persistNotice).toHaveBeenCalledTimes(1);
  });

  it("does not send a merge when the archive begins while the merge is being prepared", async () => {
    const head = commit("work.txt");
    git(`push origin ${BRANCH}`);
    const { poller: p, merge } = armedPoller({ headRefOid: head });
    let refusal: string | null | undefined;
    merge.mockImplementation(async (...args) => {
      await sessionManager.whileArchiving("s1", async () => { refusal = args[5]?.(); });
      return { success: false, message: "held back" };
    });
    await p.forceRefreshSession("s1");
    await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
    expect(refusal).toContain("held back");
  });

  it("does not tell the user of checks that failed on an older commit", async () => {
    const head = commit("work.txt");
    await archive();
    const { poller: p, persistNotice } = armedPoller({ headRefOid: head, ...FAILED_CHECKS("e".repeat(40)) });
    await pollPastSettle(p);
    expect(persistNotice).not.toHaveBeenCalled();
  });

  it("tells the user when GitHub refuses the merge", async () => {
    const head = commit("work.txt");
    await archive();
    const { poller: p, merge, persistNotice } = armedPoller({ headRefOid: head });
    merge.mockResolvedValue({ success: false, message: "Review required" });
    await pollPastSettle(p);
    expect(persistNotice).toHaveBeenCalledExactlyOnceWith("s1", expect.stringContaining("Review required"));
  });

  it("does not reuse an older verified commit for a checkout that archive keeps", async () => {
    const pushed = commit("work.txt");
    git(`push origin ${BRANCH}`);
    sessionManager.recordPublishedBranch("s1", { branch: BRANCH, sha: pushed });
    git("checkout --detach");
    await archive();
    expect(fs.existsSync(workspaceDir)).toBe(true);

    const { poller: p, merge } = armedPoller({ headRefOid: pushed });
    await p.forceRefreshSession("s1");
    await settle();
    expect(merge).not.toHaveBeenCalled();
  });

  it("compares with the files again once an evicted session has them back", async () => {
    const head = commit("work.txt");
    git(`push origin ${BRANCH}`);
    sessionManager.recordPublishedBranch("s1", { branch: BRANCH, sha: head });
    sessionManager.setDiskTier("s1", "hot");
    commit("later.txt");

    const { poller: p, merge } = armedPoller({ headRefOid: head });
    await p.forceRefreshSession("s1");
    await settle();
    expect(merge).not.toHaveBeenCalled();
  });

  it("forgets the verified commit when the session is restored", async () => {
    commit("work.txt");
    await archive();
    expect(sessionManager.publishedBranch("s1")).toBeDefined();

    sessionManager.unarchive("s1");

    expect(sessionManager.publishedBranch("s1")).toBeUndefined();
  });

  it("starts no automatic work while the archive is in progress", async () => {
    const head = commit("work.txt");
    const { poller: p, ensureRunner, merge } = armedPoller({ headRefOid: head, ...FAILED_CHECKS(head) });
    await sessionManager.whileArchiving("s1", async () => {
      await p.forceRefreshSession("s1");
      await settle();
    });
    expect(ensureRunner).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  it("starts no CI fix, and tells the user", async () => {
    const head = commit("work.txt");
    await archive();

    const { poller: p, ensureRunner, persistNotice } = armedPoller({ headRefOid: head, ...FAILED_CHECKS(head) });
    await pollPastSettle(p);

    expect(ensureRunner).not.toHaveBeenCalled();
    expect(persistNotice).toHaveBeenCalledExactlyOnceWith("s1", expect.stringContaining("checks failed"));
  });

  it("starts no conflict resolution, and tells the user", async () => {
    const head = commit("work.txt");
    await archive();

    const { poller: p, ensureRunner, persistNotice } = armedPoller({ headRefOid: head, mergeable: "CONFLICTING" });
    await pollPastSettle(p);

    expect(ensureRunner).not.toHaveBeenCalled();
    expect(persistNotice).toHaveBeenCalledExactlyOnceWith("s1", expect.stringContaining("conflicts with main"));
  });
});
