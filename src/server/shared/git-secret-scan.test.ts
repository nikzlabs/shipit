import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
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

  it("force-pushes that rebase when another remote branch still holds the original commit", async () => {
    await commit("fixture.txt", `${FAKE_PAT}\n`, "fixture");
    await simpleGit(workspace).push(["-u", "origin", BRANCH]);
    await simpleGit(workspace).push("origin", `${BRANCH}:shipit/stacked`);
    await simpleGit(workspace).fetch("origin");
    await simpleGit(workspace).checkout("main");
    await commit("base.txt", "base\n", "base moves");
    await git.push("origin", "main");
    await simpleGit(workspace).checkout(BRANCH);
    await simpleGit(workspace).rebase(["main"]);

    expect(await git.scanUnpublishedCommits(BRANCH)).toEqual([]);
  });

  it.each(["push", "forcePush"] as const)("%s refuses a branch with a secret in an earlier commit message", async (method) => {
    await commit("a.txt", "a\n", `first\n\ncalled with ${FAKE_PAT}`);
    await commit("b.txt", "b\n", "second");

    let refusal: unknown;
    try {
      await git[method]("origin", BRANCH);
    } catch (err) {
      refusal = err;
    }

    expect(refusal).toBeInstanceOf(SecretPushRefusedError);
    expect((refusal as SecretPushRefusedError).findings).toMatchObject([{ rule: "github-pat", file: "(commit message)" }]);
    expect((refusal as Error).message).not.toContain(FAKE_PAT);
    expect(await remoteHas(BRANCH)).toBe(false);
  });

  it("names each commit whose message holds a secret, whatever log encoding is configured", async () => {
    await commit("a.txt", "a\n", `first ${FAKE_PAT}`);
    const first = await git.getHeadHash();
    await commit("b.txt", "b\n", `second ${FAKE_PAT}`);
    const second = await git.getHeadHash();
    await simpleGit(workspace).addConfig("i18n.logOutputEncoding", "UTF-16LE");

    const findings = await git.scanUnpublishedCommits(BRANCH);

    expect(findings).toHaveLength(2);
    expect(findings[0].description).toContain(second!.slice(0, 12));
    expect(findings[1].description).toContain(first!.slice(0, 12));
  });

  it("refuses the push when the messages could not be read in full", async () => {
    await commit("a.txt", "a\n", "clean");
    const raw = (git as unknown as { git: { raw: (args: string[]) => Promise<string> } }).git;
    const read = raw.raw.bind(raw);
    vi.spyOn(raw, "raw").mockImplementation(async (args) => {
      const out = await read(args);
      return args.includes("--no-patch") ? out.slice(0, out.lastIndexOf("\0")) : out;
    });
    await expect(git.push("origin", BRANCH)).rejects.toThrow(/Could not read the messages/);
    expect(await remoteHas(BRANCH)).toBe(false);
  });

  it("pushes a commit whose message line carries the allow marker", async () => {
    await commit("a.txt", "a\n", `first\n\nsample ${FAKE_PAT} gitleaks:allow`);
    await git.push("origin", BRANCH);
    expect(await remoteHas(BRANCH)).toBe(true);
  });

  it("scans the message of a merge and of an empty commit", async () => {
    await commit("a.txt", "a\n", "branch side");
    await simpleGit(workspace).checkout("main");
    await commit("b.txt", "b\n", "base side");
    await simpleGit(workspace).checkout(BRANCH);
    await simpleGit(workspace).raw(["merge", "--no-ff", "-m", `merge ${FAKE_PAT}`, "main"]);
    expect(await git.scanUnpublishedCommits(BRANCH)).toMatchObject([{ file: "(commit message)" }]);

    await simpleGit(workspace).reset(["--hard", "HEAD~1"]);
    expect(await git.scanUnpublishedCommits(BRANCH)).toEqual([]);
    await simpleGit(workspace).raw(["commit", "--allow-empty", "-m", `empty ${FAKE_PAT}`]);
    expect(await git.scanUnpublishedCommits(BRANCH)).toMatchObject([{ file: "(commit message)" }]);
  });

  it("accepts a published message after a rebase, but scans one that was changed", async () => {
    await commit("a.txt", "a\n", `published ${FAKE_PAT}`);
    await simpleGit(workspace).push(["-u", "origin", BRANCH]);
    await simpleGit(workspace).checkout("main");
    await commit("base.txt", "base\n", "base moves");
    await git.push("origin", "main");
    await simpleGit(workspace).checkout(BRANCH);
    await simpleGit(workspace).rebase(["main"]);
    expect(await git.scanUnpublishedCommits(BRANCH)).toEqual([]);

    await simpleGit(workspace).raw(["commit", "--amend", "-m", `reworded ${FAKE_PAT}`]);
    expect(await git.scanUnpublishedCommits(BRANCH)).toMatchObject([{ file: "(commit message)" }]);
  });

  it("takes from a merge only what neither side holds", async () => {
    await commit("shared.txt", "one\n", "branch side");
    await simpleGit(workspace).checkout("main");
    await commit("shared.txt", `${FAKE_PAT}\n`, "base side");
    await simpleGit(workspace).push("origin", "main");
    await simpleGit(workspace).checkout(BRANCH);

    await git.mergeOverride("main");
    expect(await git.scanUnpublishedCommits(BRANCH)).toEqual([]);

    await simpleGit(workspace).reset(["--hard", "HEAD~1"]);
    await expect(simpleGit(workspace).merge(["main"])).rejects.toThrow();
    fs.writeFileSync(path.join(workspace, "shared.txt"), `merged ${FAKE_PAT}x\n`);
    await simpleGit(workspace).add("-A").commit("resolve");
    expect(await git.scanUnpublishedCommits(BRANCH)).toMatchObject([{ file: "shared.txt", line: 1 }]);
  });

  it("refuses a release tag on a commit that would publish a secret", async () => {
    await commit("config.ts", `const t = "${FAKE_PAT}";\n`, "add");
    await expect(git.createAndPushTag("v1.0.0-rc.1", "rc")).rejects.toBeInstanceOf(SecretPushRefusedError);
    expect(await simpleGit(workspace).tags()).toMatchObject({ all: [] });

    await git.createAndPushTag("v1.0.0-rc.1", "rc", "origin", "origin/main");
    expect(await simpleGit(workspace).listRemote(["--tags", "origin"])).toContain("v1.0.0-rc.1");
  });

  it("publishes the scanned commit, not one made during the scan, and records the upstream", async () => {
    await commit("a.txt", "a\n", "clean");
    const scanned = await git.getHeadHash();
    const scan = git.scanUnpublishedCommits.bind(git);
    vi.spyOn(git, "scanUnpublishedCommits").mockImplementation(async (...args) => {
      const findings = await scan(...args);
      await commit("b.txt", "b\n", "made during the scan");
      return findings;
    });

    await git.push("origin", BRANCH);

    expect(await git.getRefHash(`refs/remotes/origin/${BRANCH}`)).toBe(scanned);
    expect(await git.aheadBehind("@{upstream}")).toEqual({ ahead: 1, behind: 0 });
  });

  it("does not push a branch below the name in place of a missing branch", async () => {
    await simpleGit(workspace).raw(["branch", "topic/sub"]);
    await expect(git.push("origin", "topic")).rejects.toThrow(/src refspec/);
    expect(await remoteHas("topic")).toBe(false);
  });

  it("refuses a rewinding force-push also when a tag has the branch's name", async () => {
    await commit("a.txt", "a\n", "first");
    await commit("b.txt", "b\n", "second");
    await git.push("origin", BRANCH);
    await simpleGit(workspace).raw(["tag", BRANCH, "HEAD"]);
    await simpleGit(workspace).reset(["--hard", "HEAD~1"]);
    await expect(git.forcePush("origin", BRANCH)).rejects.toThrow();
    expect((await simpleGit(workspace).listRemote(["origin", `refs/heads/${BRANCH}`])).split("\t")[0])
      .toBe(await git.getRefHash(`refs/tags/${BRANCH}`));
  });

  it("does not push a tag in place of a missing branch", async () => {
    await simpleGit(workspace).raw(["tag", "shipit/tagged"]);
    await expect(git.push("origin", "shipit/tagged")).rejects.toThrow(/src refspec/);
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
