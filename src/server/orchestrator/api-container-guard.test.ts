import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net, { type AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";

import {
  registerContainerOriginGuard,
  isHardDeniedGlobal,
  normalizeRemoteIp,
  registerUntrustedContainerNetwork,
  unregisterUntrustedContainerNetwork,
  clearUntrustedContainerNetworks,
  isUntrustedContainerIp,
} from "./api-container-guard.js";
import {
  EGRESS_DECISION_HEADER,
  mintEgressDecisionToken,
  clearAllEgressDecisionTokens,
} from "./egress-decision-auth.js";

import { buildApp } from "./index.js";
import { SessionContainerManager } from "./session-container.js";
import { GitManager } from "../shared/git.js";
import { SessionManager } from "./sessions.js";
import { ChatHistoryManager } from "./chat-history.js";
import { AuthManager } from "./agents/claude/auth-manager.js";
import type { DatabaseManager } from "../shared/database.js";
import {
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./integration_tests/test-helpers.js";

describe("isHardDeniedGlobal", () => {
  it("matches high-value globals exactly and as sub-paths", () => {
    for (const p of [
      "/api/secrets",
      "/api/secrets/some-repo",
      "/api/mcp-servers",
      "/api/mcp-servers/oauth/providers",
      "/api/provider-accounts",
      "/api/trackers/linear/token",
      "/api/updates/check",
      // docs/305 — a container may sign for its own session, never read or
      // edit the destination registry.
      "/api/ssh-hosts",
      "/api/ssh-hosts/ssh_1",
    ]) {
      expect(isHardDeniedGlobal(p)).toBe(true);
    }
  });

  it("does not match allowlisted, unrelated, or prefix-lookalike paths", () => {
    for (const p of [
      "/api/sessions/s1/services",
      "/api/bootstrap",
      "/api/repos",
      "/api/secretsfoo",
      "/api/trackersX",
    ]) {
      expect(isHardDeniedGlobal(p)).toBe(false);
    }
  });
});

describe("normalizeRemoteIp", () => {
  it("strips the IPv6-mapped-IPv4 prefix and passes plain IPs through", () => {
    expect(normalizeRemoteIp("::ffff:172.18.0.5")).toBe("172.18.0.5");
    expect(normalizeRemoteIp("172.18.0.5")).toBe("172.18.0.5");
  });
  it("returns null for a missing address", () => {
    expect(normalizeRemoteIp(undefined)).toBeNull();
  });
});

const CONTAINER_IP = "172.18.0.5";
const SERVICE_IP = "172.18.0.6";
const BROWSER_IP = "10.0.0.9";
const OWN_SESSION = "98f05156-7e64-422d-81bc-ba677fda60e0";

describe("registerContainerOriginGuard — request gating", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    registerContainerOriginGuard(app, {
      containerManager: {
        getSessionByContainerIp: (ip: string) =>
          ip === CONTAINER_IP ? { sessionId: OWN_SESSION } : undefined,
        getSessionByAnyContainerIp: async (ip: string) =>
          ip === SERVICE_IP ? { sessionId: OWN_SESSION } : undefined,
      },
    });
    app.get<{ Params: { id: string } }>(
      "/api/sessions/:id/services",
      { config: { containerAccessible: true } },
      async () => ({ ok: true }),
    );
    app.get("/api/bootstrap", async () => ({ ok: true }));
    app.put("/api/secrets", { config: { containerAccessible: true } }, async () => ({ ok: true }));
    app.get("/api/egress/decision", { config: { containerAccessible: true } }, async () => ({ allow: false }));
    app.get<{ Params: { id: string } }>(
      "/api/sessions/:id/host-sessions",
      { config: { containerAccessible: true } },
      async () => ({ sessions: [] }),
    );
    app.get<{ Params: { id: string } }>(
      "/api/sessions/:id/host-session-logs",
      { config: { containerAccessible: true } },
      async () => ({ entries: [] }),
    );
    app.get<{ Params: { id: string } }>(
      "/api/sessions/:id/host-session-transcript",
      { config: { containerAccessible: true } },
      async () => ({ entries: [] }),
    );
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    clearAllEgressDecisionTokens();
  });

  it("allows a container to reach an allowlisted route for its OWN session", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${OWN_SESSION}/services`,
      remoteAddress: CONTAINER_IP,
    });
    expect(res.statusCode).toBe(200);
  });

  it("normalizes ::ffff: IPv6-mapped source IPs", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${OWN_SESSION}/services`,
      remoteAddress: `::ffff:${CONTAINER_IP}`,
    });
    expect(res.statusCode).toBe(200);
  });

  it("denies a container reaching an allowlisted route for ANOTHER session", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/sessions/sess-other/services",
      remoteAddress: CONTAINER_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("denies a container reaching a non-allowlisted (unflagged) route", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/bootstrap",
      remoteAddress: CONTAINER_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("denies a Compose service IP the whole API, including its own session's routes", async () => {
    const global = await app.inject({
      method: "GET",
      url: "/api/bootstrap",
      remoteAddress: SERVICE_IP,
    });
    expect(global.statusCode).toBe(403);
    const own = await app.inject({
      method: "GET",
      url: `/api/sessions/${OWN_SESSION}/services`,
      remoteAddress: SERVICE_IP,
    });
    expect(own.statusCode).toBe(403);
  });

  it("denies a Compose service the egress decision query with no token", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/egress/decision?host=example.com&session=${OWN_SESSION}`,
      remoteAddress: SERVICE_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("admits the egress decision query from a service netns with its sidecar's token", async () => {
    const token = mintEgressDecisionToken(OWN_SESSION);
    const res = await app.inject({
      method: "GET",
      url: `/api/egress/decision?host=example.com&session=${OWN_SESSION}`,
      headers: { [EGRESS_DECISION_HEADER]: token },
      remoteAddress: SERVICE_IP,
    });
    expect(res.statusCode).toBe(200);
  });

  it("refuses a sidecar token minted for a DIFFERENT session", async () => {
    const token = mintEgressDecisionToken("sess-other");
    const res = await app.inject({
      method: "GET",
      url: `/api/egress/decision?host=example.com&session=${OWN_SESSION}`,
      headers: { [EGRESS_DECISION_HEADER]: token },
      remoteAddress: SERVICE_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("refuses a valid token presented for a route other than the decision query", async () => {
    const token = mintEgressDecisionToken(OWN_SESSION);
    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${OWN_SESSION}/services`,
      headers: { [EGRESS_DECISION_HEADER]: token },
      remoteAddress: SERVICE_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("refuses a valid token whose ?session= names another session", async () => {
    const token = mintEgressDecisionToken(OWN_SESSION);
    const res = await app.inject({
      method: "GET",
      url: "/api/egress/decision?host=example.com&session=sess-other",
      headers: { [EGRESS_DECISION_HEADER]: token },
      remoteAddress: SERVICE_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("leaves same-session preview traffic from a service alone", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/bootstrap",
      headers: { host: `${OWN_SESSION}--5173.localhost` },
      remoteAddress: SERVICE_IP,
    });
    expect(res.statusCode).toBe(200);
  });

  it("denies another session's preview at a path the caller's own session may use", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${OWN_SESSION}/services`,
      headers: { host: "11f05156-7e64-422d-81bc-ba677fda60e0--5173.localhost" },
      remoteAddress: CONTAINER_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("does not bypass the guard for an invalid preview port", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/bootstrap",
      headers: { host: `${OWN_SESSION}--99999.localhost` },
      remoteAddress: CONTAINER_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("hard-denies a high-value global even when mistakenly flagged", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/secrets",
      remoteAddress: CONTAINER_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("allows a query-scoped route (?session=own) for the caller's OWN session", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/egress/decision?host=example.com&session=${OWN_SESSION}`,
      remoteAddress: CONTAINER_IP,
    });
    expect(res.statusCode).toBe(200);
  });

  it("denies a query-scoped route when ?session= names ANOTHER session", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/egress/decision?host=example.com&session=sess-other",
      remoteAddress: CONTAINER_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("denies a query-scoped route when ?session= is absent", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/egress/decision?host=example.com",
      remoteAddress: CONTAINER_IP,
    });
    expect(res.statusCode).toBe(403);
  });

  it("scopes the ops inventory route on the PATH, not on its ?id= filter (docs/255)", async () => {
    const own = await app.inject({
      method: "GET",
      url: `/api/sessions/${OWN_SESSION}/host-sessions?id=sess-other`,
      remoteAddress: CONTAINER_IP,
    });
    expect(own.statusCode).toBe(200);
    const other = await app.inject({
      method: "GET",
      url: "/api/sessions/sess-other/host-sessions",
      remoteAddress: CONTAINER_IP,
    });
    expect(other.statusCode).toBe(403);
  });

  it("scopes the ops log route on the PATH, not on its ?target= filter (docs/264)", async () => {
    const own = await app.inject({
      method: "GET",
      url: `/api/sessions/${OWN_SESSION}/host-session-logs?target=sess-other`,
      remoteAddress: CONTAINER_IP,
    });
    expect(own.statusCode).toBe(200);
    const other = await app.inject({
      method: "GET",
      url: "/api/sessions/sess-other/host-session-logs",
      remoteAddress: CONTAINER_IP,
    });
    expect(other.statusCode).toBe(403);
  });

  it("scopes the ops transcript route on the PATH, not on its ?target= filter (docs/326)", async () => {
    const own = await app.inject({
      method: "GET",
      url: `/api/sessions/${OWN_SESSION}/host-session-transcript?target=sess-other`,
      remoteAddress: CONTAINER_IP,
    });
    expect(own.statusCode).toBe(200);
    const other = await app.inject({
      method: "GET",
      url: "/api/sessions/sess-other/host-session-transcript",
      remoteAddress: CONTAINER_IP,
    });
    expect(other.statusCode).toBe(403);
  });

  it("lets a NON-container (browser) origin reach everything, including globals", async () => {
    const secrets = await app.inject({ method: "PUT", url: "/api/secrets", remoteAddress: BROWSER_IP });
    expect(secrets.statusCode).toBe(200);
    const bootstrap = await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: BROWSER_IP });
    expect(bootstrap.statusCode).toBe(200);
  });
});

