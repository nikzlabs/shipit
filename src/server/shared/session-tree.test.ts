import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendTreeFile,
  clearNonDirectories,
  clearNonFile,
  copyIntoTree,
  mergeWithinTree,
  readTreeFile,
  withTreeDir,
  withTreeFile,
  writeTreeFile,
} from "./session-tree.js";
import { FIFO_WAIT_MS, msWithFifoAt } from "./fifo-test-helpers.js";

let base: string;
let root: string;
let outside: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "session-tree-"));
  root = path.join(base, "root");
  outside = path.join(base, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "file"), "outside");
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

describe("session-tree", () => {
  it("reads a regular file, and a link whose target is inside the root", () => {
    fs.mkdirSync(path.join(root, "a"));
    fs.writeFileSync(path.join(root, "a", "f"), "x");
    fs.symlinkSync("a/f", path.join(root, "link"));
    expect(readTreeFile(root, "a/f").toString()).toBe("x");
    expect(readTreeFile(root, "link").toString()).toBe("x");
  });

  it("reads nothing outside the root", () => {
    fs.symlinkSync("../outside", path.join(root, "dir"));
    fs.symlinkSync("../outside/file", path.join(root, "link"));
    for (const rel of ["dir/file", "link", "../outside/file"]) {
      expect(() => readTreeFile(root, rel), rel).toThrow(/outside/);
      expect(withTreeFile(root, rel, () => true), rel).toBeNull();
    }
    expect(withTreeDir(root, "dir", () => true)).toBeNull();
    expect(withTreeDir(root, "..", () => true)).toBeNull();
  });

  it("does not wait on an entry that is not a regular file", async () => {
    let read: unknown;
    const ms = await msWithFifoAt(path.join(root, "pipe"), () => { read = withTreeFile(root, "pipe", () => true); });
    expect(ms).toBeLessThan(FIFO_WAIT_MS);
    expect(read).toBeNull();
    expect(() => readTreeFile(root, "pipe")).toThrow(/not a regular file/);
  });

  it("reports a missing file as open does", () => {
    expect(() => readTreeFile(root, "none")).toThrow(expect.objectContaining({ code: "ENOENT" }));
  });

  it("replaces a link instead of writing to its target", () => {
    fs.symlinkSync("../outside/file", path.join(root, "f"));
    writeTreeFile(root, "f", "new");
    expect(fs.readFileSync(path.join(outside, "file"), "utf8")).toBe("outside");
    expect(fs.lstatSync(path.join(root, "f")).isFile()).toBe(true);
    expect(fs.readdirSync(root)).toEqual(["f"]);
  });

  it("writes a name as long as the filesystem allows", () => {
    const name = "n".repeat(255);
    writeTreeFile(root, name, "x");
    expect(fs.readdirSync(root)).toEqual([name]);
  });

  it("writes and appends nothing through a linked directory", () => {
    fs.symlinkSync("../outside", path.join(root, "dir"));
    expect(() => { writeTreeFile(root, "dir/new", "x"); }).toThrow(/not a real directory/);
    expect(() => { appendTreeFile(root, "dir/file", "x"); }).toThrow(/not a real directory/);
    fs.symlinkSync("../outside/file", path.join(root, "f"));
    expect(() => { appendTreeFile(root, "f", "x"); }).toThrow();
    expect(fs.readdirSync(outside)).toEqual(["file"]);
    expect(fs.readFileSync(path.join(outside, "file"), "utf8")).toBe("outside");
  });

  it("clears a link in the way and leaves its target", () => {
    fs.symlinkSync("../outside", path.join(root, "a"));
    fs.symlinkSync("../outside", path.join(root, "b"));
    clearNonDirectories(root, "a/file");
    clearNonFile(root, "b");
    expect(fs.readdirSync(root)).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual(["file"]);
  });

  it("keeps real directories and files", () => {
    fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
    fs.writeFileSync(path.join(root, "a", "f"), "x");
    clearNonDirectories(root, "a/b");
    clearNonFile(root, "a/f");
    expect(fs.readdirSync(path.join(root, "a")).sort()).toEqual(["b", "f"]);
  });

  it("copies a trusted tree in, over links that are in the way", () => {
    const src = path.join(base, "src");
    fs.mkdirSync(path.join(src, "sub"), { recursive: true });
    fs.writeFileSync(path.join(src, "sub", "file"), "copied");
    fs.writeFileSync(path.join(src, "skip"), "x");
    fs.mkdirSync(path.join(root, "to"));
    fs.symlinkSync("../../outside", path.join(root, "to", "sub"));
    copyIntoTree(src, root, "to", (source) => !source.endsWith("skip"));
    expect(fs.readFileSync(path.join(root, "to", "sub", "file"), "utf8")).toBe("copied");
    expect(fs.existsSync(path.join(root, "to", "skip"))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "file"), "utf8")).toBe("outside");
  });

  it("merges only what the tree holds, and keeps what the target has", () => {
    fs.mkdirSync(path.join(root, "from"));
    fs.mkdirSync(path.join(root, "to"));
    fs.writeFileSync(path.join(root, "from", "new"), "new");
    fs.writeFileSync(path.join(root, "from", "both"), "from");
    fs.writeFileSync(path.join(root, "to", "both"), "to");
    fs.symlinkSync("../../outside", path.join(root, "from", "dir"));
    fs.symlinkSync("../../outside/file", path.join(root, "from", "link"));
    expect(() => mergeWithinTree(root, "from", "to")).toThrow(/is a link/);
    expect(fs.readdirSync(path.join(root, "to")).sort()).toEqual(["both", "new"]);
    fs.rmSync(path.join(root, "from", "dir"));
    fs.rmSync(path.join(root, "from", "link"));
    expect(mergeWithinTree(root, "from", "to")).toBe(true);
    expect(fs.readFileSync(path.join(root, "to", "both"), "utf8")).toBe("to");
    expect(mergeWithinTree(root, "none", "to")).toBe(false);

    fs.rmSync(path.join(root, "to", "new"));
    fs.mkdirSync(path.join(root, "to", "new"));
    expect(() => mergeWithinTree(root, "from", "to")).toThrow(/in the way/);
  });
});
