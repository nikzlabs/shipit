import { describe, it, expect, vi, afterEach } from "vitest";
import Fastify from "fastify";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import {
  clearUntrustedContainerNetworks,
  createPreviewCallerCheck,
  registerContainerOriginGuard,
  registerUntrustedContainerNetwork,
  type ContainerGuardDeps,
} from "./api-container-guard.js";
import { COMPOSE_NETNS_HOLDER_LABEL } from "./compose-netns-holder.js";
import { registerPreviewProxy } from "./preview-proxy.js";
import { SessionContainerManager } from "./session-container.js";

const SESSION = "98f05156-7e64-422d-81bc-ba677fda60e0";
const OTHER_SESSION = "11f05156-7e64-422d-81bc-ba677fda60e0";
const OWN_AGENT = "172.18.0.5";
const OTHER_AGENT = "172.18.0.6";
const OWN_SERVICE = "172.31.0.7";
const OTHER_SERVICE = "172.32.0.7";
// A forwarder on the host (tailnet, Cloudflare) arrives from the bridge's gateway.
const GATEWAY = "172.18.0.1";
const BROWSER = "10.0.0.9";
const ORCHESTRATOR = "172.18.0.2";

type CallerLookup = NonNullable<ContainerGuardDeps["containerManager"]>;

const KNOWN: CallerLookup = {
  getSessionByContainerIp: (ip) =>
    ip === OWN_AGENT ? { sessionId: SESSION } : ip === OTHER_AGENT ? { sessionId: OTHER_SESSION } : undefined,
  getSessionByAnyContainerIp: async (ip) =>
    ip === OWN_SERVICE ? { sessionId: SESSION } : ip === OTHER_SERVICE ? { sessionId: OTHER_SESSION } : undefined,
};

const teardown: (() => Promise<void>)[] = [];

afterEach(async () => {
  clearUntrustedContainerNetworks();
  while (teardown.length) await teardown.pop()!();
});

