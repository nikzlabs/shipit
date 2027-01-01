// The archive, its git remote and the poller are real; only GitHub's answers are not.
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { archiveSession } from "./services/session.js";
import { activatePendingAutoMergeForPr, toggleAutoMerge, updateMergeMethod } from "./services/github.js";
import { ChatHistoryManager } from "./chat-history.js";
import type { GitHubAuthManager } from "./github-auth.js";
import { GitManager } from "../shared/git.js";
import { SessionManager } from "./sessions.js";
import type { DatabaseManager } from "../shared/database.js";
import { createTestDatabaseManager } from "./integration_tests/test-helpers.js";
import { initGlobalGitConfig, setGitIdentity } from "./git-config.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import { PrStatusPoller } from "./pr-status-poller.js";
import { createPrStatusPoller, type PrPollerDeps } from "./app-lifecycle.js";
import { AutoMergeManager, HOLD_SETTLE_MS } from "./auto-merge-manager.js";
import { makeGitHubAuth, makeGraphQLPrNode, noCheckCommand } from "./pr-poller-test-helpers.js";

const BRANCH = "shipit/abc-feature";
const REPO_URL = "https://github.com/owner/repo";

let tmpDir: string;
let dbManager: DatabaseManager;
let sessionManager: SessionManager;
let runnerRegistry: SessionRunnerRegistry;
let origGitConfigGlobal: string | undefined;
let workspaceDir: string;
let poller: PrStatusPoller | undefined;
let managedChecks: MockInstance<AutoMergeManager["handleManaged"]>;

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
  managedChecks = vi.spyOn(AutoMergeManager.prototype, "handleManaged");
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
  managedChecks.mockRestore();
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
  poller.setMergeCheck(noCheckCommand);
  poller.trackSession("s1", REPO_URL);
  poller.setAutoMergeEnabled("s1", true);
  poller.setAutoMergeManaged("s1", true, { managedReason: "session-live" });
  return { poller, ensureRunner, persistNotice, merge: vi.mocked(githubAuth.mergePullRequest) };
}

