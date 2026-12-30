import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  type OverlayScope,
  type PublishCandidate,
  copySnapshotToBase,
  publishBase,
  readBasePointer,
  withScopeLock,
} from "./overlay-base.js";
import { OVERLAY_BASE_SUBDIR, overlayBaseGenDir, overlayScopeHash } from "./overlay-volume.js";

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}

function makeRepo(): { dir: string; commit: (msg: string) => string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ob-git-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@ship-it.ai");
  git(dir, "config", "user.name", "test");
  let n = 0;
  const commit = (msg: string): string => {
    n++;
    fs.writeFileSync(path.join(dir, `f${n}.txt`), msg);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", msg);
    return git(dir, "rev-parse", "HEAD");
  };
  return { dir, commit };
}

const SCOPE: OverlayScope = {
  repoUrl: "https://github.com/acme/widgets.git",
  runtimeKey: "sha256:img|x64|glibc-2.39|node22",
};

let tmpDir: string;
let repoDir: string;
let commit: (msg: string) => string;
let stateDir: string;
let snapshotSeq: number;
let isAncestor: ReturnType<typeof ancestryOf>;

function ancestryOf(dir: string) {
  return (a: string, b: string): Promise<boolean> => {
    try {
      execFileSync("git", ["-C", dir, "merge-base", "--is-ancestor", a, b], { stdio: "ignore" });
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  };
}

function usePublishFixture(): void {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ob-state-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const repo = makeRepo();
    repoDir = repo.dir;
    commit = repo.commit;
    isAncestor = ancestryOf(repoDir);
    snapshotSeq = 0;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });
}

