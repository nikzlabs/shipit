import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createOrchestratorApp } from "./app-assembly.js";
import { etagFor, matchesIfNoneMatch } from "./http-etag.js";
import { MIN_COMPRESS_BYTES, acceptsGzip, varyOnEncoding } from "./json-compression.js";

const large = { text: "größe ".repeat(MIN_COMPRESS_BYTES) };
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
      varyOnEncoding(reply);
      if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) return reply.code(304).send();
      return reply.type("application/json").send(largeBody);
    });
    app.get("/unreturned", async (_request, reply) => { reply.code(201).send(large); });
    app.get("/throws-after-send", async (_request, reply) => {
      reply.send(large);
      throw new Error("late");
    });
    app.get("/multibyte", async () => ({ text: "漢".repeat(MIN_COMPRESS_BYTES / 2) }));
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

  it("answers 304 to the tag of a compressed answer and no body", async () => {
    const first = await get("/tagged");
    expect(first.headers["content-encoding"]).toBe("gzip");
    expect(first.headers.etag).toBe(etag);

    const again = await get("/tagged", {
      "accept-encoding": "gzip",
      "if-none-match": String(first.headers.etag),
    });
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe("");
    expect(again.headers["content-encoding"]).toBeUndefined();
    expect(again.headers.etag).toBe(first.headers.etag);
    expect(again.headers.vary).toBe(first.headers.vary);
  });

  it.each([["/unreturned", 201], ["/throws-after-send", 200]])(
    "sends the whole answer of an async handler that does not return it: %s",
    async (url, status) => {
      const res = await get(url);
      expect(res.statusCode).toBe(status);
      expect(JSON.parse(gunzipSync(res.rawPayload).toString())).toEqual(large);
    },
  );

  it("answers HEAD with the headers of the compressed answer", async () => {
    const full = await get("/object");
    const res = await app.inject({ method: "HEAD", url: "/object", headers: { "accept-encoding": "gzip" } });
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers["content-length"]).toBe(full.headers["content-length"]);
    expect(res.rawPayload).toHaveLength(0);
  });

  it("drops the connection, and nothing more, when the answer cannot be written", async () => {
    app.get("/bad-header", async (_request, reply) => reply.header("x-bad", "a\nb").send(large));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const url = await app.listen({ port: 0, host: "127.0.0.1" });
    await expect(fetch(`${url}/bad-header`)).rejects.toThrow();
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
    expect(await (await fetch(`${url}/object`)).json()).toEqual(large);
  });

  it("measures the size in bytes, not characters", async () => {
    expect((await get("/multibyte")).headers["content-encoding"]).toBe("gzip");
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
