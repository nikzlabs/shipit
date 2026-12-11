import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A hosted MCP server and, on another origin, its authorization server: two local HTTP
 * servers that `fetchImpl` reaches under their public https names. Refresh tokens rotate, and
 * a second use of one ends the sign-in, as an RFC 9700 server does.
 */
export const MCP_URL = "https://mcp.example.com/mcp";
export const MCP_ORIGIN = "https://mcp.example.com";
export const ISSUER = "https://login.example.net/api/oauth";
export const AS_ORIGIN = "https://login.example.net";

export interface FakeMcpOAuth {
  /** The MCP server's real address, for a client that connects to it directly. */
  localMcpUrl: string;
  fetchImpl: typeof fetch;
  /** Every request, in order, under its public name. */
  requests: { method: string; url: string; body: string; authorization?: string; mcpSession?: string }[];
  /** Change what is served; each has a default that makes a sign-in work. */
  config: {
    resourceMetadata: Record<string, unknown>;
    asMetadata: Record<string, unknown>;
    challenge: string | null;
    registration: { status: number; body: Record<string, unknown> };
    expiresIn: number | undefined;
    issueRefreshTokens: boolean;
    rotate: boolean;
    /** Holds each refresh open, so that two of them can overlap. */
    refreshDelayMs: number;
    refreshError: { status: number; body: Record<string, unknown> } | null;
  };
  /** The user's approval on the login page: returns the callback query. */
  approve(authorizeUrl: string): { code: string; state: string };
  revokeAccessTokens(): void;
  /** The MCP server forgets its sessions, as on a restart. */
  dropMcpSessions(): void;
  validAccessToken(token: string): boolean;
  refreshCount(): number;
  reuseDetected(): boolean;
  close(): Promise<void>;
}

