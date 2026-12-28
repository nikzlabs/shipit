import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { SessionIdentity } from "../shared/session-identity.js";

// libuv has 4 threads. A tree pass waits on the disk, so one thread stays free for all other file and DNS work.
const TREE_SLOTS = 3;

let slotsInUse = 0;
const waiting: (() => void)[] = [];

async function withTreeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (slotsInUse >= TREE_SLOTS) await new Promise<void>((resolve) => { waiting.push(resolve); });
  else slotsInUse += 1;
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else slotsInUse -= 1;
  }
}

/**
 * Visits `root` and every item that a visit returns, off the event loop. Settles only when no visit
 * runs, also after a failure, so that the caller can remove the tree.
 */
export function walkTree<T>(root: T, visit: (item: T) => Promise<T[]>): Promise<void> {
  return new Promise((resolve, reject) => {
    // Last in, first out: a visit can keep a descriptor open for its children, and this bounds how many.
    const pending: T[] = [root];
    let active = 0;
    const failures: unknown[] = [];
    const run = async (item: T): Promise<void> => {
      try {
        const found = await withTreeSlot(() => visit(item));
        for (const child of found) pending.push(child);
      } catch (error) {
        failures.push(error);
      }
      active -= 1;
      next();
    };
    const next = (): void => {
      while (failures.length === 0 && active < TREE_SLOTS && pending.length > 0) {
        active += 1;
        void run(pending.pop() as T);
      }
      if (active > 0) return;
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- rethrows what the visit threw
      if (failures.length > 0) reject(failures[0]);
      else resolve();
    };
    next();
  });
}

export interface CopyTreeOptions {
  /** Absolute source paths to leave out, with everything below them. */
  exclude: ReadonlySet<string>;
  signal: AbortSignal;
}

/**
 * Copies as `copyIntoTree` does, links in `src` become what they point to. Both trees must be out of
 * every session's reach: the paths are not bound to descriptors.
 */
export function copyTrustedTree(src: string, dst: string, opts: CopyTreeOptions): Promise<void> {
  return walkTree({ src, dst }, async (item) => {
    opts.signal.throwIfAborted();
    if (opts.exclude.has(item.src)) return [];
    let stat;
    try {
      stat = await fsp.stat(item.src);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      throw err;
    }
    if (stat.isFile()) {
      try {
        await fsp.copyFile(item.src, item.dst, fsp.constants.COPYFILE_EXCL);
      } catch (err) {
        // A CLI that runs on the source replaces and removes its files.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      return [];
    }
    if (!stat.isDirectory()) return [];
    await fsp.mkdir(item.dst, { mode: stat.mode & 0o777 });
    let names: string[];
    try {
      names = await fsp.readdir(item.src);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return names.map((name) => ({
      src: path.join(item.src, name),
      dst: path.join(item.dst, name),
    }));
  });
}

/** `root` must be out of every session's reach: the paths are not bound to descriptors. */
export function chownTrustedTree(root: string, owner: SessionIdentity, signal: AbortSignal): Promise<void> {
  return walkTree(root, async (target) => {
    signal.throwIfAborted();
    const stat = await fsp.lstat(target);
    if (stat.uid !== owner.uid || stat.gid !== owner.gid) {
      try {
        await fsp.lchown(target, owner.uid, owner.gid);
      } catch (err) {
        console.warn(`[tree-walk] chown failed for ${target}:`, err);
      }
    }
    if (!stat.isDirectory()) return [];
    return (await fsp.readdir(target)).map((name) => path.join(target, name));
  });
}

/**
 * Deletes a tree that was moved out of a session. A process of the session can still hold one of its
 * directories open and put a link there, so no path goes through a directory it can write to: each
 * subdirectory is first moved beside `root`, whose parent must be out of every session's reach.
 */
export function removeDetachedTree(root: string): Promise<void> {
  const parent = path.dirname(root);
  return walkTree(root, async (target) => {
    if (await unlinked(target)) return [];
    const found: string[] = [];
    for (const name of await fsp.readdir(target)) {
      const entry = path.join(target, name);
      if (await unlinked(entry)) continue;
      const moved = path.join(parent, randomUUID());
      await fsp.rename(entry, moved);
      found.push(moved);
    }
    await fsp.rmdir(target);
    return found;
  });
}

/** False for a directory. */
async function unlinked(target: string): Promise<boolean> {
  try {
    await fsp.unlink(target);
    return true;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT") return true;
    // macOS answers EPERM.
    if (code === "EISDIR" || code === "EPERM") return false;
    throw err;
  }
}
