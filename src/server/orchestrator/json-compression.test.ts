import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createOrchestratorApp } from "./app-assembly.js";
import { etagFor, matchesIfNoneMatch } from "./http-etag.js";
import { MIN_COMPRESS_LENGTH, acceptsGzip } from "./json-compression.js";

const large = { text: "größe ".repeat(MIN_COMPRESS_LENGTH) };
const largeBody = JSON.stringify(large);
const etag = etagFor(largeBody);

describe("JSON compression", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createOrchestratorApp();
    app.get("/object", async () => large);
    app.get("/small", async () => ({ ok: true }));
    app.get("/tagged", async (request, reply) => {
      reply.header("etag", etag);
      if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) return reply.code(304).send();
      return reply.type("application/json").send(largeBody);
    });
    app.get("/varied", async (_request, reply) => reply.header("vary", "Origin").send(large));
    app.get("/text", async (_request, reply) => reply.type("text/html").send(largeBody));
    app.get("/stream", async (_request, reply) =>
      reply.type("application/json").send(Readable.from([largeBody])));
    app.get("/buffer", async (_request, reply) =>
      reply.type("application/json").send(Buffer.from(largeBody)));
    app.get("/encoded", async (_request, reply) =>
      reply.type("application/json").header("content-encoding", "br").send(largeBody));
  });

  afterEach(async () => {
    await app.close();
  });

  const get = (url: string, headers: Record<string, string> = { "accept-encoding": "gzip, br" }) =>
    app.inject({ method: "GET", url, headers });

  it("compresses a large JSON answer for a caller that accepts gzip", async () => {
    const res = await get("/object");
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(Number(res.headers["content-length"])).toBe(res.rawPayload.length);
    expect(res.rawPayload.length).toBeLessThan(Buffer.byteLength(largeBody) / 10);
    expect(JSON.parse(gunzipSync(res.rawPayload).toString())).toEqual(large);
  });

  it("sends plain JSON to a caller that does not, and says that the answer varies", async () => {
    const res = await get("/object", {});
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(res.json()).toEqual(large);
  });

  it("keeps a Vary header that is already there", async () => {
    expect((await get("/varied")).headers.vary).toBe("Origin, Accept-Encoding");
  });

  it("answers 304 to the tag of a compressed answer", async () => {
    const first = await get("/tagged");
    expect(first.headers["content-encoding"]).toBe("gzip");
    expect(first.headers.etag).toBe(`W/${etag}`);

    const again = await get("/tagged", {
      "accept-encoding": "gzip",
      "if-none-match": String(first.headers.etag),
    });
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe("");
    expect(again.headers["content-encoding"]).toBeUndefined();
  });

  it.each(["/small", "/text", "/stream", "/buffer"])("leaves %s alone", async (url) => {
    expect((await get(url)).headers["content-encoding"]).toBeUndefined();
  });

  it("does not encode an answer twice", async () => {
    const res = await get("/encoded");
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.body).toBe(largeBody);
  });
});

describe("acceptsGzip", () => {
  it.each([
    ["gzip, deflate, br, zstd", true],
    ["br;q=1.0, GZIP;q=0.5", true],
    ["*", true],
    ["gzip;q=0, *", false],
    ["gzip; q=0.0", false],
    ["br", false],
    ["identity", false],
    ["", false],
    [undefined, false],
  ])("%s → %s", (header, expected) => {
    expect(acceptsGzip(header)).toBe(expected);
  });
});
