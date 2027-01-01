import { createHash } from "node:crypto";

// If-None-Match uses weak comparison, so a tag in its strong form still matches.
function opaqueTag(raw: string): string {
  const trimmed = raw.trim();
  const unweakened = trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
  return unweakened.replace(/^"|"$/g, "");
}

/** Weak, because json-compression.ts sends the same answer in two encodings. */
export function etagFor(body: string): string {
  return `W/"${createHash("sha1").update(body).digest("base64url")}"`;
}

export function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const want = opaqueTag(etag);
  return header.split(",").some((candidate) => opaqueTag(candidate) === want);
}
