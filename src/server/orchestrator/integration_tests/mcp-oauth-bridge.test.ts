import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CredentialStore } from "../credential-store.js";
import { MCP_URL, startFakeMcpOAuth, type FakeMcpOAuth } from "./fake-mcp-oauth.js";
import { addMcpServer } from "../services/mcp.js";
import {
  InMemoryOAuthStateStore,
  accessTokenForServer,
  handleOAuthCallback,
  startServerOAuthFlow,
} from "../services/mcp-oauth.js";
import { killChild } from "../../shared/kill-child.js";
import { resolveBridge } from "../../session/mcp-bridge-paths.js";
import { OAuthBridge, headersFromEnv, requestAccessToken } from "../../session/mcp-oauth-bridge.js";
import { signedInEntry } from "../../session/mcp-config-controller.js";

describe("MCP sign-in bridge (docs/344-mcp-server-sign-in req 5)", () => {
  let dir: string;
  let store: CredentialStore;
  let fake: FakeMcpOAuth;
  let closers: (() => Promise<unknown>)[];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-bridge-"));
    store = new CredentialStore(dir);
    fake = await startFakeMcpOAuth();
    closers = [];
    addMcpServer(store, { name: "tunes", type: "http", url: MCP_URL, enabled: true }, undefined);
    const stateStore = new InMemoryOAuthStateStore();
    const started = await startServerOAuthFlow({
      serverName: "tunes", stateStore, credentialStore: store, fetchImpl: fake.fetchImpl,
      redirectUri: "https://shipit.example.org/cb",
    });
    await handleOAuthCallback({
      input: fake.approve(started.authorizeUrl), stateStore, credentialStore: store, fetchImpl: fake.fetchImpl,
    });
  });

  afterEach(async () => {
    for (const close of closers) await close();
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const getToken = (rejected?: string) => accessTokenForServer({
    credentialStore: store, serverName: "tunes", url: MCP_URL, fetchImpl: fake.fetchImpl,
    ...(rejected !== undefined ? { rejected } : {}),
  });

  /** One agent process: a client that connects once and stays. */
  const agent = async (
    headers: Record<string, string> = {}, over: { url?: string; reopenTimeoutMs?: number } = {},
  ): Promise<Client> => {
    const [clientSide, agentSide] = InMemoryTransport.createLinkedPair();
    const bridge = new OAuthBridge({ serverName: "tunes", url: fake.localMcpUrl, headers, getToken, agent: agentSide, ...over });
    await bridge.start();
    const client = new Client({ name: "agent", version: "1" });
    closers.push(() => client.close());
    await client.connect(clientSide);
    return client;
  };
  const agePast = (patch: object) =>
    store.setMcpOAuthTokens("server_tunes", { ...store.getMcpOAuthTokens("server_tunes")!, ...patch });
  const old = () => new Date(Date.now() - 60_000).toISOString();

  it("gives the agent the server's own tools, instructions and results", async () => {
    const client = await agent({ "X-Team": "a" });
    expect(client.getInstructions()).toBe("fake instructions");
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["search"]);
    expect((await client.callTool({ name: "search" })).content).toEqual([{ type: "text", text: "called" }]);
    const bearer = `Bearer ${store.getMcpOAuthTokens("server_tunes")!.accessToken}`;
    const calls = fake.requests.filter((r) => r.body.includes("tools/"));
    expect(calls.every((r) => r.authorization === bearer)).toBe(true);
  });

  it("a long-lived agent survives the expiry of its token", async () => {
    const client = await agent();
    await client.listTools();
    fake.revokeAccessTokens();
    agePast({ expiresAt: Date.now() - 1 });
    expect((await client.callTool({ name: "search" })).content).toEqual([{ type: "text", text: "called" }]);
    expect(fake.refreshCount()).toBe(1);
  });

  it("a token the server ends without notice is refreshed and the request sent again, once", async () => {
    const client = await agent();
    fake.revokeAccessTokens();
    agePast({ obtainedAt: old() });
    expect((await client.callTool({ name: "search" })).content).toEqual([{ type: "text", text: "called" }]);
    expect(fake.refreshCount()).toBe(1);
  });

  it("parallel sessions do not both use one refresh token", async () => {
    const clients = await Promise.all([agent(), agent(), agent()]);
    fake.revokeAccessTokens();
    agePast({ obtainedAt: old() });
    fake.config.refreshDelayMs = 50;
    const results = await Promise.all(clients.map((c) => c.callTool({ name: "search" })));
    expect(results.map((r) => r.content)).toEqual(Array(3).fill([{ type: "text", text: "called" }]));
    expect(fake.refreshCount()).toBe(1);
    expect(fake.reuseDetected()).toBe(false);
  });

  it("opens a new session when the server has lost the old one", async () => {
    const client = await agent();
    fake.dropMcpSessions();
    const [called, listed] = await Promise.all([client.callTool({ name: "search" }), client.listTools()]);
    expect(called.content).toEqual([{ type: "text", text: "called" }]);
    expect(listed.tools.map((t) => t.name)).toEqual(["search"]);
    expect(fake.requests.filter((r) => r.body.includes('"initialize"') && r.authorization)).toHaveLength(2);
  });

  it("tries again after a server that did not answer the new session", async () => {
    let initializes = 0;
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        const msg = (body ? JSON.parse(body) : {}) as { id?: number | string; method?: string };
        const answer = (result: object) => res.setHeader("Content-Type", "application/json")
          .end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        if (msg.method === "initialize") {
          initializes++;
          res.setHeader("mcp-session-id", `s${initializes}`);
          if (initializes === 2) res.writeHead(200, { "Content-Type": "text/event-stream" }).end(": gone\n\n");
          else answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } });
        } else if (msg.method === "tools/list" && req.headers["mcp-session-id"] === "s3") answer({ tools: [] });
        else res.writeHead(msg.method === "notifications/initialized" ? 202 : 404).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const client = await agent({}, {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, reopenTimeoutMs: 200,
    });
    await expect(client.listTools()).rejects.toThrow("did not answer");
    expect((await client.listTools()).tools).toEqual([]);
  });

  it("tells the agent what to ask the user for when the sign-in has ended", async () => {
    const client = await agent();
    fake.revokeAccessTokens();
    agePast({ obtainedAt: old() });
    fake.config.refreshError = { status: 400, body: { error: "invalid_grant" } };
    await expect(client.callTool({ name: "search" })).rejects.toThrow(/Reconnect/);
    // A new sign-in reaches the same process.
    fake.config.refreshError = null;
    const stateStore = new InMemoryOAuthStateStore();
    const started = await startServerOAuthFlow({
      serverName: "tunes", stateStore, credentialStore: store, fetchImpl: fake.fetchImpl,
      redirectUri: "https://shipit.example.org/cb",
    });
    await handleOAuthCallback({
      input: fake.approve(started.authorizeUrl), stateStore, credentialStore: store, fetchImpl: fake.fetchImpl,
    });
    expect((await client.callTool({ name: "search" })).content).toEqual([{ type: "text", text: "called" }]);
  });

  it("reports a rejected new token instead of asking again and again", async () => {
    const client = await agent();
    fake.revokeAccessTokens();
    await expect(client.callTool({ name: "search" })).rejects.toThrow(/rejected the sign-in/);
    expect(fake.refreshCount()).toBe(0);
  });

  it("its entry keeps the token and the header values out of the command line", () => {
    const entry = signedInEntry(
      {
        name: "tunes", type: "http", url: MCP_URL, enabled: true,
        headers: { "X-Team": "$secret:mcp__tunes__TEAM", authorization: "Bearer $platform:notion_oauth" },
      },
      { tsxBin: "/bin/node", bridgePath: "/b.js" },
      "http://127.0.0.1:9100",
    );
    expect(entry).toEqual({
      name: "tunes", type: "stdio", command: "/bin/node", enabled: true,
      args: ["/b.js", "tunes", MCP_URL, "http://127.0.0.1:9100"],
      env: { SHIPIT_MCP_TUNES_HEADER_0: "X-Team: $secret:mcp__tunes__TEAM" },
    });
    expect(headersFromEnv("tunes", { SHIPIT_MCP_TUNES_HEADER_0: "X-Team: a: b", SHIPIT_MCP_OTHER_HEADER_0: "X: y" }))
      .toEqual({ "X-Team": "a: b" });
  });

  it("runs as a process: asks the worker for the token and ends with its agent", async () => {
    const asked: unknown[] = [];
    const worker = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        asked.push([req.url, JSON.parse(body)]);
        void (async () => res.end(JSON.stringify({ accessToken: await getToken() })))();
      });
    });
    await new Promise<void>((resolve) => worker.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => worker.close(resolve)));
    const workerUrl = `http://127.0.0.1:${(worker.address() as AddressInfo).port}`;
    const bridge = resolveBridge("mcp-oauth-bridge")!;
    const child = spawn(bridge.tsxBin, [bridge.bridgePath, "tunes", fake.localMcpUrl, workerUrl], { stdio: ["pipe", "pipe", "pipe"] });
    closers.push(async () => killChild(child, "SIGKILL"));
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "a", version: "1" } },
    })}\n`);
    const [line] = await once(child.stdout, "data") as [Buffer];
    expect(JSON.parse(line.toString())).toMatchObject({ id: 1, result: { instructions: "fake instructions" } });
    expect(asked[0]).toEqual(["/agent-ops/mcp/access-token", { server: "tunes", url: fake.localMcpUrl }]);
    child.stdin.end();
    await once(child, "exit");
  }, 20_000);

  it("gives the worker's reason when there is no token", async () => {
    const worker = http.createServer((_req, res) => {
      res.writeHead(409).end(JSON.stringify({ error: "not signed in" }));
    });
    await new Promise<void>((resolve) => worker.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => worker.close(resolve)));
    await expect(requestAccessToken(
      `http://127.0.0.1:${(worker.address() as AddressInfo).port}`, { serverName: "tunes", url: MCP_URL },
    )).rejects.toThrow("not signed in");
  });
});
