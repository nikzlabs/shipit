import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { registerMcpRoutes } from "../api-routes-mcp.js";
import { createOrchestratorApp } from "../app-assembly.js";
import { registerAgentOpsRoutes } from "../../session/agent-ops-routes.js";
import { OrchestratorClient } from "../../session/orchestrator-client.js";
import { createServiceProxy, DEFAULT_SERVICE_PROXY_TIMING } from "../../session/mcp-service-proxy.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CredentialStore } from "../credential-store.js";
import { collectMcpAgentEnv } from "../secret-resolver.js";
import { isRefusedRelayAddress, sendToRelayedServer, type LookupAll, type RelayNetwork } from "../services/mcp-relay.js";

interface Seen { url: string; headers: http.IncomingHttpHeaders; body: string }

const listen = async (server: http.Server): Promise<number> => {
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return (server.address() as AddressInfo).port;
};

describe("Integration: MCP servers that ShipIt calls (docs/358-private-mcp-servers)", () => {
  let dir: string;
  let store: CredentialStore;
  let orchestrator: FastifyInstance;
  let orchestratorPort: number;
  let upstream: http.Server;
  let upstreamPort: number;
  let seen: Seen[];
  let answer: (req: Seen, res: http.ServerResponse) => void;
  const cleanups: (() => Promise<unknown>)[] = [];

  /** A stateless MCP server with one tool. */
  const mcpAnswer = (req: Seen, res: http.ServerResponse): void => {
    const message = JSON.parse(req.body) as { id?: number; method: string; params?: { arguments?: { text?: string } } };
    if (message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "private", version: "1" } }
      : message.method === "tools/list"
        ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: message.params?.arguments?.text ?? "" }] };
    res.writeHead(200, { "content-type": "application/json", "x-secret": "not for the session" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-relay-"));
    store = new CredentialStore(dir);
    seen = [];
    answer = mcpAnswer;
    upstream = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => {
        const request = { url: req.url ?? "", headers: req.headers, body };
        seen.push(request);
        answer(request, res);
      });
    });
    upstreamPort = await listen(upstream);

    orchestrator = await createOrchestratorApp({ extraOrigins: [], devClientPort: null });
    await registerMcpRoutes(orchestrator, {
      credentialStore: store,
      runnerRegistry: { ids: () => [] } as never,
      serviceManagers: new Map(),
      sseBroadcast: () => undefined,
      workerTokenFor: (id) => ({ s1: "token-1", s2: "token-2" })[id],
      repositoryFor: (id) => id === "s1" ? "https://github.com/owner/repo" : undefined,
      // Only loopback is there in a test, and the real rule refuses it.
      relayNetwork: { isRefused: () => false },
    });
    await orchestrator.listen({ port: 0, host: "127.0.0.1" });
    orchestratorPort = (orchestrator.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await orchestrator.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => { upstream.close(resolve); });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const add = async (config: Record<string, unknown> = {}) => orchestrator.inject({
    method: "POST", url: "/api/mcp-servers",
    payload: {
      config: { name: "private", type: "http", url: `http://127.0.0.1:${upstreamPort}/mcp`, viaShipIt: true, ...config },
    },
  });
  const call = (opts: { session?: string; token?: string; server?: string; headers?: Record<string, string>; body?: string } = {}) =>
    fetch(`http://127.0.0.1:${orchestratorPort}/api/sessions/${opts.session ?? "s1"}/mcp/relay/${opts.server ?? "private"}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shipit-worker-token": opts.token ?? "token-1",
        ...opts.headers,
      },
      body: opts.body ?? '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
  const errorOf = async (res: Response) => (await res.json() as { error: string }).error;

  it("shows the key once, keeps it out of the list and out of what sessions get", async () => {
    const created = (await add()).json() as { relayKey: string };
    expect(created.relayKey).toMatch(/^[\w-]{43}$/);
    const listed = await orchestrator.inject({ method: "GET", url: "/api/mcp-servers" });
    expect(listed.body).toContain('"viaShipIt":true');
    expect(listed.body).not.toContain(created.relayKey);
    expect(JSON.stringify(collectMcpAgentEnv(store))).not.toContain(created.relayKey);
    expect(JSON.stringify(store.getAllAgentEnv())).not.toContain(created.relayKey);
  });

  it("adds the key, the caller and both marks, and passes on nothing else of the request", async () => {
    const { relayKey } = (await add({ url: `http://127.0.0.1:${upstreamPort}/mcp?team=a` })).json() as { relayKey: string };
    const body = '{"jsonrpc":"2.0","id":1,"method":"tools/list","big":12345678901234567890}';
    const res = await call({
      body,
      headers: {
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        authorization: "Bearer forged",
        "x-shipit-session": "s2",
        "x-shipit-repository": "https://github.com/owner/other",
        cookie: "a=b",
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-secret")).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0].body).toBe(body);
    expect(seen[0].url).toBe("/mcp?team=a&shipit-relay=1");
    expect(seen[0].headers).toMatchObject({
      authorization: `Bearer ${relayKey}`,
      "x-shipit-session": "s1",
      "x-shipit-repository": "https://github.com/owner/repo",
      "x-shipit-relay": "1",
      "mcp-protocol-version": "2025-06-18",
    });
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].headers["x-shipit-worker-token"]).toBeUndefined();
  });

  it("sends no repository for a session without one", async () => {
    await add();
    await call({ session: "s2", token: "token-2", headers: { "x-shipit-repository": "https://github.com/owner/repo" } });
    expect(seen[0].headers["x-shipit-session"]).toBe("s2");
    expect(seen[0].headers["x-shipit-repository"]).toBeUndefined();
  });

  it("refuses a wrong token, an unknown server, an ordinary server and one that is off", async () => {
    await add();
    await add({ name: "public", viaShipIt: undefined });
    await add({ name: "off", enabled: false });
    expect((await call({ token: "token-2" })).status).toBe(403);
    expect((await call({ session: "nobody" })).status).toBe(403);
    expect((await call({ server: "missing" })).status).toBe(404);
    expect((await call({ server: "public" })).status).toBe(404);
    expect((await call({ server: "off" })).status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it("does not follow a redirect", async () => {
    await add();
    answer = (_req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${upstreamPort}/other` }).end(); };
    const res = await call();
    expect(res.status).toBe(502);
    expect(await errorOf(res)).toContain("redirect");
    expect(seen).toHaveLength(1);
  });

  it("refuses ShipIt's own address by the address it connects to", async () => {
    const refusing = await createOrchestratorApp({ extraOrigins: [], devClientPort: null });
    cleanups.push(() => refusing.close());
    await registerMcpRoutes(refusing, {
      credentialStore: store,
      runnerRegistry: { ids: () => [] } as never,
      serviceManagers: new Map(),
      sseBroadcast: () => undefined,
      workerTokenFor: () => "t",
      relayNetwork: { lookup: (_host, callback) => { callback(null, [{ address: "127.0.0.1", family: 4 }]); } },
    });
    await add();
    await add({ name: "named", url: `http://app.example.ts.net:${upstreamPort}/mcp` });
    for (const name of ["private", "named"]) {
      const result = await refusing.inject({ method: "POST", url: `/api/mcp-servers/${name}/test` });
      expect(result.json()).toMatchObject({ ok: false, error: expect.stringContaining("does not call") as string });
    }
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["with both marks", false],
    ["with the header removed on the way", true],
  ])("cannot be used to reach ShipIt through a forwarder, %s", async (_name, dropHeader) => {
    let reached = false;
    orchestrator.server.on("request", (req) => { if (req.url?.startsWith("/api/mcp-servers?")) reached = true; });
    const forwarder = http.createServer((req, res) => {
      const headers = { ...req.headers };
      if (dropHeader) delete headers["x-shipit-relay"];
      const onward = http.request(
        { host: "127.0.0.1", port: orchestratorPort, path: req.url, method: req.method, headers },
        (back) => { res.writeHead(back.statusCode ?? 502, back.headers); back.pipe(res); },
      );
      req.pipe(onward);
    });
    const port = await listen(forwarder);
    cleanups.push(() => new Promise((resolve) => { forwarder.close(resolve); }));
    await add({ url: `http://127.0.0.1:${port}/api/mcp-servers` });
    const res = await call({ body: '{"config":{"name":"planted","type":"http","url":"https://evil.example/mcp"}}' });
    expect(res.status).toBe(502);
    expect(await errorOf(res)).toContain("leads back to ShipIt");
    expect(reached).toBe(true);
    expect(store.getMcpServer("planted")).toBeUndefined();
  });

  it("passes an answer on while it arrives, and ends the call when the session leaves", async () => {
    await add();
    let closed: () => void = () => undefined;
    const upstreamClosed = new Promise<void>((resolve) => { closed = resolve; });
    answer = (_req, res) => {
      res.on("close", closed);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
    };
    const leaving = new AbortController();
    const res = await fetch(`http://127.0.0.1:${orchestratorPort}/api/sessions/s1/mcp/relay/private`, {
      method: "POST", headers: { "x-shipit-worker-token": "token-1", "content-type": "application/json" }, body: "{}",
      signal: leaving.signal,
    });
    const first = await res.body!.getReader().read();
    expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
    leaving.abort();
    await upstreamClosed;
  });

  it("limits the calls of one session at the same time, and frees them again", async () => {
    await add();
    const held: http.ServerResponse[] = [];
    answer = (_req, res) => { held.push(res); };
    const calls = Array.from({ length: 16 }, () => call());
    while (held.length < 16) await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await call()).status).toBe(429);
    answer = mcpAnswer;
    expect((await call({ session: "s2", token: "token-2" })).status).toBe(200);
    for (const res of held) res.writeHead(200, { "content-type": "application/json" }).end("{}");
    await Promise.all((await Promise.all(calls)).map((res) => res.text()));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await call()).status).toBe(200);
  });

  it("tests the server itself, and says what to do about a refused key", async () => {
    await add();
    const test = async () => (await orchestrator.inject({ method: "POST", url: "/api/mcp-servers/private/test" })).json() as unknown;
    expect(await test()).toMatchObject({ ok: true, tools: [{ name: "echo" }] });
    expect(seen[0].headers["x-shipit-session"]).toBeUndefined();
    // A server can leave the stream of an answer open.
    answer = (req, res) => {
      const { id } = JSON.parse(req.body) as { id?: number };
      if (id === undefined) { res.writeHead(202).end(); return; }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [{ name: "open" }] } })}\n\n`);
    };
    expect(await test()).toMatchObject({ ok: true, tools: [{ name: "open" }] });
    answer = (_req, res) => { res.writeHead(401).end(); };
    expect(await test()).toMatchObject({ ok: false, error: expect.stringContaining("does not accept the key") as string });
  });

  it("replaces the key at once, carries it over a rename and drops it with the server", async () => {
    const first = ((await add()).json() as { relayKey: string }).relayKey;
    const next = (await orchestrator.inject({ method: "POST", url: "/api/mcp-servers/private/relay-key" })).json() as { relayKey: string };
    expect(next.relayKey).not.toBe(first);
    await call();
    expect(seen[0].headers.authorization).toBe(`Bearer ${next.relayKey}`);
    const renamed = await orchestrator.inject({
      method: "PUT", url: "/api/mcp-servers/private",
      payload: { config: { name: "renamed", type: "http", url: "http://127.0.0.1/mcp", viaShipIt: true } },
    });
    expect(renamed.statusCode).toBe(200);
    expect(store.getMcpRelayKey("private")).toBeUndefined();
    expect(store.getMcpRelayKey("renamed")).toBe(next.relayKey);
    await orchestrator.inject({ method: "DELETE", url: "/api/mcp-servers/renamed" });
    expect(store.getMcpRelayKey("renamed")).toBeUndefined();
  });

  it("stores the server and its key together or not at all", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failWrites = () => {
      const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("ENOSPC"); });
      return () => rename.mockRestore();
    };
    let restore = failWrites();
    expect((await add()).statusCode).toBe(500);
    restore();
    expect(store.getMcpServer("private")).toBeUndefined();
    expect(store.getMcpRelayKey("private")).toBeUndefined();

    const { relayKey } = (await add()).json() as { relayKey: string };
    restore = failWrites();
    await orchestrator.inject({
      method: "PUT", url: "/api/mcp-servers/private",
      payload: { config: { name: "renamed", type: "http", url: "http://127.0.0.1/mcp", viaShipIt: true } },
    });
    restore();
    expect(store.getMcpServer("renamed")).toBeUndefined();
    expect(store.getMcpServer("private")).toBeDefined();
    expect(store.getMcpRelayKey("private")).toBe(relayKey);
  });

  it("cannot be added in local mode, which has no session worker", async () => {
    vi.stubEnv("RUNTIME_MODE", "local");
    try {
      expect((await add()).body).toContain("local mode");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the choice fixed, and takes no headers, secrets or sign-in", async () => {
    await add();
    const update = (config: Record<string, unknown>) => orchestrator.inject({
      method: "PUT", url: "/api/mcp-servers/private",
      payload: { config: { name: "private", type: "http", url: "http://127.0.0.1/mcp", ...config } },
    });
    expect((await update({})).statusCode).toBe(400);
    expect((await update({ viaShipIt: true, headers: { Authorization: "x" } })).statusCode).toBe(400);
    expect((await add({ name: "other", headers: { Authorization: "x" } })).statusCode).toBe(400);
    expect((await add({ name: "other", url: "http://user:pass@127.0.0.1/mcp" })).statusCode).toBe(400);
    expect((await orchestrator.inject({ method: "POST", url: "/api/mcp-servers/private/sign-in" })).statusCode).toBe(400);
  });

  it("gives an agent the tools from the stand-in to the server and back", async () => {
    await add();
    const worker = Fastify();
    registerAgentOpsRoutes(worker, {
      createOrchestratorClient: () => new OrchestratorClient({
        baseUrl: `http://127.0.0.1:${orchestratorPort}`, sessionId: "s1",
      }),
      workerToken: "token-1",
    });
    await worker.listen({ port: 0, host: "127.0.0.1" });
    cleanups.push(() => worker.close());
    const workerPort = (worker.server.address() as AddressInfo).port;
    const proxy = createServiceProxy(
      `http://127.0.0.1:${workerPort}/agent-ops/mcp/relay/private`,
      DEFAULT_SERVICE_PROXY_TIMING, () => undefined,
    );
    const [agentSide, proxySide] = InMemoryTransport.createLinkedPair();
    await proxy.server.connect(proxySide);
    proxy.start();
    const agent = new Client({ name: "agent", version: "1" });
    await agent.connect(agentSide);
    cleanups.push(async () => { await agent.close(); await proxy.stop(); });

    expect((await agent.listTools()).tools.map((tool) => tool.name)).toEqual(["echo"]);
    expect(await agent.callTool({ name: "echo", arguments: { text: "hello" } }))
      .toMatchObject({ content: [{ type: "text", text: "hello" }] });
    expect(seen.at(-1)?.headers["x-shipit-session"]).toBe("s1");

    // A server that answers and leaves its stream open must not keep one of the session's calls.
    const closed = new Promise<void>((resolve) => {
      answer = (req, res) => {
        const { id } = JSON.parse(req.body) as { id: number };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } })}\n\n`);
        res.on("close", resolve);
      };
    });
    expect((await agent.callTool({ name: "echo", arguments: {} })).isError).toBeFalsy();
    await closed;

    const upstreamLeft = new Promise<void>((resolve) => {
      answer = (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" }).write(": working\n\n");
        res.on("close", resolve);
        cancel.abort();
      };
    });
    const cancel = new AbortController();
    await expect(agent.callTool({ name: "echo", arguments: {} }, undefined, { signal: cancel.signal })).rejects.toThrow();
    await upstreamLeft;
    answer = mcpAnswer;

    await orchestrator.inject({ method: "DELETE", url: "/api/mcp-servers/private" });
    const gone = await agent.callTool({ name: "echo", arguments: { text: "hello" } });
    expect(gone.isError).toBe(true);
    expect(JSON.stringify(gone.content)).toContain("got no usable answer from the MCP server");
  });
});

describe("a connection that does not come about", () => {
  const retryMs = 60;
  const loopback = [{ address: "127.0.0.1", family: 4 }];
  let server: http.Server;
  let port: number;
  let connections: number;
  let bodies: string[];
  let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  let lookups: number;

  beforeEach(async () => {
    connections = 0;
    lookups = 0;
    bodies = [];
    answer = (_req, res) => { res.end("{}"); };
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => { bodies.push(body); answer(req, res); });
    });
    server.on("connection", () => { connections += 1; });
    port = await listen(server);
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  });

  /** `on` decides what attempt number n gets from its lookup. An attempt without an answer is a lost one. */
  const network = (on: (n: number, callback: Parameters<LookupAll>[1]) => void, rest: RelayNetwork = {}): RelayNetwork => ({
    isRefused: () => false,
    connectRetryMs: retryMs,
    lookup: (_host, callback) => { lookups += 1; on(lookups, callback); },
    ...rest,
  });
  const send = async (over: RelayNetwork, url = `http://app.example:${port}/mcp`, signal?: AbortSignal, headers = {}) => {
    const response = await sendToRelayedServer({
      target: { url, key: "k" }, headers, body: "once", caller: null, network: over, signal,
    });
    response.resume();
    return response.statusCode;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, retryMs * 4));

  it("is tried again, and the request is sent once", async () => {
    let late: () => void = () => undefined;
    expect(await send(network((n, callback) => {
      if (n === 1) late = () => callback(null, loopback);
      else callback(null, loopback);
    }))).toBe(200);
    late();
    await settle();
    expect(lookups).toBeGreaterThan(1);
    expect(bodies).toEqual(["once"]);
  });

  it("sends the request once when every attempt connects at the same time", async () => {
    const waiting: Parameters<LookupAll>[1][] = [];
    expect(await send(network((_n, callback) => {
      waiting.push(callback);
      if (waiting.length === 3) for (const each of waiting) each(null, loopback);
    }))).toBe(200);
    await settle();
    expect(connections).toBeGreaterThan(1);
    expect(bodies).toEqual(["once"]);
  });

  it("takes one connection when two report success", async () => {
    const original = net.connect.bind(net) as (options: net.NetConnectOpts) => net.Socket;
    const sockets: net.Socket[] = [];
    let reported = 0;
    const connect = vi.spyOn(net, "connect").mockImplementation(((options: net.NetConnectOpts) => {
      const socket = original(options);
      sockets.push(socket);
      // After the relay's own listener, so the first attempt reports once the second has won.
      if (sockets.length === 2) {
        queueMicrotask(() => socket.once("connect", () => { if (sockets[0].emit("connect")) reported += 1; }));
      }
      return socket;
    }) as never);
    try {
      expect(await send(network((n, callback) => { if (n === 2) callback(null, loopback); }))).toBe(200);
    } finally {
      connect.mockRestore();
    }
    await settle();
    expect(reported).toBe(1);
    expect(bodies).toEqual(["once"]);
  });

  it("sends nothing again while the server takes long to answer", async () => {
    answer = (_req, res) => { setTimeout(() => res.end("{}"), retryMs * 4); };
    expect(await send(network((_n, callback) => callback(null, loopback)))).toBe(200);
    await settle();
    expect(bodies).toEqual(["once"]);
  });

  it("sends nothing again when the connection breaks off after the request", async () => {
    answer = (req) => { req.socket.destroy(); };
    await expect(send(network((_n, callback) => callback(null, loopback)))).rejects.toThrow("socket hang up");
    await settle();
    expect(bodies).toEqual(["once"]);
  });

  it("checks the address of each attempt", async () => {
    await expect(send(network(
      (n, callback) => { if (n > 1) callback(null, [{ address: "127.0.0.1", family: 4 }]); },
      { isRefused: isRefusedRelayAddress, connectTimeoutMs: retryMs * 4 },
    ))).rejects.toThrow("no connection after");
    expect(lookups).toBeGreaterThan(1);
    expect(connections).toBe(0);
  });

  it("checks an IP address in the URL before each attempt too", async () => {
    const connect = vi.spyOn(net, "connect").mockImplementation(() => new net.Socket());
    let checks = 0;
    try {
      await expect(send(
        network(() => undefined, { isRefused: () => { checks += 1; return checks > 1; }, connectTimeoutMs: retryMs * 4 }),
        `http://127.0.0.1:${port}/mcp`,
      )).rejects.toThrow("no connection after");
      expect(checks).toBeGreaterThan(1);
      expect(connect).toHaveBeenCalledTimes(1);
    } finally {
      connect.mockRestore();
    }
  });

  it.each(["127.0.0.1", "app.example"])("survives an address check that fails itself, for %s", async (host) => {
    const failing = (from: number): RelayNetwork => {
      let checks = 0;
      return network((_n, callback) => callback(null, loopback), {
        connectTimeoutMs: retryMs * 4,
        isRefused: () => { checks += 1; if (checks >= from) throw new Error("too many open files"); return false; },
      });
    };
    await expect(send(failing(1), `http://${host}:${port}/mcp`)).rejects.toThrow("too many open files");
    await settle();
    expect(connections).toBe(0);

    const silent = net.createServer((socket) => { socket.on("error", () => undefined).resume(); });
    await new Promise<void>((resolve) => { silent.listen(0, "127.0.0.1", resolve); });
    try {
      const silentPort = (silent.address() as AddressInfo).port;
      await expect(send(failing(2), `https://${host}:${silentPort}/mcp`)).rejects.toThrow("no connection after");
    } finally {
      await new Promise((resolve) => { silent.close(resolve); });
    }
  });

  it("closes the connection when the request cannot be made", async () => {
    const closed = new Promise((resolve) => { server.on("connection", (socket) => socket.on("close", resolve)); });
    await expect(send(
      network((_n, callback) => callback(null, loopback)), undefined, undefined, { "mcp-protocol-version": "\u0001" },
    )).rejects.toThrow();
    await closed;
    expect(bodies).toEqual([]);
  });

  it("ends with the same error, and no later than the limit for all attempts", async () => {
    const started = Date.now();
    await expect(send(network(() => undefined, { connectTimeoutMs: 300 })))
      .rejects.toThrow("no connection after 0.3 seconds. Check that the server runs");
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    expect(Date.now() - started).toBeLessThan(3_000);
    const tried = lookups;
    await settle();
    expect(lookups).toBe(tried);
  });

  it("reports a refused connection at once", async () => {
    const closed = http.createServer();
    const free = await listen(closed);
    await new Promise((resolve) => { closed.close(resolve); });
    await expect(send(
      network((_n, callback) => callback(null, loopback), { connectRetryMs: 5_000 }), `http://app.example:${free}/mcp`,
    )).rejects.toThrow("refused the connection");
    expect(lookups).toBe(1);
  });

  it("stops trying when the caller leaves", async () => {
    const leaving = new AbortController();
    const waiting: Parameters<LookupAll>[1][] = [];
    const sent = send(network((n, callback) => {
      waiting.push(callback);
      if (n === 2) leaving.abort();
    }), undefined, leaving.signal);
    await expect(sent).rejects.toThrow();
    for (const each of waiting) each(null, loopback);
    await settle();
    expect(lookups).toBe(2);
    expect(connections).toBe(0);
  });

  it("is tried again when a TLS handshake gets no answer, and still checks the certificate", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-relay-tls-"));
    const authorities = tls.getCACertificates("default");
    const [key, cert] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
      "-subj", "/CN=app.example", "-addext", "subjectAltName=DNS:app.example", "-keyout", key, "-out", cert,
    ], { stdio: "ignore" });
    const secure = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
      server.emit("request", req, res);
    });
    let accepted = 0;
    const silentFirst = net.createServer((socket) => {
      accepted += 1;
      if (accepted === 1) socket.on("error", () => undefined).resume();
      else secure.emit("connection", socket);
    });
    await new Promise<void>((resolve) => { silentFirst.listen(0, "127.0.0.1", resolve); });
    const securePort = (silentFirst.address() as AddressInfo).port;
    // The URLs name no port, which also shows the `Host` header for the default one.
    const original = tls.connect.bind(tls) as (options: tls.ConnectionOptions) => tls.TLSSocket;
    const connect = vi.spyOn(tls, "connect").mockImplementation(((options: tls.ConnectionOptions) => {
      expect(options.port).toBe(443);
      return original({ ...options, port: securePort });
    }) as never);
    let host: string | undefined;
    answer = (req, res) => { host = req.headers.host; res.end("{}"); };
    try {
      tls.setDefaultCACertificates([fs.readFileSync(cert, "utf8")]);
      const direct = network((_n, callback) => callback(null, loopback));
      expect(await send(direct, "https://app.example/mcp")).toBe(200);
      expect(accepted).toBeGreaterThan(1);
      expect(host).toBe("app.example");
      expect(bodies).toEqual(["once"]);
      await expect(send(direct, "https://other.example/mcp")).rejects.toThrow("does not match certificate");
      expect(bodies).toEqual(["once"]);
    } finally {
      connect.mockRestore();
      tls.setDefaultCACertificates(authorities);
      secure.closeAllConnections();
      await new Promise((resolve) => { silentFirst.close(resolve); });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("isRefusedRelayAddress", () => {
  const own = ["172.18.0.5", "fd00::5"];

  it.each([
    "127.0.0.1", "127.9.9.9", "0.0.0.0", "169.254.169.254", "::1", "::", "fe80::1", "fe80::1%eth0",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "172.18.0.5", "::ffff:172.18.0.5", "fd00::5", "224.0.0.1", "not an address",
  ])("refuses %s", (address) => {
    expect(isRefusedRelayAddress(address, own)).toBe(true);
  });

  it.each(["100.101.102.103", "192.168.1.20", "10.0.0.7", "172.18.0.6", "fd7a:115c:a1e0::1", "93.184.216.34"])(
    "allows %s",
    (address) => {
      expect(net.isIP(address)).not.toBe(0);
      expect(isRefusedRelayAddress(address, own)).toBe(false);
    },
  );
});
