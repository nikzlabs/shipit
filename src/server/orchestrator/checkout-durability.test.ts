/**
 * The one rule two deletion paths share: the disk janitor's eviction pass and a
 * user-initiated archive both wipe a session's checkout, and neither may do it
 * while work exists nowhere else.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { ensureCheckoutDurable, inspectCheckoutBlock } from "./checkout-durability.js";
import { pushToOrigin } from "./git-utils.js";
import { GitManager } from "../shared/git.js";
import { initGlobalGitConfig, setGitIdentity } from "./git-config.js";

const SESSION_BRANCH = "shipit/work";

let tmpDir: string;
let remoteDir: string;
let workDir: string;
let origGitConfigGlobal: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-durability-"));
  origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
  initGlobalGitConfig(path.join(tmpDir, "credentials"));
  setGitIdentity("Test", "test@test.com");

  remoteDir = path.join(tmpDir, "remote.git");
  fs.mkdirSync(remoteDir);
  execSync("git init --bare -b main", { cwd: remoteDir, stdio: "pipe" });

  const seed = path.join(tmpDir, "seed");
  fs.mkdirSync(seed);
  execSync("git init -b main", { cwd: seed, stdio: "pipe" });
  fs.writeFileSync(path.join(seed, "README.md"), "seed");
  execSync("git add -A && git commit -m seed", { cwd: seed, stdio: "pipe" });
  execSync(`git remote add origin ${remoteDir} && git push -u origin main`, { cwd: seed, stdio: "pipe" });

  workDir = path.join(tmpDir, "work");
  execSync(`git clone ${remoteDir} work`, { cwd: tmpDir, stdio: "pipe" });
  // A session works on its own branch, never on the default one — the pushing
  // paths now refuse that (docs/312-base-branch-push-protection req 7), so a
  // fixture left on `main` would be testing a shape no session reaches.
  execSync(`git checkout -b ${SESSION_BRANCH} && git push -u origin ${SESSION_BRANCH}`, {
    cwd: workDir, stdio: "pipe", shell: "/bin/bash",
  });
});

afterEach(() => {
  if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
  else delete process.env.GIT_CONFIG_GLOBAL;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Stops `command` on a conflict between two branches that change the same line. */
function stopOnConflict(command: "merge" | "rebase"): void {
  execSync("git checkout -b side", { cwd: workDir, stdio: "pipe" });
  fs.writeFileSync(path.join(workDir, "README.md"), "side");
  execSync("git commit -am side", { cwd: workDir, stdio: "pipe" });
  execSync(`git checkout ${SESSION_BRANCH}`, { cwd: workDir, stdio: "pipe" });
  fs.writeFileSync(path.join(workDir, "README.md"), "session");
  execSync("git commit -am session", { cwd: workDir, stdio: "pipe" });
  execSync(`git ${command} side || true`, { cwd: workDir, stdio: "pipe", shell: "/bin/bash" });
}

