import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { GitManager } from "./git.js";
import { initGlobalGitConfig, setGitIdentity } from "../orchestrator/git-config.js";

async function setupRepoWithRemote(tmpDir: string) {
  const bareDir = path.join(tmpDir, "bare.git");
  const workDir = path.join(tmpDir, "work");
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  execSync("git init --bare -b main", { cwd: bareDir, stdio: "pipe" });

  execSync(`git clone ${bareDir} .`, { cwd: workDir, stdio: "pipe" });

  fs.writeFileSync(path.join(workDir, "initial.txt"), "initial content\n");
  execSync("git add -A && git commit -m 'Initial commit'", { cwd: workDir, stdio: "pipe" });
  execSync("git push", { cwd: workDir, stdio: "pipe" });

  const git = new GitManager(workDir);
  return { bareDir, workDir, git };
}

async function createDivergence(bareDir: string, workDir: string) {
  execSync("git checkout -b feature-branch", { cwd: workDir, stdio: "pipe" });

  fs.writeFileSync(path.join(workDir, "feature.txt"), "feature content\n");
  execSync("git add -A && git commit -m 'Feature commit'", { cwd: workDir, stdio: "pipe" });
  execSync("git push -u origin feature-branch", { cwd: workDir, stdio: "pipe" });

  const tempClone = path.join(path.dirname(workDir), "temp-clone");
  fs.mkdirSync(tempClone, { recursive: true });
  execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
  execSync("git checkout main", { cwd: tempClone, stdio: "pipe" });
  fs.writeFileSync(path.join(tempClone, "upstream.txt"), "upstream content\n");
  execSync("git add -A && git commit -m 'Upstream commit'", { cwd: tempClone, stdio: "pipe" });
  execSync("git push", { cwd: tempClone, stdio: "pipe" });
  fs.rmSync(tempClone, { recursive: true, force: true });

  execSync("git fetch origin", { cwd: workDir, stdio: "pipe" });

  return "feature-branch";
}

