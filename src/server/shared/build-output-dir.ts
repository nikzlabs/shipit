import fs from "node:fs";
import path from "node:path";

const CACHE_TAG = "CACHEDIR.TAG";
const CACHE_TAG_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";

// The first is the cache directory standard (bford.info/cachedir). Cargo writes it only in a `target` that it
// created itself, and the second in each one. A name is not enough: `target` can be a source folder.
const MARKER_FILES = [CACHE_TAG, ".rustc_info.json"];

export function isBuildOutputMarker(filePath: string): boolean {
  const name = path.basename(filePath);
  if (!MARKER_FILES.includes(name)) return false;
  try {
    if (!fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) return false;
    if (name !== CACHE_TAG) return true;
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const head = Buffer.alloc(CACHE_TAG_SIGNATURE.length);
      fs.readSync(fd, head, 0, head.length, 0);
      return head.toString("latin1") === CACHE_TAG_SIGNATURE;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Whether a tool marked this directory as output that it can make again. Pass the listing when you have it. */
export function isBuildOutputDir(dir: string, entries?: readonly fs.Dirent[]): boolean {
  return MARKER_FILES.some((name) =>
    (entries === undefined || entries.some((e) => e.name === name)) && isBuildOutputMarker(path.join(dir, name)));
}
