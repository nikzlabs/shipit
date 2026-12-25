import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { simpleGit } from "simple-git";
import { GitManager, SecretPushRefusedError } from "./git.js";
import { initGlobalGitConfig, setGitIdentity } from "../orchestrator/git-config.js";

// Synthetic credential; this test file is allowlisted in secret-scan.ts.
const FAKE_PAT = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

describe("GitManager push — docs/213 secret-scan guard on unpublished commits", () => {
  const BRANCH = "shipit/work";
  let tmpDir: string;
  let workspace: string;
  let git: GitManager;
  let origGitConfigGlobal: string | undefined;

  const commit = async (file: string, content: string, message: string): Promise<void> => {
    fs.writeFileSync(path.join(workspace, file), content);
    await simpleGit(workspace).add("-A").commit(message);
  };
  const remoteHas = async (branch: string): Promise<boolean> =>
    (await simpleGit(workspace).listRemote(["origin", `refs/heads/${branch}`])).trim() !== "";

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-git-secret-push-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    initGlobalGitConfig(tmpDir);
    setGitIdentity("Test", "test@test.com");
    workspace = path.join(tmpDir, "workspace");
    const remote = path.join(tmpDir, "remote.git");
    fs.mkdirSync(workspace);
    await simpleGit().raw(["init", "--bare", "-b", "main", remote]);
    git = new GitManager(workspace);
    await git.init();
    await simpleGit(workspace).addConfig("user.name", "Test").addConfig("user.email", "test@test.com");
    await git.addRemote("origin", remote);
    await git.push("origin", "main");
    await simpleGit(workspace).checkoutLocalBranch(BRANCH);
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each(["push", "forcePush"] as const)("%s refuses a branch whose history adds a secret", async (method) => {
    await commit("config.ts", `const t = "${FAKE_PAT}";\n`, "add");
    await commit("config.ts", "const t = process.env.T;\n", "clean");

    let refusal: unknown;
    try {
      await git[method]("origin", BRANCH);
    } catch (err) {
      refusal = err;
    }

    expect(refusal).toBeInstanceOf(SecretPushRefusedError);
    expect((refusal as Error).message).toContain("config.ts:1");
    expect((refusal as Error).message).not.toContain(FAKE_PAT);
    expect(await remoteHas(BRANCH)).toBe(false);
  });

  it("pushes a commit whose line carries the allow marker", async () => {
    await commit("config.ts", `const t = "${FAKE_PAT}"; // gitleaks:allow\n`, "add");
    await git.push("origin", BRANCH);
    expect(await remoteHas(BRANCH)).toBe(true);
  });

  it("force-pushes a rebase of a commit that the remote branch already holds", async () => {
    await commit("fixture.txt", `${FAKE_PAT}\n`, "fixture");
    await simpleGit(workspace).push(["-u", "origin", BRANCH]);
    await simpleGit(workspace).checkout("main");
    await commit("base.txt", "base\n", "base moves");
    await git.push("origin", "main");
    await simpleGit(workspace).checkout(BRANCH);
    await simpleGit(workspace).rebase(["main"]);

    await git.forcePush("origin", BRANCH);

    expect(await git.getRefHash(`refs/remotes/origin/${BRANCH}`)).toBe(await git.getHeadHash());
  });

  it("still leaves an unknown branch to git's own error", async () => {
    await expect(git.push("origin", "shipit/none")).rejects.toThrow(/src refspec/);
  });
});

describe("GitManager.autoCommit — docs/213 secret-scan guard", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-git-secret-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    initGlobalGitConfig(tmpDir);
    setGitIdentity("Test", "test@test.com");
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuses the commit when a staged file contains a secret, leaving the tree intact", async () => {
    const git = new GitManager(tmpDir);
    await git.init();
    const headBefore = await git.getHeadHash();

    const file = path.join(tmpDir, "config.ts");
    fs.writeFileSync(file, `export const TOKEN = "${FAKE_PAT}";\n`);

    const result = await git.autoCommit("add config");

    expect(result.commitHash).toBeNull();
    expect(result.secretFindings).toHaveLength(1);
    expect(result.secretFindings[0].rule).toBe("github-pat");
    expect(result.secretFindings[0].file).toBe("config.ts");
    expect(await git.getHeadHash()).toBe(headBefore);
    expect(fs.readFileSync(file, "utf-8")).toContain(FAKE_PAT);
    const staged = await simpleGit(tmpDir).diff(["--cached"]);
    expect(staged.trim()).toBe("");
  });

  it("commits normally once the secret is removed", async () => {
    const git = new GitManager(tmpDir);
    await git.init();

    const file = path.join(tmpDir, "config.ts");
    fs.writeFileSync(file, `export const TOKEN = "${FAKE_PAT}";\n`);
    const blocked = await git.autoCommit("add config");
    expect(blocked.commitHash).toBeNull();

    fs.writeFileSync(file, `export const TOKEN = process.env.TOKEN;\n`);
    const ok = await git.autoCommit("use env var");
    expect(ok.commitHash).toBeTruthy();
    expect(ok.secretFindings).toEqual([]);
  });

  it("does not block when no secret is present", async () => {
    const git = new GitManager(tmpDir);
    await git.init();
    fs.writeFileSync(path.join(tmpDir, "ok.ts"), "export const x = 1;\n");

    const result = await git.autoCommit("normal change");
    expect(result.commitHash).toBeTruthy();
    expect(result.secretFindings).toEqual([]);
  });

  it("blocks a secret in a brand-new untracked file (caught via git add -A)", async () => {
    const git = new GitManager(tmpDir);
    await git.init();
    fs.writeFileSync(path.join(tmpDir, "creds.env"), `GH_TOKEN=${FAKE_PAT}\n`);

    const result = await git.autoCommit("add creds");
    expect(result.commitHash).toBeNull();
    expect(result.secretFindings.map((f) => f.file)).toContain("creds.env");
  });

  it("scrubs a secret from the commit MESSAGE while still committing clean code", async () => {
    const git = new GitManager(tmpDir);
    await git.init();
    fs.writeFileSync(path.join(tmpDir, "ok.ts"), "export const x = 1;\n");

    const result = await git.autoCommit(`Wire up auth with ${FAKE_PAT}`);
    expect(result.commitHash).toBeTruthy();

    const log = await git.log();
    expect(log[0].message).not.toContain(FAKE_PAT);
    expect(log[0].message).toContain("[redacted");
    expect(log[0].message).toContain("Wire up auth with");
  });

  it("commitPaths refuses a path-scoped commit that introduces a secret", async () => {
    const git = new GitManager(tmpDir);
    await git.init();
    const headBefore = await git.getHeadHash();

    fs.writeFileSync(path.join(tmpDir, "skill.ts"), `export const T = "${FAKE_PAT}";\n`);
    const hash = await git.commitPaths(["skill.ts"], "Install skill");

    expect(hash).toBeNull();
    expect(await git.getHeadHash()).toBe(headBefore);
  });

  it("honors an inline gitleaks:allow override", async () => {
    const git = new GitManager(tmpDir);
    await git.init();
    fs.writeFileSync(
      path.join(tmpDir, "sample.ts"),
      `const example = "${FAKE_PAT}"; // gitleaks:allow\n`,
    );

    const result = await git.autoCommit("documented sample");
    expect(result.commitHash).toBeTruthy();
    expect(result.secretFindings).toEqual([]);
  });
});
