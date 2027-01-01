import { gzip } from "node:zlib";
import type { FastifyInstance, FastifyReply } from "fastify";
import { getErrorMessage } from "./validation.js";

/** A smaller answer fits about one initial TCP window, so gzip saves no round trip. */
export const MIN_COMPRESS_BYTES = 16 * 1024;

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

/** A route that answers 304 calls this too, so that both of its answers carry the same header. */
export function varyOnEncoding(reply: FastifyReply): void {
  const vary = String(reply.getHeader("vary") ?? "");
  if (/\baccept-encoding\b/i.test(vary)) return;
  reply.header("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
}

/**
 * Only string payloads qualify: streams and buffers (relayed answers, files) pass through, and
 * hijacked replies (event streams, previews) never reach `onSend`.
 */
export function registerJsonCompression(app: FastifyInstance): void {
  app.addHook("onSend", (request, reply, payload, done) => {
    if (
      typeof payload !== "string"
      || (payload.length < MIN_COMPRESS_BYTES && Buffer.byteLength(payload) < MIN_COMPRESS_BYTES)
      || !/^application\/json\b/i.test(String(reply.getHeader("content-type") ?? ""))
      || reply.hasHeader("content-encoding")
    ) {
      done(null, payload);
      return;
    }

    varyOnEncoding(reply);
    if (!acceptsGzip(request.headers["accept-encoding"])) {
      done(null, payload);
      return;
    }

    // An async handler that calls reply.send() without returning it resolves while gzip runs, and
    // Fastify then sends an empty answer over this one. A hijacked reply ignores that second send,
    // while `done` still completes this one.
    reply.hijack();
    gzip(payload, { level: GZIP_LEVEL }, (gzipError, compressed) => {
      try {
        if (!gzipError) reply.header("content-encoding", "gzip");
        done(null, gzipError ? payload : compressed);
      } catch (err) {
        // Nothing above this callback catches, so a throw would end the orchestrator.
        console.error("[json-compression] could not send an answer:", getErrorMessage(err));
        reply.raw.destroy();
      }
    });
  });
}
