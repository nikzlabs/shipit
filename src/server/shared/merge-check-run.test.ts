import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergedCommit } from "./git-merge-commit.js";
import { runMergeCheck } from "./merge-check-run.js";

let root: string;
let repo: string;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo }).toString().trim();
}

function commit(files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), text);
  git("add", "-A");
  git("commit", "-q", "-m", "c");
  return git("rev-parse", "HEAD");
}

function leftovers(): string[] {
  return git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "merge-check-test-"));
  repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
});

afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe("mergedCommit", () => {
  it("gives a commit with the work of both sides, and moves nothing in the clone", async () => {
    commit({ "a.txt": "a" });
    git("checkout", "-q", "-b", "feature");
    const head = commit({ "feature.txt": "f" });
    git("checkout", "-q", "main");
    const base = commit({ "base.txt": "b" });
    git("checkout", "-q", "feature");

    const merged = await mergedCommit(repo, base, head);

    expect(git("ls-tree", "--name-only", merged).split("\n")).toEqual(["a.txt", "base.txt", "feature.txt"]);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("is the head itself when the head contains the base", async () => {
    const base = commit({ "a.txt": "a" });
    const head = commit({ "b.txt": "b" });
    expect(await mergedCommit(repo, base, head)).toBe(head);
  });

  it("rejects when the two conflict", async () => {
    commit({ "a.txt": "a" });
    git("checkout", "-q", "-b", "feature");
    const head = commit({ "a.txt": "feature" });
    git("checkout", "-q", "main");
    const base = commit({ "a.txt": "main" });
    await expect(mergedCommit(repo, base, head)).rejects.toThrow();
  });
});

describe("runMergeCheck", () => {
  it("runs on the commit, not on the files in the clone, and leaves nothing behind", async () => {
    const sha = commit({ "a.txt": "committed" });
    fs.writeFileSync(path.join(repo, "a.txt"), "edited");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "x");

    const result = await runMergeCheck({ install: [], repoDir: repo, commit: sha, command: "cat a.txt; ls; exit 3" });

    expect(result).toEqual({ ok: false, reason: "failed (exit code 3)", output: "committeda.txt" });
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("edited");
    expect(leftovers()).toHaveLength(1);
  });

  it("succeeds only on exit code 0", async () => {
    const sha = commit({ "a.txt": "a" });
    expect(await runMergeCheck({ install: [], repoDir: repo, commit: sha, command: "test -f a.txt" })).toEqual({ ok: true });
  });

  it("counts a command that does not exist as failed", async () => {
    const sha = commit({ "a.txt": "a" });
    expect(await runMergeCheck({ install: [], repoDir: repo, commit: sha, command: "no-such-command-here" }))
      .toMatchObject({ ok: false, reason: "failed (exit code 127)", output: expect.stringContaining("no-such-command-here") });
  });

  it("counts a commit that cannot be checked out as failed", async () => {
    commit({ "a.txt": "a" });
    expect(await runMergeCheck({ install: [], repoDir: repo, commit: "0".repeat(40), command: "true" }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("could not be run") });
  });

  it("installs first, and then checks the committed files, whatever the install did to them", async () => {
    const sha = commit({ "a.txt": "committed" });
    expect(await runMergeCheck({
      repoDir: repo, commit: sha, install: ["echo made > dep.txt", "echo changed > a.txt"], command: "test -f dep.txt && cat a.txt && false",
    })).toMatchObject({ output: "committed" });
    expect(fs.existsSync(path.join(repo, "dep.txt"))).toBe(false);
  });

  it("fails when the install fails", async () => {
    const sha = commit({ "a.txt": "a" });
    expect(await runMergeCheck({ repoDir: repo, commit: sha, install: ["exit 4"], command: "true" }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("agent.install") });
  });

  it("stops a command at the time limit, with its children", async () => {
    const sha = commit({ "a.txt": "a" });
    const marker = path.join(root, "late.txt");
    const result = await runMergeCheck({
      install: [], repoDir: repo, commit: sha, command: `echo begun; (sleep 2; echo x > ${marker}) & wait`, timeoutMs: 700,
    });
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("did not end within"), output: "begun" });
    await new Promise((resolve) => { setTimeout(resolve, 2000); });
    expect(fs.existsSync(marker)).toBe(false);
    expect(leftovers()).toHaveLength(1);
  });

  it("ends what the command left behind, and does not wait for it", async () => {
    const sha = commit({ "a.txt": "a" });
    const marker = path.join(root, "late.txt");
    const started = Date.now();
    expect(await runMergeCheck({ install: [], repoDir: repo, commit: sha, command: `(sleep 2; echo x > ${marker}) & exit 0` }))
      .toEqual({ ok: true });
    expect(Date.now() - started).toBeLessThan(2000);
    await new Promise((resolve) => { setTimeout(resolve, 2200); });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("runs one at a time in a clone, so a stopped run cannot disturb the next one", async () => {
    const first = commit({ "a.txt": "first" });
    const second = commit({ "a.txt": "second" });
    const caller = new AbortController();
    const old = runMergeCheck({ install: [], repoDir: repo, commit: first, command: "sleep 20", signal: caller.signal });
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    const next = runMergeCheck({ install: [], repoDir: repo, commit: second, command: "grep -q second a.txt" });
    caller.abort();
    expect(await old).toMatchObject({ ok: false, reason: expect.stringContaining("stopped") });
    expect(await next).toEqual({ ok: true });
  });
});
