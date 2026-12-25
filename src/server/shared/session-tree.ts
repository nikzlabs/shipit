import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Orchestrator access to a tree that a session can write to: its credentials, its checkout and its
 * shared state. The session chooses what every name in such a tree is, and can change it between
 * two calls, so these helpers hold three rules:
 *
 * - nothing outside `root` is read, written or deleted on a session's behalf;
 * - only a regular file is read, and no open waits (a FIFO would stop the whole orchestrator);
 * - directories are walked through descriptors, so a later rename cannot redirect the operation.
 *
 * `root` itself must be a directory that the session cannot replace.
 */

const { O_RDONLY, O_WRONLY, O_APPEND, O_CREAT, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;

// Paths under a descriptor have no PATH_MAX, so a session could otherwise nest without limit.
const MAX_REL_LENGTH = 4096;

const descriptorPath = (fd: number): string => `/proc/self/fd/${fd}`;

function segmentsOf(rel: string): string[] | null {
  if (rel.length > MAX_REL_LENGTH || path.isAbsolute(rel)) return null;
  const segments = rel.split("/").filter((s) => s !== "" && s !== ".");
  return segments.includes("..") ? null : segments;
}

function openDir(target: string, flags = 0): number | null {
  try {
    return fs.openSync(target, O_RDONLY | O_DIRECTORY | flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return null;
    throw err;
  }
}

export interface TreeDirOptions {
  create?: boolean;
  /** With `create`: remove a link or file that is in the place of a directory. */
  replace?: boolean;
  mode?: number;
}

/**
 * Runs `fn` with a path that stays bound to the directory `root/rel`, and returns its result.
 * Null when a component is missing or is not a real directory. The path is valid only inside `fn`.
 */
export function withTreeDir<T>(
  root: string,
  rel: string,
  fn: (dir: string) => T,
  opts: TreeDirOptions = {},
): T | null {
  const segments = segmentsOf(rel);
  if (segments === null) return null;
  if (opts.create) fs.mkdirSync(root, { recursive: true });
  let fd = openDir(root);
  if (fd === null) return null;
  try {
    for (const segment of segments) {
      const at = path.join(descriptorPath(fd), segment);
      let next = openDir(at, O_NOFOLLOW);
      if (next === null && opts.create) {
        if (opts.replace && fs.lstatSync(at, { throwIfNoEntry: false })) fs.unlinkSync(at);
        try {
          fs.mkdirSync(at, { mode: opts.mode ?? 0o777 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
        next = openDir(at, O_NOFOLLOW);
      }
      if (next === null) return null;
      fs.closeSync(fd);
      fd = next;
    }
    return fn(descriptorPath(fd));
  } finally {
    fs.closeSync(fd);
  }
}

export function isTreeDir(root: string, rel: string): boolean {
  return withTreeDir(root, rel, () => true) === true;
}

/** What is at `root/rel`; "linked" when it, or a directory on the way to it, is a link. Throws when it cannot tell. */
export function treeEntry(root: string, rel: string): "absent" | "linked" | "present" {
  const segments = segmentsOf(rel);
  if (segments === null) return "absent";
  for (let i = 0; i < segments.length; i++) {
    const stat = withTreeDir(root, segments.slice(0, i).join("/"), (dir) =>
      fs.lstatSync(path.join(dir, segments[i]), { throwIfNoEntry: false }));
    if (!stat) return "absent";
    if (stat.isSymbolicLink()) return "linked";
  }
  return "present";
}

/** Removes the first component of `rel` that exists and is not a real directory. */
export function clearNonDirectories(root: string, rel: string): void {
  const segments = segmentsOf(rel);
  if (segments === null) return;
  for (let i = 0; i < segments.length; i++) {
    const cleared = withTreeDir(root, segments.slice(0, i).join("/"), (dir) => {
      const at = path.join(dir, segments[i]);
      const stat = fs.lstatSync(at, { throwIfNoEntry: false });
      if (!stat) return true;
      if (stat.isDirectory()) return false;
      fs.unlinkSync(at);
      console.warn(`[session-tree] removed a non-directory at ${path.join(root, ...segments.slice(0, i + 1))}`);
      return true;
    });
    if (cleared !== false) return;
  }
}

/** Removes `root/rel` when it is anything but a regular file. */
export function clearNonFile(root: string, rel: string): void {
  withTreeDir(root, path.dirname(rel), (dir) => {
    const at = path.join(dir, path.basename(rel));
    const stat = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!stat || stat.isFile()) return;
    fs.rmSync(at, { recursive: true, force: true });
    console.warn(`[session-tree] removed a non-file at ${path.join(root, rel)}`);
  });
}

class RefusedTreeFileError extends Error {}

// No regular file is there: nothing at the path, a link that leads nowhere, or a socket.
const NO_FILE_CODES: ReadonlySet<string | undefined> = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENXIO"]);

/** Throws as `open` does, and a `RefusedTreeFileError` for what is not a regular file inside `root`. */
function openTreeFile(root: string, rel: string): number {
  const file = path.join(root, rel);
  const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new RefusedTreeFileError(`${file} is not a regular file`);
    let real: string;
    try {
      real = fs.readlinkSync(descriptorPath(fd));
    } catch {
      // No /proc: a developer's macOS.
      real = fs.realpathSync(file);
    }
    if (!real.startsWith(`${fs.realpathSync(root)}${path.sep}`)) throw new RefusedTreeFileError(`${file} is outside ${root}`);
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

/** A link is followed while its target is inside `root`. */
export function readTreeFile(root: string, rel: string): Buffer {
  const fd = openTreeFile(root, rel);
  try {
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Runs `fn` with a path that stays bound to the opened file, so that a check and a later copy use
 * the same one. Null when there is no regular file at `rel` inside `root`. A read that fails for
 * another reason throws: a caller that deletes what it could not read would lose the only copy.
 */
export function withTreeFile<T>(root: string, rel: string, fn: (file: string) => T): T | null {
  let fd: number;
  try {
    fd = openTreeFile(root, rel);
  } catch (err) {
    if (err instanceof RefusedTreeFileError || NO_FILE_CODES.has((err as NodeJS.ErrnoException).code)) return null;
    throw err;
  }
  try {
    return fn(descriptorPath(fd));
  } finally {
    fs.closeSync(fd);
  }
}

/** For a record that ShipIt can do without: null for every file it cannot read. */
export function readTreeText(root: string, rel: string): string | null {
  try {
    return readTreeFile(root, rel).toString("utf8");
  } catch {
    return null;
  }
}

/** Replaces the entry whole, so a link or FIFO at `rel` is never written through. */
function placeTreeFile(root: string, rel: string, fill: (tmp: string) => void): void {
  const placed = withTreeDir(root, path.dirname(rel), (dir) => {
    const target = path.join(dir, path.basename(rel));
    // Not derived from the target's name, which can already be as long as a name may be.
    const tmp = path.join(dir, `.shipit-tmp-${randomUUID()}`);
    try {
      fill(tmp);
      fs.renameSync(tmp, target);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return true;
  }, { create: true });
  if (!placed) throw new Error(`${path.join(root, path.dirname(rel))} is not a real directory`);
}

export function writeTreeFile(root: string, rel: string, data: string | Buffer, mode = 0o600): void {
  placeTreeFile(root, rel, (tmp) => fs.writeFileSync(tmp, data, { flag: "wx", mode }));
}

/** `src` is trusted: a link there is followed. `times` sets the copy's timestamps. */
export function copyFileIntoTree(src: string, root: string, rel: string, times?: fs.Stats): void {
  placeTreeFile(root, rel, (tmp) => {
    fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
    if (times) fs.utimesSync(tmp, times.atime, times.mtime);
  });
}

/** Appends in place, which keeps the file's owner. */
export function appendTreeFile(root: string, rel: string, data: string): void {
  const done = withTreeDir(root, path.dirname(rel), (dir) => {
    const fd = fs.openSync(
      path.join(dir, path.basename(rel)),
      O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK,
      0o644,
    );
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error(`${path.join(root, rel)} is not a regular file`);
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  }, { create: true });
  if (!done) throw new Error(`${path.join(root, path.dirname(rel))} is not a real directory`);
}

/** Copies a trusted file or directory over `root/rel`; links in `src` become what they point to. */
export function copyIntoTree(
  src: string,
  root: string,
  rel: string,
  include: (source: string) => boolean = () => true,
): void {
  if (!include(src)) return;
  const stat = fs.statSync(src, { throwIfNoEntry: false });
  if (stat?.isFile()) {
    copyFileIntoTree(src, root, rel);
    return;
  }
  if (!stat?.isDirectory()) return;
  const made = withTreeDir(root, rel, () => true, { create: true, replace: true, mode: stat.mode & 0o777 });
  if (!made) throw new Error(`could not make ${path.join(root, rel)} a real directory`);
  for (const entry of fs.readdirSync(src)) {
    copyIntoTree(path.join(src, entry), root, path.join(rel, entry), include);
  }
}

/**
 * Copies files from one place in a session's tree to another, where the target has none yet.
 * False when there is nothing at `from`. Throws, after the rest is copied, when something there could
 * not be kept: also for a link to a directory or out of the tree, which is not followed.
 */
export function mergeWithinTree(
  root: string,
  from: string,
  to: string,
  include: (name: string) => boolean = () => true,
): boolean {
  const entries = withTreeDir(root, from, (dir) => fs.readdirSync(dir));
  if (entries !== null) {
    const failures: unknown[] = [];
    for (const name of entries) {
      if (!include(name)) continue;
      try {
        mergeWithinTree(root, path.join(from, name), path.join(to, name), include);
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length > 0) throw failures[0];
    return true;
  }
  const copied = withTreeFile(root, from, (file) => {
    const present = withTreeDir(root, path.dirname(to), (dir) =>
      fs.lstatSync(path.join(dir, path.basename(to)), { throwIfNoEntry: false }));
    if (present && !present.isFile()) throw new Error(`${path.join(root, to)} is in the way of a file`);
    if (!present) copyFileIntoTree(file, root, to);
    return true;
  });
  if (copied) return true;
  if (treeEntry(root, from) === "linked") throw new Error(`${path.join(root, from)} is a link that is not followed`);
  return false;
}