/** The merge checks run real git, so a fixed time alone is too short on a busy machine. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
  await Promise.allSettled(managedChecks.mock.results.map((r) => r.value as Promise<void>));
}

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

describe("managed auto-merge after ShipIt restarted", () => {
  interface RestartOpts {
    /** The open pull request on GitHub; none when it merged or closed meanwhile. */
    node?: Record<string, unknown>;
    found?: unknown;
    workAfterRestart?: PrPollerDeps["workAfterRestart"];
    browser?: boolean;
  }

  /** The next process: it knows only what the database and the files hold. */
  function restart(opts: RestartOpts) {
    poller?.destroy();
    sessionManager = new SessionManager(dbManager);
    const githubAuth = makeGitHubAuth({
      data: { repository: { pullRequests: { nodes: opts.node ? [makeGraphQLPrNode(opts.node)] : [] } } },
    }, opts.found);
    poller = createPrStatusPoller({
      deps: {} as PrPollerDeps["deps"],
      githubAuthManager: githubAuth,
      sessionManager,
      sseBroadcast: vi.fn(),
      browserConnected: () => opts.browser ?? true,
      runnerRegistry,
      defaultAgentId: "claude",
      createRepoGit: vi.fn(),
      createGitManager: (dir) => new GitManager(dir),
      getBareCacheDir: () => path.join(tmpDir, "cache"),
      chatHistoryManager: new ChatHistoryManager(dbManager),
      ...(opts.workAfterRestart ? { workAfterRestart: opts.workAfterRestart } : {}),
    });
    poller.setMergeCheck(noCheckCommand);
    return { poller, merge: vi.mocked(githubAuth.mergePullRequest), githubAuth };
  }

  const notices = () => JSON.stringify(new ChatHistoryManager(dbManager).load("s1"));
  const shown = (p: PrStatusPoller) => p.getStatusesFor(["s1"])[0]?.autoMerge;

  /** Auto-merge is on for #42, whose checks still run. */
  async function armBefore(head: string): Promise<PrStatusPoller> {
    const { poller: p } = armedPoller({ headRefOid: head, mergeable: "UNKNOWN" });
    await p.forceRefreshSession("s1");
    await settle();
    return p;
  }

  function pushed(file: string): string {
    const head = commit(file);
    git(`push origin ${BRANCH}`);
    return head;
  }

  it("shows it on the card at once, and merges the pull request", async () => {
    const head = pushed("work.txt");
    await armBefore(head);

    const { poller: p, merge } = restart({ node: { headRefOid: head } });

    expect(shown(p)).toMatchObject({ enabled: true, managed: true, managedReason: "session-live" });
    await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
  });

  it("merges an archived session's pull request at the commit that archive verified", async () => {
    const head = commit("work.txt");
    await armBefore(head);
    await archive();

    const { merge } = restart({ node: { headRefOid: head } });

    await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
    expect(merge.mock.calls[0]?.[4]).toBe(head);
  });

  it("does not merge an archived session's pull request at another commit", async () => {
    await armBefore(commit("work.txt"));
    await archive();

    const { poller: p, merge } = restart({ node: { headRefOid: "moved" } });
    await pollPastSettle(p);

    expect(merge).not.toHaveBeenCalled();
    expect(notices()).toContain("changed after ShipIt removed this session's files");
  });

  it("does not tell the user again about a problem that they know", async () => {
    await armBefore(commit("work.txt"));
    await archive();
    const first = restart({ node: { headRefOid: "moved" } });
    await pollPastSettle(first.poller);
    const known = notices();

    const { poller: p } = restart({ node: { headRefOid: "moved" } });
    await pollPastSettle(p);

    expect(notices()).toBe(known);
  });

  it("tells the browser about a problem that none got before the restart", async () => {
    await armBefore(commit("work.txt"));
    await archive();
    const first = restart({ node: { headRefOid: "moved" }, browser: false });
    await pollPastSettle(first.poller);

    const known = notices();

    const { poller: p } = restart({ node: { headRefOid: "moved" }, browser: false });
    await pollPastSettle(p);

    expect(p.takeUndeliveredHolds()).toHaveLength(1);
    expect(notices()).toBe(known);
  });

  it("keeps such a message while the session's worker works", async () => {
    const head = pushed("work.txt");
    await armBefore(head);
    git("remote set-url origin /nowhere");
    await pollPastSettle(restart({ node: { headRefOid: head }, browser: false }).poller);

    const { poller: p } = restart({ node: { headRefOid: head }, browser: false, workAfterRestart: async () => "working" });
    await p.forceRefreshSession("s1");
    await settle();

    expect(p.takeUndeliveredHolds()).toHaveLength(1);
  });

  it("turns it off when such a session is opened, also when another pull request showed first", async () => {
    const head = pushed("work.txt");
    await armBefore(head);
    sessionManager.recordPublishedBranch("s1", { branch: BRANCH, sha: "lost" });
    sessionManager.setDiskTier("s1", "evicted");
    const { poller: p, merge, githubAuth } = restart({ node: { headRefOid: head, number: 43 } });
    await p.forceRefreshSession("s1");
    await settle();

    sessionManager.setDiskTier("s1", "hot");
    vi.mocked(githubAuth.graphqlQuery).mockResolvedValue({
      data: { repository: { pullRequests: { nodes: [makeGraphQLPrNode({ headRefOid: head })] } } },
    });
    await p.forceRefreshSession("s1");
    await vi.waitFor(() => { expect(shown(p)?.enabled).toBe(false); });

    expect(merge).not.toHaveBeenCalled();
  });

  it("merges the pull request of a session whose files were removed to save disk space", async () => {
    const head = pushed("work.txt");
    await armBefore(head);
    sessionManager.recordPublishedBranch("s1", { branch: BRANCH, sha: head });
    fs.rmSync(workspaceDir, { recursive: true });
    sessionManager.setDiskTier("s1", "evicted");

    const { merge } = restart({ node: { headRefOid: head } });

    await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
  });

  it.each([false, true])("turns it off when such a session is opened before ShipIt compared the branch (second restart: %s)", async (again) => {
    const head = pushed("work.txt");
    await armBefore(head);
    sessionManager.recordPublishedBranch("s1", { branch: BRANCH, sha: "lost" });
    sessionManager.setDiskTier("s1", "evicted");

    const first = restart({ node: { headRefOid: head } });
    sessionManager.setDiskTier("s1", "hot");
    // Also when ShipIt restarts again before it compared the branch.
    const { poller: p, merge } = again ? restart({ node: { headRefOid: head } }) : first;
    await p.forceRefreshSession("s1");
    await settle();

    expect(merge).not.toHaveBeenCalled();
    expect(shown(p)?.enabled).toBe(false);
    expect(notices()).toContain("Auto-merge is now off");
  });

  it.each(["merged", "closed"])("drops it when the pull request %s meanwhile", async (end) => {
    const head = pushed("work.txt");
    await armBefore(head);

    const { poller: p, merge } = restart({ found: {
      number: 42, url: "https://github.com/owner/repo/pull/42", title: "t", body: "", base: "main", state: "closed",
      merged_at: end === "merged" ? "2026-12-26T10:00:00Z" : null, merge_commit_sha: null, head_sha: head,
      additions: 1, deletions: 0,
    } });

    await vi.waitFor(() => { expect(p.getStatus("s1")?.prState).toBe(end); });
    expect(merge).not.toHaveBeenCalled();
    expect(sessionManager.listManagedAutoMerges()).toEqual([]);
  });

  it.each([false, true])("does not merge another pull request on the same branch, and tells the user (archived: %s)", async (archived) => {
    const head = pushed("work.txt");
    await armBefore(head);
    if (archived) await archive();

    const { poller: p, merge } = restart({ node: { headRefOid: head, number: 43 } });
    await p.forceRefreshSession("s1");
    expect(shown(p)).toMatchObject({ enabled: false, managed: false });
    await pollPastSettle(p);

    expect(merge).not.toHaveBeenCalled();
    expect(sessionManager.listManagedAutoMerges()).toEqual([]);
    expect(notices()).toContain("Auto-merge is now off for pull request #43. It was turned on for pull request #42.");
  });

  it("stays off when ShipIt stopped after the user turned it off", async () => {
    const head = pushed("work.txt");
    const before = await armBefore(head);
    before.setAutoMergeEnabled("s1", false);

    const { poller: p, merge } = restart({ node: { headRefOid: head } });
    await p.forceRefreshSession("s1");
    await settle();

    expect(merge).not.toHaveBeenCalled();
    expect(shown(p)?.enabled).toBe(false);
  });

  it("stays off when ShipIt stopped while GitHub was asked to turn its own auto-merge off", async () => {
    const head = pushed("work.txt");
    const before = await armBefore(head);
    before.getAutoMergeState("s1")!.nativePr = { owner: "owner", repo: "repo", number: 42 };
    let answer = (_: { success: boolean; message: string }): void => undefined;
    const disableAutoMerge = vi.fn(() => new Promise<{ success: boolean; message: string }>((resolve) => { answer = resolve; }));
    const toggle = toggleAutoMerge({ authenticated: true, disableAutoMerge } as unknown as GitHubAuthManager, before, "s1", false);
    await vi.waitFor(() => { expect(disableAutoMerge).toHaveBeenCalled(); });

    const { poller: p, merge } = restart({ node: { headRefOid: head } });
    await p.forceRefreshSession("s1");
    await settle();

    expect(merge).not.toHaveBeenCalled();
    expect(shown(p)?.enabled).toBe(false);
    answer({ success: true, message: "" });
    await toggle;
  });

  it("does not merge while the session's worker still works", async () => {
    const head = pushed("work.txt");
    await armBefore(head);
    let working = true;

    const { poller: p, merge } = restart({ node: { headRefOid: head }, workAfterRestart: async () => (working ? "working" : "idle") });
    await pollPastSettle(p);
    expect(merge).not.toHaveBeenCalled();
    expect(shown(p)?.enabled).toBe(true);

    working = false;
    await p.forceRefreshSession("s1");
    await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
  });

  it("turns it off and tells the user when nobody can say whether the session still works", async () => {
    const head = pushed("work.txt");
    await armBefore(head);

    const { poller: p, merge } = restart({ node: { headRefOid: head }, workAfterRestart: async () => "unknown" });
    await pollPastSettle(p);

    expect(merge).not.toHaveBeenCalled();
    expect(shown(p)?.enabled).toBe(false);
    expect(notices()).toContain("could not check whether the pull request has all of the session's work");
  });

  it("does not merge without a merge that the session did not finish", async () => {
    pushed("work.txt");
    git("checkout -b side HEAD~1");
    commit("side.txt");
    git(`checkout ${BRANCH}`);
    const head = git("rev-parse HEAD");
    await armBefore(head);
    git("merge --no-commit --no-ff -s ours side");
    expect(git("status --porcelain")).toBe("");

    const { poller: p, merge } = restart({ node: { headRefOid: head } });
    await pollPastSettle(p);

    expect(merge).not.toHaveBeenCalled();
    expect(shown(p)?.enabled).toBe(false);
  });

  it("looks for the end of the pull request again after GitHub did not answer", async () => {
    const head = pushed("work.txt");
    await armBefore(head);
    const { poller: p, githubAuth } = restart({});
    const find = vi.mocked(githubAuth.findPullRequestAnyState);
    await vi.waitFor(() => { expect(find).toHaveBeenCalled(); });
    await settle();
    const before = find.mock.calls.length;

    // The timer's poll, which does not force an answer as every public entry does.
    await (p as unknown as { pollRepo(key: string, owner: string, repo: string): Promise<void> })
      .pollRepo("owner/repo", "owner", "repo");

    await vi.waitFor(() => { expect(find.mock.calls.length).toBeGreaterThan(before); });
  });

  it("stays on when GitHub answers with an older pull request of the branch", async () => {
    const head = pushed("work.txt");
    await armBefore(head);
    const pr = {
      url: "https://github.com/owner/repo/pull/41", title: "t", body: "", base: "main",
      merged_at: null, merge_commit_sha: null, head_sha: head, additions: 1, deletions: 0,
    };
    const { poller: p, githubAuth } = restart({ found: { ...pr, number: 41, state: "closed" } });
    const byNumber = vi.fn(async () => ({ ...pr, number: 42, state: "open" as const, head_ref: BRANCH }));
    githubAuth.findPullRequestByNumber = byNumber;

    await vi.waitFor(() => { expect(byNumber).toHaveBeenCalledWith("owner", "repo", 42); });
    await settle();

    expect(shown(p)?.enabled).toBe(true);
  });

  it.each([true, false])("asks GitHub to turn its own auto-merge off too, before the first poll (seen before the restart: %s)", async (seen) => {
    const head = pushed("work.txt");
    await armBefore(head);
    if (seen) {
      const { poller: polled } = restart({ node: {
        headRefOid: head, mergeable: "UNKNOWN", autoMergeRequest: { enabledAt: "2026-12-26T10:00:00Z", mergeMethod: "SQUASH" },
      } });
      await polled.forceRefreshSession("s1");
    }

    const { poller: p } = restart({});
    const disableAutoMerge = vi.fn(async () => ({ success: true, message: "" }));
    await toggleAutoMerge({ authenticated: true, disableAutoMerge } as unknown as GitHubAuthManager, p, "s1", false);

    expect(disableAutoMerge).toHaveBeenCalledWith("owner", "repo", 42);
  });

  it("finds another pull request that only the request by branch shows", async () => {
    const head = pushed("work.txt");
    await armBefore(head);

    const { poller: p } = restart({ found: {
      number: 43, url: "https://github.com/owner/repo/pull/43", title: "t", body: "", base: "main", state: "open",
      merged_at: null, merge_commit_sha: null, head_sha: head, additions: 1, deletions: 0,
    } });

    await vi.waitFor(() => { expect(p.getStatus("s1")?.prNumber).toBe(43); });
    expect(shown(p)?.enabled).toBe(false);
  });

  it("does not repeat that GitHub refused an archived session's merge", async () => {
    const head = commit("work.txt");
    await armBefore(head);
    await archive();
    const refuse = (r: ReturnType<typeof restart>) => {
      r.merge.mockResolvedValue({ success: false, message: "Review required" });
      return r.poller;
    };
    await pollPastSettle(refuse(restart({ node: { headRefOid: head } })));
    const known = notices();
    expect(known).toContain("Review required");

    await pollPastSettle(refuse(restart({ node: { headRefOid: head } })));

    expect(notices()).toBe(known);
  });

  it("tells the user while the branch cannot be compared with GitHub, and stays on", async () => {
    const head = pushed("work.txt");
    await armBefore(head);
    git("remote set-url origin /nowhere");

    const { poller: p, merge } = restart({ node: { headRefOid: head } });
    await pollPastSettle(p);

    await vi.waitFor(() => { expect(notices()).toContain("could not compare the session's files"); });
    expect(merge).not.toHaveBeenCalled();
    expect(shown(p)?.enabled).toBe(true);
  });

  it("gives way to an auto-merge that GitHub holds on another pull request", async () => {
    const head = pushed("work.txt");
    await armBefore(head);
    const { poller: p } = restart({ node: {
      headRefOid: head, number: 43, autoMergeRequest: { enabledAt: "2026-12-26T10:00:00Z", mergeMethod: "SQUASH" },
    } });
    await p.forceRefreshSession("s1");

    expect(shown(p)).toMatchObject({ enabled: true });
    expect(shown(p)?.managed).toBeFalsy();
    expect(sessionManager.listManagedAutoMerges()).toEqual([]);
  });

  it("does not merge without changes that a turn left uncommitted, and tells the user", async () => {
    const head = pushed("work.txt");
    await armBefore(head);
    fs.writeFileSync(path.join(workspaceDir, "late.txt"), "late");

    const { poller: p, merge } = restart({ node: { headRefOid: head } });
    await pollPastSettle(p);

    expect(merge).not.toHaveBeenCalled();
    expect(shown(p)?.enabled).toBe(false);
    expect(notices()).toContain("changes that are not committed");

    // The user looked at it and wants the merge all the same.
    p.setAutoMergeEnabled("s1", true);
    p.setAutoMergeManaged("s1", true, { prNumber: 42, managedReason: "session-live" });
    await p.forceRefreshSession("s1");
    await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
  });

  it("does not merge without commits that are not on GitHub", async () => {
    const head = pushed("work.txt");
    await armBefore(head);
    commit("late.txt");

    const { poller: p, merge } = restart({ node: { headRefOid: head } });
    await p.forceRefreshSession("s1");
    await vi.waitFor(() => { expect(p.getStatus("s1")?.branchSync?.state).toBe("ahead"); });
    await settle();

    expect(merge).not.toHaveBeenCalled();
    expect(shown(p)?.enabled).toBe(true);
  });

  it("does not come back after a restore from the archive", async () => {
    const head = commit("work.txt");
    const before = await armBefore(head);
    await archive();
    before.dropAutoMerge("s1");
    sessionManager.unarchive("s1");

    const { poller: p } = restart({ node: { headRefOid: head } });

    expect(p.getAutoMergeState("s1")?.enabled).not.toBe(true);
    expect(sessionManager.publishedBranch("s1")).toBeUndefined();
  });

  describe("turned on when ShipIt knew no open pull request", () => {
    const auth = (over: Record<string, unknown> = {}) => ({ authenticated: true, ...over }) as unknown as GitHubAuthManager;
    const finished = (number: number) => ({
      number, url: `${REPO_URL}/pull/${number}`, title: "t", body: "", base: "main", state: "closed" as const,
      merged_at: "2026-12-26T10:00:00Z", merge_commit_sha: null, head_sha: null, additions: 1, deletions: 0,
    });

    async function armWithout(found?: unknown): Promise<PrStatusPoller> {
      const { poller: p } = restart({ found });
      if (found) await p.forceVerifySessionPrState("s1");
      await toggleAutoMerge(auth(), p, "s1", true);
      return p;
    }

    it("merges the pull request that opens after the restart", async () => {
      const head = pushed("work.txt");
      await armWithout();

      const { poller: p, merge } = restart({ node: { headRefOid: head } });

      expect(p.getAutoMergeState("s1")?.enabled).toBe(true);
      await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
      expect(shown(p)).toMatchObject({ enabled: true, managed: true });
      expect(sessionManager.listManagedAutoMerges()[0]?.stored.prNumber).toBe(42);
    });

    it("finds the pull request with no browser open, also when only the request by branch shows it", async () => {
      await armWithout();
      const { poller: p } = restart({ browser: false, found: { ...finished(42), state: "open", merged_at: null } });

      await vi.waitFor(() => { expect(p.getAutoMergeState("s1")).toMatchObject({ managed: true, prNumber: 42 }); });
    });

    it("merges a pull request that opened just before the click", async () => {
      const head = pushed("work.txt");
      const { poller: p, merge } = restart({ node: { headRefOid: head } });
      expect(p.getStatus("s1")).toBeUndefined();
      await toggleAutoMerge(auth(), p, "s1", true);

      await p.forceRefreshSession("s1");

      await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
    });

    it("stays off when the user turned it off before the restart", async () => {
      const head = pushed("work.txt");
      await toggleAutoMerge(auth(), await armWithout(), "s1", false);

      const { poller: p, merge } = restart({ node: { headRefOid: head } });
      await p.forceRefreshSession("s1");
      await settle();

      expect(merge).not.toHaveBeenCalled();
      expect(shown(p)?.enabled).not.toBe(true);
    });

    it("waits for the session's worker after the restart, and leaves the merge to ShipIt", async () => {
      const head = pushed("work.txt");
      await armWithout();
      let working = true;
      const { poller: p, merge } = restart({
        node: { headRefOid: head }, workAfterRestart: async () => (working ? "working" : "idle"),
      });
      const enableAutoMerge = vi.fn(async () => ({ success: true, message: "" }));
      await activatePendingAutoMergeForPr(auth({ enableAutoMerge }), p, "s1", `${REPO_URL}/pull/42`, 42);
      await p.forceRefreshSession("s1");
      await settle();
      // GitHub cannot see that the turn still runs.
      expect(enableAutoMerge).not.toHaveBeenCalled();
      expect(merge).not.toHaveBeenCalled();

      working = false;
      await p.forceRefreshSession("s1");
      await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
    });

    it("turned on from the card of a merged pull request, it is for the next one", async () => {
      await armWithout(finished(41));

      const again = restart({ found: finished(41) });
      await again.poller.forceVerifySessionPrState("s1");
      expect(shown(again.poller)?.enabled).toBe(true);

      const head = pushed("work.txt");
      const { poller: p, merge } = restart({ node: { headRefOid: head } });
      await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
      expect(shown(p)?.enabled).toBe(true);
    });

    it("ends with a pull request that opened and merged while ShipIt was down", async () => {
      await armWithout(finished(41));

      const { poller: p } = restart({ found: finished(42) });
      await vi.waitFor(() => { expect(p.getStatus("s1")?.prNumber).toBe(42); });

      expect(p.getAutoMergeState("s1")).toBeUndefined();
      expect(sessionManager.listManagedAutoMerges()).toEqual([]);
    });

    it("does not go to the merged pull request while GitHub still shows it as open", async () => {
      const head = pushed("work.txt");
      const { poller: before } = restart({ found: finished(42) });
      await before.forceVerifySessionPrState("s1");
      sessionManager.clearMerged("s1", { number: 42, url: "", title: "t", baseBranch: "main" });
      before.reArm("s1", 42);
      await toggleAutoMerge(auth(), before, "s1", true);

      const { poller: p, merge } = restart({ node: { headRefOid: head } });
      await p.forceRefreshSession("s1");
      await settle();

      expect(merge).not.toHaveBeenCalled();
      expect(sessionManager.listManagedAutoMerges()[0]?.stored.prNumber).toBeUndefined();
    });

    it("does not go to the finished pull request that polls show as open again, and its card says so", async () => {
      const head = pushed("work.txt");
      await armWithout(finished(42));

      const { poller: p, merge } = restart({ node: {
        headRefOid: head, autoMergeRequest: { enabledAt: "2026-12-26T10:00:00Z", mergeMethod: "SQUASH" },
      } });
      for (let i = 0; i < 2; i++) await p.forceRefreshSession("s1");
      await settle();

      expect(p.getStatus("s1")?.prState).toBe("open");
      expect(shown(p)?.enabled).toBe(false);
      expect(merge).not.toHaveBeenCalled();
      expect(sessionManager.listManagedAutoMerges()[0]?.stored).toMatchObject({ afterPr: 42 });
    });

    it("is not kept as such once GitHub holds it", async () => {
      const head = pushed("work.txt");
      const { poller: p } = restart({ node: { headRefOid: head, mergeable: "UNKNOWN" } });
      await p.forceRefreshSession("s1");
      const enableAutoMerge = vi.fn(async () => ({ success: true, message: "" }));
      const github = auth({ enableAutoMerge, disableAutoMerge: enableAutoMerge });

      await toggleAutoMerge(github, p, "s1", true);
      expect(enableAutoMerge).toHaveBeenCalled();
      expect(sessionManager.listManagedAutoMerges()).toEqual([]);

      await updateMergeMethod(github, p, "s1", "rebase");
      expect(sessionManager.listManagedAutoMerges()).toEqual([]);
    });

    it("ends with a restore from the archive", async () => {
      const before = await armWithout();
      before.dropAutoMerge("s1");

      const { poller: p } = restart({});

      expect(p.getAutoMergeState("s1")).toBeUndefined();
    });
  });

  it("does not keep that a merge was sent, so an open pull request is merged again", async () => {
    const head = pushed("work.txt");
    const before = armedPoller({ headRefOid: head });
    await before.poller.forceRefreshSession("s1");
    await vi.waitFor(() => { expect(before.poller.getAutoMergeState("s1")?.completed).toBe(true); });

    const { merge } = restart({ node: { headRefOid: head } });

    await vi.waitFor(() => { expect(merge).toHaveBeenCalled(); });
  });
});
