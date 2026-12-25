import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getErrorMessage } from "./validation.js";
import { REWIND_SNAPSHOT_TTL_MS } from "./chat-history.js";

/** Beside `uploads/` in the session's directory, and mounted into no container. */
const REWOUND_UPLOADS_DIR = "rewound-uploads";

const stashDir = (uploadsDir: string, stashId: string): string =>
  path.join(path.dirname(uploadsDir), REWOUND_UPLOADS_DIR, stashId);

/** Takes the files out of `uploads/`, and deletes them when the undo that can put them back expires. */
export async function stashRewoundUploads(
  uploadsDir: string,
  stashId: string,
  names: string[],
  keepMs = REWIND_SNAPSHOT_TTL_MS,
): Promise<void> {
  if (names.length === 0) return;
  const dir = stashDir(uploadsDir, stashId);
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (err) {
    console.warn(`[rewind] left ${names.length} upload(s) in place:`, getErrorMessage(err));
    return;
  }
  // A file the user deleted before the rewind has nothing to move.
  await Promise.all(names.map((name) => fs.rename(path.join(uploadsDir, name), path.join(dir, name)).catch(() => {})));
  removeLater(dir, keepMs);
}

/**
 * Puts the files back, and returns the new name of each one whose name a later upload took.
 * Synchronous, so that no turn starts between it and the restore of the messages.
 */
export function restoreRewoundUploads(uploadsDir: string, stashId: string): Map<string, string> {
  const dir = stashDir(uploadsDir, stashId);
  const renamed = new Map<string, string>();
  if (!fsSync.existsSync(dir)) return renamed;
  for (const name of fsSync.readdirSync(dir)) {
    const { name: base, ext } = path.parse(name);
    for (let attempt = 0; ; attempt++) {
      const target = attempt === 0 ? name : `${base}-${attempt}${ext}`;
      try {
        // A link and not a rename, which would replace the later upload.
        fsSync.linkSync(path.join(dir, name), path.join(uploadsDir, target));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw err;
      }
      fsSync.unlinkSync(path.join(dir, name));
      if (attempt > 0) renamed.set(name, target);
      break;
    }
  }
  return renamed;
}

/** A restart loses the timers. An undo made before it still works until it expires. */
export async function expireStashesOfEarlierProcess(sessionsRoot: string, keepMs = REWIND_SNAPSHOT_TTL_MS): Promise<void> {
  for (const sessionId of await fs.readdir(sessionsRoot).catch(() => [])) {
    const root = path.join(sessionsRoot, sessionId, REWOUND_UPLOADS_DIR);
    for (const stashId of await fs.readdir(root).catch(() => [])) removeLater(path.join(root, stashId), keepMs);
  }
}

function removeLater(dir: string, keepMs: number): void {
  setTimeout(() => {
    fs.rm(dir, { recursive: true, force: true }).catch((err: unknown) => {
      console.warn(`[rewind] could not remove ${dir}:`, getErrorMessage(err));
    });
  }, keepMs).unref();
}
