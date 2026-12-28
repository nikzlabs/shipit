import path from "node:path";
import fs from "node:fs/promises";
import { constants, existsSync, type ReadStream } from "node:fs";
import { scanFileTree } from "../../shared/file-tree.js";
import { openWithinRoot, readFileWithinRoot } from "../session-file-open.js";
import { isRewoundUploadName } from "../rewound-uploads.js";
import { findMarkdownFiles } from "../markdown.js";
import type { DocEntry } from "../../shared/types.js";
import { ServiceError } from "./types.js";
import type { UploadedFile } from "../../shared/types.js";
import { chownToSessionWorker } from "../session-worker-uid.js";
import { sessionScratchDirForWorkspace } from "../session-state-dir.js";
import { CONTAINER_PERSIST_DIR } from "../../shared/fs-constants.js";
import { getErrorMessage } from "../../shared/utils.js";

export async function getFileTree(dir: string) {
  return scanFileTree(dir);
}

/** The session's /persist tree, with absolute paths (`/persist/notes.md`). */
export async function getPersistTree(workspaceDir: string) {
  let scratchDir: string;
  try {
    scratchDir = sessionScratchDirForWorkspace(workspaceDir);
  } catch {
    return [];
  }
  return scanFileTree(scratchDir, CONTAINER_PERSIST_DIR);
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg"]);
const MAX_IMAGE_SIZE = 10 * 1_048_576;
export const MAX_TEXT_SIZE = 1_048_576;

function getMimeType(ext: string): string {
  if (ext === "svg") return "image/svg+xml";
  if (ext === "jpg") return "image/jpeg";
  return `image/${ext}`;
}

/** A read stream over a regular file under `dir`; the stream closes the file when it ends. */
export async function openFileForDownload(
  dir: string,
  filePath: string,
): Promise<{ stream: ReadStream; filename: string }> {
  const handle = await openWithinRoot(dir, filePath);
  try {
    if (!(await handle.stat()).isFile()) throw new ServiceError(400, "Path is not a file");
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
  return { stream: handle.createReadStream(), filename: path.basename(filePath) };
}

export async function getFileContent(
  dir: string,
  filePath: string,
): Promise<{ content: string; size: number; isBinary?: boolean; isImage?: boolean }> {
  const handle = await openWithinRoot(dir, filePath);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ServiceError(400, "Path is not a file");
    const size = stat.size;
    const ext = path.extname(filePath).slice(1).toLowerCase();

    if (IMAGE_EXTENSIONS.has(ext)) {
      if (size > MAX_IMAGE_SIZE) {
        return {
          content: `Image is too large to preview (${(size / 1_048_576).toFixed(1)} MB). Maximum supported size is 10 MB.`,
          size,
          isBinary: true,
        };
      }
      const buf = await handle.readFile();
      const mime = getMimeType(ext);
      return {
        content: `data:${mime};base64,${buf.toString("base64")}`,
        size,
        isImage: true,
      };
    }

    if (size > MAX_TEXT_SIZE) {
      return {
        content: `File is too large to display (${(size / 1_048_576).toFixed(1)} MB). Maximum supported size is 1 MB.`,
        size,
        isBinary: true,
      };
    }
    const buf = await handle.readFile();
    if (buf.includes(0)) {
      return { content: "Binary file — cannot display.", size, isBinary: true };
    }
    return { content: buf.toString("utf-8"), size };
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function writeFileContent(
  dir: string,
  filePath: string,
  content: string,
): Promise<{ path: string; size: number }> {
  if (filePath.startsWith("/uploads/")) {
    throw new ServiceError(400, "Uploads cannot be edited");
  }
  if (Buffer.byteLength(content, "utf8") > MAX_TEXT_SIZE) {
    throw new ServiceError(413, `File content is too large to save (maximum ${(MAX_TEXT_SIZE / 1_048_576).toFixed(0)} MB)`);
  }

  let handle;
  try {
    handle = await openWithinRoot(dir, filePath, constants.O_RDWR);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new ServiceError(404, "File not found");
    if (code === "EISDIR") throw new ServiceError(400, "Path is not a file");
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new ServiceError(400, "Path is not a file");
    }
    if (stat.size > MAX_TEXT_SIZE) {
      throw new ServiceError(413, `File is too large to edit (${(stat.size / 1_048_576).toFixed(1)} MB). Maximum supported size is 1 MB.`);
    }

    const ext = path.extname(filePath).slice(1).toLowerCase();
    if (IMAGE_EXTENSIONS.has(ext)) {
      throw new ServiceError(415, "Image files cannot be edited as text");
    }

    const current = await handle.readFile();
    if (current.includes(0)) {
      throw new ServiceError(415, "Binary files cannot be edited as text");
    }

    const bytes = Buffer.from(content, "utf-8");
    await handle.truncate(0);
    for (let written = 0; written < bytes.length;) {
      written += (await handle.write(bytes, written, bytes.length - written, written)).bytesWritten;
    }
    return { path: filePath, size: bytes.length };
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function listDocs(dir: string): Promise<DocEntry[]> {
  return findMarkdownFiles(dir);
}

export async function getDocContent(
  dir: string,
  docPath: string,
): Promise<string> {
  return (await readFileWithinRoot(dir, docPath)).toString("utf-8");
}

export const MAX_UPLOAD_FILE_SIZE = 50 * 1024 * 1024;
export const MAX_UPLOAD_FILES_PER_REQUEST = 20;
export const MAX_UPLOAD_SESSION_QUOTA = 500 * 1024 * 1024;

export function sanitizeFilename(raw: string): string {
  let name = path.basename(raw);
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\0\u0001-\u001f\u007f]/g, "");
  name = name.replace(/^\.+/, "");
  if (!name) name = "upload";
  return name;
}

export async function getUploadsDirSize(uploadsDir: string): Promise<number> {
  const uploads = await listUploads(uploadsDir);
  return uploads.reduce((total, upload) => total + upload.size, 0);
}

export async function saveUploadedFile(
  uploadsDir: string,
  rawFilename: string,
  data: Buffer,
): Promise<UploadedFile> {
  if (data.byteLength > MAX_UPLOAD_FILE_SIZE) {
    throw new ServiceError(413, `File "${rawFilename}" exceeds ${MAX_UPLOAD_FILE_SIZE / 1024 / 1024} MB limit`);
  }

  const currentUsage = await getUploadsDirSize(uploadsDir);
  if (currentUsage + data.byteLength > MAX_UPLOAD_SESSION_QUOTA) {
    throw new ServiceError(413, `Upload would exceed session quota of ${MAX_UPLOAD_SESSION_QUOTA / 1024 / 1024} MB`);
  }

  await fs.mkdir(uploadsDir, { recursive: true });

  // Reserve names by exclusive creation; a prior existence check races other uploads.
  const sanitized = sanitizeFilename(rawFilename);
  let finalName: string;
  let filePath: string;
  const ext = path.extname(sanitized);
  const base = path.basename(sanitized, ext);
  for (let attempt = 0; ; attempt++) {
    finalName = attempt === 0 ? sanitized : `${base}-${attempt}${ext}`;
    filePath = path.join(uploadsDir, finalName);
    if (await isRewoundUploadName(uploadsDir, finalName) || isRetiredUploadName(uploadsDir, finalName)) continue;
    try {
      await fs.writeFile(filePath, data, { flag: "wx" });
      // Again: a rewind can take the old file away between the first check and the create.
      if (!await isRewoundUploadName(uploadsDir, finalName)) break;
      await fs.unlink(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      // Remove a partial file before failing; the caller has not received its name.
      await fs.unlink(filePath).catch(() => {});
      throw err;
    }
  }
  chownToSessionWorker(filePath);

  return {
    name: finalName,
    path: `/uploads/${finalName}`,
    size: data.byteLength,
    type: "upload",
  };
}

/** Beside `uploads/`: one empty file for each name that must not be given out again. */
const retiredNamePath = (uploadsDir: string, name: string): string =>
  path.join(path.dirname(uploadsDir), "retired-upload-names", name);

function isRetiredUploadName(uploadsDir: string, name: string): boolean {
  return existsSync(retiredNamePath(uploadsDir, name));
}

/** Best effort: on a full disk the caller must still be able to delete the file. */
export async function retireUploadName(uploadsDir: string, name: string): Promise<void> {
  const marker = retiredNamePath(uploadsDir, name);
  try {
    await fs.mkdir(path.dirname(marker), { recursive: true });
    await fs.writeFile(marker, "");
  } catch (err) {
    console.warn(`[uploads] could not keep the name of a deleted upload taken: ${getErrorMessage(err)}`);
  }
}

/**
 * Deletes an upload that a message can name: sent, queued, or in a rewind that can be undone.
 * Its name stays taken, so that message never shows another file (docs/294-upload-hydration-races req 10).
 */
export async function deleteSentUpload(uploadsDir: string, filename: string): Promise<boolean> {
  const target = path.resolve(uploadsDir, filename);
  // Any other path is refused below.
  if (path.dirname(target) === path.resolve(uploadsDir) && existsSync(target)) await retireUploadName(uploadsDir, path.basename(target));
  return deleteUpload(uploadsDir, filename);
}

export async function deleteUpload(uploadsDir: string, filename: string): Promise<boolean> {
  const safePath = path.resolve(uploadsDir, filename);
  if (!safePath.startsWith(`${path.resolve(uploadsDir)}/`)) {
    throw new ServiceError(400, "Invalid filename");
  }

  try {
    await fs.unlink(safePath);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

export async function listUploads(uploadsDir: string): Promise<UploadedFile[]> {
  try {
    const entries = await fs.readdir(uploadsDir);
    const files: UploadedFile[] = [];
    for (const entry of entries) {
      try {
        const stat = await fs.stat(path.join(uploadsDir, entry));
        if (stat.isFile()) {
          files.push({
            name: entry,
            path: `/uploads/${entry}`,
            size: stat.size,
            type: "upload",
          });
        }
      } catch {
        // Skip files we can't stat
      }
    }
    return files;
  } catch {
    return [];
  }
}
