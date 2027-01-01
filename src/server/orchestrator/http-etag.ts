import { createHash } from "node:crypto";

// If-None-Match uses weak comparison; json-compression.ts and CDNs add W/ when they compress.
function opaqueTag(raw: string): string {
  const trimmed = raw.trim();
  const unweakened = trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
  return unweakened.replace(/^"|"$/g, "");
}

export function etagFor(body: string): string {
  return `"${createHash("sha1").update(body).digest("base64url")}"`;
}

export function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const want = opaqueTag(etag);
  return header.split(",").some((candidate) => opaqueTag(candidate) === want);
}