// planning#668 (docs/266 req 16): a request from the orchestrator's OWN network
// namespace — a dropped-uid git child running repo-controlled hooks/filters —
// reaches the API over loopback. It must be refused, not trusted as the user.
describe("registerContainerOriginGuard — the orchestrator's own container (planning#668)", () => {
  const OWN_BRIDGE_IP = "172.18.0.2";

  async function build(trustOwnContainerLoopback: boolean): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    registerContainerOriginGuard(app, {
      containerManager: {
        getSessionByContainerIp: (ip: string) =>
          ip === CONTAINER_IP ? { sessionId: OWN_SESSION } : undefined,
      },
      ownAddresses: () => [OWN_BRIDGE_IP, "::1"],
      trustOwnContainerLoopback,
    });
    app.get("/api/bootstrap", async () => ({ ok: true }));
    app.put("/api/secrets", { config: { containerAccessible: true } }, async () => ({ ok: true }));
    app.get<{ Params: { id: string } }>(
      "/api/sessions/:id/services",
      { config: { containerAccessible: true } },
      async () => ({ ok: true }),
    );
    await app.ready();
    return app;
  }

  it("refuses the orchestrator's own loopback the whole API", async () => {
    const app = await build(false);
    for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const res = await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: ip });
      expect(res.statusCode, ip).toBe(403);
    }
    await app.close();
  });

  it("refuses the orchestrator's own bridge address", async () => {
    const app = await build(false);
    const res = await app.inject({ method: "PUT", url: "/api/secrets", remoteAddress: OWN_BRIDGE_IP });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it("still admits a browser and the caller's own session container", async () => {
    const app = await build(false);
    expect((await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: BROWSER_IP })).statusCode).toBe(200);
    expect((await app.inject({
      method: "GET", url: `/api/sessions/${OWN_SESSION}/services`, remoteAddress: CONTAINER_IP,
    })).statusCode).toBe(200);
    await app.close();
  });

  it("trusts its own loopback where the single-container dev stack serves the UI through it", async () => {
    const app = await build(true);
    expect((await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: "127.0.0.1" })).statusCode).toBe(200);
    await app.close();
  });

  // The orchestrator joins session networks at runtime, so the address set must be
  // read fresh — a snapshot taken at startup would miss the new address (planning#668).
  it("refuses an address the orchestrator gains after startup", async () => {
    const LATE_IP = "172.30.0.2";
    let current = [OWN_BRIDGE_IP];
    const app = Fastify({ logger: false });
    registerContainerOriginGuard(app, {
      containerManager: { getSessionByContainerIp: () => undefined },
      ownAddresses: () => current,
      trustOwnContainerLoopback: false,
    });
    app.get("/api/bootstrap", async () => ({ ok: true }));
    await app.ready();

    expect((await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: LATE_IP })).statusCode).toBe(200);
    current = [OWN_BRIDGE_IP, LATE_IP]; // the orchestrator joined another network
    expect((await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: LATE_IP })).statusCode).toBe(403);
    await app.close();
  });
});

