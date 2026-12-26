import { spawn } from "node:child_process";
import { gitArgsWithHooksDisabled, isEnvBlockedFromGit } from "./git-hooks-guard.js";
import { gitSpawnOverridesForTree } from "./git-tree-uid.js";

// Git's own rule for binary content.
const BINARY_CHECK_BYTES = 8000;
const MAX_TEXT_BYTES = 512 * 1024 * 1024;

interface GitRunOptions {
  input?: string;
  indexFile?: string;
}

/**
 * Rejects on every abnormal exit, also a silent one, which simple-git reports as an empty success:
 * the secret scan would then find nothing in changes it never saw.
 */
function streamGit(
  cwd: string,
  args: string[],
  onData: (chunk: Buffer) => void,
  { input = "", indexFile }: GitRunOptions = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", gitArgsWithHooksDisabled(args), {
      cwd,
      // As safeSimpleGit does, so that the scan sees the index and the objects of this repository.
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !isEnvBlockedFromGit(name))),
        ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
      ...gitSpawnOverridesForTree(cwd),
    });
    let stderr = "";
    let failure: unknown;
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      try {
        onData(chunk);
      } catch (err) {
        failure = err;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + String(chunk)).slice(-8192); });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `git ended with ${signal ?? `exit code ${code}`} before it finished.`));
      } else if (failure) {
        reject(failure instanceof Error ? failure : new Error("Could not read git's output."));
      } else {
        resolve();
      }
    });
    // Git can exit before it reads its input; the exit code then tells what happened.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export async function readGit(cwd: string, args: string[], options?: GitRunOptions): Promise<string> {
  const chunks: Buffer[] = [];
  await streamGit(cwd, args, (chunk) => chunks.push(chunk), options);
  return Buffer.concat(chunks).toString();
}

/** The content of each blob that is text. A binary one is left out, and is not held in memory. */
export async function readTextBlobs(cwd: string, ids: string[]): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  if (ids.length === 0) return texts;
  let header = "";
  let blob: { id: string; size: number; read: number; parts: Buffer[] | null } | null = null;

  await streamGit(cwd, ["cat-file", "--batch"], (data) => {
    let chunk = data;
    while (chunk.length > 0) {
      if (!blob) {
        const end = chunk.indexOf("\n");
        header += chunk.subarray(0, end === -1 ? chunk.length : end).toString();
        if (end === -1) return;
        chunk = chunk.subarray(end + 1);
        const [id, type, size] = header.split(" ");
        if (type !== "blob") throw new Error(`Could not read a changed file: ${header}`);
        blob = { id, size: Number(size), read: 0, parts: Number(size) > MAX_TEXT_BYTES ? null : [] };
        header = "";
        continue;
      }
      // The content is followed by one newline that is not part of it.
      const part = chunk.subarray(0, blob.size + 1 - blob.read);
      chunk = chunk.subarray(part.length);
      const content = part.subarray(0, Math.max(0, blob.size - blob.read));
      if (content.subarray(0, Math.max(0, BINARY_CHECK_BYTES - blob.read)).includes(0)) blob.parts = null;
      blob.parts?.push(content);
      blob.read += part.length;
      if (blob.read <= blob.size) return;
      if (blob.parts) texts.set(blob.id, Buffer.concat(blob.parts).toString());
      blob = null;
    }
  }, { input: `${ids.join("\n")}\n` });
  return texts;
}
