import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { FastifyInstance } from "fastify";

const gzipAsync = promisify(gzip);

/** In characters. A smaller answer fits about one initial TCP window, so gzip saves no round trip. */
export const MIN_COMPRESS_LENGTH = 16 * 1024;

/** Past this level zlib's time grows much faster than the answer shrinks. */
const GZIP_LEVEL = 4;

export function acceptsGzip(header: string | string[] | undefined): boolean {
  if (!header) return false;
  const quality = new Map<string, number>();
  for (const entry of String(header).split(",")) {
    const [coding, ...params] = entry.split(";").map((part) => part.trim().toLowerCase());
    const q = params.find((param) => param.startsWith("q="));
    quality.set(coding, q ? Number(q.slice(2)) : 1);
  }
  return (quality.get("gzip") ?? quality.get("*") ?? 0) > 0;
}

/**
 * Only string payloads qualify: streams and buffers (relayed answers, files) pass through, and
 * hijacked replies (event streams, previews) never reach `onSend`.
 */
export function registerJsonCompression(app: FastifyInstance): void {
  app.addHook("onSend", async (request, reply, payload) => {
    if (typeof payload !== "string" || payload.length < MIN_COMPRESS_LENGTH) return payload;
    if (!/^application\/json\b/i.test(String(reply.getHeader("content-type") ?? ""))) return payload;
    if (reply.hasHeader("content-encoding")) return payload;

    const vary = reply.getHeader("vary");
    reply.header("vary", vary ? `${String(vary)}, Accept-Encoding` : "Accept-Encoding");
    if (!acceptsGzip(request.headers["accept-encoding"])) return payload;

    // The async form runs on zlib's thread pool, off the event loop.
    const compressed = await gzipAsync(payload, { level: GZIP_LEVEL });
    reply.header("content-encoding", "gzip");
    // A strong tag names exact bytes; matchesIfNoneMatch compares weakly, so 304 still works.
    const etag = reply.getHeader("etag");
    if (typeof etag === "string" && !etag.startsWith("W/")) reply.header("etag", `W/${etag}`);
    return compressed;
  });
}
