import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";

import { overlayBaseGenDir, overlayScopeHash } from "./overlay-volume.js";
import { shareTreeWithAllSessions } from "./session-worker-uid.js";

export interface OverlayScope {
  repoUrl: string;
  runtimeKey: string;
  depDir?: string;
  /** Partitions the base by publisher; see PNPM_VERIFIED_NAMESPACE (docs/276 section 5). */
  namespace?: string;
}

export interface BasePointer {
  scopeHash: string;
  // Newest default-branch commit whose dependency content this generation holds.
  commit: string;
  depth: number;
  generation: number;
  baseDir: string;
  updatedAt: string;
  // Worker runtime fingerprint, which differs from the orchestrator's scope key.
  marker?: { runtimeKey: string; installCommands: string[]; depsHash?: string | null };
}

export interface PublishCandidate {
  commit: string;
  exitCode: number;
  preUserInstall: boolean;
  sourceIsDefaultBranch: boolean;
  // Export the merged tree, not just the upperdir, or unchanged lowerdir dependencies vanish.
  snapshotDir: string;
  markerStamp?: { runtimeKey: string; installCommands: string[]; depsHash?: string | null };
  // Lifecycle scripts can change output without changing the dependency hash. Reuse needs caller approval.
  contentKeyDescribesTree?: boolean;
}

export type PublishOutcome =
  | "created"
  | "advanced"
  | "lineage-advanced"
  | "flattened"
  | "reset"
  // Same commit as the pointer, but its generation directory is gone: materialize it again.
  | "repaired"
  | "skipped-equal"
  | "skipped-not-forward"
  | "skipped-ineligible";

export interface PublishResult {
  outcome: PublishOutcome;
  pointer: BasePointer | null;
}

export type IsAncestorFn = (ancestor: string, descendant: string) => Promise<boolean>;

export type MaterializeFn = (
  snapshotDir: string,
  scopeHash: string,
  generation: number,
  linkDedupBaseDir?: string,
) => Promise<string>;

export const DEFAULT_DEPTH_CAP = 16;

// Keep pointers out of mounted base contents and out of the directory swept as base scopes.
export const OVERLAY_POINTER_SUBDIR = "overlay-base-meta";

function pointerPath(stateDir: string, scopeHash: string): string {
  return path.join(stateDir, OVERLAY_POINTER_SUBDIR, `${scopeHash}.json`);
}

export function readBasePointer(stateDir: string, scope: OverlayScope): BasePointer | null {
  return readBasePointerByHash(stateDir, scopeHashOf(scope));
}

export function readBasePointerByHash(stateDir: string, scopeHash: string): BasePointer | null {
  try {
    const raw = fsSync.readFileSync(pointerPath(stateDir, scopeHash), "utf8");
    return JSON.parse(raw) as BasePointer;
  } catch {
    return null;
  }
}

function writeBasePointer(stateDir: string, pointer: BasePointer): void {
  const dir = path.join(stateDir, OVERLAY_POINTER_SUBDIR);
  fsSync.mkdirSync(dir, { recursive: true });
  const final = pointerPath(stateDir, pointer.scopeHash);
  const tmp = `${final}.tmp-${crypto.randomBytes(4).toString("hex")}`;
  fsSync.writeFileSync(tmp, JSON.stringify(pointer));
  fsSync.renameSync(tmp, final);
}

function scopeHashOf(scope: OverlayScope): string {
  return overlayScopeHash(scope.repoUrl, scope.runtimeKey, scope.depDir, scope.namespace);
}

/**
 * One lock per scope for publish (materialization and pointer swap), selection (pointer read and
 * claim) and the sweep, because a sweep could otherwise delete the generation that a selection just
 * chose. Pointer-last ordering alone does not prevent that
 * (docs/276-shared-package-cache-integrity plan.md section 5).
 * The lock is in process memory, so one orchestrator must own every operation on a scope.
 */
const scopeLocks = new Map<string, Promise<void>>();

