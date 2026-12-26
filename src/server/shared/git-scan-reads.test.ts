import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readGitForScan, readTextBlobs } from "./git-scan-reads.js";

describe("git reads for the secret scan", () => {
  let dir: string;
  const blob = (content: string | Buffer): string =>
    execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: content }).toString().trim();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-scan-reads-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("rejects when git fails without a message", async () => {
    await expect(readGitForScan(dir, ["-c", "alias.quiet=!exit 2", "quiet"])).rejects.toThrow("exit code 2");
    await expect(readGitForScan(dir, ["-c", "alias.killed=!kill -9 $PPID", "killed"])).rejects.toThrow("SIGKILL");
  });

  it("reads the repository's own index, whatever the environment says", async () => {
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
    execFileSync("git", ["add", "-A"], { cwd: dir });
    process.env.GIT_INDEX_FILE = path.join(dir, "other-index");
    try {
      expect(await readGitForScan(dir, ["ls-files"])).toBe("a.txt\n");
    } finally {
      delete process.env.GIT_INDEX_FILE;
    }
  });

  it("returns the text blobs only, whatever their size", async () => {
    const long = `é line\n`.repeat(50_000);
    const texts = [long, "", "\n", "no newline at the end", `${"x".repeat(8000)}\0`];
    const binary = [blob("\0"), blob(Buffer.concat([Buffer.alloc(7999, 120), Buffer.from("\0tail")]))];
    const ids = texts.map(blob);
    const found = await readTextBlobs(dir, [ids[0], binary[0], ids[1], ids[2], binary[1], ids[3], ids[4]]);
    expect(ids.map((id) => found.get(id))).toEqual(texts);
    expect(binary.map((id) => found.has(id))).toEqual([false, false]);
  });

  it("rejects an object that is missing or is not a file", async () => {
    const tree = execFileSync("git", ["write-tree"], { cwd: dir }).toString().trim();
    await expect(readTextBlobs(dir, ["1".repeat(40)])).rejects.toThrow("missing");
    await expect(readTextBlobs(dir, [tree])).rejects.toThrow("tree");
  });
});
