import { createHash } from "node:crypto";

export function derivePresentId(sessionId: string, resolvedPath: string): string {
  const digest = createHash("sha1").update(`${sessionId}\0${resolvedPath}`).digest("hex");
  return `pres_${digest.slice(0, 32)}`;
}

export function inferPresentMimeType(filePath: string): string {
  const ext = /\.([a-z0-9]+)$/.exec(filePath.toLowerCase())?.[1];
  switch (ext) {
    case "html":
    case "htm":
      return "text/html";
    case "svg":
      return "image/svg+xml";
    case "md":
    case "markdown":
      return "text/markdown";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "txt":
    case "text":
      return "text/plain";
    default:
      return "";
  }
}