export async function withScopeLock<T>(scopeHash: string, fn: () => Promise<T>): Promise<T> {
  const prev = scopeLocks.get(scopeHash) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  // This call's own queue link. The exit check compares with it, because a read of the map after an
  // await can return a later caller's link; deleting that one would let two callers run at once.
  const entry = (async () => {
    try {
      await prev;
    } catch {
      /* A prior holder's failure must not poison the queue. */
    }
    await gate;
  })();
  scopeLocks.set(scopeHash, entry);
  try {
    await prev;
  } catch {
    // A prior holder's failure must not block this publish.
  }
  try {
    return await fn();
  } finally {
    release();
    if (scopeLocks.get(scopeHash) === entry) scopeLocks.delete(scopeHash);
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.lstat(p)).isDirectory();
  } catch {
    return false;
  }
}

// Compare bytes: npm normalizes mtimes, so equal size and mtime do not prove equal content.
async function filesContentEqual(a: string, b: string): Promise<boolean> {
  const CHUNK = 64 * 1024;
  const [fa, fb] = await Promise.all([fs.open(a, "r"), fs.open(b, "r")]);
  const bufA = Buffer.alloc(CHUNK);
  const bufB = Buffer.alloc(CHUNK);
  try {
    for (;;) {
      const [ra, rb] = await Promise.all([
        fa.read(bufA, 0, CHUNK),
        fb.read(bufB, 0, CHUNK),
      ]);
      if (ra.bytesRead !== rb.bytesRead) return false;
      if (ra.bytesRead === 0) return true;
      if (!bufA.subarray(0, ra.bytesRead).equals(bufB.subarray(0, rb.bytesRead))) {
        return false;
      }
    }
  } finally {
    await Promise.all([fa.close().catch(() => {}), fb.close().catch(() => {})]);
  }
}

// Keeps mtimes: Cargo rebuilds a crate whose dependency's output is newer than its own.
async function materializeTree(
  srcDir: string,
  dstDir: string,
  linkDir?: string,
): Promise<void> {
  const srcStat = await fs.lstat(srcDir);
  await fs.mkdir(dstDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    const lnk = linkDir === undefined ? undefined : path.join(linkDir, entry.name);
    if (entry.isDirectory()) {
      // A link here could lead the dedup out of the base.
      await materializeTree(src, dst, lnk !== undefined && (await isDirectory(lnk)) ? lnk : undefined);
    } else if (entry.isSymbolicLink()) {
      await fs.symlink(await fs.readlink(src), dst);
    } else if (entry.isFile()) {
      if (lnk !== undefined && (await canHardlink(src, lnk))) {
        try {
          await fs.link(lnk, dst);
          continue;
        } catch {
          /* Fall back to copying. */
        }
      }
      await fs.copyFile(src, dst, fsSync.constants.COPYFILE_FICLONE);
      const { atime, mtime } = await fs.lstat(src);
      await fs.utimes(dst, atime, mtime);
    } else {
      await fs.cp(src, dst, { recursive: true, verbatimSymlinks: true });
    }
  }
  // Last: a read-only mode would stop the copy, and adding an entry moves the directory's own mtime.
  await fs.chmod(dstDir, srcStat.mode & 0o7777);
  await fs.utimes(dstDir, srcStat.atime, srcStat.mtime);
}

async function canHardlink(srcFile: string, linkFile: string): Promise<boolean> {
  let prev;
  try {
    prev = await fs.lstat(linkFile);
  } catch {
    return false;
  }
  if (!prev.isFile()) return false;
  const cur = await fs.lstat(srcFile);
  if (prev.size !== cur.size) return false;
  if ((prev.mode & 0o7777) !== (cur.mode & 0o7777)) return false;
  return filesContentEqual(srcFile, linkFile);
}

