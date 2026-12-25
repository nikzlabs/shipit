import fs from "node:fs";
import path from "node:path";
import {
  chownSessionCredentialsTree,
  perSessionCredentialsDir,
} from "./session-credentials-scaffold.js";
import { copyFileIntoTree, isTreeDir, withTreeDir, withTreeFile } from "../shared/session-tree.js";

export const REPO_MEMORY_SUBDIR = "repo-memory";

// Claude encodes the container's /workspace cwd as -workspace.
const CLAUDE_MEMORY_REL = path.join(".claude", "projects", "-workspace", "memory");

export function repoMemoryDir(credentialsRoot: string, repoHash: string): string {
  return path.join(credentialsRoot, REPO_MEMORY_SUBDIR, repoHash);
}

interface MemoryDir {
  root: string;
  rel: string;
}

const child = (dir: MemoryDir, name: string): MemoryDir => ({ root: dir.root, rel: path.join(dir.rel, name) });

// The session controls its side, and what it holds reaches every later session of the repository:
// only regular files inside the session's own tree may cross.
function mirrorNewerMemoryFiles(src: MemoryDir, dst: MemoryDir): void {
  const entries = withTreeDir(src.root, src.rel, (dir) => fs.readdirSync(dir, { withFileTypes: true })) ?? [];
  for (const entry of entries) {
    const from = child(src, entry.name);
    const to = child(dst, entry.name);
    if (entry.isDirectory()) {
      mirrorNewerMemoryFiles(from, to);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      withTreeFile(from.root, from.rel, (file) => copyIfNewer(file, to));
    } catch (err) {
      console.warn(`[session-credentials] failed to mirror memory file ${from.rel}:`, err);
    }
  }
}

function copyIfNewer(file: string, dst: MemoryDir): void {
  const srcStat = fs.statSync(file);
  const dstMtime = withTreeFile(dst.root, dst.rel, (present) => fs.statSync(present).mtimeMs);
  if (dstMtime !== null && srcStat.mtimeMs <= dstMtime) return;
  // Preserve mtime so an unchanged seed does not overwrite shared memory on sync-back.
  copyFileIntoTree(file, dst.root, dst.rel, srcStat);
}

export function provisionRepoMemory(
  credentialsRoot: string,
  sessionId: string,
  repoHash: string,
): void {
  const shared = repoMemoryDir(credentialsRoot, repoHash);
  const sessionMemory = { root: perSessionCredentialsDir(credentialsRoot, sessionId), rel: CLAUDE_MEMORY_REL };
  try {
    fs.mkdirSync(shared, { recursive: true });
    if (!withTreeDir(sessionMemory.root, sessionMemory.rel, () => true, { create: true })) {
      throw new Error("the session's memory path is not a real directory");
    }
    mirrorNewerMemoryFiles({ root: shared, rel: "" }, sessionMemory);
    // These files are created after boot, so the entrypoint's chown cannot cover them.
    chownSessionCredentialsTree(credentialsRoot, sessionId);
  } catch (err) {
    console.warn(`[session-credentials] provisionRepoMemory failed for ${sessionId}:`, err);
  }
}

export function syncMemoryBack(
  credentialsRoot: string,
  sessionId: string,
  repoHash: string,
): void {
  const sessionMemory = { root: perSessionCredentialsDir(credentialsRoot, sessionId), rel: CLAUDE_MEMORY_REL };
  if (!isTreeDir(sessionMemory.root, sessionMemory.rel)) return;
  const shared = repoMemoryDir(credentialsRoot, repoHash);
  try {
    fs.mkdirSync(shared, { recursive: true });
    mirrorNewerMemoryFiles(sessionMemory, { root: shared, rel: "" });
  } catch (err) {
    console.warn(`[session-credentials] syncMemoryBack failed for ${sessionId}:`, err);
  }
}
