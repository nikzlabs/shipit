import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { SessionContainerManager, type SessionContainer } from "../session-container.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import {
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";

const SESSION = "98f05156-7e64-422d-81bc-ba677fda60e0";
const OTHER_SESSION = "11f05156-7e64-422d-81bc-ba677fda60e0";
const OWN_CONTAINER = "172.31.0.7";
const OTHER_CONTAINER = "172.32.0.7";
const BROWSER = "10.0.0.9";

function entry(sessionId: string, ip: string) {
  return {
    Id: `svc-${ip}`,
    Labels: { "shipit-parent-session": sessionId },
    NetworkSettings: { Networks: { [`shipit-session-${sessionId}`]: { IPAddress: ip } } },
  };
}

describe("a container's WebSockets to the assembled orchestrator", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let port: number;
  let peer: string;
  let containerManager: SessionContainerManager;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-ws-reach-"));
    sessionManager = new SessionManager(dbManager);
    for (const id of [SESSION, OTHER_SESSION]) {
      const dir = path.join(tmpDir, "sessions", id, "workspace");
      fs.mkdirSync(dir, { recursive: true });
      sessionManager.track(id, id, dir);
    }
    containerManager = new SessionContainerManager({
      docker: {
        ping: async () => "OK",
        createNetwork: async () => ({ id: "net" }),
        getNetwork: () => ({ inspect: async () => { throw new Error("not found"); } }),
        getEvents: async () => new net.Socket(),
        listContainers: async (args?: { filters?: { label?: string[] } }) =>
          args?.filters?.label?.length === 1 && args.filters.label[0] === "shipit-parent-session"
            ? [entry(SESSION, OWN_CONTAINER), entry(OTHER_SESSION, OTHER_CONTAINER)]
            : [],
      } as never,
      imageName: "shipit-session-worker:test",
      networkName: "shipit-test",
      skipHealthCheck: true,
      stackName: "shipit-test",
    });
    app = await buildApp({
      workspaceDir: tmpDir,
      credentialsDir: tmpDir,
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      databaseManager: dbManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => new FakeClaudeProcess() as any,
      serveStatic: false,
      trustOwnContainerLoopback: false,
      sessionContainerManager: containerManager,
    });
    app.server.prependListener("connection", (socket: net.Socket) => {
      Object.defineProperty(socket, "remoteAddress", { value: peer });
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (app.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  function upgrade(from: string, host: string, url: string): Promise<number> {
    peer = from;
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, path: url, agent: false,
        headers: {
          Host: host,
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      });
      req.on("upgrade", (res, socket) => { socket.destroy(); resolve(res.statusCode ?? 0); });
      req.on("response", (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      req.end();
    });
  }

  it("refuses every container the session socket, its own session's included", async () => {
    for (const from of [OWN_CONTAINER, OTHER_CONTAINER, "127.0.0.1"]) {
      expect(await upgrade(from, "shipit", `/ws/sessions/${SESSION}`), from).toBe(403);
    }
    // An archived session answers the handshake and starts no container.
    sessionManager.archive(SESSION);
    expect(await upgrade(BROWSER, "shipit", `/ws/sessions/${SESSION}`)).toBe(101);
  });

  it("refuses another session's container a preview socket, and lets the others through", async () => {
    const service = http.createServer();
    service.on("upgrade", (_req, socket) => {
      socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    vi.spyOn(containerManager, "get").mockReturnValue({ containerIp: "127.0.0.1" } as SessionContainer);
    const preview = `${SESSION}--${(service.address() as AddressInfo).port}.localhost`;
    try {
      expect(await upgrade(OTHER_CONTAINER, preview, "/")).toBe(403);
      expect(await upgrade("127.0.0.1", preview, "/")).toBe(403);
      expect(await upgrade(OWN_CONTAINER, preview, "/")).toBe(101);
      expect(await upgrade(BROWSER, preview, "/")).toBe(101);
    } finally {
      vi.restoreAllMocks();
      service.close();
    }
  });
});