// Never replace a published generation: unlinking a mounted lowerdir breaks merged readdir.
export async function copySnapshotToBase(
  stateDir: string,
  snapshotDir: string,
  scopeHash: string,
  generation: number,
  linkDedupBaseDir?: string,
): Promise<string> {
  const genDir = overlayBaseGenDir(stateDir, scopeHash, generation);
  const scopeDir = path.dirname(genDir);
  await fs.mkdir(scopeDir, { recursive: true });

  // Normalize modes before comparing; otherwise the shared group's write bits defeat hardlink reuse.
  shareTreeWithAllSessions(snapshotDir);

  const rand = crypto.randomBytes(4).toString("hex");
  const tmp = path.join(scopeDir, `.tmp-g${generation}-${rand}`);
  try {
    const dedup = linkDedupBaseDir !== undefined && (await isDirectory(linkDedupBaseDir));
    await materializeTree(snapshotDir, tmp, dedup ? linkDedupBaseDir : undefined);
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  // A leftover next generation was never published; remove a failed attempt before renaming.
  await fs.rm(genDir, { recursive: true, force: true }).catch(() => {});
  await fs.rename(tmp, genDir);

  const now = new Date();
  await fs.utimes(scopeDir, now, now).catch(() => {
    // Creating the child already updates the directory mtime.
  });
  return genDir;
}

function isContentEqualPublish(current: BasePointer, candidate: Omit<PublishCandidate, "snapshotDir">): boolean {
  if (!candidate.contentKeyDescribesTree) return false;
  const have = current.marker;
  const want = candidate.markerStamp;
  if (!have || !want) return false;
  if (typeof have.depsHash !== "string" || typeof want.depsHash !== "string") return false;
  if (have.depsHash !== want.depsHash) return false;
  if (have.runtimeKey !== want.runtimeKey) return false;
  const a = have.installCommands;
  const b = want.installCommands;
  return a.length === b.length && a.every((cmd, i) => cmd === b[i]);
}

// Advance ordering even when content is unchanged, so a late older candidate cannot publish.
function advanceLineageOnly(
  stateDir: string,
  current: BasePointer,
  candidate: Omit<PublishCandidate, "snapshotDir">,
): PublishResult {
  const pointer: BasePointer = {
    ...current,
    commit: candidate.commit,
    updatedAt: new Date().toISOString(),
  };
  writeBasePointer(stateDir, pointer);
  return { outcome: "lineage-advanced", pointer };
}

export interface PublishBaseArgs {
  stateDir: string;
  scope: OverlayScope;
  candidate: PublishCandidate;
  isAncestor: IsAncestorFn;
  // Divergence permits a reset only when this still matches the candidate; install-time status is stale.
  currentDefaultCommit?: string;
  depthCap?: number;
  materialize?: MaterializeFn;
  // Set shared group and write modes: overlay copy-up preserves lower-file ownership and modes.
  chownBaseDir?: (dir: string) => void;
}

type PublishPlan =
  | { settled: PublishResult }
  | { next: { outcome: PublishOutcome; depth: number; generation: number }; linkDedupBaseDir?: string };

/** Call with the scope lock held. Reads no snapshot, so it can run before one is pulled. */
async function planPublish(
  args: Omit<PublishBaseArgs, "candidate"> & { candidate: Omit<PublishCandidate, "snapshotDir"> },
  scopeHash: string,
): Promise<PublishPlan> {
  const { stateDir, candidate, isAncestor } = args;
  const current = readBasePointerByHash(stateDir, scopeHash);

  if (!current) return { next: { outcome: "created", depth: 1, generation: 1 } };
  const generation = current.generation + 1;

  if (current.commit === candidate.commit) {
    // The whole-scope sweep removes the base directory but leaves this pointer
    // (`steady-state-reclaim.ts`, `wholeScopeCandidate`). Rebuild the directory, or the scope has no base
    // until the default branch moves.
    if (fsSync.existsSync(current.baseDir)) {
      return { settled: { outcome: "skipped-equal", pointer: current } };
    }
    // Depth 1, as for every other whole-tree materialization: nothing was layered on.
    return { next: { outcome: "repaired", depth: 1, generation } };
  }

  if (await isAncestor(current.commit, candidate.commit)) {
    // Keeping the generation also avoids recreating Compose containers that hold its volumes.
    // A swept generation needs a rebuild, or no session has a base until a dependency changes.
    if (isContentEqualPublish(current, candidate) && fsSync.existsSync(current.baseDir)) {
      return { settled: advanceLineageOnly(stateDir, current, candidate) };
    }
    const wouldBeDepth = current.depth + 1;
    const flatten = wouldBeDepth >= (args.depthCap ?? DEFAULT_DEPTH_CAP);
    return {
      next: flatten
        ? { outcome: "flattened", depth: 1, generation }
        : { outcome: "advanced", depth: wouldBeDepth, generation },
      linkDedupBaseDir: current.baseDir,
    };
  }

  if (await isAncestor(candidate.commit, current.commit)) {
    return { settled: { outcome: "skipped-not-forward", pointer: current } };
  }

  if (args.currentDefaultCommit && candidate.commit === args.currentDefaultCommit) {
    return { next: { outcome: "reset", depth: 1, generation }, linkDedupBaseDir: current.baseDir };
  }
  return { settled: { outcome: "skipped-not-forward", pointer: current } };
}

function isEligible(candidate: Omit<PublishCandidate, "snapshotDir">): boolean {
  return candidate.exitCode === 0 && candidate.preUserInstall && candidate.sourceIsDefaultBranch;
}

/**
 * Settles a publish that needs no snapshot, or returns null. Most sessions end here, and a snapshot
 * can be several gigabytes. `publishBase` decides again, because the pointer can move during the pull.
 */
export async function publishWithoutSnapshot(
  args: Omit<PublishBaseArgs, "candidate"> & { candidate: Omit<PublishCandidate, "snapshotDir"> },
): Promise<PublishResult | null> {
  const scopeHash = scopeHashOf(args.scope);
  if (!isEligible(args.candidate)) {
    return { outcome: "skipped-ineligible", pointer: readBasePointerByHash(args.stateDir, scopeHash) };
  }
  return withScopeLock(scopeHash, async () => {
    const plan = await planPublish(args, scopeHash);
    return "settled" in plan ? plan.settled : null;
  });
}

export async function publishBase(args: PublishBaseArgs): Promise<PublishResult> {
  const { stateDir, scope, candidate } = args;
  const scopeHash = scopeHashOf(scope);
  const materialize: MaterializeFn =
    args.materialize ??
    ((snapshotDir, hash, generation, linkDedupBaseDir) =>
      copySnapshotToBase(stateDir, snapshotDir, hash, generation, linkDedupBaseDir));
  const chownBaseDir = args.chownBaseDir ?? shareTreeWithAllSessions;

  if (!isEligible(candidate)) {
    return { outcome: "skipped-ineligible", pointer: readBasePointerByHash(stateDir, scopeHash) };
  }

  return withScopeLock(scopeHash, async () => {
    const plan = await planPublish(args, scopeHash);
    if ("settled" in plan) return plan.settled;
    return finalize(stateDir, materialize, chownBaseDir, candidate, scopeHash, plan.next, plan.linkDedupBaseDir);
  });
}

async function finalize(
  stateDir: string,
  materialize: MaterializeFn,
  chownBaseDir: (dir: string) => void,
  candidate: PublishCandidate,
  scopeHash: string,
  next: { outcome: PublishOutcome; depth: number; generation: number },
  linkDedupBaseDir?: string,
): Promise<PublishResult> {
  const baseDir = await materialize(candidate.snapshotDir, scopeHash, next.generation, linkDedupBaseDir);
  // Set access before publishing the pointer that lets sessions mount the generation.
  chownBaseDir(baseDir);
  const pointer: BasePointer = {
    scopeHash,
    commit: candidate.commit,
    depth: next.depth,
    generation: next.generation,
    baseDir,
    updatedAt: new Date().toISOString(),
    ...(candidate.markerStamp ? { marker: candidate.markerStamp } : {}),
  };
  writeBasePointer(stateDir, pointer);
  return { outcome: next.outcome, pointer };
}
