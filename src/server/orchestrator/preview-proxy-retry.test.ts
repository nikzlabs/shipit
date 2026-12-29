import { describe, it, expect, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import http from "node:http";
import vm from "node:vm";
import type { AddressInfo } from "node:net";
import {
  registerPreviewProxy,
  buildConnectingPage,
  isRetryablePreviewRequest,
  wantsHtmlDocument,
} from "./preview-proxy.js";
import type { SessionContainerManager } from "./session-container.js";
import type { ServiceManager } from "./service-manager.js";

const SESSION = "98f05156-7e64-422d-81bc-ba677fda60e0";

const teardown: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (teardown.length) await teardown.pop()!();
});

async function startProxy(
  opts: {
    containerIp?: string;
    connectRetryMs?: number;
    webrtcRelay?: Parameters<typeof registerPreviewProxy>[1]["webrtcRelay"];
    beforeProxy?: (rawRes: http.ServerResponse) => Promise<void>;
    serviceManager?: Partial<ServiceManager>;
  } = {},
): Promise<string> {
  const app: FastifyInstance = Fastify();
  const { beforeProxy } = opts;
  if (beforeProxy) app.addHook("onRequest", async (_request, reply) => beforeProxy(reply.raw));
  registerPreviewProxy(app, {
    containerManager: {
      get: () => ({ containerIp: opts.containerIp ?? "127.0.0.1" }),
    } as unknown as SessionContainerManager,
    serviceManagers: new Map(opts.serviceManager ? [[SESSION, opts.serviceManager as ServiceManager]] : []),
    upgradeRefusal: async () => undefined,
    ...(opts.connectRetryMs !== undefined ? { connectRetryMs: opts.connectRetryMs } : {}),
    ...(opts.webrtcRelay ? { webrtcRelay: opts.webrtcRelay } : {}),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  teardown.push(async () => { await app.close(); });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

async function listen(handler: http.RequestListener, port = 0): Promise<number> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  teardown.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}

/** Resolves to the headers of each request, filled in as the requests arrive. */
async function startUpstream(
  port: number,
  body: string | Buffer,
  contentType = "text/html",
  extraHeaders: http.OutgoingHttpHeaders = {},
): Promise<http.IncomingHttpHeaders[]> {
  const seen: http.IncomingHttpHeaders[] = [];
  await listen((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "Content-Type": contentType, ...extraHeaders });
    res.end(body);
  }, port);
  return seen;
}

// Avoid ephemeral-port reuse by another test when a refused connection is needed.
const NEVER_LISTENING_PORT = 1;

async function reservePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => { probe.close(() => resolve()); });
  return port;
}

interface PreviewResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  bytes: Buffer;
}