describe("ensureCheckoutDurable", () => {
  it("is durable when the tree is clean and the tip is on origin", async () => {
    const result = await ensureCheckoutDurable(new GitManager(workDir), "test");
    expect(result.state).toBe("durable");
  });

  it("names the commit it verified, not one that a fetch brings meanwhile", async () => {
    const git = new GitManager(workDir);
    const verified = await git.getHeadHash();
    const read = git.getRefHash.bind(git);
    let reads = 0;
    git.getRefHash = async (ref) => (reads++ === 0 ? read(ref) : "b".repeat(40));

    expect(await ensureCheckoutDurable(git, "test")).toEqual({
      state: "durable", published: { branch: SESSION_BRANCH, sha: verified },
    });
  });

  it("commits uncommitted work and pushes it", async () => {
    fs.writeFileSync(path.join(workDir, "new.txt"), "work");

    const result = await ensureCheckoutDurable(new GitManager(workDir), "test commit");

    expect(result.state).toBe("durable");
    const remoteFiles = execSync(`git ls-tree -r --name-only refs/heads/${SESSION_BRANCH}`, { cwd: remoteDir }).toString();
    expect(remoteFiles).toContain("new.txt");
  });

  it("reports blocked-by-push when the branch cannot reach the remote", async () => {
    fs.writeFileSync(path.join(workDir, "new.txt"), "work");
    execSync("git add -A && git commit -m local", { cwd: workDir, stdio: "pipe" });
    fs.rmSync(remoteDir, { recursive: true, force: true });

    const result = await ensureCheckoutDurable(new GitManager(workDir), "test");

    expect(result).toMatchObject({ state: "blocked-by-push", cause: "push-failed" });
  });

  /**
   * Refusing keeps the checkout instead of deleting it, so the commits survive
   * locally. Publishing them would put them on the base under no pull request,
   * and on a stale clone that push is the incident this feature exists for.
   */
  it("refuses to make a checkout durable by pushing the default branch", async () => {
    execSync("git checkout main", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workDir, "new.txt"), "work");
    execSync("git add -A && git commit -m local", { cwd: workDir, stdio: "pipe" });
    const remoteMain = execSync("git rev-parse refs/heads/main", { cwd: remoteDir }).toString();

    const result = await ensureCheckoutDurable(new GitManager(workDir), "test");

    expect(result).toMatchObject({ state: "blocked-by-push", cause: "shared-branch" });
    expect(execSync("git rev-parse refs/heads/main", { cwd: remoteDir }).toString()).toBe(remoteMain);
  });

  it("refuses to make a checkout durable by pushing a branch that is not the session's own", async () => {
    execSync("git branch stable main", { cwd: remoteDir, stdio: "pipe" });
    execSync("git fetch && git checkout stable", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workDir, "new.txt"), "new");

    const result = await ensureCheckoutDurable(new GitManager(workDir), "test", SESSION_BRANCH);

    expect(result).toMatchObject({ state: "blocked-by-push", cause: "shared-branch" });
    expect(execSync("git rev-parse stable", { cwd: remoteDir }).toString())
      .toBe(execSync("git rev-parse main", { cwd: remoteDir }).toString());
  });

  it("keeps the checkout while another branch holds commits that were not pushed", async () => {
    execSync("git branch stable main", { cwd: remoteDir, stdio: "pipe" });
    execSync(`git fetch && git checkout stable && git commit --allow-empty -m kept && git checkout ${SESSION_BRANCH}`, {
      cwd: workDir, stdio: "pipe",
    });
    const git = new GitManager(workDir);

    expect(await ensureCheckoutDurable(git, "test", SESSION_BRANCH)).toMatchObject({
      state: "blocked-by-push", cause: "shared-branch", message: expect.stringContaining("`stable`"),
    });

    execSync("git push origin stable", { cwd: workDir, stdio: "pipe" });
    expect((await ensureCheckoutDurable(git, "test", SESSION_BRANCH)).state).toBe("durable");
  });

  it("keeps commits refused on a branch that was never fetched, after the session leaves it", async () => {
    execSync("git branch stable main", { cwd: remoteDir, stdio: "pipe" });
    execSync("git checkout -b stable main && git commit --allow-empty -m kept", { cwd: workDir, stdio: "pipe" });
    const git = new GitManager(workDir);
    expect(await pushToOrigin(git, SESSION_BRANCH)).toBeNull();
    execSync(`git checkout ${SESSION_BRANCH}`, { cwd: workDir, stdio: "pipe" });

    expect((await ensureCheckoutDurable(git, "test", SESSION_BRANCH)).state).toBe("blocked-by-push");
  });

  it("keeps commits on a shared branch that was never fetched, because the remote was unreachable", async () => {
    execSync("git branch stable main", { cwd: remoteDir, stdio: "pipe" });
    execSync("git checkout -b stable main && git commit --allow-empty -m kept", { cwd: workDir, stdio: "pipe" });
    const git = new GitManager(workDir);
    const awayDir = `${remoteDir}.away`;
    fs.renameSync(remoteDir, awayDir);
    await expect(pushToOrigin(git, SESSION_BRANCH)).rejects.toThrow("does not appear to be a git repository");
    execSync(`git checkout ${SESSION_BRANCH}`, { cwd: workDir, stdio: "pipe" });

    expect(await ensureCheckoutDurable(git, "test", SESSION_BRANCH)).toMatchObject({
      state: "blocked-by-push", cause: "push-failed",
    });

    fs.renameSync(awayDir, remoteDir);
    expect(await ensureCheckoutDurable(git, "test", SESSION_BRANCH)).toMatchObject({
      state: "blocked-by-push", cause: "shared-branch", message: expect.stringContaining("`stable`"),
    });

    execSync("git push origin stable", { cwd: workDir, stdio: "pipe" });
    expect((await ensureCheckoutDurable(git, "test", SESSION_BRANCH)).state).toBe("durable");
  });

  it("does not keep a checkout for a leftover local branch that the remote does not have", async () => {
    execSync(`git checkout -b leftover && git commit --allow-empty -m old && git checkout ${SESSION_BRANCH}`, {
      cwd: workDir, stdio: "pipe",
    });

    expect((await ensureCheckoutDurable(new GitManager(workDir), "test", SESSION_BRANCH)).state).toBe("durable");
  });

  it("does not ask the remote about a leftover branch without commits of its own", async () => {
    execSync("git branch leftover", { cwd: workDir, stdio: "pipe" });
    fs.rmSync(remoteDir, { recursive: true, force: true });

    expect((await ensureCheckoutDurable(new GitManager(workDir), "test", SESSION_BRANCH)).state).toBe("durable");
  });

  it("reports blocked-by-push for a detached HEAD, whose commits belong to no branch", async () => {
    execSync("git checkout --detach HEAD", { cwd: workDir, stdio: "pipe" });

    const result = await ensureCheckoutDurable(new GitManager(workDir), "test");

    expect(result).toEqual({ state: "blocked-by-push", cause: "detached-head" });
  });

  it("reports blocked-by-dirty while a conflicted merge is unresolved", async () => {
    stopOnConflict("merge");

    const result = await ensureCheckoutDurable(new GitManager(workDir), "test");

    expect(result.state).toBe("blocked-by-dirty");
  });
});