describe("GitManager: rebase operations", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-git-rebase-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("isAncestor returns true when ref is an ancestor", async () => {
    const { git, workDir } = await setupRepoWithRemote(tmpDir);
    const firstHash = execSync("git rev-parse HEAD", { cwd: workDir, encoding: "utf-8" }).trim();

    fs.writeFileSync(path.join(workDir, "second.txt"), "second\n");
    execSync("git add -A && git commit -m 'Second commit'", { cwd: workDir, stdio: "pipe" });

    expect(await git.isAncestor(firstHash, "HEAD")).toBe(true);
  });

  it("isAncestor returns false when ref is not an ancestor", async () => {
    const { git, workDir, bareDir } = await setupRepoWithRemote(tmpDir);

    execSync("git checkout -b diverged-branch", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workDir, "diverged.txt"), "diverged\n");
    execSync("git add -A && git commit -m 'Diverged commit'", { cwd: workDir, stdio: "pipe" });

    const tempClone = path.join(tmpDir, "temp-ancestor");
    fs.mkdirSync(tempClone, { recursive: true });
    execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
    fs.writeFileSync(path.join(tempClone, "main-only.txt"), "main only\n");
    execSync("git add -A && git commit -m 'Main only commit'", { cwd: tempClone, stdio: "pipe" });
    execSync("git push", { cwd: tempClone, stdio: "pipe" });
    fs.rmSync(tempClone, { recursive: true, force: true });

    execSync("git fetch origin", { cwd: workDir, stdio: "pipe" });

    const originMainHash = execSync("git rev-parse origin/main", { cwd: workDir, encoding: "utf-8" }).trim();
    const headHash = execSync("git rev-parse HEAD", { cwd: workDir, encoding: "utf-8" }).trim();
    expect(originMainHash).not.toBe(headHash);

    expect(await git.isAncestor(originMainHash, "HEAD")).toBe(false);
  });

  it("clean rebase onto updated base — no conflicts", async () => {
    const { git, workDir, bareDir } = await setupRepoWithRemote(tmpDir);
    await createDivergence(bareDir, workDir);

    const result = await git.rebase("origin/main");
    expect(result.status).toBe("clean");

    const log = execSync("git log --oneline", { cwd: workDir, encoding: "utf-8" });
    expect(log).toContain("Feature commit");
    expect(log).toContain("Upstream commit");

    expect(fs.existsSync(path.join(workDir, "feature.txt"))).toBe(true);
    expect(fs.existsSync(path.join(workDir, "upstream.txt"))).toBe(true);
  });

  it("rebase with conflicts returns conflict file list with markers", async () => {
    const { git, workDir, bareDir } = await setupRepoWithRemote(tmpDir);

    execSync("git checkout -b feature-branch", { cwd: workDir, stdio: "pipe" });

    fs.writeFileSync(path.join(workDir, "initial.txt"), "feature version\n");
    execSync("git add -A && git commit -m 'Feature change'", { cwd: workDir, stdio: "pipe" });

    const tempClone = path.join(tmpDir, "temp-clone2");
    fs.mkdirSync(tempClone, { recursive: true });
    execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
    fs.writeFileSync(path.join(tempClone, "initial.txt"), "upstream version\n");
    execSync("git add -A && git commit -m 'Upstream change'", { cwd: tempClone, stdio: "pipe" });
    execSync("git push", { cwd: tempClone, stdio: "pipe" });
    fs.rmSync(tempClone, { recursive: true, force: true });

    execSync("git fetch origin", { cwd: workDir, stdio: "pipe" });

    const result = await git.rebase("origin/main");
    expect(result.status).toBe("conflicts");
    if (result.status === "conflicts") {
      expect(result.conflicts.length).toBeGreaterThan(0);
      expect(result.conflicts[0].path).toBe("initial.txt");
      expect(result.conflicts[0].content).toContain("<<<<<<<");
      expect(result.conflicts[0].content).toContain(">>>>>>>");
    }
  });

  it("reports a file that both sides renamed to different names, and can continue", async () => {
    const { workDir, git } = await setupRepoWithRemote(tmpDir);
    const run = (command: string): void => { execSync(command, { cwd: workDir, stdio: "pipe" }); };
    run("git checkout -b session && git mv initial.txt session-name.txt && git commit -m session");
    run("git checkout main && git mv initial.txt main-name.txt && git commit -m main && git checkout session");

    const result = await git.rebase("main");

    expect(result.status).toBe("conflicts");
    const conflicts = result.status === "conflicts" ? result.conflicts : [];
    expect(conflicts.map((c) => c.path).sort()).toEqual(["initial.txt", "main-name.txt", "session-name.txt"]);
    expect(conflicts.find((c) => c.path === "initial.txt")?.content).toBe("");
    fs.rmSync(path.join(workDir, "main-name.txt"));
    run("git add -A");
    expect(await git.rebaseContinue()).toEqual({ status: "clean" });
    expect(fs.readdirSync(workDir)).toContain("session-name.txt");
  });

  it("stops in the same way at a later commit of the rebase", async () => {
    const { workDir, git } = await setupRepoWithRemote(tmpDir);
    const run = (command: string): void => { execSync(command, { cwd: workDir, stdio: "pipe" }); };
    run("echo a > other.txt && git add -A && git commit -m other");
    run("git checkout -b session && echo session > other.txt && git commit -am first");
    run("git mv initial.txt session-name.txt && git commit -m second");
    run("git checkout main && echo main > other.txt && git mv initial.txt main-name.txt && git commit -am main && git checkout session");

    expect((await git.rebase("main")).status).toBe("conflicts");
    run("echo merged > other.txt && git add -A");
    const next = await git.rebaseContinue();
    expect(next.status === "conflicts" && next.conflicts.map((c) => c.path)).toContain("initial.txt");
  });

  it("gives no content for a conflicted link that leaves the checkout", async () => {
    const { git, workDir, bareDir } = await setupRepoWithRemote(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "one"), "outside one");
    fs.writeFileSync(path.join(tmpDir, "two"), "outside two");
    execSync("git checkout -b feature-branch", { cwd: workDir, stdio: "pipe" });
    fs.symlinkSync("../one", path.join(workDir, "link"));
    execSync("git add -A && git commit -m 'Feature link'", { cwd: workDir, stdio: "pipe" });

    const tempClone = path.join(tmpDir, "temp-clone-link");
    execSync(`git clone ${bareDir} ${tempClone}`, { stdio: "pipe" });
    fs.symlinkSync("../two", path.join(tempClone, "link"));
    execSync("git add -A && git commit -m 'Upstream link' && git push", { cwd: tempClone, stdio: "pipe" });
    execSync("git fetch origin", { cwd: workDir, stdio: "pipe" });

    const result = await git.rebase("origin/main");
    expect(result).toMatchObject({ status: "conflicts", conflicts: [{ path: "link", content: "" }] });
  });

  it("rebase continue after resolution completes cleanly", async () => {
    const { git, workDir, bareDir } = await setupRepoWithRemote(tmpDir);

    execSync("git checkout -b feature-branch", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workDir, "initial.txt"), "feature version\n");
    execSync("git add -A && git commit -m 'Feature change'", { cwd: workDir, stdio: "pipe" });

    const tempClone = path.join(tmpDir, "temp-clone3");
    fs.mkdirSync(tempClone, { recursive: true });
    execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
    fs.writeFileSync(path.join(tempClone, "initial.txt"), "upstream version\n");
    execSync("git add -A && git commit -m 'Upstream change'", { cwd: tempClone, stdio: "pipe" });
    execSync("git push", { cwd: tempClone, stdio: "pipe" });
    fs.rmSync(tempClone, { recursive: true, force: true });

    execSync("git fetch origin", { cwd: workDir, stdio: "pipe" });

    const result = await git.rebase("origin/main");
    expect(result.status).toBe("conflicts");

    fs.writeFileSync(path.join(workDir, "initial.txt"), "resolved version\n");
    await git.stageAll();

    const continueResult = await git.rebaseContinue();
    expect(continueResult.status).toBe("clean");

    const content = fs.readFileSync(path.join(workDir, "initial.txt"), "utf-8");
    expect(content).toBe("resolved version\n");
  });

  it("rebase abort restores pre-rebase state", async () => {
    const { git, workDir, bareDir } = await setupRepoWithRemote(tmpDir);

    execSync("git checkout -b feature-branch", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workDir, "initial.txt"), "feature version\n");
    execSync("git add -A && git commit -m 'Feature change'", { cwd: workDir, stdio: "pipe" });
    const preRebaseHash = execSync("git rev-parse HEAD", { cwd: workDir, encoding: "utf-8" }).trim();

    const tempClone = path.join(tmpDir, "temp-clone4");
    fs.mkdirSync(tempClone, { recursive: true });
    execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
    fs.writeFileSync(path.join(tempClone, "initial.txt"), "upstream version\n");
    execSync("git add -A && git commit -m 'Upstream change'", { cwd: tempClone, stdio: "pipe" });
    execSync("git push", { cwd: tempClone, stdio: "pipe" });
    fs.rmSync(tempClone, { recursive: true, force: true });

    execSync("git fetch origin", { cwd: workDir, stdio: "pipe" });

    const result = await git.rebase("origin/main");
    expect(result.status).toBe("conflicts");

    await git.rebaseAbort();

    const currentHash = execSync("git rev-parse HEAD", { cwd: workDir, encoding: "utf-8" }).trim();
    expect(currentHash).toBe(preRebaseHash);

    const content = fs.readFileSync(path.join(workDir, "initial.txt"), "utf-8");
    expect(content).toBe("feature version\n");
  });

  it("isRebaseInProgress returns true during rebase", async () => {
    const { git, workDir, bareDir } = await setupRepoWithRemote(tmpDir);

    execSync("git checkout -b feature-branch", { cwd: workDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workDir, "initial.txt"), "feature version\n");
    execSync("git add -A && git commit -m 'Feature change'", { cwd: workDir, stdio: "pipe" });

    const tempClone = path.join(tmpDir, "temp-clone5");
    fs.mkdirSync(tempClone, { recursive: true });
    execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
    fs.writeFileSync(path.join(tempClone, "initial.txt"), "upstream version\n");
    execSync("git add -A && git commit -m 'Upstream change'", { cwd: tempClone, stdio: "pipe" });
    execSync("git push", { cwd: tempClone, stdio: "pipe" });
    fs.rmSync(tempClone, { recursive: true, force: true });

    execSync("git fetch origin", { cwd: workDir, stdio: "pipe" });

    expect(await git.isRebaseInProgress()).toBe(false);

    await git.rebase("origin/main");

    expect(await git.isRebaseInProgress()).toBe(true);

    await git.rebaseAbort();

    expect(await git.isRebaseInProgress()).toBe(false);
  });

  it("rebaseInProgressState says unknown, not \"no\", when git cannot read the repository", async () => {
    const notARepo = path.join(tmpDir, "not-a-repo");
    fs.mkdirSync(notARepo);
    const git = new GitManager(notARepo);

    expect(await git.rebaseInProgressState()).toBeNull();
    expect(await git.isRebaseInProgress()).toBe(false);
  });

  it("force push with lease succeeds after rebase", async () => {
    const { git, workDir, bareDir } = await setupRepoWithRemote(tmpDir);
    await createDivergence(bareDir, workDir);

    const result = await git.rebase("origin/main");
    expect(result.status).toBe("clean");

    const msg = await git.forcePush();
    expect(msg).toContain("Force pushed to origin/");
  });

  it("fetch updates remote tracking branches", async () => {
    const { git, workDir, bareDir } = await setupRepoWithRemote(tmpDir);

    const tempClone = path.join(tmpDir, "temp-clone6");
    fs.mkdirSync(tempClone, { recursive: true });
    execSync(`git clone ${bareDir} .`, { cwd: tempClone, stdio: "pipe" });
    fs.writeFileSync(path.join(tempClone, "new.txt"), "new content\n");
    execSync("git add -A && git commit -m 'New commit'", { cwd: tempClone, stdio: "pipe" });
    execSync("git push", { cwd: tempClone, stdio: "pipe" });
    fs.rmSync(tempClone, { recursive: true, force: true });

    const beforeFetch = execSync("git rev-parse origin/main", { cwd: workDir, encoding: "utf-8" }).trim();

    await git.fetch();

    const afterFetch = execSync("git rev-parse origin/main", { cwd: workDir, encoding: "utf-8" }).trim();
    expect(afterFetch).not.toBe(beforeFetch);
  });
});
