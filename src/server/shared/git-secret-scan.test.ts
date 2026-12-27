import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { simpleGit } from "simple-git";
import { GitManager, SecretPushRefusedError } from "./git.js";
import type { SecretFinding } from "./secret-scan.js";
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
    // Git can still run maintenance in the background after a commit.
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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

  it.each([
    ["the line itself", `++ ${FAKE_PAT}\n`, 1],
    ["a line after it", `++ b/docs/213-secret-scan-autocommit/plan.md\n${FAKE_PAT}\n`, 2],
  ])("decides per file where its content starts and ends: %s", async (_name, content, line) => {
    await commit("notes.txt", content, "notes");
    await commit("other.txt", "other\n", "next");
    await expect(git.push("origin", BRANCH)).rejects.toMatchObject({ findings: [{ file: "notes.txt", line }] });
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

  it("accepts a rebased published patch whatever the repository sets for core.bigFileThreshold", async () => {
    const filler = "filler line\n".repeat(20);
    await simpleGit(workspace).checkout("main");
    await commit("fixture.txt", filler, "base");
    await git.push("origin", "main");
    await simpleGit(workspace).checkout(BRANCH);
    await simpleGit(workspace).raw(["merge", "--ff-only", "main"]);
    await commit("fixture.txt", `${filler}${FAKE_PAT}\n`, "fixture");
    await simpleGit(workspace).push(["-u", "origin", BRANCH]);
    await simpleGit(workspace).checkout("main");
    await commit("fixture.txt", `first\n${filler}`, "base moves");
    await git.push("origin", "main");
    await simpleGit(workspace).checkout(BRANCH);
    await simpleGit(workspace).rebase(["main"]);
    await simpleGit(workspace).addConfig("core.bigFileThreshold", "32");

    expect(await git.scanUnpublishedCommits(BRANCH)).toEqual([]);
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

  it("finds the file and line in a merge that also changes a later file", async () => {
    await commit("a.txt", "one\n", "branch side");
    await commit("b.txt", "one\nsame\n", "branch side");
    await simpleGit(workspace).addConfig("diff.context", "0");
    await simpleGit(workspace).checkout("main");
    await commit("a.txt", "two\n", "base side");
    await commit("b.txt", "two\nsame\n", "base side");
    await simpleGit(workspace).push("origin", "main");
    await simpleGit(workspace).checkout(BRANCH);
    await expect(simpleGit(workspace).merge(["main"])).rejects.toThrow();
    fs.writeFileSync(path.join(workspace, "a.txt"), `+ b/docs/213-secret-scan-autocommit/plan.md\n${FAKE_PAT}\n`);
    fs.writeFileSync(path.join(workspace, "b.txt"), `same\n${FAKE_PAT}\n`);
    await simpleGit(workspace).add("-A").commit("resolve");
    expect(await git.scanUnpublishedCommits(BRANCH)).toMatchObject([
      { file: "a.txt", line: 2 }, { file: "b.txt", line: 2 },
    ]);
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
    // Git can still run maintenance in the background after a commit.
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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

  it.each([
    ["the line itself", `++ ${FAKE_PAT}\n`, 1],
    ["a line after it", `++ b/docs/213-secret-scan-autocommit/plan.md\n${FAKE_PAT}\n`, 2],
  ])("decides per file where its content starts and ends: %s", async (_name, content, line) => {
    const git = new GitManager(tmpDir);
    await git.init();
    fs.writeFileSync(path.join(tmpDir, "notes.txt"), content);
    const result = await git.autoCommit("notes");
    expect(result.commitHash).toBeNull();
    expect(result.secretFindings).toMatchObject([{ file: "notes.txt", line }]);
  });

  it.each([
    ["color.ui", "always"], ["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"],
    ["core.quotePath", "true"], ["diff.suppressBlankEmpty", "true"], ["log.showRoot", "false"],
  ])("scans the same whatever the repository sets for %s", async (key, value) => {
    const git = new GitManager(tmpDir);
    await simpleGit(tmpDir).init();
    await simpleGit(tmpDir).addConfig("user.name", "Test").addConfig("user.email", "test@test.com").addConfig(key, value);
    const allowed = path.join(tmpDir, "docs/213-secret-scan-autocommit");
    const nested = path.join(tmpDir, "b/docs/213-secret-scan-autocommit");
    for (const dir of [allowed, nested]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(allowed, "é.md"), `${FAKE_PAT}\n`);
    fs.writeFileSync(path.join(nested, "a.md"), "one\n\n");
    await simpleGit(tmpDir).add("-A").commit("root");
    expect(await git.scanUnpublishedCommits(null, "origin", "HEAD")).toEqual([]);

    fs.writeFileSync(path.join(nested, "a.md"), `one\n\n${FAKE_PAT}\n`);
    fs.writeFileSync(path.join(allowed, "é.md"), `more\n${FAKE_PAT}\n`);
    const expected = [{ file: "b/docs/213-secret-scan-autocommit/a.md", line: 3 }];
    expect((await git.autoCommit("add")).secretFindings).toMatchObject(expected);

    await simpleGit(tmpDir).add("-A").commit("add");
    expect(await git.scanUnpublishedCommits(null, "origin", "HEAD")).toMatchObject(expected);
    await simpleGit(tmpDir).raw(["reset", "--soft", "HEAD~1"]);
    await simpleGit(tmpDir).raw(["commit", "--amend", "-m", "root"]);
    expect(await git.scanUnpublishedCommits(null, "origin", "HEAD")).toMatchObject([{ ...expected[0] }]);
  });

  it.each([
    ["core.bigFileThreshold", "32"], ["diff.renames", "copies"],
  ])("finds the same added lines whatever the repository sets for %s", async (key, value) => {
    const git = new GitManager(tmpDir);
    await git.init();
    await simpleGit(tmpDir).addConfig("user.name", "Test").addConfig("user.email", "test@test.com").addConfig(key, value);
    const docs = path.join(tmpDir, "docs/213-secret-scan-autocommit");
    fs.mkdirSync(docs, { recursive: true });
    const sample = `sample\n${FAKE_PAT}\n${"filler line\n".repeat(5)}`;
    fs.writeFileSync(path.join(docs, "sample.md"), sample);
    await simpleGit(tmpDir).add("-A").commit("base");
    expect(await git.scanUnpublishedCommits(null, "origin", "HEAD")).toEqual([]);

    fs.writeFileSync(path.join(docs, "sample.md"), `${sample}more\n`);
    fs.writeFileSync(path.join(tmpDir, "copy.txt"), sample);
    const expected = [{ file: "copy.txt", line: 2 }];
    expect((await git.autoCommit("copy")).secretFindings).toMatchObject(expected);
    await simpleGit(tmpDir).add("-A").commit("copy");
    expect(await git.scanUnpublishedCommits(null, "origin", "HEAD")).toMatchObject(expected);
  });

  it.each(["myers", "histogram", "patience"])("decides on a moved line the same with diff.algorithm %s", async (algorithm) => {
    const git = new GitManager(tmpDir);
    await simpleGit(tmpDir).init();
    await simpleGit(tmpDir).addConfig("user.name", "Test").addConfig("user.email", "test@test.com")
      .addConfig("diff.algorithm", algorithm);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), `${FAKE_PAT}\nsame\nsame\n`);
    await simpleGit(tmpDir).add("-A").commit("base");
    fs.writeFileSync(path.join(tmpDir, "a.txt"), `same\nsame\n${FAKE_PAT}\n`);
    expect((await git.autoCommit("move")).secretFindings).toMatchObject([{ file: "a.txt", line: 3 }]);
  });

  it.each([["diff.renameLimit", "1"], ["diff.indentHeuristic", "false"]])("tells added from unchanged lines the same whatever the repository sets for %s", async (key, value) => {
    const git = new GitManager(tmpDir);
    await simpleGit(tmpDir).init();
    await simpleGit(tmpDir).addConfig("user.name", "Test").addConfig("user.email", "test@test.com").addConfig(key, value);
    const put = (name: string, content: string): void => fs.writeFileSync(path.join(tmpDir, name), content);
    const filler = (word: string): string => `${word} filler line\n`.repeat(9);
    put("one.txt", `${FAKE_PAT}\n${filler("one")}`);
    put("two.txt", filler("two"));
    put("block.txt", `${FAKE_PAT}\nb\n`);
    await simpleGit(tmpDir).add("-A").commit("base");
    for (const name of ["one", "two"]) {
      fs.renameSync(path.join(tmpDir, `${name}.txt`), path.join(tmpDir, `${name}-new.txt`));
      fs.appendFileSync(path.join(tmpDir, `${name}-new.txt`), "more\n");
    }
    expect((await git.autoCommit("rename")).secretFindings).toEqual([]);

    put("block.txt", `${FAKE_PAT}\n\n${FAKE_PAT}\nb\n`);
    expect((await git.autoCommit("block")).secretFindings).toMatchObject([{ file: "block.txt", line: 1 }]);
  });

  describe("covers every changed file", () => {
    let git: GitManager;
    const put = (name: string, content: string | Buffer): void => {
      fs.mkdirSync(path.dirname(path.join(tmpDir, name)), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, name), content);
    };
    const commitAll = async (message: string): Promise<void> => { await simpleGit(tmpDir).add("-A").commit(message); };
    const bothScans = async (): Promise<SecretFinding[][]> => {
      const staged = (await git.autoCommit("change")).secretFindings;
      await commitAll("change");
      return [staged, await git.scanUnpublishedCommits(null, "origin", "HEAD")];
    };

    beforeEach(async () => {
      git = new GitManager(tmpDir);
      await simpleGit(tmpDir).init();
      await simpleGit(tmpDir).addConfig("user.name", "Test").addConfig("user.email", "test@test.com");
    });

    it.each(["* -diff\n", "* binary\n", "* diff=custom\n"])("scans a text file under the attributes %j", async (attributes) => {
      await simpleGit(tmpDir).addConfig("diff.custom.binary", "true");
      put(".gitattributes", attributes);
      await commitAll("base");
      put('dir/a "b é.txt', `one\n${FAKE_PAT}\n`);
      put("image.bin", Buffer.from(`\0${FAKE_PAT}\n`));
      for (const findings of await bothScans()) {
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({ rule: "github-pat", line: 2 });
      }
    });

    it("scans only what is new in a renamed file under such attributes", async () => {
      put(".gitattributes", "* -diff\n");
      put("old.txt", `${FAKE_PAT} gitleaks:allow\n${"filler line\n".repeat(9)}`);
      await commitAll("base");
      fs.renameSync(path.join(tmpDir, "old.txt"), path.join(tmpDir, "new.txt"));
      fs.appendFileSync(path.join(tmpDir, "new.txt"), `${FAKE_PAT}\n`);
      for (const findings of await bothScans()) expect(findings).toMatchObject([{ file: "new.txt", line: 11 }]);
    });

    it("scans such a file in a merge, for what neither side holds", async () => {
      put(".gitattributes", "* -diff\n");
      await commitAll("base");
      const base = (await git.getHeadHash())!;
      await simpleGit(tmpDir).checkoutLocalBranch("side");
      put("a.txt", `side ghp_${"S".repeat(36)}\n`);
      await commitAll("side");
      await simpleGit(tmpDir).raw(["update-ref", "refs/remotes/origin/side", "HEAD"]);
      await simpleGit(tmpDir).raw(["checkout", "-b", "work", base]);
      put("a.txt", "work\n");
      await commitAll("work");
      await expect(simpleGit(tmpDir).merge(["side"])).rejects.toThrow();
      put("a.txt", `side ghp_${"S".repeat(36)}\n${FAKE_PAT}\n`);
      await commitAll("resolve");
      const findings = await git.scanUnpublishedCommits(null, "origin", "HEAD");
      expect(findings).toMatchObject([{ file: "a.txt", line: 2 }]);
    });

    it("scans the name of a renamed, an empty and a binary file", async () => {
      put("old.txt", "filler line\n".repeat(9));
      await commitAll("base");
      const token = (letter: string): string => `ghp_${letter.repeat(36)}`;
      fs.renameSync(path.join(tmpDir, "old.txt"), path.join(tmpDir, `${token("A")}.txt`));
      put(`${token("B")}y.txt`, "");
      put(" ", "a name of one space\n");
      put(`${token("C")}zz.bin`, Buffer.from("\0"));
      for (const findings of await bothScans()) {
        expect(findings.map(({ file }) => file)).toEqual(Array(3).fill("(file name)"));
      }
    });

    it("does not report the name of a deleted file", async () => {
      put(`${FAKE_PAT}.txt`, "x\n");
      await commitAll("base");
      fs.rmSync(path.join(tmpDir, `${FAKE_PAT}.txt`));
      expect((await git.autoCommit("delete")).commitHash).toBeTruthy();
    });

    it("never repeats a secret from a file name", async () => {
      put(`${FAKE_PAT}.txt`, `ghp_${"D".repeat(36)}\n`);
      for (const findings of await bothScans()) {
        expect(findings).toHaveLength(2);
        expect(JSON.stringify(findings)).not.toContain(FAKE_PAT);
      }
    });

    it.each(["autoCommit", "commitPaths"] as const)("%s makes no commit when the scan cannot run", async (method) => {
      put("a.txt", "a\n");
      put("b.txt", "b\n");
      await commitAll("base");
      const head = await git.getHeadHash();
      const blob = (await simpleGit(tmpDir).revparse(["HEAD:a.txt"])).trim();
      fs.rmSync(path.join(tmpDir, ".git/objects", blob.slice(0, 2), blob.slice(2)), { force: true });
      put("a.txt", `${FAKE_PAT}\n`);
      await expect(method === "autoCommit" ? git.autoCommit("change") : git.commitPaths(["a.txt"], "change"))
        .rejects.toThrow(blob);
      expect(await git.getHeadHash()).toBe(head);
      expect(fs.readFileSync(path.join(tmpDir, "a.txt"), "utf-8")).toContain(FAKE_PAT);
    });

    it("keeps lines of a merge that either side holds, also when one side has no such file", async () => {
      put(".gitattributes", "* -diff\n");
      await commitAll("base");
      const base = (await git.getHeadHash())!;
      const sides = ["S", "W"].map((letter) => `ghp_${letter.repeat(36)}`);
      for (const [i, token] of sides.entries()) {
        await simpleGit(tmpDir).raw(["checkout", "-b", `side${i}`, base]);
        put("both.txt", `${token}\n`);
        put(`only${i}.txt`, `${token}\n`);
        await commitAll("side");
        await simpleGit(tmpDir).raw(["update-ref", `refs/remotes/origin/side${i}`, "HEAD"]);
      }
      await expect(simpleGit(tmpDir).merge(["side0"])).rejects.toThrow();
      put("both.txt", `${sides.join("\n")}\n`);
      put("only0.txt", `${sides[0]}\nmore\n`);
      await commitAll("resolve");
      expect(await git.scanUnpublishedCommits(null, "origin", "HEAD")).toEqual([]);
    });

    it("does not scan an earlier binary version of a text file", async () => {
      put("a.dat", Buffer.from(`\0\n${FAKE_PAT}\n`));
      await commitAll("binary");
      put("a.dat", "text\n");
      await commitAll("text");
      expect(await git.scanUnpublishedCommits(null, "origin", "HEAD")).toEqual([]);
      put("a.dat", `text\n${FAKE_PAT}\n`);
      for (const findings of await bothScans()) expect(findings).toMatchObject([{ file: "a.dat", line: 2 }]);
    });

    it("scans the name of a submodule, whatever the repository sets for diff.ignoreSubmodules", async () => {
      await simpleGit(tmpDir).addConfig("diff.ignoreSubmodules", "all");
      put("a.txt", "a\n");
      await commitAll("base");
      const head = (await git.getHeadHash())!;
      await simpleGit(tmpDir).raw(["update-index", "--add", "--cacheinfo", `160000,${head},${FAKE_PAT}`]);
      await simpleGit(tmpDir).raw(["commit", "--allow-empty", "-m", "submodule"]);
      expect(await git.scanUnpublishedCommits(null, "origin", "HEAD")).toMatchObject([{ file: "(file name)" }]);
    });

    it("scans a merge that moves a submodule under such attributes", async () => {
      put(".gitattributes", "lib -diff\n");
      await commitAll("base");
      const raw = async (...args: string[]): Promise<string> => (await simpleGit(tmpDir).raw(args)).trim();
      const base = await raw("rev-parse", "HEAD");
      const withLib = async (digit: string, ...parents: string[]): Promise<string> => {
        await raw("update-index", "--add", "--cacheinfo", `160000,${digit.repeat(40)},lib`);
        return raw("commit-tree", await raw("write-tree"), ...parents.flatMap((sha) => ["-p", sha]), "-m", "lib");
      };
      const merge = await withLib("3", await withLib("1", base), await withLib("2", base));
      expect(await git.scanUnpublishedCommits(null, "origin", merge)).toEqual([]);
    });

    it.each([true, false])("leaves nothing new staged when the scan fails (first commit exists: %s)", async (hasCommit) => {
      if (hasCommit) await simpleGit(tmpDir).raw(["commit", "--allow-empty", "-m", "base"]);
      await simpleGit(tmpDir).addConfig("diff.custom.xfuncname", "(");
      put(".gitattributes", "* diff=custom\n");
      await expect(git.autoCommit("change")).rejects.toThrow();
      expect(await simpleGit(tmpDir).raw(["ls-files", "--stage"])).toBe("");
    });

    it.each(["", " ", "\u2028"])("never repeats a secret from a file name that git quotes, with %j in it", async (extra) => {
      const key = "AKIAIOSFODNN7EXAMPLE";
      put(`a\n${key}\t${extra}b.txt`, `${FAKE_PAT}\n`);
      for (const findings of await bothScans()) {
        expect(findings.map(({ rule }) => rule).sort()).toEqual(["aws-access-key-id", "github-pat"]);
        expect(JSON.stringify(findings)).not.toContain(key);
      }
    });

    it("still commits a turn that only deletes files when a project hook fails", async () => {
      put("a.txt", "a\n");
      put("b.txt", "b\n");
      await commitAll("base");
      fs.writeFileSync(path.join(tmpDir, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      fs.rmSync(path.join(tmpDir, "a.txt"));
      expect(await git.autoCommit("delete")).toMatchObject({ secretFindings: [], commitHash: expect.stringMatching(/^[\da-f]{40}$/) });
    });
  });

  it("does not scan the content of a submodule that only moved", async () => {
    const lib = path.join(tmpDir, "lib-origin");
    const work = path.join(tmpDir, "work");
    for (const dir of [lib, work]) fs.mkdirSync(dir);
    const git = new GitManager(work);
    await new GitManager(lib).init();
    await git.init();
    await simpleGit(work).raw(["clone", lib, "lib"]);
    for (const dir of [work, path.join(work, "lib")]) {
      await simpleGit(dir).addConfig("user.name", "Test").addConfig("user.email", "test@test.com");
    }
    await simpleGit(work).add("-A").commit("add lib");
    await simpleGit(work).addConfig("diff.submodule", "diff");
    fs.writeFileSync(path.join(work, "lib/a.txt"), `${FAKE_PAT}\n`);
    await simpleGit(path.join(work, "lib")).add("-A").commit("in lib");
    expect((await git.autoCommit("move lib")).commitHash).toBeTruthy();
    expect(await git.scanUnpublishedCommits(null, "origin", "HEAD")).toEqual([]);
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