/**
 * docs/298-broken-workspace-visibility — the same question asked without repairing
 * anything, so session activation can ask it about a checkout the user is sitting in.
 */
describe("inspectCheckoutBlock", () => {
  it("reports nothing for a clean, readable tree", async () => {
    expect(await inspectCheckoutBlock(new GitManager(workDir))).toBeNull();
  });

  it("reports nothing for an ordinary dirty tree — uncommitted work is not a block", async () => {
    fs.writeFileSync(path.join(workDir, "new.txt"), "work");

    expect(await inspectCheckoutBlock(new GitManager(workDir))).toBeNull();
  });

  it("reports conflict for the incident's shape: a tree stopped mid-rebase", async () => {
    stopOnConflict("rebase");

    expect(await inspectCheckoutBlock(new GitManager(workDir))).toMatchObject({
      kind: "conflict",
      rebaseInProgress: true,
    });
  });

  it("reports conflict, naming the unmerged paths, for an unresolved merge", async () => {
    stopOnConflict("merge");

    expect(await inspectCheckoutBlock(new GitManager(workDir))).toEqual({
      kind: "conflict",
      conflictedFiles: ["README.md"],
      rebaseInProgress: false,
    });
  });

  it("reports unreadable for a tree git cannot read in full", async () => {
    const hidden = path.join(workDir, "pgdata");
    fs.mkdirSync(hidden);
    fs.writeFileSync(path.join(hidden, "PG_VERSION"), "14\n");
    execSync("git add -A && git commit -m pgdata", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(hidden, "PG_VERSION"), "15\n");
    fs.chmodSync(hidden, 0o000);
    try {
      expect(await inspectCheckoutBlock(new GitManager(workDir))).toEqual({
        kind: "unreadable",
        unreadable: { kind: "omitted", detail: "pgdata/" },
      });
    } finally {
      fs.chmodSync(hidden, 0o755);
    }
  });

  /**
   * The constraint that matters most: activation runs this merely because the user
   * opened a tab, so committing or pushing their work here would be a data-handling
   * bug, not a slow path. The dangerous shape is the ORDINARY DIRTY tree — the one
   * `ensureCheckoutDurable` would commit and push — which this classifies as no
   * block at all, so a regression there would be invisible to a conflict fixture.
   */
  it("leaves an ordinary dirty tree exactly as it found it", async () => {
    fs.writeFileSync(path.join(workDir, "README.md"), "edited but not committed");
    fs.writeFileSync(path.join(workDir, "untracked.txt"), "never staged");
    const head = execSync("git rev-parse HEAD", { cwd: workDir }).toString();
    const remoteHead = execSync(`git rev-parse refs/heads/${SESSION_BRANCH}`, { cwd: remoteDir }).toString();
    const porcelain = execSync("git status --porcelain", { cwd: workDir }).toString();

    expect(await inspectCheckoutBlock(new GitManager(workDir))).toBeNull();

    expect(execSync("git rev-parse HEAD", { cwd: workDir }).toString()).toBe(head);
    expect(execSync(`git rev-parse refs/heads/${SESSION_BRANCH}`, { cwd: remoteDir }).toString()).toBe(remoteHead);
    expect(execSync("git status --porcelain", { cwd: workDir }).toString()).toBe(porcelain);
    expect(fs.readFileSync(path.join(workDir, "README.md"), "utf8")).toBe("edited but not committed");
    expect(fs.readFileSync(path.join(workDir, "untracked.txt"), "utf8")).toBe("never staged");
  });

  it.each([
    ["a clean tree", { clean: true, conflictedFiles: [] as string[] }],
    ["an ordinary dirty tree", { clean: false, conflictedFiles: [] as string[] }],
    ["a conflicted tree", { clean: false, conflictedFiles: ["a.txt"] }],
  ])("calls no mutating git command for %s", async (_label, tree) => {
    const calls: string[] = [];
    const record = (name: string) => () => {
      calls.push(name);
      return Promise.resolve();
    };
    const git = {
      inspectWorkingTree: () => Promise.resolve({ ...tree, unreadable: null }),
      isRebaseInProgress: () => Promise.resolve(false),
      isMergeOrSequencerInProgress: () => Promise.resolve(false),
      autoCommit: record("autoCommit"),
      commit: record("commit"),
      add: record("add"),
      push: record("push"),
      reset: record("reset"),
    } as unknown as GitManager;

    await inspectCheckoutBlock(git);

    expect(calls).toEqual([]);
  });
});
