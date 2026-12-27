import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
let dir: string;

const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
const release = (version: string) =>
  execFileSync(path.join(repoRoot, "node_modules/.bin/tsx"), ["scripts/release.ts", version], { cwd: dir, encoding: "utf8" });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-script-"));
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.copyFileSync(path.join(repoRoot, "scripts/release.ts"), path.join(dir, "scripts/release.ts"));
  const pkg = { name: "x", version: "0.8.0", type: "module" };
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
  fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { "": pkg } }));
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(dir, "node_modules"));
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("add", ".");
  git("commit", "-q", "-m", "init");
});

afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe("npm run release", () => {
  it("commits a final version without a tag, because CI tags the merged commit", () => {
    const out = release("0.9.0");
    expect(git("log", "-1", "--format=%s").trim()).toBe("Release v0.9.0");
    expect(git("tag").trim()).toBe("");
    expect(out).not.toMatch(/git push origin v/);
    // Also safe on `stable`, where pushing HEAD would publish without a PR.
    expect(out).toContain("git push origin HEAD:refs/heads/release/0.9.0");
    expect(out).toContain("--base stable --head release/0.9.0");
    expect(out).toContain(".release-notes/v0.9.0.md");
  });

  it.each(["0.9.0+build-1", "0.09.0", "0.9.0-rc.01"])("refuses %s, which npm writes to package.json as another version", (version) => {
    expect(() => release(version)).toThrow();
    expect(git("tag").trim()).toBe("");
  });

  it("tags a release candidate, which is published from its tag", () => {
    expect(release("0.9.0-rc.1")).toContain("git push origin v0.9.0-rc.1");
    expect(git("tag").trim()).toBe("v0.9.0-rc.1");
  });

  it("refuses an older release candidate of the same version", () => {
    release("0.9.0-rc.10");
    expect(() => release("0.9.0-rc.9")).toThrow("refusing to downgrade");
    expect(release("0.9.0-rc.11")).toContain("v0.9.0-rc.11");
    expect(release("0.9.0")).toContain("Release v0.9.0");
  });
});
