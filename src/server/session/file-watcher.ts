import { EventEmitter } from "node:events";
import fs, { type Stats } from "node:fs";
import path from "node:path";

import chokidar, { type FSWatcher } from "chokidar";

import { isBuildOutputDir, isBuildOutputMarker } from "../shared/build-output-dir.js";
import { isWorkspaceSkipDir } from "../shared/fs-constants.js";

/** A report makes a browser on the Files tab list the workspace again, so not much shorter. */
const MAX_WAIT_MS = 3_000;

const IGNORE_FILES = new Set([".shipit-usage.json", ".vibe-sessions.json"]);

/** An inode number alone can be used again. */
function directoryId(dir: string): string | null {
  try {
    const stats = fs.lstatSync(dir);
    return `${stats.ino}:${stats.birthtimeMs}`;
  } catch {
    return null;
  }
}

// Chokidar skips ignored subtrees before allocating watches against the host UID's limit.
export class FileWatcher extends EventEmitter {
  private watcher: FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingChanges = new Set<string>();
  private debounceMs: number;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private watchedDir: string | null = null;
  /** Path to `directoryId`. */
  private buildOutputDirs = new Map<string, string | null>();

  constructor(debounceMs = 300) {
    super();
    this.debounceMs = debounceMs;
  }

  start(dir: string): void {
    if (this.watcher) return;

    this.watchedDir = dir;

    try {
      this.watcher = chokidar.watch(dir, {
        ignored: (filePath: string, stats?: Stats) => this.shouldIgnore(filePath, stats),
        ignoreInitial: true,
        persistent: true,
      });

      const handle = (filePath: string): void => {
        const rel = this.toRelative(filePath);
        if (!rel || this.buildOutputDirs.has(filePath) || this.isInBuildOutput(filePath)) return;
        this.pendingChanges.add(rel);
        this.scheduleBroadcast();
      };

      this.watcher.on("add", handle);
      this.watcher.on("change", handle);
      this.watcher.on("unlink", handle);
      this.watcher.on("addDir", handle);
      this.watcher.on("unlinkDir", (dirPath) => {
        handle(dirPath);
        this.buildOutputDirs.delete(dirPath);
      });

      this.watcher.on("error", (err) => {
        console.error("[file-watcher] watch error:", (err as Error).message);
      });
    } catch (err) {
      console.error("[file-watcher] failed to start:", (err as Error).message);
    }
  }

  stop(): void {
    this.clearTimers();
    this.pendingChanges.clear();
    this.buildOutputDirs.clear();
    void this.watcher?.close();
    this.watcher = null;
    this.watchedDir = null;
  }

  private shouldIgnore(filePath: string, stats?: Stats): boolean {
    if (this.watchedDir && filePath === this.watchedDir) return false;

    const rel = this.watchedDir ? path.relative(this.watchedDir, filePath) : filePath;
    if (!rel || rel.startsWith("..")) return false;

    const parts = rel.split(path.sep);
    if (parts.some((part) => isWorkspaceSkipDir(part) || IGNORE_FILES.has(part))) return true;

    for (const dir of [filePath, path.dirname(filePath)]) this.forgetIfReplaced(dir);
    if (this.isInBuildOutput(filePath)) return true;
    if (stats?.isDirectory() && isBuildOutputDir(filePath)) {
      // Not ignored itself: chokidar must see its deletion, or it misses a new folder of the same name.
      this.buildOutputDirs.set(filePath, directoryId(filePath));
    } else if (parts.length > 1 && isBuildOutputMarker(filePath)) {
      const dir = path.dirname(filePath);
      this.buildOutputDirs.set(dir, directoryId(dir));
      return true;
    }
    return false;
  }

  /** Deleted and made again at once: chokidar reports no deletion. A lost marker alone can be a `cargo clean` in progress. */
  private forgetIfReplaced(dir: string): void {
    const known = this.buildOutputDirs.get(dir);
    if (known === undefined) return;
    const now = directoryId(dir);
    if (now !== null && now !== known && !isBuildOutputDir(dir)) this.buildOutputDirs.delete(dir);
  }

  private isInBuildOutput(filePath: string): boolean {
    for (const dir of this.buildOutputDirs.keys()) if (filePath.startsWith(dir + path.sep)) return true;
    return false;
  }

  private toRelative(filePath: string): string | null {
    if (!this.watchedDir) return null;
    if (filePath === this.watchedDir) return null;
    const rel = path.relative(this.watchedDir, filePath);
    if (!rel || rel.startsWith("..")) return null;
    return rel;
  }

  private scheduleBroadcast(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.report(), this.debounceMs);
    // Its own timer, which no later change moves: a program that never stops writing must not hold
    // back the changes of everyone else.
    this.deadlineTimer ??= setTimeout(() => this.report(), MAX_WAIT_MS);
  }

  private report(): void {
    this.clearTimers();
    const changes = [...this.pendingChanges];
    this.pendingChanges.clear();
    if (changes.length > 0) {
      this.emit("changes", changes);
    }
  }

  private clearTimers(): void {
    for (const timer of [this.debounceTimer, this.deadlineTimer]) if (timer) clearTimeout(timer);
    this.debounceTimer = null;
    this.deadlineTimer = null;
  }
}