function previewRequest(
  base: string,
  port: number,
  opts: { method?: string; accept?: string; body?: string; origin?: string; name?: string; etag?: string } = {},
): Promise<PreviewResponse> {
  const url = new URL(base);
  const headers: http.OutgoingHttpHeaders = {
    host: `${SESSION}--${port}.${opts.name ?? "localhost"}`,
    accept: opts.accept ?? "text/html",
    ...(opts.origin ? { origin: opts.origin } : {}),
    ...(opts.etag ? { "if-none-match": opts.etag } : {}),
  };
  if (opts.body !== undefined) headers["content-length"] = Buffer.byteLength(opts.body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: "/", method: opts.method ?? "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: bytes.toString("utf-8"), bytes });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

describe("preview proxy — a dev server that dies during a response", () => {
  async function startDyingUpstream(contentType: string, opts: { deaths?: number } = {}): Promise<number> {
    let deathsLeft = opts.deaths ?? Infinity;
    return listen((_req, res) => {
      const body = "<html><head></head><body>whole</body></html>";
      res.writeHead(200, { "Content-Type": contentType, "Content-Length": body.length });
      if (deathsLeft-- <= 0) { res.end(body); return; }
      res.write(body.slice(0, 10));
      setTimeout(() => res.socket?.destroy(), 20);
    });
  }

  it("answers a page with the connecting page", async () => {
    const port = await startDyingUpstream("text/html");
    const res = await previewRequest(await startProxy({ connectRetryMs: 0 }), port);
    expect(res.status).toBe(503);
    expect(res.body).toContain("Connecting to the dev server");
  });

  it("serves the page when the server is back within the retry window", async () => {
    const port = await startDyingUpstream("text/html", { deaths: 1 });
    const res = await previewRequest(await startProxy(), port);
    expect(res.status).toBe(200);
    expect(res.body).toContain("<body>whole</body>");
  });

  it.each(["text/javascript", "text/event-stream"])("ends a chunked %s response as a failed load after a reset", async (type) => {
    const port = await listen((_req, res) => {
      res.writeHead(200, { "Content-Type": type });
      res.write("data: part\n\n");
      setTimeout(() => res.socket!.resetAndDestroy(), 50);
    });
    await expect(previewRequest(await startProxy({ connectRetryMs: 0 }), port, { accept: "*/*" }))
      .rejects.toThrow("aborted");
  });

  it("retries a page once for one reset", async () => {
    let requests = 0;
    const port = await listen((_req, res) => {
      requests++;
      res.writeHead(200, { "Content-Type": "text/html" });
      if (requests > 1) { res.end("<html><head></head><body>whole</body></html>"); return; }
      res.write("<html>");
      setTimeout(() => res.socket!.resetAndDestroy(), 50);
    });
    const res = await previewRequest(await startProxy(), port);
    expect(res.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(requests).toBe(2);
  });

  it("ends an asset as a failed load", async () => {
    const port = await startDyingUpstream("text/javascript");
    await expect(previewRequest(await startProxy({ connectRetryMs: 0 }), port, { accept: "*/*" }))
      .rejects.toThrow("aborted");
  });
});

describe("preview proxy — a browser that leaves before the dev server answers", () => {
  function browse(base: string, port: number): http.ClientRequest {
    const req = http.request(base, { headers: { host: `${SESSION}--${port}.localhost` } });
    req.on("error", () => undefined);
    req.end();
    teardown.push(async () => { req.destroy(); });
    return req;
  }

  // The API guard looks the caller up before the proxy runs, so the proxy can miss the "close" event.
  it("asks the dev server for nothing when the browser left before the proxy ran", async () => {
    let requests = 0;
    const port = await listen((_req, res) => { requests++; res.end(); });
    let leave = (): void => undefined;
    let proxyRan: () => void;
    const left = new Promise<void>((resolve) => { proxyRan = resolve; });
    const base = await startProxy({
      beforeProxy: async (rawRes) => {
        const closed = new Promise<void>((resolve) => { rawRes.on("close", () => { resolve(); }); });
        leave();
        await closed;
        proxyRan();
      },
    });

    const req = browse(base, port);
    leave = () => { req.destroy(); };
    await left;
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(requests).toBe(0);
  });

  it("drops a response that finds the browser's side destroyed", async () => {
    let browserRes: http.ServerResponse | undefined;
    let dropped: () => void;
    const upstreamDropped = new Promise<void>((resolve) => { dropped = resolve; });
    const port = await listen((_req, res) => {
      res.on("close", () => { dropped(); });
      // Destroyed with no "close" event, so only the check on the response can notice.
      browserRes!.destroyed = true;
      res.writeHead(200, { "Content-Type": "text/javascript" });
      res.write("never ends");
    });
    const base = await startProxy({ beforeProxy: async (rawRes) => { browserRes = rawRes; } });

    browse(base, port);

    await upstreamDropped;
    expect(browserRes!.headersSent).toBe(false);
  }, 3_000);
});

describe("preview proxy — connect retry", () => {
  it("serves the app when the dev server comes up after the request", async () => {
    const port = await reservePort();
    const base = await startProxy();

    const pending = previewRequest(base, port);
    await new Promise((r) => setTimeout(r, 400));
    await startUpstream(port, "<html><head></head><body>up</body></html>");

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body).toContain("<body>up</body>");
  });

  it("answers a navigation with the connecting page once the window is exhausted", async () => {
    const port = NEVER_LISTENING_PORT;
    const base = await startProxy({ connectRetryMs: 0 });

    const res = await previewRequest(base, port);
    const body = res.body;

    expect(res.status).toBe(503);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(body).toContain(`Connecting to the dev server on port <code>${port}</code>`);
    // The auth detector needs the bootstrap's loaded message on this page too.
    expect(body).toContain('postMessage({source:"shipit-preview",type:"loaded"}');
  });

  it("names the Compose error when the port has no service, not the agent container's refusal", async () => {
    const base = await startProxy({
      connectRetryMs: 0,
      serviceManager: {
        startError: "Compose file is not valid YAML: TOKEN: s3cret",
        resolvePreviewTarget: () => undefined,
        getServices: () => [],
      },
    });

    const { body, headers } = await previewRequest(base, NEVER_LISTENING_PORT);

    expect(body).toContain("could not start the Compose services");
    expect(body).not.toContain("ECONNREFUSED");
    // The preview's own origin can read this page, and a YAML error quotes the file.
    expect(body).not.toContain("s3cret");
    const reason = decodeURIComponent(headers["x-shipit-connect-error"] as string);
    expect(reason).toContain("could not start the Compose services");
    expect(reason).not.toContain("s3cret");
  });

  it("gives an asset the JSON error, not an HTML page", async () => {
    const port = NEVER_LISTENING_PORT;
    const base = await startProxy({ connectRetryMs: 0 });

    const res = await previewRequest(base, port, { accept: "text/css" });

    expect(res.status).toBe(502);
    expect(JSON.parse(res.body)).toEqual({ error: "Container preview unreachable" });
  });

  it("gives up inside the window when the target never answers the connect", async () => {
    const base = await startProxy({ containerIp: "203.0.113.1", connectRetryMs: 0 });

    const res = await previewRequest(base, 3000);
    expect(res.status).toBe(503);
    expect(res.body).toContain("Connecting to the dev server");
  }, 15_000);

  it("does not retry a request whose body it cannot replay", async () => {
    const port = NEVER_LISTENING_PORT;
    const base = await startProxy();

    const started = Date.now();
    const res = await previewRequest(base, port, { method: "POST", body: "x=1" });

    expect(res.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("preview proxy — page bytes", () => {
  it("keeps the bytes of a page that is not UTF-8", async () => {
    const port = await reservePort();
    const base = await startProxy();
    const page = Buffer.from("<html><head></head><body>caf\u00E9</body></html>", "latin1");
    await startUpstream(port, page, "text/html; charset=iso-8859-1");

    const res = await previewRequest(base, port);

    expect(res.bytes.includes(page.subarray(page.indexOf("</head>")))).toBe(true);
    expect(res.headers["content-length"]).toBe(String(res.bytes.length));
  });
});

describe("preview proxy — renderer isolation", () => {
  it("marks a served page, so its origin gets its own renderer", async () => {
    const port = await reservePort();
    const base = await startProxy();
    await startUpstream(port, "<html><head></head><body>up</body></html>");

    const res = await previewRequest(base, port);

    expect(res.status).toBe(200);
    expect(res.headers["origin-agent-cluster"]).toBe("?1");
  });

  it("marks the connecting page, which is the origin's first document on a cold boot", async () => {
    const port = NEVER_LISTENING_PORT;
    const base = await startProxy({ connectRetryMs: 0 });

    const res = await previewRequest(base, port);

    expect(res.status).toBe(503);
    expect(res.headers["origin-agent-cluster"]).toBe("?1");
  });

  it("marks a non-HTML response, which a navigation can also land on", async () => {
    const port = await reservePort();
    const base = await startProxy();
    await startUpstream(port, "body{}", "text/css");

    const res = await previewRequest(base, port, { accept: "text/css" });

    expect(res.status).toBe(200);
    expect(res.headers["origin-agent-cluster"]).toBe("?1");
  });

  it("marks the unreachable-asset response too", async () => {
    const port = NEVER_LISTENING_PORT;
    const base = await startProxy({ connectRetryMs: 0 });

    const res = await previewRequest(base, port, { accept: "text/css" });

    expect(res.status).toBe(502);
    expect(res.headers["origin-agent-cluster"]).toBe("?1");
  });

  it("overrides an app that opts itself out of origin keying", async () => {
    const port = await reservePort();
    const base = await startProxy();
    await startUpstream(port, "<html><head></head><body>up</body></html>", "text/html", {
      "Origin-Agent-Cluster": "?0",
    });

    const res = await previewRequest(base, port);

    expect(res.headers["origin-agent-cluster"]).toBe("?1");
  });
});

describe("preview proxy — WebRTC relay", () => {
  const webrtcRelay = {
    forPage: (id: string) => (id === SESSION
      ? { port: 4125, hosts: [], username: id, credential: "relay-password" }
      : undefined),
  };
  const page = "<html><head></head><body>up</body></html>";

  it("gives the password to the page the user opens, and to no other website", async () => {
    const port = await reservePort();
    const base = await startProxy({ webrtcRelay });
    await startUpstream(port, page, "text/html", { vary: "Accept" });

    const own = await previewRequest(base, port);
    expect(own.body).toContain("relay-password");
    expect(own.headers.vary).toBe("Accept, Origin");
    expect(own.headers["cache-control"]).toBe("no-store");

    for (const opts of [{ origin: "https://evil.example" }, { name: "evil.example" }]) {
      const foreign = await previewRequest(base, port, opts);
      expect(foreign.status).toBe(200);
      expect(foreign.body).not.toContain("relay-password");
      expect(foreign.headers.vary).toBe("Accept, Origin");
    }
  });

  it("asks the app for the whole page, not whether an older one is still valid", async () => {
    const port = await reservePort();
    const seen = await startUpstream(port, page);

    await previewRequest(await startProxy({ webrtcRelay }), port, { etag: "old" });
    await previewRequest(await startProxy(), port, { etag: "old" });
    expect(seen.map((h) => h["if-none-match"])).toEqual([undefined, "old"]);
  });

  it("leaves the pages of a project without the mark as they were", async () => {
    const port = await reservePort();
    const base = await startProxy({ webrtcRelay: { forPage: () => undefined } });
    await startUpstream(port, page);
    const res = await previewRequest(base, port);
    expect(res.body).not.toContain("data-shipit-webrtc=");
    expect(res.headers.vary).toBeUndefined();
  });
});

describe("isRetryablePreviewRequest", () => {
  it("accepts a bodyless GET and HEAD", () => {
    expect(isRetryablePreviewRequest("GET", {})).toBe(true);
    expect(isRetryablePreviewRequest("head", {})).toBe(true);
  });

  it("refuses anything carrying a body, however it is framed", () => {
    expect(isRetryablePreviewRequest("POST", {})).toBe(false);
    expect(isRetryablePreviewRequest("GET", { "content-length": "4" })).toBe(false);
    expect(isRetryablePreviewRequest("GET", { "transfer-encoding": "chunked" })).toBe(false);
  });
});

describe("wantsHtmlDocument", () => {
  it("is true for a navigation", () => {
    expect(wantsHtmlDocument("GET", { accept: "text/html,application/xhtml+xml" })).toBe(true);
  });

  it("is false for an asset, a HEAD, and a request with no Accept", () => {
    expect(wantsHtmlDocument("GET", { accept: "text/css,*/*;q=0.1" })).toBe(false);
    expect(wantsHtmlDocument("HEAD", { accept: "text/html" })).toBe(false);
    expect(wantsHtmlDocument("GET", {})).toBe(false);
  });
});

describe("buildConnectingPage", () => {
  it("cannot be broken out of by the error text it embeds", () => {
    const page = buildConnectingPage(3000, "</script><img src=x onerror=alert(1)>");
    expect(page).not.toContain("</script><img");
    expect(page).toContain("\\u003c/script>");
  });

  it("polls and only then reloads, so it does not flicker through a slow boot", async () => {
    const page = buildConnectingPage(3000, "ECONNREFUSED");
    // Any other status is the app, its own error page included.
    const statuses = [503, 404];
    const polls: (() => void)[] = [];
    const reload = vi.fn();
    const href = "http://preview.example/app/page?tab=2";
    const fetched: string[] = [];
    vm.runInNewContext(page.slice(page.indexOf("<script>") + "<script>".length, page.indexOf("</script>")), {
      document: { getElementById: () => ({ hidden: true }) },
      fetch: async (url: string) => { fetched.push(url); return { status: statuses.shift(), headers: new Headers() }; },
      location: { href, reload },
      setTimeout: (poll: () => void) => { polls.push(poll); },
    });

    polls.shift()!();
    await vi.waitFor(() => expect(polls).toHaveLength(1));
    expect(reload).not.toHaveBeenCalled();

    polls.shift()!();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(fetched).toEqual([href, href]);
    expect(polls).toEqual([]);
  });

  it("shows the newest reason on a page that is already open", async () => {
    const page = buildConnectingPage(3000, "ECONNREFUSED");
    const detail = { hidden: true, textContent: "" };
    const polls: (() => void)[] = [];
    let now = 0;
    vm.runInNewContext(page.slice(page.indexOf("<script>") + "<script>".length, page.indexOf("</script>")), {
      document: { getElementById: () => detail },
      Date: { now: () => now },
      fetch: async () => ({
        status: 503,
        headers: new Headers({ "x-shipit-connect-error": encodeURIComponent("Compose — refused") }),
      }),
      location: { href: "http://preview.example/", reload: vi.fn() },
      setTimeout: (poll: () => void) => { polls.push(poll); },
    });

    now = 60_000;
    polls.shift()!();
    await vi.waitFor(() => expect(polls).toHaveLength(1));

    expect(detail.hidden).toBe(false);
    expect(detail.textContent).toContain("Compose — refused");
  });
});
