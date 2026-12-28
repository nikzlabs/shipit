import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { untimedFetch, withRequestsEndedAfter } from "./mcp-service-fetch.js";

const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

const post = (url: string, message: unknown): Promise<Response> =>
  untimedFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message) });

describe("untimedFetch", () => {
  it("sends the request as given, and returns status, headers and body", async () => {
    const url = await serve((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        res.writeHead(201, { "mcp-session-id": "x" }).end(`${req.method} ${Buffer.concat(chunks).toString()}`);
      })();
    });
    const res = await post(url, { id: 1, text: "é" });
    expect([res.status, res.ok, res.headers.get("mcp-session-id")]).toEqual([201, true, "x"]);
    expect(await res.text()).toBe('POST {"id":1,"text":"é"}');
  });

  it("leaves a redirect to the SDK, and takes an answer without a body", async () => {
    const url = await serve((req, res) => {
      if (req.method === "POST") res.writeHead(307, { location: "/mcp/" }).end();
      else res.writeHead(204).end();
    });
    const redirect = await post(url, { id: 1 });
    expect([redirect.status, redirect.headers.get("location")]).toEqual([307, "/mcp/"]);
    expect((await untimedFetch(url)).body).toBeNull();
  });

  it("gives up on a notification that the server does not answer, and not on a request", async () => {
    const url = await serve((req, res) => {
      if (req.headers["x-late"] !== undefined) setTimeout(() => res.end("late"), 150);
    });
    const send = (message: unknown, headers: Record<string, string> = {}): Promise<Response> =>
      untimedFetch(url, { method: "POST", headers, body: JSON.stringify(message) }, 50);
    await expect(send({ method: "notifications/cancelled" })).rejects.toThrow();
    expect(await (await send({ id: 1 }, { "x-late": "1" })).text()).toBe("late");
  });

  it("rejects when nothing answers, and when its signal is aborted", async () => {
    await expect(untimedFetch("http://127.0.0.1:1/mcp")).rejects.toThrow(/ECONNREFUSED/);
    const url = await serve(() => undefined);
    const leaving = new AbortController();
    const waiting = untimedFetch(url, { signal: leaving.signal });
    leaving.abort();
    await expect(waiting).rejects.toThrow();
  });
});

describe("withRequestsEndedAfter", () => {
  it("ends the request of a call that failed, but not a notification about it", async () => {
    const closed: string[] = [];
    const url = await serve((req, res) => {
      const name = String(req.headers["x-name"]);
      res.writeHead(200, { "content-type": "text/event-stream" }).write(": working\n\n");
      res.on("close", () => closed.push(name));
    });
    const open = (name: string, message: unknown): Promise<Response> =>
      untimedFetch(url, { method: "POST", headers: { "x-name": name }, body: JSON.stringify(message) });
    let notification: Response | undefined;
    await expect(withRequestsEndedAfter(async () => {
      await open("call", { id: 1, method: "tools/call" });
      notification = await open("notification", { method: "notifications/cancelled" });
      throw new Error("cancelled");
    })).rejects.toThrow("cancelled");
    await expect.poll(() => closed).toEqual(["call"]);
    await notification?.body?.cancel();
    await expect.poll(() => closed).toEqual(["call", "notification"]);
  });
});