export async function startFakeMcpOAuth(): Promise<FakeMcpOAuth> {
  const requests: FakeMcpOAuth["requests"] = [];
  const codes = new Map<string, { challenge: string; clientId: string; redirectUri: string; resource: string | null }>();
  const access = new Set<string>();
  let refreshTokens = new Set<string>();
  const used = new Set<string>();
  const sessions = new Set<string>();
  let refreshes = 0;
  let reuse = false;

  const config: FakeMcpOAuth["config"] = {
    resourceMetadata: {
      resource: MCP_URL,
      authorization_servers: [ISSUER],
      scopes_supported: ["library:read", "offline_access"],
    },
    asMetadata: {
      issuer: ISSUER,
      authorization_endpoint: `${AS_ORIGIN}/api/oauth/authorize`,
      token_endpoint: `${AS_ORIGIN}/api/oauth/token`,
      registration_endpoint: `${AS_ORIGIN}/api/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
    },
    challenge: `Bearer resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    registration: { status: 201, body: { client_id: "fake-client" } },
    expiresIn: 3600,
    issueRefreshTokens: true,
    rotate: true,
    refreshDelayMs: 0,
    refreshError: null,
  };

  const issue = (): Record<string, unknown> => {
    const token = `at-${crypto.randomUUID()}`;
    access.add(token);
    const body: Record<string, unknown> = { access_token: token, token_type: "Bearer" };
    if (config.expiresIn !== undefined) body.expires_in = config.expiresIn;
    if (config.issueRefreshTokens) {
      const refresh = `rt-${crypto.randomUUID()}`;
      refreshTokens.add(refresh);
      body.refresh_token = refresh;
    }
    return body;
  };

  const handler = (origin: string) => (req: http.IncomingMessage, res: http.ServerResponse): void => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      const path = (req.url ?? "/").split("?")[0];
      const authorization = req.headers.authorization;
      const mcpSession = req.headers["mcp-session-id"];
      requests.push({
        method: req.method ?? "",
        url: `${origin}${path}`,
        body,
        ...(authorization !== undefined ? { authorization } : {}),
        ...(typeof mcpSession === "string" ? { mcpSession } : {}),
      });
      const json = (status: number, payload: unknown, headers: Record<string, string> = {}): true => {
        res.writeHead(status, { "Content-Type": "application/json", ...headers });
        res.end(JSON.stringify(payload));
        return true;
      };
      if (origin === MCP_ORIGIN) {
        mcpRoutes(path, req, body, authorization, mcpSession, json, res);
      } else {
        void asRoutes(path, body, json);
      }
    });
  };

  const mcpRoutes = (
    path: string,
    req: http.IncomingMessage,
    body: string,
    authorization: string | undefined,
    mcpSession: string | string[] | undefined,
    json: (status: number, payload: unknown, headers?: Record<string, string>) => true,
    res: http.ServerResponse,
  ): true => {
    if (path === "/.well-known/oauth-protected-resource/mcp") return json(200, config.resourceMetadata);
    if (path !== "/mcp") return json(404, {});
    if (!access.has((authorization ?? "").replace(/^Bearer /, ""))) {
      return json(401, {}, config.challenge ? { "WWW-Authenticate": config.challenge } : {});
    }
    if (req.method !== "POST") return json(405, {});
    const message = JSON.parse(body) as { id?: number | string; method: string };
    if (message.method === "initialize") {
      const id = crypto.randomUUID();
      sessions.add(id);
      return json(200, {
        jsonrpc: "2.0", id: message.id,
        result: {
          protocolVersion: "2025-06-18", capabilities: { tools: {} }, instructions: "fake instructions",
          serverInfo: { name: "fake", version: "1" },
        },
      }, { "mcp-session-id": id });
    }
    if (typeof mcpSession === "string" && !sessions.has(mcpSession)) return json(404, {});
    if (message.id === undefined) {
      res.writeHead(202);
      res.end();
      return true;
    }
    if (message.method === "tools/list") {
      return json(200, {
        jsonrpc: "2.0", id: message.id,
        result: { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] },
      });
    }
    return json(200, {
      jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "called" }] },
    });
  };

  const asRoutes = async (
    path: string,
    body: string,
    json: (status: number, payload: unknown) => true,
  ): Promise<true> => {
    if (path === "/.well-known/oauth-authorization-server/api/oauth") return json(200, config.asMetadata);
    if (path === "/api/oauth/register") return json(config.registration.status, config.registration.body);
    if (path !== "/api/oauth/token") return json(404, {});
    const form = new URLSearchParams(body);
    if (form.get("grant_type") === "authorization_code") {
      const code = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const challenge = crypto.createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (
        code?.challenge !== challenge || code.clientId !== form.get("client_id")
        || code.redirectUri !== form.get("redirect_uri") || code.resource !== form.get("resource")
      ) return json(400, { error: "invalid_grant" });
      return json(200, issue());
    }
    refreshes++;
    const token = form.get("refresh_token") ?? "";
    if (config.refreshDelayMs > 0) await new Promise((r) => setTimeout(r, config.refreshDelayMs));
    if (config.refreshError) return json(config.refreshError.status, config.refreshError.body);
    if (used.has(token)) {
      reuse = true;
      refreshTokens = new Set();
      access.clear();
    }
    if (!refreshTokens.has(token)) return json(400, { error: "invalid_grant" });
    if (config.rotate) {
      refreshTokens.delete(token);
      used.add(token);
    }
    const next = issue();
    if (!config.rotate) delete next.refresh_token;
    return json(200, next);
  };

  const listen = async (origin: string): Promise<{ server: http.Server; port: number }> => {
    const server = http.createServer(handler(origin));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, port: (server.address() as AddressInfo).port };
  };
  const mcp = await listen(MCP_ORIGIN);
  const as = await listen(AS_ORIGIN);

  const fetchImpl: typeof fetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const port = url.origin === MCP_ORIGIN ? mcp.port : url.origin === AS_ORIGIN ? as.port : null;
    if (port === null) {
      requests.push({ method: init?.method ?? "GET", url: url.href, body: "" });
      return Promise.reject(new Error(`unexpected host ${url.host}`));
    }
    return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
  };

  return {
    localMcpUrl: `http://127.0.0.1:${mcp.port}/mcp`,
    fetchImpl,
    requests,
    config,
    approve(authorizeUrl) {
      const q = new URL(authorizeUrl).searchParams;
      const code = `code-${crypto.randomUUID()}`;
      codes.set(code, {
        challenge: q.get("code_challenge") ?? "",
        clientId: q.get("client_id") ?? "",
        redirectUri: q.get("redirect_uri") ?? "",
        resource: q.get("resource"),
      });
      return { code, state: q.get("state") ?? "" };
    },
    revokeAccessTokens: () => access.clear(),
    dropMcpSessions: () => sessions.clear(),
    validAccessToken: (token) => access.has(token),
    refreshCount: () => refreshes,
    reuseDetected: () => reuse,
    async close() {
      for (const { server } of [mcp, as]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
}
