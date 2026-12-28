import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import {
  parseLfsPointer,
  lfsObjectPath,
  createLfsBlobResolver,
} from "./git-lfs-blob.js";
import { isGitLfsAvailable } from "./git-lfs.js";

const MB = 1_048_576;
const hasGitLfs = await isGitLfsAvailable();

function pointerFor(content: Buffer): string {
  const oid = crypto.createHash("sha256").update(content).digest("hex");
  return `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n`;
}

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeRepo(content?: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-lfs-blob-"));
  dirs.push(dir);
  execSync("git init --initial-branch=main", { cwd: dir, stdio: "ignore" });
  if (content) seedObject(dir, content);
  return dir;
}

function seedObject(repoDir: string, content: Buffer): void {
  const oid = crypto.createHash("sha256").update(content).digest("hex");
  const objPath = lfsObjectPath(repoDir, oid);
  fs.mkdirSync(path.dirname(objPath), { recursive: true });
  fs.writeFileSync(objPath, content);
}

describe("parseLfsPointer", () => {
  it("parses a canonical v1 pointer", () => {
    const content = Buffer.from("some image bytes");
    expect(parseLfsPointer(pointerFor(content))).toEqual({
      oid: crypto.createHash("sha256").update(content).digest("hex"),
      size: content.length,
    });
  });

  it("accepts a Buffer as well as a string", () => {
    const ptr = pointerFor(Buffer.from("x"));
    expect(parseLfsPointer(Buffer.from(ptr))).toEqual(parseLfsPointer(ptr));
  });

  it("tolerates extra spec-allowed keys in any order", () => {
    const oid = "a".repeat(64);
    const ptr = `version https://git-lfs.github.com/spec/v1\next-0-shasum sha256:${"b".repeat(64)}\noid sha256:${oid}\nsize 42\n`;
    expect(parseLfsPointer(ptr)).toEqual({ oid, size: 42 });
  });

  it("rejects content that merely mentions LFS", () => {
    expect(parseLfsPointer("See version https://git-lfs.github.com/spec/v1 for details")).toBeNull();
    expect(parseLfsPointer("*.png filter=lfs diff=lfs merge=lfs -text\n")).toBeNull();
  });

  it("rejects a pointer missing its oid or size", () => {
    expect(parseLfsPointer("version https://git-lfs.github.com/spec/v1\nsize 42\n")).toBeNull();
    expect(parseLfsPointer(`version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\n`)).toBeNull();
  });

  it("rejects a malformed oid rather than trusting it as a store filename", () => {
    expect(parseLfsPointer("version https://git-lfs.github.com/spec/v1\noid sha256:../../etc\nsize 1\n")).toBeNull();
    expect(parseLfsPointer(`version https://git-lfs.github.com/spec/v1\noid sha256:${"z".repeat(64)}\nsize 1\n`)).toBeNull();
  });

  it("rejects empty and oversized content without scanning it", () => {
    expect(parseLfsPointer("")).toBeNull();
    expect(parseLfsPointer(Buffer.alloc(4096))).toBeNull();
  });
});

describe("lfsObjectPath", () => {
  it("uses git-lfs's two-level fanout with the full oid as the filename", () => {
    const oid = `abcdef${"0".repeat(58)}`;
    expect(lfsObjectPath("/w", oid)).toBe(path.join("/w", ".git", "lfs", "objects", "ab", "cd", oid));
  });
});

describe("createLfsBlobResolver", () => {
  const neverAvailable = { isAvailable: async () => false };

  it("returns content from the clone's own LFS object store", async () => {
    const content = Buffer.from("\x89PNG\r\n\x1a\n real image bytes");
    const dir = makeRepo(content);
    const resolve = createLfsBlobResolver(dir, neverAvailable);
    expect(await resolve(pointerFor(content), "a.png", 2 * MB)).toEqual(content);
  });

  it("returns null when the object is not cached and cannot be fetched", async () => {
    const dir = makeRepo();
    const resolve = createLfsBlobResolver(dir, neverAvailable);
    expect(await resolve(pointerFor(Buffer.from("absent")), "a.png", 2 * MB)).toBeNull();
  });

  it("treats a size mismatch as a miss rather than serving a truncated image", async () => {
    const content = Buffer.from("full content");
    const dir = makeRepo();
    const oid = crypto.createHash("sha256").update(content).digest("hex");
    const objPath = lfsObjectPath(dir, oid);
    fs.mkdirSync(path.dirname(objPath), { recursive: true });
    fs.writeFileSync(objPath, content.subarray(0, 4));

    const resolve = createLfsBlobResolver(dir, neverAvailable);
    expect(await resolve(pointerFor(content), "a.png", 2 * MB)).toBeNull();
  });

  it("refuses an asset one byte over the limit, though the store has it", async () => {
    const content = Buffer.from("present in the store");
    const resolve = createLfsBlobResolver(makeRepo(content), neverAvailable);
    expect(await resolve(pointerFor(content), "a.png", content.length - 1)).toBeNull();
    expect(await resolve(pointerFor(content), "a.png", content.length)).toEqual(content);
  });

  it("returns null for a blob that isn't a pointer at all", async () => {
    const dir = makeRepo();
    const resolve = createLfsBlobResolver(dir, neverAvailable);
    expect(await resolve("just some text", "a.txt", 2 * MB)).toBeNull();
  });

  it("stops fetching once the per-diff budget is spent, and probes for git-lfs once", async () => {
    // The repository has no remote, so each attempt fails at once and logs one warning.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = makeRepo();
    let probes = 0;
    const resolve = createLfsBlobResolver(dir, {
      networkBudget: 2,
      isAvailable: async () => {
        probes++;
        return true;
      },
    });
    for (let i = 0; i < 5; i++) {
      await resolve(pointerFor(Buffer.from(`asset-${i}`)), `a${i}.png`, 2 * MB);
    }
    expect(probes).toBe(1);
    expect(warn.mock.calls.filter(([line]) => String(line).includes("Could not fetch LFS content"))).toHaveLength(2);
  });
});

describe("createLfsBlobResolver with the real git-lfs binary", () => {
  it.skipIf(!hasGitLfs)("reports a real smudge miss as null", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = makeRepo();
    execSync("git lfs install --local", { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, ".gitattributes"), "*.png filter=lfs diff=lfs merge=lfs -text\n");

    const resolve = createLfsBlobResolver(dir, { networkBudget: 1 });
    const missing = await resolve(pointerFor(Buffer.from("never uploaded")), "a.png", 2 * MB);
    expect(missing).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not fetch LFS content for a.png"));
  }, 30_000);
});
