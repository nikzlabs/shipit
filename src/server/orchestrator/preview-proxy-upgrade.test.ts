import { describe, it, expect, afterEach, vi } from "vitest";
import Fastify from "fastify";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { Duplex } from "node:stream";
import { registerPreviewProxy } from "./preview-proxy.js";
import type { SessionContainerManager } from "./session-container.js";
import type { ServiceManager } from "./service-manager.js";
import type { SessionRunnerRegistry } from "./session-runner.js";

const SESSION = "98f05156-7e64-422d-81bc-ba677fda60e0";
const LIMITS = { connectMs: 300, answerMs: 600, closeMs: 400 };
// Well past LIMITS, well short of a test timeout.
const ENDS_WITHIN_MS = 3_000;

const teardown: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (teardown.length) await teardown.pop()!();
});

async function startProxy(
  { containerIp = "127.0.0.1", limits = LIMITS } = {},
): Promise<{ port: number; server: http.Server; logs: string[]; openSockets: () => Promise<number> }> {
  const app = Fastify();
  const logs: string[] = [];
  registerPreviewProxy(app, {
    containerManager: { get: () => ({ containerIp }) } as unknown as SessionContainerManager,
    serviceManagers: new Map<string, ServiceManager>(),
    runnerRegistry: { get: () => ({ emitMessage: () => undefined }) } as unknown as SessionRunnerRegistry,
    broadcastLog: (_sessionId, _source, text) => { logs.push(text); },
    upgradeLimits: limits,
    upgradeRefusal: async () => undefined,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  teardown.push(async () => { await app.close(); });
  const openSockets = () => new Promise<number>((resolve, reject) => {
    app.server.getConnections((err, count) => { if (err) reject(err); else resolve(count); });
  });
  return { port: (app.server.address() as AddressInfo).port, server: app.server, logs, openSockets };
}

/** `onRequest` gets the raw upstream socket once the request head has arrived. */
async function startUpstream(
  onRequest: (socket: net.Socket) => void,
  { allowHalfOpen = false } = {},
): Promise<{ port: number; closed: Promise<void> }> {
  let markClosed: () => void;
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => { markClosed(); });
    socket.once("data", () => { onRequest(socket); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  teardown.push(() => new Promise<void>((resolve) => {
    server.close(() => { resolve(); });
    for (const socket of sockets) socket.destroy();
  }));
  return { port: (server.address() as AddressInfo).port, closed };
}

interface Browser {
  socket: net.Socket;
  received: () => string;
  ended: Promise<void>;
}

async function openWebSocket(proxyPort: number, servicePort: number): Promise<Browser> {
  const socket = net.connect(proxyPort, "127.0.0.1");
  teardown.push(async () => { socket.destroy(); });
  let data = "";
  socket.on("data", (chunk) => { data += chunk.toString("latin1"); });
  socket.on("error", () => undefined);
  const ended = new Promise<void>((resolve) => { socket.on("close", () => { resolve(); }); });
  await new Promise<void>((resolve) => { socket.once("connect", resolve); });
  socket.write([
    "GET / HTTP/1.1",
    `Host: ${SESSION}--${servicePort}.localhost`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "",
    "",
  ].join("\r\n"));
  return { socket, received: () => data, ended };
}

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

async function within(promise: Promise<void>, ms = ENDS_WITHIN_MS): Promise<boolean> {
  let ended = false;
  const done = async () => { await promise; ended = true; };
  await Promise.race([done(), wait(ms)]);
  return ended;
}

const ACCEPT = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
const REFUSAL = "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: text/html\r\nContent-Length: 11\r\n\r\nBad Request";

describe("preview proxy — WebSocket upgrade", () => {
  it("passes a refusal on with the service's status and ends the socket", async () => {
    const proxy = await startProxy();
    const upstream = await startUpstream((socket) => { socket.end(REFUSAL); });

    const browser = await openWebSocket(proxy.port, upstream.port);

    expect(await within(browser.ended)).toBe(true);
    expect(browser.received()).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(browser.received()).toMatch(/\r\n\r\nBad Request$/);
  });

  it("reframes a chunked, keep-alive refusal as one that ends with the socket", async () => {
    const proxy = await startProxy();
    const server = http.createServer((_req, res) => {
      res.writeHead(403, { "X-Reason": "caf\u00e9" });
      res.write("not ");
      res.end("allowed");
    });
    // Without a listener, Node treats the upgrade as a plain request.
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    teardown.push(() => new Promise<void>((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); }));

    const browser = await openWebSocket(proxy.port, (server.address() as AddressInfo).port);

    expect(await within(browser.ended)).toBe(true);
    const [head, body] = browser.received().split("\r\n\r\n");
    expect(head).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
    expect(head).toContain("X-Reason: caf\u00e9");
    expect(head).toContain("Connection: close");
    expect(head).not.toMatch(/transfer-encoding|keep-alive/i);
    expect(body).toBe("not allowed");
  });

  it("ends a refusal whose body never does", async () => {
    const proxy = await startProxy();
    const upstream = await startUpstream((socket) => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: 1\n\n");
    });

    const browser = await openWebSocket(proxy.port, upstream.port);

    expect(await within(browser.ended)).toBe(true);
    expect(browser.received()).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(await within(upstream.closed)).toBe(true);
  });

  it("ends when the service never connects", async () => {
    // TEST-NET-3 drops the SYN, and the answer limit is out of reach, so only the
    // connect limit can end this. A network that rejects the address passes too.
    const proxy = await startProxy({ containerIp: "203.0.113.1", limits: { ...LIMITS, answerMs: 60_000 } });

    const browser = await openWebSocket(proxy.port, 3000);

    expect(await within(browser.ended)).toBe(true);
    expect(browser.received()).toBe("");
  });

  it("ends both sides when the service connects but never answers", async () => {
    const proxy = await startProxy();
    const upstream = await startUpstream(() => undefined);

    const browser = await openWebSocket(proxy.port, upstream.port);

    expect(await within(browser.ended)).toBe(true);
    expect(await within(upstream.closed)).toBe(true);
  });

  it("waits longer for an answer than for a connection", async () => {
    const proxy = await startProxy({ limits: { ...LIMITS, connectMs: 100, answerMs: 10_000 } });
    const upstream = await startUpstream((socket) => {
      setTimeout(() => { socket.write(ACCEPT); }, 400);
    });

    const browser = await openWebSocket(proxy.port, upstream.port);

    await vi.waitFor(() => { expect(browser.received()).toMatch(/^HTTP\/1\.1 101 /); });
  });

  for (const [how, leave] of [
    ["closes", (socket: net.Socket) => { socket.destroy(); }],
    ["resets", (socket: net.Socket) => { socket.resetAndDestroy(); }],
  ] as const) {
    it(`drops the upstream request when the browser ${how} before the answer`, async () => {
      const proxy = await startProxy();
      let arrived: () => void;
      const requested = new Promise<void>((resolve) => { arrived = resolve; });
      const upstream = await startUpstream(() => { arrived(); });

      const browser = await openWebSocket(proxy.port, upstream.port);
      await requested;
      leave(browser.socket);

      expect(await within(upstream.closed, LIMITS.answerMs / 2)).toBe(true);
    });
  }

  it("drops a refusal that arrives after the browser's socket is destroyed but before it reports the close", async () => {
    const proxy = await startProxy();
    let arrived: () => void;
    const requested = new Promise<void>((resolve) => { arrived = resolve; });
    let refuse: () => void = () => undefined;
    const upstream = await startUpstream((socket) => {
      refuse = () => { socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: 1\n\n"); };
      arrived();
    });
    const browserSocket = new Duplex({
      read: () => undefined,
      write: (_chunk, _encoding, done) => { done(); },
      // Never calls back, so "close" never fires.
      destroy: () => undefined,
    });
    const req = { url: "/", headers: { host: `${SESSION}--${upstream.port}.localhost`, connection: "Upgrade", upgrade: "websocket" }, socket: {} };

    proxy.server.emit("upgrade", req, browserSocket, Buffer.alloc(0));
    await requested;
    browserSocket.destroy();
    refuse();

    expect(await within(upstream.closed, LIMITS.answerMs / 2)).toBe(true);
    expect(proxy.logs).toEqual([]);
  });

  it("leaves an open socket alone however long it stays quiet", async () => {
    const proxy = await startProxy();
    const upstream = await startUpstream((socket) => {
      socket.write(ACCEPT);
      socket.on("data", (chunk) => { socket.write(`echo ${chunk.toString()}`); });
    });

    const browser = await openWebSocket(proxy.port, upstream.port);
    await vi.waitFor(() => { expect(browser.received()).toMatch(/^HTTP\/1\.1 101 /); });
    await wait((LIMITS.connectMs + LIMITS.answerMs) * 2);
    browser.socket.write("still here");

    await vi.waitFor(() => { expect(browser.received()).toContain("echo still here"); });
  });

  it("ends both sides of an open socket when the browser leaves and the service does not", async () => {
    const proxy = await startProxy();
    const upstream = await startUpstream((socket) => {
      socket.write(ACCEPT);
      socket.resume();
      const pings = setInterval(() => { socket.write("ping"); }, 50);
      socket.on("close", () => { clearInterval(pings); });
    }, { allowHalfOpen: true });
    const browser = await openWebSocket(proxy.port, upstream.port);
    await vi.waitFor(() => { expect(browser.received()).toMatch(/^HTTP\/1\.1 101 /); });

    browser.socket.end();

    expect(await within(upstream.closed)).toBe(true);
    await vi.waitFor(async () => { expect(await proxy.openSockets()).toBe(0); });
  });

  it("lets a slow service read everything and answer after the browser ended its side", async () => {
    const proxy = await startProxy();
    // More than the socket buffers hold, so that some of it is still in the proxy.
    const message = "x".repeat(8 * 1024 * 1024);
    const upstream = await startUpstream((socket) => {
      let arrived = 0;
      socket.write(ACCEPT);
      socket.pause();
      socket.on("data", (chunk) => { arrived += chunk.length; });
      socket.on("end", () => {
        setTimeout(() => { socket.end(`got ${arrived}`); }, LIMITS.closeMs / 4);
      });
      setTimeout(() => { socket.resume(); }, LIMITS.closeMs / 2);
    }, { allowHalfOpen: true });
    const browser = await openWebSocket(proxy.port, upstream.port);
    await vi.waitFor(() => { expect(browser.received()).toMatch(/^HTTP\/1\.1 101 /); });

    browser.socket.end(message);

    expect(await within(browser.ended)).toBe(true);
    expect(browser.received()).toContain(`got ${message.length}`);
  });

  it("reports a refusal as a failure, and a browser that left as nothing", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const proxy = await startProxy();
    const refusing = await startUpstream((socket) => { socket.end(REFUSAL); });
    const silent = await startUpstream(() => undefined);

    for (let i = 0; i < 2; i++) {
      await within((await openWebSocket(proxy.port, refusing.port)).ended);
      const left = await openWebSocket(proxy.port, silent.port);
      await wait(50);
      left.socket.destroy();
      await wait(50);
      now += 2_500;
    }

    expect(proxy.logs).toEqual([
      `Preview HMR unreachable on port ${refusing.port} (upgrade refused: 400 Bad Request)`,
    ]);
  });
});
