import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitManager } from "../../shared/git.js";
import { getDiffVsBranch, getSessionChangedPaths, getTurnDiff } from "./git.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64",
);

describe("diffs of files whose name git prints in a special form", () => {
  let dir: string;
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir }).toString().trim();
  const put = (name: string, content: string | Buffer): void => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  };
  const commit = (): void => { git("add", "-A"); git("commit", "-q", "--no-gpg-sign", "-m", "c"); };
  const lines = "one\ntwo\nthree\nfour\nfive\nsix\n";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-turn-diff-"));
    git("init", "-q", "-b", "main");
    git("config", "user.name", "T");
    git("config", "user.email", "t@t");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const bothDiffs = async (): Promise<Awaited<ReturnType<typeof getTurnDiff>>[]> => {
    const manager = new GitManager(dir);
    return [await getTurnDiff(manager, git("rev-parse", "main"), git("rev-parse", "HEAD")), await getDiffVsBranch(manager, "main")];
  };

  it("counts the lines of a renamed file, and shows a renamed image as an image", async () => {
    put("a/f.txt", lines);
    put("a/i.png", PNG);
    commit();
    git("checkout", "-q", "-b", "work");
    fs.mkdirSync(path.join(dir, "b"));
    fs.renameSync(path.join(dir, "a/f.txt"), path.join(dir, "b/f.txt"));
    fs.renameSync(path.join(dir, "a/i.png"), path.join(dir, "b/i.png"));
    fs.appendFileSync(path.join(dir, "b/f.txt"), "seven\n");
    commit();

    for (const diff of await bothDiffs()) {
      expect(diff.stats).toEqual({ totalInsertions: 1, totalDeletions: 0, filesChanged: 2 });
      const [text, image] = diff.files;
      expect(text).toMatchObject({
        path: "b/f.txt", oldPath: "a/f.txt", status: "renamed", insertions: 1, binary: false,
        oldContent: lines, newContent: `${lines}seven\n`,
      });
      expect(image).toMatchObject({ path: "b/i.png", oldPath: "a/i.png", binary: true, image: true });
      expect(image.newContent).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
    }
  });

  it.each(["café.txt", 'say "hi".txt', "tab\there.txt", " leading space.txt", "a => b.txt"])("shows %j under its own name", async (name) => {
    put("base.txt", "x\n");
    put(name, "old\n");
    commit();
    git("checkout", "-q", "-b", "work");
    put(name, "new\nmore\n");
    commit();

    for (const diff of await bothDiffs()) {
      expect(diff.files).toMatchObject([
        { path: name, status: "modified", insertions: 2, deletions: 1, oldContent: "old\n", newContent: "new\nmore\n" },
      ]);
    }
    expect(await getSessionChangedPaths(new GitManager(dir), "main")).toEqual(new Set([name]));
  });

  it("shows a copy as a new file where the repository detects copies", async () => {
    put("a.txt", lines);
    commit();
    git("checkout", "-q", "-b", "work");
    git("config", "diff.renames", "copies");
    put("copy.txt", lines);
    put("a.txt", `${lines}seven\n`);
    commit();
    for (const diff of await bothDiffs()) {
      expect(diff.files).toMatchObject([
        { path: "a.txt", status: "modified", insertions: 1 },
        { path: "copy.txt", status: "added", newContent: lines, oldContent: "" },
      ]);
    }
  });
});