function snapshot(tag: string): string {
  const dir = path.join(tmpDir, `snap-${++snapshotSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules.marker"), tag);
  return dir;
}

function forcePushDivergentHistory(): string {
  git(repoDir, "checkout", "-q", "--orphan", "rewritten");
  fs.writeFileSync(path.join(repoDir, "rewrite.txt"), "rewritten");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-q", "-m", "rewritten");
  return git(repoDir, "rev-parse", "HEAD");
}

describe("overlay-base: rolling-base publish CAS", () => {
  usePublishFixture();

  function candidate(over: Partial<PublishCandidate> & { commit: string }): PublishCandidate {
    return {
      exitCode: 0,
      preUserInstall: true,
      sourceIsDefaultBranch: true,
      snapshotDir: snapshot(over.commit),
      ...over,
    };
  }

  it("creates v0 from empty on the first publish", async () => {
    const c1 = commit("c1");
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c1 }),
      isAncestor,
    });
    expect(res.outcome).toBe("created");
    expect(res.pointer).toMatchObject({ commit: c1, depth: 1, generation: 1 });
    const scopeHash = overlayScopeHash(SCOPE.repoUrl, SCOPE.runtimeKey);
    expect(res.pointer?.baseDir).toBe(overlayBaseGenDir(stateDir, scopeHash, 1));
    expect(fs.existsSync(path.join(res.pointer!.baseDir, "node_modules.marker"))).toBe(true);
  });

  it("hands each materialized base generation to the worker uid (created + advanced)", async () => {
    const chowned: string[] = [];
    const chownBaseDir = (dir: string): void => {
      chowned.push(dir);
    };
    const scopeHash = overlayScopeHash(SCOPE.repoUrl, SCOPE.runtimeKey);

    const c1 = commit("c1");
    const r1 = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c1 }),
      isAncestor,
      chownBaseDir,
    });
    expect(r1.outcome).toBe("created");
    expect(chowned).toEqual([overlayBaseGenDir(stateDir, scopeHash, 1)]);

    const c2 = commit("c2");
    const r2 = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c2 }),
      isAncestor,
      chownBaseDir,
    });
    expect(r2.outcome).toBe("advanced");
    expect(chowned).toEqual([
      overlayBaseGenDir(stateDir, scopeHash, 1),
      overlayBaseGenDir(stateDir, scopeHash, 2),
    ]);
  });

  it("does not chown when a publish is skipped (no materialize, no handoff)", async () => {
    const chowned: string[] = [];
    const chownBaseDir = (dir: string): void => {
      chowned.push(dir);
    };
    const c1 = commit("c1");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor, chownBaseDir });
    chowned.length = 0;
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c1 }),
      isAncestor,
      chownBaseDir,
    });
    expect(res.outcome).toBe("skipped-equal");
    expect(chowned).toEqual([]);
  });

  it("advances forward and bumps depth + generation", async () => {
    const c1 = commit("c1");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });
    const c2 = commit("c2");
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c2 }),
      isAncestor,
    });
    expect(res.outcome).toBe("advanced");
    expect(res.pointer).toMatchObject({ commit: c2, depth: 2, generation: 2 });
  });

  it("skips an equal-commit publish (deps already current)", async () => {
    const c1 = commit("c1");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c1 }),
      isAncestor,
    });
    expect(res.outcome).toBe("skipped-equal");
    expect(res.pointer).toMatchObject({ commit: c1, depth: 1 });
  });

  // The whole-scope sweep removes a scope's base directory and leaves its pointer, which lives
  // outside the swept tree (`steady-state-reclaim.ts`, `wholeScopeCandidate`). Without the repair
  // the scope never gets a base again until the default branch moves: selection falls back to the
  // empty generation 0 and every publish answers `skipped-equal` about a directory that is gone.
  it("rebuilds an equal-commit base whose generation the sweep reclaimed", async () => {
    const c1 = commit("c1");
    const first = await publishBase({
      stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor,
    });
    const scopeHash = overlayScopeHash(SCOPE.repoUrl, SCOPE.runtimeKey);
    fs.rmSync(path.join(stateDir, OVERLAY_BASE_SUBDIR, scopeHash), { recursive: true, force: true });
    expect(fs.existsSync(first.pointer!.baseDir)).toBe(false);

    const res = await publishBase({
      stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor,
    });
    expect(res.outcome).toBe("repaired");
    expect(res.pointer).toMatchObject({ commit: c1, generation: 2, depth: 1 });
    expect(fs.existsSync(path.join(res.pointer!.baseDir, "node_modules.marker"))).toBe(true);
    // The pointer must name what was just written, or selection keeps falling back to generation 0.
    expect(res.pointer?.baseDir).toBe(overlayBaseGenDir(stateDir, scopeHash, 2));
    expect(readBasePointer(stateDir, SCOPE)?.baseDir).toBe(res.pointer?.baseDir);
  });

  it("declines a behind publish — ordering is ancestry, not wall-clock", async () => {
    const c1 = commit("c1");
    const c2 = commit("c2");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c2 }), isAncestor });
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c1 }),
      isAncestor,
    });
    expect(res.outcome).toBe("skipped-not-forward");
    expect(res.pointer).toMatchObject({ commit: c2 });
  });

  it("flattens (clean rebuild from empty) at the depth cap", async () => {
    const depthCap = 3;
    let last = "";
    const outcomes: string[] = [];
    for (let i = 0; i < depthCap; i++) {
      last = commit(`c${i}`);
      const res = await publishBase({
        stateDir,
        scope: SCOPE,
        candidate: candidate({ commit: last }),
        isAncestor,
        depthCap,
      });
      outcomes.push(res.outcome);
    }
    expect(outcomes).toEqual(["created", "advanced", "flattened"]);
    const ptr = readBasePointer(stateDir, SCOPE);
    expect(ptr).toMatchObject({ commit: last, depth: 1, generation: 3 });
  });

  it("an advance leaves the previous generation untouched (immutable lowerdirs, no tmp leaks)", async () => {
    const scopeHash = overlayScopeHash(SCOPE.repoUrl, SCOPE.runtimeKey);

    const c1 = commit("c1");
    const r1 = await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });
    expect(r1.pointer?.baseDir).toBe(overlayBaseGenDir(stateDir, scopeHash, 1));
    expect(fs.readFileSync(path.join(r1.pointer!.baseDir, "node_modules.marker"), "utf8")).toBe(c1);

    const c2 = commit("c2");
    const r2 = await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c2 }), isAncestor });
    expect(r2.pointer?.baseDir).toBe(overlayBaseGenDir(stateDir, scopeHash, 2));
    expect(fs.readFileSync(path.join(r2.pointer!.baseDir, "node_modules.marker"), "utf8")).toBe(c2);

    expect(fs.readFileSync(path.join(overlayBaseGenDir(stateDir, scopeHash, 1), "node_modules.marker"), "utf8")).toBe(c1);

    const leaked = fs.readdirSync(path.join(stateDir, OVERLAY_BASE_SUBDIR, scopeHash)).filter((n) => n.startsWith(".tmp-"));
    expect(leaked).toEqual([]);
  });

  it("lineage-resets when the candidate is the current default but diverged (force-push)", async () => {
    const c1 = commit("c1");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });

    const rewritten = forcePushDivergentHistory();
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: rewritten }),
      isAncestor,
      currentDefaultCommit: rewritten,
    });
    expect(res.outcome).toBe("reset");
    expect(res.pointer).toMatchObject({ commit: rewritten, depth: 1, generation: 2 });
  });

  it("does NOT reset on a divergence that isn't the current default (stale install, main advanced)", async () => {
    const c1 = commit("c1");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });

    const diverged = forcePushDivergentHistory();
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: diverged }),
      isAncestor,
      currentDefaultCommit: "0000000000000000000000000000000000000000",
    });
    expect(res.outcome).toBe("skipped-not-forward");
    expect(res.pointer).toMatchObject({ commit: c1, depth: 1, generation: 1 });
  });

  it("skips ineligible candidates (non-zero exit, post-user, or non-default source)", async () => {
    const c1 = commit("c1");
    for (const bad of [
      { commit: c1, exitCode: 1 },
      { commit: c1, preUserInstall: false },
      { commit: c1, sourceIsDefaultBranch: false },
    ]) {
      const res = await publishBase({
        stateDir,
        scope: SCOPE,
        candidate: candidate(bad),
        isAncestor,
      });
      expect(res.outcome).toBe("skipped-ineligible");
    }
    expect(readBasePointer(stateDir, SCOPE)).toBeNull();
  });

  it("isolates bases by scope (different runtime fingerprint)", async () => {
    const c1 = commit("c1");
    const other: OverlayScope = { ...SCOPE, runtimeKey: "sha256:img|arm64|musl|node22" };
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });
    await publishBase({ stateDir, scope: other, candidate: candidate({ commit: c1 }), isAncestor });
    expect(readBasePointer(stateDir, SCOPE)?.scopeHash).not.toBe(
      readBasePointer(stateDir, other)?.scopeHash,
    );
    expect(readBasePointer(stateDir, other)).not.toBeNull();
  });

  it("serializes concurrent publishers and converges to the newest commit", async () => {
    const commits = [commit("c1"), commit("c2"), commit("c3"), commit("c4")];
    const newest = commits[commits.length - 1];

    let active = 0;
    let maxConcurrent = 0;
    const materialize = async (snapshotDir: string, scopeHash: string, generation: number): Promise<string> => {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      await new Promise((r) => setTimeout(r, 1));
      try {
        return await copySnapshotToBase(stateDir, snapshotDir, scopeHash, generation);
      } finally {
        active--;
      }
    };

    const shuffled = [commits[2], commits[0], commits[3], commits[1]];
    const results = await Promise.all(
      shuffled.map((c) =>
        publishBase({
          stateDir,
          scope: SCOPE,
          candidate: candidate({ commit: c }),
          isAncestor,
          materialize,
        }),
      ),
    );

    expect(maxConcurrent).toBe(1);
    expect(readBasePointer(stateDir, SCOPE)?.commit).toBe(newest);
    expect(results.filter((r) => r.outcome === "created")).toHaveLength(1);
    expect(results.every((r) => r.outcome !== "skipped-ineligible")).toBe(true);
  });

  it("releases the scope lock when a publish throws (next publisher is not wedged)", async () => {
    const c1 = commit("c1");
    let calls = 0;
    const flaky = async (snapshotDir: string, scopeHash: string, generation: number): Promise<string> => {
      calls++;
      if (calls === 1) throw new Error("boom");
      return copySnapshotToBase(stateDir, snapshotDir, scopeHash, generation);
    };
    await expect(
      publishBase({
        stateDir,
        scope: SCOPE,
        candidate: candidate({ commit: c1 }),
        isAncestor,
        materialize: flaky,
      }),
    ).rejects.toThrow("boom");

    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c1 }),
      isAncestor,
      materialize: flaky,
    });
    expect(res.outcome).toBe("created");
  });

  it("stamps the top-level scope dir mtime on every advance (GC contract)", async () => {
    const scopeDir = path.join(stateDir, OVERLAY_BASE_SUBDIR, overlayScopeHash(SCOPE.repoUrl, SCOPE.runtimeKey));
    const c1 = commit("c1");
    await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c1 }),
      isAncestor,
    });
    const mtime1 = fs.statSync(scopeDir).mtimeMs;

    await new Promise((r) => setTimeout(r, 10));
    const c2 = commit("c2");
    await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c2 }),
      isAncestor,
    });
    const mtime2 = fs.statSync(scopeDir).mtimeMs;
    expect(mtime2).toBeGreaterThan(mtime1);
  });
});

describe("overlay-base: copySnapshotToBase", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ob-copy-"));
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it("materializes each generation at its own immutable path (no cross-generation mutation)", async () => {
    const stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const scopeHash = "deadbeefdeadbeef";

    const snap1 = path.join(tmpDir, "snap1");
    fs.mkdirSync(path.join(snap1, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(snap1, "node_modules", "a.js"), "old");
    const base1 = await copySnapshotToBase(stateDir, snap1, scopeHash, 1);
    expect(base1).toBe(overlayBaseGenDir(stateDir, scopeHash, 1));

    const snap2 = path.join(tmpDir, "snap2");
    fs.mkdirSync(path.join(snap2, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(snap2, "node_modules", "a.js"), "new");
    const base2 = await copySnapshotToBase(stateDir, snap2, scopeHash, 2);

    expect(base2).toBe(overlayBaseGenDir(stateDir, scopeHash, 2));
    expect(fs.readFileSync(path.join(base2, "node_modules", "a.js"), "utf8")).toBe("new");
    expect(fs.readFileSync(path.join(base1, "node_modules", "a.js"), "utf8")).toBe("old");
    const entries = fs.readdirSync(path.join(stateDir, OVERLAY_BASE_SUBDIR, scopeHash));
    expect(entries.filter((e) => e.startsWith(".tmp-"))).toEqual([]);
  });

  it("rebuilds a crash-orphaned generation dir (rename landed, pointer write didn't)", async () => {
    const stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const scopeHash = "deadbeefdeadbeef";
    const orphan = overlayBaseGenDir(stateDir, scopeHash, 3);
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, "stale.txt"), "leftover");

    const snap = path.join(tmpDir, "snap");
    fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, "fresh.txt"), "fresh");
    const base = await copySnapshotToBase(stateDir, snap, scopeHash, 3);
    expect(fs.readFileSync(path.join(base, "fresh.txt"), "utf8")).toBe("fresh");
    expect(fs.existsSync(path.join(base, "stale.txt"))).toBe(false);
  });

  it("keeps file and directory mtimes, with and without a link base", async () => {
    const snap = (n: number, newer: string): string => {
      const dir = path.join(tmpDir, `mtime-${n}`);
      fs.mkdirSync(path.join(dir, "deps"), { recursive: true });
      fs.writeFileSync(path.join(dir, "deps", "liba.rlib"), newer);
      fs.writeFileSync(path.join(dir, "deps", "libb.rlib"), newer);
      // The dependent (b) is newer than its dependency (a), against the copy order's own times.
      fs.utimesSync(path.join(dir, "deps", "liba.rlib"), 1000 * n, 1000 * n);
      fs.utimesSync(path.join(dir, "deps", "libb.rlib"), 1000 * n + 5, 1000 * n + 5);
      fs.utimesSync(path.join(dir, "deps"), 1000 * n + 7, 1000 * n + 7);
      return dir;
    };
    const stateDir = path.join(tmpDir, "state");
    const mtimes = (base: string): number[] =>
      ["deps/liba.rlib", "deps/libb.rlib", "deps"].map((p) => fs.statSync(path.join(base, p)).mtimeMs / 1000);

    const g1 = await copySnapshotToBase(stateDir, snap(1, "one"), "cafebabecafebabe", 1);
    expect(mtimes(g1)).toEqual([1000, 1005, 1007]);
    const g2 = await copySnapshotToBase(stateDir, snap(2, "two"), "cafebabecafebabe", 2, g1);
    expect(mtimes(g2)).toEqual([2000, 2005, 2007]);
    expect(mtimes(g1)).toEqual([1000, 1005, 1007]);
  });

  it("copies into a read-only directory and keeps its mode", async () => {
    const snap = path.join(tmpDir, "snap-ro");
    fs.mkdirSync(path.join(snap, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(snap, "pkg", "index.js"), "x");
    fs.chmodSync(path.join(snap, "pkg"), 0o555);
    const base = await copySnapshotToBase(path.join(tmpDir, "state"), snap, "cafebabecafebabe", 1);
    const pkg = path.join(base, "pkg");
    const mode = fs.statSync(pkg).mode;
    for (const dir of [pkg, path.join(snap, "pkg")]) fs.chmodSync(dir, 0o755);
    expect(fs.readFileSync(path.join(pkg, "index.js"), "utf8")).toBe("x");
    // The shared group's write bit may be added; the owner's must not be.
    expect(mode & 0o700).toBe(0o500);
  });

  it("preserves symlinks rather than dereferencing them", async () => {
    const stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const snap = path.join(tmpDir, "snap");
    fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, "real.js"), "x");
    fs.symlinkSync("real.js", path.join(snap, "link.js"));
    const base = await copySnapshotToBase(stateDir, snap, "cafebabecafebabe", 1);
    expect(fs.lstatSync(path.join(base, "link.js")).isSymbolicLink()).toBe(true);
  });
});

describe("overlay-base: hardlink-dedup materialize (docs/183 generation dedup)", () => {
  let tmpDir: string;
  let stateDir: string;
  const scopeHash = "feedfacefeedface";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ob-dedup-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  function snap(name: string, files: Record<string, string>): string {
    const dir = path.join(tmpDir, name);
    for (const [rel, content] of Object.entries(files)) {
      const p = path.join(dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
    return dir;
  }

  function ino(p: string): number {
    return fs.lstatSync(p).ino;
  }

  it("hardlinks unchanged files to the previous generation and copies changed ones", async () => {
    const g1 = await copySnapshotToBase(
      stateDir,
      snap("s1", { "node_modules/lib/index.js": "unchanged", "node_modules/lib/v.js": "1.0.0" }),
      scopeHash,
      1,
    );
    const g2 = await copySnapshotToBase(
      stateDir,
      snap("s2", { "node_modules/lib/index.js": "unchanged", "node_modules/lib/v.js": "2.0.0" }),
      scopeHash,
      2,
      g1,
    );
    expect(ino(path.join(g2, "node_modules/lib/index.js"))).toBe(
      ino(path.join(g1, "node_modules/lib/index.js")),
    );
    expect(ino(path.join(g2, "node_modules/lib/v.js"))).not.toBe(
      ino(path.join(g1, "node_modules/lib/v.js")),
    );
    expect(fs.readFileSync(path.join(g2, "node_modules/lib/v.js"), "utf8")).toBe("2.0.0");
    expect(fs.readFileSync(path.join(g1, "node_modules/lib/v.js"), "utf8")).toBe("1.0.0");
  });

  it("does NOT link a same-size, same-mtime file whose content changed (npm's constant mtimes)", async () => {
    const s1 = snap("s1", { "node_modules/x.js": "AAAA" });
    const s2 = snap("s2", { "node_modules/x.js": "BBBB" });
    const epoch = new Date("1985-10-26T08:15:00Z");
    fs.utimesSync(path.join(s1, "node_modules/x.js"), epoch, epoch);
    fs.utimesSync(path.join(s2, "node_modules/x.js"), epoch, epoch);

    const g1 = await copySnapshotToBase(stateDir, s1, scopeHash, 1);
    const g2 = await copySnapshotToBase(stateDir, s2, scopeHash, 2, g1);
    expect(fs.readFileSync(path.join(g2, "node_modules/x.js"), "utf8")).toBe("BBBB");
    expect(ino(path.join(g2, "node_modules/x.js"))).not.toBe(ino(path.join(g1, "node_modules/x.js")));
  });

  it("does not follow a link in the previous generation out of the base", async () => {
    const outside = snap("outside", { "index.js": "same" });
    const s1 = path.join(tmpDir, "s1");
    fs.mkdirSync(s1);
    fs.symlinkSync(outside, path.join(s1, "lib"));
    const g1 = await copySnapshotToBase(stateDir, s1, scopeHash, 1);
    const g2 = await copySnapshotToBase(stateDir, snap("s2", { "lib/index.js": "same" }), scopeHash, 2, g1);
    expect(ino(path.join(g2, "lib/index.js"))).not.toBe(ino(path.join(outside, "index.js")));
  });

  it("does not change the previous generation's mtime through a deduplicated file", async () => {
    const s1 = snap("s1", { "lib.rlib": "same" });
    const s2 = snap("s2", { "lib.rlib": "same" });
    fs.utimesSync(path.join(s1, "lib.rlib"), 1000, 1000);
    fs.utimesSync(path.join(s2, "lib.rlib"), 2000, 2000);
    const g1 = await copySnapshotToBase(stateDir, s1, scopeHash, 1);
    const g2 = await copySnapshotToBase(stateDir, s2, scopeHash, 2, g1);
    expect(ino(path.join(g2, "lib.rlib"))).toBe(ino(path.join(g1, "lib.rlib")));
    expect(fs.statSync(path.join(g1, "lib.rlib")).mtimeMs).toBe(1000_000);
  });

  it("handles added and removed paths (no stale carry-over from the link base)", async () => {
    const g1 = await copySnapshotToBase(
      stateDir,
      snap("s1", { "node_modules/old-dep/index.js": "x", "node_modules/keep.js": "k" }),
      scopeHash,
      1,
    );
    const g2 = await copySnapshotToBase(
      stateDir,
      snap("s2", { "node_modules/new-dep/index.js": "y", "node_modules/keep.js": "k" }),
      scopeHash,
      2,
      g1,
    );
    expect(fs.existsSync(path.join(g2, "node_modules/old-dep"))).toBe(false);
    expect(fs.readFileSync(path.join(g2, "node_modules/new-dep/index.js"), "utf8")).toBe("y");
    expect(ino(path.join(g2, "node_modules/keep.js"))).toBe(ino(path.join(g1, "node_modules/keep.js")));
  });

  it("recreates symlinks verbatim instead of hardlinking them", async () => {
    const s1 = snap("s1", { "node_modules/.bin-real.js": "bin" });
    fs.symlinkSync(".bin-real.js", path.join(s1, "node_modules", "alias.js"));
    const g1 = await copySnapshotToBase(stateDir, s1, scopeHash, 1);

    const s2 = snap("s2", { "node_modules/.bin-real.js": "bin" });
    fs.symlinkSync(".bin-real.js", path.join(s2, "node_modules", "alias.js"));
    const g2 = await copySnapshotToBase(stateDir, s2, scopeHash, 2, g1);

    const l = path.join(g2, "node_modules", "alias.js");
    expect(fs.lstatSync(l).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(l)).toBe(".bin-real.js");
  });

  it("does not link files whose modes differ even with identical content", async () => {
    const s1 = snap("s1", { "node_modules/run.sh": "#!/bin/sh" });
    fs.chmodSync(path.join(s1, "node_modules/run.sh"), 0o755);
    const g1 = await copySnapshotToBase(stateDir, s1, scopeHash, 1);

    const s2 = snap("s2", { "node_modules/run.sh": "#!/bin/sh" });
    fs.chmodSync(path.join(s2, "node_modules/run.sh"), 0o644);
    const g2 = await copySnapshotToBase(stateDir, s2, scopeHash, 2, g1);

    expect(ino(path.join(g2, "node_modules/run.sh"))).not.toBe(ino(path.join(g1, "node_modules/run.sh")));
    const mode = fs.lstatSync(path.join(g2, "node_modules/run.sh")).mode & 0o777;
    expect(mode & 0o111).toBe(0);
    expect(mode).toBe(process.env.SHIPIT_SESSION_WORKER_UID ? 0o664 : 0o644);
  });

  it("falls back to a plain copy when the link base is missing", async () => {
    const g2 = await copySnapshotToBase(
      stateDir,
      snap("s1", { "node_modules/a.js": "a" }),
      scopeHash,
      2,
      path.join(tmpDir, "no-such-generation"),
    );
    expect(fs.readFileSync(path.join(g2, "node_modules/a.js"), "utf8")).toBe("a");
  });

  it("publishBase advance dedups against the superseded generation end-to-end", async () => {
    const { dir: repoDir, commit } = makeRepo();
    const isAncestor = ancestryOf(repoDir);
    const candidate = (commitSha: string, dir: string): PublishCandidate => ({
      commit: commitSha,
      exitCode: 0,
      preUserInstall: true,
      sourceIsDefaultBranch: true,
      snapshotDir: dir,
    });

    const c1 = commit("one");
    const r1 = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate(c1, snap("p1", { "node_modules/same.js": "S", "node_modules/v.js": "1" })),
      isAncestor,
    });
    expect(r1.outcome).toBe("created");

    const c2 = commit("two");
    const r2 = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate(c2, snap("p2", { "node_modules/same.js": "S", "node_modules/v.js": "2" })),
      isAncestor,
    });
    expect(r2.outcome).toBe("advanced");
    const g1 = r1.pointer!.baseDir;
    const g2 = r2.pointer!.baseDir;
    expect(ino(path.join(g2, "node_modules/same.js"))).toBe(ino(path.join(g1, "node_modules/same.js")));
    expect(ino(path.join(g2, "node_modules/v.js"))).not.toBe(ino(path.join(g1, "node_modules/v.js")));
  });
});

describe("overlay-base: content-equal forward publishes do not rotate the generation", () => {
  usePublishFixture();

  const RUNTIME_KEY = "worker|x64|glibc-2.39|node22";
  const INSTALL_COMMANDS = ["npm ci"];

  function candidate(
    over: Partial<PublishCandidate> & { commit: string },
    stamp: Partial<{ runtimeKey: string; installCommands: string[]; depsHash: string | null }> = {},
  ): PublishCandidate {
    return {
      exitCode: 0,
      preUserInstall: true,
      sourceIsDefaultBranch: true,
      snapshotDir: snapshot(over.commit),
      contentKeyDescribesTree: true,
      markerStamp: {
        runtimeKey: RUNTIME_KEY,
        installCommands: INSTALL_COMMANDS,
        depsHash: "sha256:deps-v1",
        ...stamp,
      },
      ...over,
    };
  }

  it("advances only the lineage: same generation, same baseDir, same depth, nothing materialized", async () => {
    const scopeHash = overlayScopeHash(SCOPE.repoUrl, SCOPE.runtimeKey);
    const materialized: number[] = [];
    const materialize = (
      snapshotDir: string,
      hash: string,
      generation: number,
      linkDedupBaseDir?: string,
    ): Promise<string> => {
      materialized.push(generation);
      return copySnapshotToBase(stateDir, snapshotDir, hash, generation, linkDedupBaseDir);
    };

    const c1 = commit("deps land");
    const r1 = await publishBase({
      stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor, materialize,
    });
    expect(r1.outcome).toBe("created");
    expect(materialized).toEqual([1]);

    const c2 = commit("code-only change");
    const r2 = await publishBase({
      stateDir, scope: SCOPE, candidate: candidate({ commit: c2 }), isAncestor, materialize,
    });

    expect(r2.outcome).toBe("lineage-advanced");
    expect(r2.pointer?.commit).toBe(c2);
    expect(r2.pointer).toMatchObject({ generation: 1, depth: 1 });
    expect(r2.pointer?.baseDir).toBe(overlayBaseGenDir(stateDir, scopeHash, 1));
    expect(materialized).toEqual([1]);
    expect(fs.existsSync(overlayBaseGenDir(stateDir, scopeHash, 2))).toBe(false);
    expect(readBasePointer(stateDir, SCOPE)).toMatchObject({ commit: c2, generation: 1, depth: 1 });
  });

  it("does not hand a generation to the worker uid when nothing was materialized", async () => {
    const chowned: string[] = [];
    const chownBaseDir = (dir: string): void => { chowned.push(dir); };
    const c1 = commit("deps land");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor, chownBaseDir });
    chowned.length = 0;

    const c2 = commit("code-only change");
    const res = await publishBase({
      stateDir, scope: SCOPE, candidate: candidate({ commit: c2 }), isAncestor, chownBaseDir,
    });
    expect(res.outcome).toBe("lineage-advanced");
    expect(chowned).toEqual([]);
  });

  it("a REAL dependency change still rotates the generation (the eviction path stays live)", async () => {
    const c1 = commit("deps land");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });

    const c2 = commit("bump a dependency");
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c2 }, { depsHash: "sha256:deps-v2" }),
      isAncestor,
    });
    expect(res.outcome).toBe("advanced");
    expect(res.pointer).toMatchObject({ commit: c2, depth: 2, generation: 2 });
  });

  it.each([
    ["a changed worker runtime key", { runtimeKey: "worker|arm64|musl|node22" }],
    ["a changed install command list", { installCommands: ["npm ci", "npm run codegen"] }],
    ["an unknown (null) content key", { depsHash: null }],
  ])("rotates conservatively on %s", async (_label, stamp) => {
    const c1 = commit("deps land");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });

    const c2 = commit("next");
    const res = await publishBase({
      stateDir, scope: SCOPE, candidate: candidate({ commit: c2 }, stamp), isAncestor,
    });
    expect(res.outcome).toBe("advanced");
    expect(res.pointer).toMatchObject({ commit: c2, generation: 2 });
  });

  it("rotates conservatively when the caller does not vouch that the key describes the tree", async () => {
    const c1 = commit("deps land");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });

    const c2 = commit("change a postinstall input");
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c2, contentKeyDescribesTree: false }),
      isAncestor,
    });
    expect(res.outcome).toBe("advanced");
    expect(res.pointer).toMatchObject({ commit: c2, generation: 2 });
  });

  it("rotates conservatively when the flag is absent entirely (absent means false)", async () => {
    const c1 = commit("deps land");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });

    const c2 = commit("next");
    const bare = { ...candidate({ commit: c2 }) };
    delete bare.contentKeyDescribesTree;
    const res = await publishBase({ stateDir, scope: SCOPE, candidate: bare, isAncestor });
    expect(res.outcome).toBe("advanced");
    expect(res.pointer).toMatchObject({ commit: c2, generation: 2 });
  });

  it("rotates conservatively when the CURRENT pointer's marker records depsHash: null", async () => {
    const c1 = commit("deps land");
    await publishBase({
      stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }, { depsHash: null }), isAncestor,
    });
    expect(readBasePointer(stateDir, SCOPE)?.marker?.depsHash).toBeNull();

    const c2 = commit("next");
    const res = await publishBase({
      stateDir, scope: SCOPE, candidate: candidate({ commit: c2 }), isAncestor,
    });
    expect(res.outcome).toBe("advanced");
    expect(res.pointer).toMatchObject({ commit: c2, generation: 2 });
  });

  it("rotates conservatively when the candidate carries no marker stamp at all", async () => {
    const c1 = commit("deps land");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });

    const c2 = commit("next");
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: { ...candidate({ commit: c2 }), markerStamp: undefined },
      isAncestor,
    });
    expect(res.outcome).toBe("advanced");
    expect(res.pointer).toMatchObject({ commit: c2, generation: 2 });
  });

  it("rotates conservatively over a LEGACY pointer written before depsHash existed", async () => {
    const c1 = commit("deps land");
    await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: c1 }, { depsHash: undefined as unknown as string }),
      isAncestor,
    });
    expect(readBasePointer(stateDir, SCOPE)?.marker?.depsHash).toBeUndefined();

    const c2 = commit("next");
    const res = await publishBase({
      stateDir, scope: SCOPE, candidate: candidate({ commit: c2 }), isAncestor,
    });
    expect(res.outcome).toBe("advanced");
    expect(res.pointer).toMatchObject({ commit: c2, generation: 2 });
  });

  it("keeps a force-push lineage reset rotating even when the content key matches", async () => {
    const c1 = commit("deps land");
    await publishBase({ stateDir, scope: SCOPE, candidate: candidate({ commit: c1 }), isAncestor });

    const rewritten = forcePushDivergentHistory();
    const res = await publishBase({
      stateDir,
      scope: SCOPE,
      candidate: candidate({ commit: rewritten }),
      isAncestor,
      currentDefaultCommit: rewritten,
    });
    expect(res.outcome).toBe("reset");
    expect(res.pointer).toMatchObject({ commit: rewritten, depth: 1, generation: 2 });
  });

  it("a content-equal publish never trips the depth cap (no layer was added)", async () => {
    const depthCap = 3;
    const commits = [commit("a"), commit("b"), commit("c"), commit("d")];
    const outcomes: string[] = [];
    for (const c of commits) {
      const res = await publishBase({
        stateDir, scope: SCOPE, candidate: candidate({ commit: c }), isAncestor, depthCap,
      });
      outcomes.push(res.outcome);
    }
    expect(outcomes).toEqual(["created", "lineage-advanced", "lineage-advanced", "lineage-advanced"]);
    expect(readBasePointer(stateDir, SCOPE)).toMatchObject({
      commit: commits[commits.length - 1],
      depth: 1,
      generation: 1,
    });
  });
});

/**
 * `withScopeLock` is the ONE serialization point for publish, selection and the janitor sweep
 * (docs/276-shared-package-cache-integrity section 5). It had a real defect: the exit path read its
 * queue link back off the map after awaiting, so two callers that enqueued in the same tick both
 * ended up holding the SECOND one's link — the first deleted it on exit and a third caller found an
 * empty map and entered while the second was still running (review, 2026-09-21).
 */
describe("overlay-base: withScopeLock mutual exclusion", () => {
  it("admits exactly one holder at a time, including a caller that arrives mid-queue", async () => {
    const order: string[] = [];
    const gates = new Map<string, () => void>();
    const run = (name: string): Promise<void> =>
      withScopeLock("scope-a", async () => {
        order.push(`${name}-in`);
        await new Promise<void>((r) => gates.set(name, r));
        order.push(`${name}-out`);
      });

    // A and B enqueue in the same tick: that is the shape that produced the shared link.
    const a = run("A");
    const b = run("B");
    await waitFor(() => gates.has("A"));
    gates.get("A")!();
    await a;

    await waitFor(() => gates.has("B"));
    // C arrives while B holds the lock and must wait for it.
    const c = run("C");
    await drainMicrotasks();
    expect(order).toEqual(["A-in", "A-out", "B-in"]);

    gates.get("B")!();
    await b;
    await waitFor(() => gates.has("C"));
    gates.get("C")!();
    await c;
    expect(order).toEqual(["A-in", "A-out", "B-in", "B-out", "C-in", "C-out"]);
  });

  it("does not let one caller's failure block or overlap the next", async () => {
    const order: string[] = [];
    const failing = withScopeLock("scope-b", async () => {
      order.push("first");
      throw new Error("boom");
    });
    const next = withScopeLock("scope-b", async () => { order.push("second"); });
    await expect(failing).rejects.toThrow("boom");
    await next;
    expect(order).toEqual(["first", "second"]);
  });
});

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  if (!cond()) throw new Error("condition never became true");
}
