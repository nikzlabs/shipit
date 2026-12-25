import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expireStashesOfEarlierProcess, restoreRewoundUploads, stashRewoundUploads } from "./rewound-uploads.js";

describe("rewound uploads", () => {
  let sessionsRoot: string;
  let root: string;
  let uploads: string;

  beforeEach(() => {
    sessionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rewound-uploads-"));
    root = path.join(sessionsRoot, "session");
    fs.mkdirSync(root);
    uploads = path.join(root, "uploads");
    fs.mkdirSync(uploads);
    fs.writeFileSync(path.join(uploads, "a.txt"), "first");
  });

  afterEach(() => { fs.rmSync(sessionsRoot, { recursive: true, force: true }); });

  const stashes = () => fs.readdirSync(path.join(root, "rewound-uploads"));

  it("deletes the files once the undo has expired", async () => {
    await stashRewoundUploads(uploads, "s1", ["a.txt"], 30);
    expect(fs.existsSync(path.join(uploads, "a.txt"))).toBe(false);
    expect(stashes()).toEqual(["s1"]);
    await vi.waitFor(() => expect(stashes()).toEqual([]));
    expect(restoreRewoundUploads(uploads, "s1").size).toBe(0);
    expect(fs.readdirSync(uploads)).toEqual([]);
  });

  it("keeps both files when a later upload took the name", async () => {
    await stashRewoundUploads(uploads, "s1", ["a.txt"]);
    fs.writeFileSync(path.join(uploads, "a.txt"), "second");
    expect(restoreRewoundUploads(uploads, "s1")).toEqual(new Map([["a.txt", "a-1.txt"]]));
    expect(fs.readFileSync(path.join(uploads, "a.txt"), "utf-8")).toBe("second");
    expect(fs.readFileSync(path.join(uploads, "a-1.txt"), "utf-8")).toBe("first");
  });

  it("deletes what an earlier process stashed, after the time its undo can still have", async () => {
    await stashRewoundUploads(uploads, "s1", ["a.txt"]);
    await expireStashesOfEarlierProcess(sessionsRoot, 50);
    expect(stashes()).toEqual(["s1"]);
    await vi.waitFor(() => expect(stashes()).toEqual([]));
  });
});
