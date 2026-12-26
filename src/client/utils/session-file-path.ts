import { CONTAINER_PERSIST_DIR } from "../../server/shared/fs-constants.js";

export function isPersistPath(filePath: string): boolean {
  return filePath.startsWith(`${CONTAINER_PERSIST_DIR}/`);
}

/**
 * A file path as the tail of a `/api/sessions/:id/files/…` or `/docs/…` URL. A
 * /persist or /uploads path keeps its leading slash, encoded, so the server cannot
 * read it as a workspace folder of that name. Each segment is encoded: a raw `#` or `?` in a
 * file name would end the URL's path there.
 */
export function sessionFileUrlPath(filePath: string): string {
  const relative = filePath.startsWith("/") ? filePath.slice(1) : filePath;
  const encoded = relative.split("/").map(encodeURIComponent).join("/");
  return isPersistPath(filePath) || filePath.startsWith("/uploads/") ? `%2F${encoded}` : encoded;
}
