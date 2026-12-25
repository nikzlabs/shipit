import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveUploadedFile } from "./services/files.js";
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
    restoreRewoundUploads(uploads, "s1");
    expect(fs.readdirSync(uploads)).toEqual([]);
  });

  it("gives a new upload another name while an undo can bring the old file back", async () => {
    await stashRewoundUploads(uploads, "s1", ["a.txt"]);
    expect((await saveUploadedFile(uploads, "a.txt", Buffer.from("second"))).name).toBe("a-1.txt");
    restoreRewoundUploads(uploads, "s1");
    expect(fs.readFileSync(path.join(uploads, "a.txt"), "utf-8")).toBe("first");
    expect(fs.readFileSync(path.join(uploads, "a-1.txt"), "utf-8")).toBe("second");
  });

  it("keeps the old file apart when the rewind takes it away during the upload", async () => {
    const writeFile = fs.promises.writeFile;
    const spy = vi.spyOn(fs.promises, "writeFile").mockImplementationOnce(async (...args) => {
      await stashRewoundUploads(uploads, "s1", ["a.txt"]);
      return writeFile(...args);
    });
    expect((await saveUploadedFile(uploads, "a.txt", Buffer.from("second"))).name).toBe("a-1.txt");
    spy.mockRestore();
    restoreRewoundUploads(uploads, "s1");
    expect(fs.readFileSync(path.join(uploads, "a.txt"), "utf-8")).toBe("first");
  });

  it("deletes what an earlier process stashed, after the time its undo can still have", async () => {
    await stashRewoundUploads(uploads, "s1", ["a.txt"]);
    await expireStashesOfEarlierProcess(sessionsRoot, 50);
    expect(stashes()).toEqual(["s1"]);
    await vi.waitFor(() => expect(stashes()).toEqual([]));
  });
});