// A container that sends a request and resets at once leaves a socket with no peer address.
describe("registerContainerOriginGuard — a caller with no address", () => {
  it.each([false, true])("refuses it (own loopback trusted: %s)", async (trustOwnContainerLoopback) => {
    const app = Fastify({ logger: false });
    let handled = false;
    registerContainerOriginGuard(app, {
      containerManager: { getSessionByContainerIp: () => undefined },
      trustOwnContainerLoopback,
    });
    app.put("/api/secrets", async () => { handled = true; return { ok: true }; });
    app.server.prependListener("connection", (socket: net.Socket) => {
      Object.defineProperty(socket, "remoteAddress", { value: undefined });
    });
    await app.listen({ port: 0, host: "127.0.0.1" });

    const res = await fetch(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/secrets`, { method: "PUT" });

    expect(res.status).toBe(403);
    expect(handled).toBe(false);
    await app.close();
  });
});

describe("registerContainerOriginGuard — an address the lookup cannot confirm", () => {
  it("refuses the API, except to a sidecar that proves its session with its token", async () => {
    const app = Fastify({ logger: false });
    registerContainerOriginGuard(app, {
      containerManager: {
        getSessionByContainerIp: () => undefined,
        getSessionByAnyContainerIp: async () => ({ sessionId: OWN_SESSION, uncertain: true }),
      },
    });
    app.get("/api/bootstrap", async () => ({ ok: true }));
    app.get("/api/egress/decision", async () => ({ allow: false }));
    const ask = async (url: string, headers: Record<string, string> = {}) =>
      (await app.inject({ method: "GET", url, headers, remoteAddress: SERVICE_IP })).statusCode;
    const decision = `/api/egress/decision?host=example.com&session=${OWN_SESSION}`;

    expect(await ask("/api/bootstrap")).toBe(403);
    expect(await ask(decision)).toBe(403);
    expect(await ask(decision, { [EGRESS_DECISION_HEADER]: mintEgressDecisionToken(OWN_SESSION) })).toBe(200);

    await app.close();
    clearAllEgressDecisionTokens();
  });
});

describe("registerContainerOriginGuard — cost of the hook", () => {
  const OPS_SERVICE_IP = "172.31.0.7";
  let app: FastifyInstance;
  let manager: SessionContainerManager;
  let listContainers: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    listContainers = vi.fn(async () => [{
      Id: "svc",
      Labels: { "shipit-parent-session": OWN_SESSION },
      NetworkSettings: { Networks: { net: { IPAddress: OPS_SERVICE_IP } } },
    }]);
    manager = new SessionContainerManager({
      docker: {
        listContainers,
        getNetwork: () => ({ inspect: async () => { throw new Error("no such network"); } }),
      } as never,
      imageName: "shipit-session-worker:test",
      networkName: "shipit-test",
      skipHealthCheck: true,
    });

    app = Fastify({ logger: false });
    registerContainerOriginGuard(app, { containerManager: manager });
    app.get("/api/bootstrap", async () => ({ ok: true }));
    app.put("/api/secrets", async () => ({ ok: true }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await manager.dispose();
    clearUntrustedContainerNetworks();
  });

  it("stops querying Docker for a browser source IP", async () => {
    const first = await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: BROWSER_IP });
    expect(first.statusCode).toBe(200);
    const afterFirst = listContainers.mock.calls.length;

    for (let i = 0; i < 20; i++) {
      const res = await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: BROWSER_IP });
      expect(res.statusCode).toBe(200);
    }
    expect(listContainers.mock.calls.length).toBe(afterFirst);
  });

  it("still denies the Compose service IP the API it resolves through that index", async () => {
    for (const url of ["/api/bootstrap", "/api/secrets"]) {
      const res = await app.inject({ method: "GET", url, remoteAddress: OPS_SERVICE_IP });
      expect(res.statusCode).toBe(403);
    }
    const repeat = await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: OPS_SERVICE_IP });
    expect(repeat.statusCode).toBe(403);
  });

  it("keeps the §0 untrusted-network deny ahead of the lookup entirely", async () => {
    registerUntrustedContainerNetwork("172.28.0.0/16");
    listContainers.mockClear();

    const res = await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: "172.28.0.7" });

    expect(res.statusCode).toBe(403);
    expect(listContainers).not.toHaveBeenCalled();
  });
});

describe("untrusted container networks", () => {
  afterEach(() => {
    clearUntrustedContainerNetworks();
  });

  it("matches addresses inside a registered CIDR and nothing else", () => {
    expect(registerUntrustedContainerNetwork("172.28.0.0/16")).toBe(true);
    expect(isUntrustedContainerIp("172.28.0.1")).toBe(true);
    expect(isUntrustedContainerIp("172.28.255.254")).toBe(true);
    expect(isUntrustedContainerIp("172.29.0.1")).toBe(false);
    expect(isUntrustedContainerIp(CONTAINER_IP)).toBe(false);
    expect(isUntrustedContainerIp("not-an-ip")).toBe(false);
  });

  it("refuses a CIDR it cannot match, rather than registering a no-op", () => {
    expect(registerUntrustedContainerNetwork("fd00::/64")).toBe(false);
    // Docker gives a removed network's range to the next one, which can have another owner.
    registerUntrustedContainerNetwork("172.29.0.0/16", "relay");
    registerUntrustedContainerNetwork("172.29.0.0/16");
    unregisterUntrustedContainerNetwork("172.29.0.0/16", "relay");
    expect(isUntrustedContainerIp("172.29.0.2")).toBe(true);
    unregisterUntrustedContainerNetwork("172.29.0.0/16", "permanent");
    expect(isUntrustedContainerIp("172.29.0.2")).toBe(false);
    expect(registerUntrustedContainerNetwork("172.28.0.0/33")).toBe(false);
    expect(registerUntrustedContainerNetwork("nonsense")).toBe(false);
  });

  it("denies the whole API — including routes a session container may reach", async () => {
    registerUntrustedContainerNetwork("172.28.0.0/16");
    const app = Fastify({ logger: false });
    registerContainerOriginGuard(app, {
      containerManager: {
        getSessionByContainerIp: (ip: string) =>
          ip === CONTAINER_IP ? { sessionId: OWN_SESSION } : undefined,
      },
    });
    app.get<{ Params: { id: string } }>(
      "/api/sessions/:id/git/credential",
      { config: { containerAccessible: true } },
      async () => ({ username: "x", password: "secret" }),
    );
    app.get("/api/bootstrap", async () => ({ ok: true }));
    await app.ready();

    for (const url of [`/api/sessions/${OWN_SESSION}/git/credential`, "/api/bootstrap"]) {
      const res = await app.inject({ method: "GET", url, remoteAddress: "172.28.0.7" });
      expect(res.statusCode).toBe(403);
    }
    expect((await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: BROWSER_IP })).statusCode).toBe(200);
    await app.close();
  });

  it("denies even where the guard is otherwise inert (no IP→session map)", async () => {
    registerUntrustedContainerNetwork("172.28.0.0/16");
    const app = Fastify({ logger: false });
    registerContainerOriginGuard(app, {});
    app.get("/api/bootstrap", async () => ({ ok: true }));
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: "172.28.0.7" });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe("registerContainerOriginGuard — inert without a containerManager", () => {
  it("does not gate any origin when no IP→session map is provided", async () => {
    const app = Fastify({ logger: false });
    registerContainerOriginGuard(app, {});
    app.get("/api/bootstrap", async () => ({ ok: true }));
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/api/bootstrap", remoteAddress: CONTAINER_IP });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

const GOLDEN_CONTAINER_ROUTES = [
  "GET /api/sessions/:id/services",
  "GET /api/sessions/:id/services/:name/logs",
  "GET /api/sessions/:id/pr/status",
  "POST /api/sessions/:id/pr/agent-create",
  "POST /api/sessions/:id/git/credential",
  "POST /api/sessions/:id/plugin/refresh",
  "POST /api/sessions/:id/plugin/exec",
  "POST /api/sessions/:id/plugin/exec/stdin",
  "GET /api/sessions/:id/plugin/status",
  "PATCH /api/sessions/:id/pr/:number",
  "GET /api/sessions/:id/pr/list",
  "GET /api/sessions/:id/pr/view",
  "POST /api/sessions/:id/pr/:number/comment",
  "POST /api/sessions/:id/pr/:number/ready",
  "POST /api/sessions/:id/pr/:number/close",
  "POST /api/sessions/:id/pr/:number/reopen",
  "POST /api/sessions/:id/pr/:number/merge",
  "GET /api/sessions/:id/actions/runs",
  "GET /api/sessions/:id/actions/runs/view",
  "GET /api/sessions/:id/actions/workflows",
  "GET /api/sessions/:id/actions/workflows/view",
  "POST /api/sessions/:id/actions/runs/rerun",
  "POST /api/sessions/:id/release/plan",
  "POST /api/sessions/:id/release/prepare",
  "POST /api/sessions/:id/rename",
  "GET /api/sessions/:id/issue/view",
  "GET /api/sessions/:id/issue/list",
  "GET /api/sessions/:id/issue/labels",
  "GET /api/sessions/:id/issue/statuses",
  "GET /api/sessions/:id/issue/trackers",
  "GET /api/sessions/:id/issue/comments",
  "POST /api/sessions/:sessionId/issue/create",
  "POST /api/sessions/:sessionId/issue/comment",
  "POST /api/sessions/:sessionId/issue/comment/edit",
  "POST /api/sessions/:sessionId/issue/edit",
  "POST /api/sessions/:sessionId/issue/status",
  "POST /api/sessions/:sessionId/issue/assign",
  "POST /api/sessions/:sessionId/issue/label/create",
  // docs/350-issue-event-triggers req 2 — an agent proposes a rule; `…/issue-rule-proposals/:cardId/confirm`
  // and `/api/issue-rules/*` are absent on purpose, so only the user's click saves or changes one.
  "POST /api/sessions/:id/issue/attach",
  "POST /api/sessions/:id/issue/detach",
  "GET /api/sessions/:id/issue/rule",
  "POST /api/sessions/:id/issue/rule/propose",
  "POST /api/sessions/:sessionId/issue/label/edit",
  "GET /api/sessions/:id/source/status",
  "GET /api/sessions/:id/source/tree",
  "GET /api/sessions/:id/source/search",
  "GET /api/sessions/:id/source/cat",
  "GET /api/sessions/:id/source/log",
  "GET /api/sessions/:id/source/blame",
  "GET /api/sessions/:id/source/show",
  "GET /api/sessions/:id/host-sessions",
  "GET /api/sessions/:id/host-session-logs",
  // docs/326-ops-session-transcript — a read; no ops route writes to another session.
  "GET /api/sessions/:id/host-session-transcript",
  "POST /api/sessions/:id/agent/spawn",
  "GET /api/sessions/:id/agent/result",
  "GET /api/sessions/:id/agent/roles",
  "GET /api/sessions/:id/agent/params",
  // The worker's report of a turn nothing follows; it gives the session its runner and no more.
  "POST /api/sessions/:id/agent/own-turn",
  "GET /api/sessions/:id/settings",
  "GET /api/sessions/:id/settings/detail",
  // The agent's only write path to a setting, and it writes no setting: it posts
  // the card the user clicks (docs/299-agent-settings-access req 4).
  "POST /api/sessions/:id/settings/propose",
  // docs/324-scheduled-sessions req 9 — the agent reads schedules and posts a card; the matching
  // `…/schedule-proposals/:cardId/confirm` and `…/cancel` are absent on purpose, so only the
  // user's click saves a schedule.
  "GET /api/sessions/:id/schedules",
  "POST /api/sessions/:id/schedules/propose",
  // docs/324-scheduled-sessions reqs 13, 28 — the read checks the asking session, and posts the
  // notes access card when it may not read; `…/schedule-notes-access/:cardId/allow` and `…/deny`
  // are absent on purpose, so only the user's click grants access.
  "GET /api/sessions/:id/schedule-notes",
  "POST /api/sessions/:parentId/spawn",
  // docs/359-sandbox-child-sessions — names only, and only for a sandbox with the `sessions` grant.
  "GET /api/sessions/:sessionId/spawn-repos",
  "GET /api/sessions/:parentId/children",
  "GET /api/sessions/:parentId/children/:childId",
  // docs/316-done-sessions-return-memory. `PUT /api/sessions/:id/done` is absent on purpose: it reaches any session.
  "POST /api/sessions/:parentId/children/:childId/done",
  "POST /api/sessions/:parentId/children/:childId/message",
  "POST /api/sessions/:parentId/children/:childId/notify-on-merge",
  "POST /api/sessions/:sessionId/notify-on-merge-self",
  "POST /api/sessions/:sessionId/continue-after-rebase",
  // docs/321 — agent container only; Restart all stays a user action.
  "POST /api/sessions/:sessionId/restart-after-turn",
  // docs/344-mcp-server-sign-in — the session's MCP bridge reads the token of a server the session has.
  "POST /api/sessions/:sessionId/mcp/access-token",
  // docs/358-private-mcp-servers — names a server; the address, key and caller come from ShipIt.
  "POST /api/sessions/:sessionId/mcp/relay/:server",
  // docs/324-agent-requested-compaction — records a compaction of the agent's own context.
  "POST /api/sessions/:sessionId/compact-after-turn",
  "POST /api/sessions/:sessionId/done",
  "POST /api/sessions/:id/branch/reset-to-base",
  // docs/130-block-branch-ops — the git hook reads its own session's merged state; a pure read.
  "GET /api/sessions/:id/branch/destructive-git-guard",
  // docs/305 — the agent may ask for its own session's identities and
  // signatures. Every check is on the orchestrator side of these two, because
  // the guard identifies the session and not the process inside it.
  "GET /api/sessions/:id/ssh/identities",
  "POST /api/sessions/:id/ssh/sign",
  "GET /api/sessions/:sessionId/cohort",
  "POST /api/sessions/:sessionId/report",
  // docs/328-session-message-inbox — the agent reads the messages sent to its own session.
  "POST /api/sessions/:sessionId/inbox/read",
  // docs/354-session-timers — the agent's own timers. `…/armed/:kind/:itemId/disarm` is absent on
  // purpose: a disarm is the user's click, and the agent is told of it as one.
  "POST /api/sessions/:sessionId/timers",
  "GET /api/sessions/:sessionId/timers",
  "POST /api/sessions/:sessionId/timers/read",
  "POST /api/sessions/:sessionId/timers/:timerId/cancel",
  "POST /api/sessions/:sessionId/voice-note",
  "POST /api/sessions/:sessionId/bug-report",
  "POST /api/sessions/:sessionId/propose-actions",
  "POST /api/sessions/:sessionId/session-status",
  // docs/303 req 48 — the agent reads its own card in full; a pure read, no write path.
  "GET /api/sessions/:sessionId/session-status",
  "POST /api/sessions/:sessionId/propose-repo-session",
  // docs/314 req 7 — the agent may PROPOSE a message; the matching
  // `…/session-message-proposals/:cardId/deliver` and `…/decline` are absent on
  // purpose, so only the user's click delivers or declines one.
  "POST /api/sessions/:sessionId/propose-session-message",
  "GET /api/egress/decision",
].sort();

describe("GOLDEN container-reachable route table", () => {
  let app: FastifyInstance;
  let dbManager: DatabaseManager;
  let tmpDir: string;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-guard-"));
    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager: new SessionManager(dbManager),
      chatHistoryManager: new ChatHistoryManager(dbManager),
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => new FakeClaudeProcess() as any,
      // Include stores for conditionally registered routes or the snapshot will omit them.
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // ignore cleanup errors
    }
  });

  it("matches the committed snapshot exactly", () => {
    const actual = [...app.containerAccessibleRoutes].sort();
    expect(actual).toEqual(GOLDEN_CONTAINER_ROUTES);
  });
});