/** A dev server that answers HTTP, and echoes what it gets on an upgraded socket. */
async function startService(): Promise<{ port: number; upgrades: () => number }> {
  let upgrades = 0;
  const sockets = new Set<net.Socket>();
  const server = http.createServer((_req, res) => { res.end("preview"); });
  server.on("connection", (socket) => { sockets.add(socket); });
  server.on("upgrade", (_req, socket, head) => {
    upgrades++;
    socket.on("error", () => undefined);
    socket.on("end", () => { socket.end(); });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    socket.on("data", (chunk) => { socket.write(`echo ${chunk.toString()}`); });
    if (head.length > 0) socket.unshift(head);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  teardown.push(() => new Promise<void>((resolve) => {
    server.close(() => { resolve(); });
    for (const socket of sockets) socket.destroy();
  }));
  return { port: (server.address() as AddressInfo).port, upgrades: () => upgrades };
}

interface ShipIt {
  port: number;
  servicePort: number;
  upgrades: () => number;
  openSockets: () => Promise<number>;
}

async function startShipIt(
  /** What the socket reports as its peer; undefined is a connection that is already gone. */
  peer: string | undefined,
  { lookup = KNOWN, trustOwnContainerLoopback = false }: { lookup?: CallerLookup; trustOwnContainerLoopback?: boolean } = {},
): Promise<ShipIt> {
  const service = await startService();
  const app = Fastify();
  const deps: ContainerGuardDeps = {
    containerManager: lookup,
    ownAddresses: () => [ORCHESTRATOR],
    trustOwnContainerLoopback,
  };
  registerContainerOriginGuard(app, deps);
  registerPreviewProxy(app, {
    containerManager: { get: () => ({ containerIp: "127.0.0.1" }) } as unknown as SessionContainerManager,
    serviceManagers: new Map(),
    upgradeRefusal: createPreviewCallerCheck(deps),
  });
  app.server.prependListener("connection", (socket: net.Socket) => {
    Object.defineProperty(socket, "remoteAddress", { value: peer });
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  teardown.push(async () => { await app.close(); });
  return {
    port: (app.server.address() as AddressInfo).port,
    servicePort: service.port,
    upgrades: service.upgrades,
    openSockets: () => new Promise((resolve, reject) => {
      app.server.getConnections((err, count) => { if (err) reject(err); else resolve(count); });
    }),
  };
}

function connect(shipit: ShipIt, opts: { upgrade: boolean; early?: string; path?: string; header?: string }): {
  socket: net.Socket;
  received: () => string;
} {
  const socket = net.connect({ port: shipit.port, host: "127.0.0.1", allowHalfOpen: true });
  teardown.push(async () => { socket.destroy(); });
  let data = "";
  socket.on("data", (chunk) => { data += chunk.toString("latin1"); });
  socket.on("error", () => undefined);
  socket.write([
    `GET ${opts.path ?? "/"} HTTP/1.1`,
    `Host: ${SESSION}--${shipit.servicePort}.localhost`,
    ...(opts.header ? [opts.header] : []),
    ...(opts.upgrade
      ? ["Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="]
      : ["Connection: close"]),
    "",
    opts.early ?? "",
  ].join("\r\n"));
  return { socket, received: () => data };
}

async function status(shipit: ShipIt, upgrade: boolean): Promise<number> {
  const client = connect(shipit, { upgrade });
  await vi.waitFor(() => { expect(client.received()).toMatch(/^HTTP\/1\.1 \d{3} /); });
  return Number(client.received().split(" ")[1]);
}

const unconfirmed: CallerLookup = {
  getSessionByContainerIp: () => undefined,
  getSessionByAnyContainerIp: async () => ({ sessionId: SESSION, uncertain: true }),
};

const unavailable: CallerLookup = {
  getSessionByContainerIp: () => undefined,
  getSessionByAnyContainerIp: async () => { throw new Error("container-origin index is unavailable"); },
  isLikelySessionContainerIp: (ip) => ip.startsWith("172.31."),
};

describe("who may open a preview, over HTTP and as a WebSocket", () => {
  const cases: [who: string, peer: string | undefined, allowed: boolean, opts?: Parameters<typeof startShipIt>[1]][] = [
    ["a browser", BROWSER, true],
    ["a browser behind a forwarder on the host", GATEWAY, true],
    ["an IPv4-mapped browser", `::ffff:${BROWSER}`, true],
    ["the session's own agent", OWN_AGENT, true],
    ["the session's own service", OWN_SERVICE, true],
    ["another session's agent", OTHER_AGENT, false],
    ["another session's agent, IPv4-mapped", `::ffff:${OTHER_AGENT}`, false],
    ["another session's service", OTHER_SERVICE, false],
    ["the orchestrator's loopback", "127.0.0.1", false],
    ["the orchestrator's loopback, where the dev stack trusts it", "127.0.0.1", true, { trustOwnContainerLoopback: true }],
    ["the orchestrator's address on a session network", ORCHESTRATOR, false],
    ["a likely container while the lookup is down", OWN_SERVICE, false, { lookup: unavailable }],
    ["an address last seen on the session's own service, not confirmed", OWN_SERVICE, false, { lookup: unconfirmed }],
    ["a browser while the lookup is down", BROWSER, true, { lookup: unavailable }],
    ["a caller whose address is already gone", undefined, false],
  ];

  it.each(cases)("%s (%s): %s", async (_who, peer, allowed, opts) => {
    const shipit = await startShipIt(peer, opts);

    expect(await status(shipit, false)).toBe(allowed ? 200 : 403);
    expect(await status(shipit, true)).toBe(allowed ? 101 : 403);
    expect(shipit.upgrades()).toBe(allowed ? 1 : 0);
  });

  it.each([
    ["the header", { header: "X-ShipIt-Relay: 1" }],
    ["the query name", { path: "/mcp?a=b&shipit-relay=1" }],
  ])("refuses an upgrade that ShipIt passed on for an agent, by %s (docs/358)", async (_mark, marked) => {
    const shipit = await startShipIt(BROWSER);
    const client = connect(shipit, { upgrade: true, ...marked });
    await vi.waitFor(() => { expect(client.received()).toMatch(/^HTTP\/1\.1 403 /); });
    expect(shipit.upgrades()).toBe(0);
  });

  it("refuses an address on an untrusted container network, such as the WebRTC relay's", async () => {
    registerUntrustedContainerNetwork("172.31.0.9/32", "preview-relay");
    const shipit = await startShipIt("172.31.0.9");

    expect(await status(shipit, false)).toBe(403);
    expect(await status(shipit, true)).toBe(403);
    expect(shipit.upgrades()).toBe(0);
  });

  // docs/263-compose-service-egress: the service has no address; its namespace holder has.
  it.each([
    ["admits", SESSION, 101],
    ["refuses", OTHER_SESSION, 403],
  ])("%s a service that runs on a namespace holder of session %s", async (_what, holderSession, expected) => {
    const network = `shipit-session-${holderSession}`;
    const manager = new SessionContainerManager({
      docker: {
        listContainers: async (args?: { filters?: { label?: string[] } }) =>
          args?.filters?.label?.[0] === "shipit-parent-session" ? [
            {
              Id: "holder",
              Labels: { "shipit-parent-session": holderSession, [COMPOSE_NETNS_HOLDER_LABEL]: "web" },
              NetworkSettings: { Networks: { [network]: { IPAddress: "172.31.0.20" } } },
            },
            {
              Id: "web",
              Labels: { "shipit-parent-session": holderSession, "shipit-service-name": "web" },
              HostConfig: { NetworkMode: "container:holder" },
              NetworkSettings: { Networks: {} },
            },
          ] : [],
        getNetwork: () => ({ inspect: async () => { throw new Error("no such network"); } }),
      } as never,
      imageName: "shipit-session-worker:test",
      networkName: "shipit-test",
      skipHealthCheck: true,
    });
    teardown.push(async () => { await manager.dispose(); });
    const shipit = await startShipIt("172.31.0.20", { lookup: manager });

    expect(await status(shipit, true)).toBe(expected);
  });
});

describe("a preview WebSocket while its caller is looked up", () => {
  function slowLookup(): { lookup: CallerLookup; asked: () => boolean; answer: () => void; fail: () => void } {
    let asked = false;
    let answer!: () => void;
    let fail!: () => void;
    const pending = new Promise<undefined>((resolve, reject) => {
      answer = () => { resolve(undefined); };
      fail = () => { reject(new Error("unavailable")); };
    });
    return {
      lookup: {
        getSessionByContainerIp: () => undefined,
        getSessionByAnyContainerIp: async () => { asked = true; return pending; },
        isLikelySessionContainerIp: () => true,
      },
      asked: () => asked, answer, fail,
    };
  }

  it("delivers the bytes sent with the handshake and during the lookup, in order", async () => {
    const { lookup, asked, answer } = slowLookup();
    const shipit = await startShipIt(BROWSER, { lookup });
    const client = connect(shipit, { upgrade: true, early: "first," });
    await vi.waitFor(() => { expect(asked()).toBe(true); });
    client.socket.write("second");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(shipit.upgrades()).toBe(0);

    answer();

    await vi.waitFor(() => {
      expect(client.received().split("\r\n\r\n")[1]?.replaceAll("echo ", "")).toBe("first,second");
    });
  });

  it.each([
    ["closes", (socket: net.Socket) => { socket.destroy(); }],
    ["resets", (socket: net.Socket) => { socket.resetAndDestroy(); }],
  ])("asks the service for nothing when the caller %s meanwhile", async (_how, leave) => {
    const { lookup, asked, answer } = slowLookup();
    const shipit = await startShipIt(BROWSER, { lookup });
    const client = connect(shipit, { upgrade: true });
    await vi.waitFor(() => { expect(asked()).toBe(true); });
    leave(client.socket);
    await new Promise((resolve) => setTimeout(resolve, 50));

    answer();

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(shipit.upgrades()).toBe(0);
  });

  it("survives a caller that resets before it is refused", async () => {
    const { lookup, asked, fail } = slowLookup();
    const shipit = await startShipIt(OWN_SERVICE, { lookup });
    const client = connect(shipit, { upgrade: true });
    await vi.waitFor(() => { expect(asked()).toBe(true); });
    client.socket.resetAndDestroy();
    fail();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(await status(shipit, true)).toBe(403);
  });

  it("ends the socket of a refused caller that keeps its side open", async () => {
    const shipit = await startShipIt(OTHER_AGENT);
    const client = connect(shipit, { upgrade: true });

    await vi.waitFor(() => { expect(client.received()).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/); });
    await vi.waitFor(async () => { expect(await shipit.openSockets()).toBe(0); });
  });
});
