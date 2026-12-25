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

/** Synchronous, so that no turn starts between it and the restore of the messages. */
export function restoreRewoundUploads(uploadsDir: string, stashId: string): void {
  const dir = stashDir(uploadsDir, stashId);
  if (!fsSync.existsSync(dir)) return;
  for (const name of fsSync.readdirSync(dir)) {
    try {
      // A link and not a rename, which would replace a file that is there.
      fsSync.linkSync(path.join(dir, name), path.join(uploadsDir, name));
      fsSync.unlinkSync(path.join(dir, name));
    } catch (err) {
      console.warn(`[rewind] could not bring back the upload ${name}:`, getErrorMessage(err));
    }
  }
}

/** Whether an undo can still bring a file of this name back, so a new upload needs another one. */
export async function isRewoundUploadName(uploadsDir: string, name: string): Promise<boolean> {
  const root = path.join(path.dirname(uploadsDir), REWOUND_UPLOADS_DIR);
  const stashIds = await fs.readdir(root).catch(() => []);
  return stashIds.some((stashId) => fsSync.existsSync(path.join(root, stashId, name)));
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
