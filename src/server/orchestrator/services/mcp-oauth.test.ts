import { describe, it, expect, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CredentialStore } from "../credential-store.js";
import {
  InMemoryOAuthStateStore,
  startOAuthFlow,
  handleOAuthCallback,
  refreshOAuthTokens,
  refreshExpiredMcpOAuthTokens,
  listMcpOAuthProviders,
  disconnectMcpOAuth,
  normalizeTokenResponse,
  isPlainHttpNonLoopback,
} from "./mcp-oauth.js";
import { _clearDiscoveryCache } from "./mcp-oauth-discovery.js";
import { ServiceError } from "./types.js";

function makeNotionDiscoveryFetch(opts?: {
  clientId?: string;
  registerStatus?: number;
  registerBody?: unknown;
}): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const clientId = opts?.clientId ?? "issued_client_id";
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    if (url === "https://mcp.notion.com/mcp" && init?.method === "POST") {
      return new Response("unauthorized", {
        status: 401,
        headers: {
          "WWW-Authenticate":
            'Bearer realm="OAuth", resource_metadata="https://mcp.notion.com/.well-known/oauth-protected-resource/mcp", error="invalid_token"',
        },
      });
    }
    if (url === "https://mcp.notion.com/.well-known/oauth-protected-resource/mcp") {
      return new Response(
        JSON.stringify({
          resource: "https://mcp.notion.com",
          authorization_servers: ["https://mcp.notion.com"],
        }),
        { status: 200 },
      );
    }
    if (url === "https://mcp.notion.com/.well-known/oauth-authorization-server") {
      return new Response(
        JSON.stringify({
          issuer: "https://mcp.notion.com",
          authorization_endpoint: "https://mcp.notion.com/authorize",
          token_endpoint: "https://mcp.notion.com/token",
          registration_endpoint: "https://mcp.notion.com/register",
          code_challenge_methods_supported: ["plain", "S256"],
        }),
        { status: 200 },
      );
    }
    if (url === "https://mcp.notion.com/register") {
      return new Response(
        JSON.stringify(opts?.registerBody ?? { client_id: clientId }),
        { status: opts?.registerStatus ?? 201 },
      );
    }
    return new Response("unexpected", { status: 500 });
  };
  return { fetchImpl, urls };
}

describe("services/mcp-oauth (docs/088 Phase 2, docs/139 DCR)", () => {
  let tmpDir: string;
  let store: CredentialStore;
  let stateStore: InMemoryOAuthStateStore;
  const REDIRECT = "https://shipit.example.com/api/mcp-servers/oauth/callback";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-oauth-"));
    store = new CredentialStore(tmpDir);
    stateStore = new InMemoryOAuthStateStore();
    _clearDiscoveryCache();
  });

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("startOAuthFlow", () => {
    it("throws 404 for unknown provider", async () => {
      await expect(
        startOAuthFlow({
          source: "unknown_provider",
          stateStore,
          redirectUri: REDIRECT,
          credentialStore: store,
          env: {},
        }),
      ).rejects.toThrow(ServiceError);
    });
  });

  describe("startOAuthFlow — dynamic client registration (docs/139)", () => {
    it("discovers endpoints, registers a client, caches it, and points the authorize URL at the discovered endpoint", async () => {
      const { fetchImpl, urls } = makeNotionDiscoveryFetch({ clientId: "dcr_cid" });
      const result = await startOAuthFlow({
        source: "notion_oauth",
        stateStore,
        redirectUri: REDIRECT,
        credentialStore: store,
        env: {},
        fetchImpl,
      });
      const url = new URL(result.authorizeUrl);
      expect(url.origin + url.pathname).toBe("https://mcp.notion.com/authorize");
      expect(url.searchParams.get("client_id")).toBe("dcr_cid");
      expect(url.searchParams.get("response_type")).toBe("code");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(url.searchParams.get("state")).toBe(result.state);
      expect(urls).toContain("https://mcp.notion.com/register");
      expect(store.getMcpOAuthClient("notion_oauth")?.clientId).toBe("dcr_cid");
      expect(stateStore.size()).toBe(1);
    });

    it("reuses a cached registered client and skips /register", async () => {
      store.setMcpOAuthClient("notion_oauth", {
        clientId: "cached_cid",
        registeredAt: Date.now(),
        redirectUri: REDIRECT,
      });
      const { fetchImpl, urls } = makeNotionDiscoveryFetch({ clientId: "should_not_be_used" });
      const result = await startOAuthFlow({
        source: "notion_oauth",
        stateStore,
        redirectUri: REDIRECT,
        credentialStore: store,
        env: {},
        fetchImpl,
      });
      expect(new URL(result.authorizeUrl).searchParams.get("client_id")).toBe("cached_cid");
      expect(urls).not.toContain("https://mcp.notion.com/register");
    });

    it("registers again when the cached client was for another callback, or predates the record of one", async () => {
      for (const previous of [{ redirectUri: "http://shipit.example.com/api/mcp-servers/oauth/callback" }, {}]) {
        store.setMcpOAuthClient("notion_oauth", { clientId: "old_cid", registeredAt: Date.now(), ...previous });
        _clearDiscoveryCache();
        const { fetchImpl, urls } = makeNotionDiscoveryFetch({ clientId: "new_cid" });
        const result = await startOAuthFlow({
          source: "notion_oauth", stateStore, redirectUri: REDIRECT, credentialStore: store, env: {}, fetchImpl,
        });
        expect(new URL(result.authorizeUrl).searchParams.get("client_id")).toBe("new_cid");
        expect(urls).toContain("https://mcp.notion.com/register");
        expect(store.getMcpOAuthClient("notion_oauth")).toMatchObject({ clientId: "new_cid", redirectUri: REDIRECT });
      }
    });

    describe("after the server forgot the registered client", () => {
      const connect = async (clientId: string) => {
        _clearDiscoveryCache();
        const { fetchImpl } = makeNotionDiscoveryFetch({ clientId });
        const { authorizeUrl, state } = await startOAuthFlow({
          source: "notion_oauth", stateStore, redirectUri: REDIRECT, credentialStore: store, env: {}, fetchImpl,
        });
        return { state, usedClient: new URL(authorizeUrl).searchParams.get("client_id") };
      };
      const invalidClient: typeof fetch = async () =>
        new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
      const cacheClient = () => store.setMcpOAuthClient("notion_oauth", {
        clientId: "old_cid", registeredAt: Date.now(), redirectUri: REDIRECT,
      });

      it("registers again after a refused code exchange", async () => {
        const { state } = await connect("old_cid");
        await expect(handleOAuthCallback({
          input: { state, code: "c" }, stateStore, credentialStore: store, fetchImpl: invalidClient,
        })).rejects.toThrow();
        expect(store.getMcpOAuthClient("notion_oauth")).toBeUndefined();
        expect((await connect("new_cid")).usedClient).toBe("new_cid");
      });

      it("registers again after a refused refresh", async () => {
        cacheClient();
        store.setMcpOAuthTokens("notion_oauth", {
          accessToken: "at", refreshToken: "rt", tokenType: "Bearer", clientId: "old_cid",
        });
        await expect(refreshOAuthTokens({
          source: "notion_oauth", credentialStore: store, fetchImpl: invalidClient,
        })).rejects.toThrow();
        expect((await connect("new_cid")).usedClient).toBe("new_cid");
      });

      it("registers again when a sign-in with the cached client did not complete", async () => {
        cacheClient();
        expect((await connect("new_cid")).usedClient).toBe("old_cid");
        expect(store.getMcpOAuthClient("notion_oauth")?.clientId).toBe("old_cid");
        expect((await connect("new_cid")).usedClient).toBe("new_cid");
      });

      it("does not take one client's completed sign-in for another's", async () => {
        const older = await connect("older_cid");
        await connect("refused_cid");
        await handleOAuthCallback({
          input: { state: older.state, code: "c" }, stateStore, credentialStore: store,
          fetchImpl: async () => new Response(JSON.stringify({ access_token: "at", token_type: "Bearer" }), { status: 200 }),
        });
        expect((await connect("new_cid")).usedClient).toBe("new_cid");
      });

      it("keeps the client that completed a sign-in", async () => {
        cacheClient();
        const { state } = await connect("new_cid");
        // Without this callback the next connect registers again (the test above).
        await handleOAuthCallback({
          input: { state, code: "c" }, stateStore, credentialStore: store,
          fetchImpl: async () => new Response(JSON.stringify({ access_token: "at", token_type: "Bearer" }), { status: 200 }),
        });
        disconnectMcpOAuth(store, "notion_oauth");
        expect((await connect("new_cid")).usedClient).toBe("old_cid");
      });
    });

    it("operator env-var override wins over registration", async () => {
      const { fetchImpl, urls } = makeNotionDiscoveryFetch();
      const result = await startOAuthFlow({
        source: "notion_oauth",
        stateStore,
        redirectUri: REDIRECT,
        credentialStore: store,
        env: { NOTION_OAUTH_CLIENT_ID: "operator_cid" },
        fetchImpl,
      });
      expect(new URL(result.authorizeUrl).searchParams.get("client_id")).toBe("operator_cid");
      expect(urls).not.toContain("https://mcp.notion.com/register");
      expect(store.getMcpOAuthClient("notion_oauth")).toBeUndefined();
    });

    it("surfaces a 502 when /register returns a 4xx", async () => {
      const { fetchImpl } = makeNotionDiscoveryFetch({
        registerStatus: 429,
        registerBody: { error: "rate_limited" },
      });
      try {
        await startOAuthFlow({
          source: "notion_oauth",
          stateStore,
          redirectUri: REDIRECT,
          credentialStore: store,
          env: {},
          fetchImpl,
        });
        throw new Error("expected throw");
      } catch (err) {
        expect(err).toBeInstanceOf(ServiceError);
        expect((err as ServiceError).statusCode).toBe(502);
        expect((err as ServiceError).message).toContain("NOTION_OAUTH_CLIENT_ID");
      }
    });

    it("explains a refused plain-HTTP redirect on a non-loopback host (#3439)", async () => {
      const providerError = {
        error: "invalid_redirect_uri",
        error_description: "plaintext HTTP is allowed only for loopback addresses.",
      };
      const { fetchImpl } = makeNotionDiscoveryFetch({ registerStatus: 400, registerBody: providerError });
      const plainHttp = "http://100.64.1.2.sslip.io:4123/api/mcp-servers/oauth/callback";
      const err = await startOAuthFlow({
        source: "notion_oauth", stateStore, redirectUri: plainHttp, credentialStore: store, env: {}, fetchImpl,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ServiceError);
      const message = (err as ServiceError).message;
      expect(message).toContain(plainHttp);
      expect(message).toContain("HTTPS");
      expect(message).toContain("http://localhost");
      expect(message).toContain("plaintext HTTP is allowed only for loopback addresses");

      // Over HTTPS the redirect is not the plain-HTTP problem, so the provider's text stays as it was.
      _clearDiscoveryCache();
      const again = makeNotionDiscoveryFetch({ registerStatus: 400, registerBody: providerError });
      const raw = await startOAuthFlow({
        source: "notion_oauth", stateStore, redirectUri: REDIRECT, credentialStore: store, env: {}, fetchImpl: again.fetchImpl,
      }).catch((e: unknown) => e);
      expect((raw as ServiceError).message).toContain("returned 400: invalid_redirect_uri");
      expect((raw as ServiceError).message).not.toContain("http://localhost");
    });

    it("keeps the provider's text for another error that mentions a redirect", async () => {
      const { fetchImpl } = makeNotionDiscoveryFetch({
        registerStatus: 400,
        registerBody: { error: "invalid_scope", error_description: "scope not allowed for this redirect" },
      });
      const err = await startOAuthFlow({
        source: "notion_oauth", stateStore, redirectUri: "http://192.168.1.5:4123/api/mcp-servers/oauth/callback",
        credentialStore: store, env: {}, fetchImpl,
      }).catch((e: unknown) => e);
      expect((err as ServiceError).message).toContain("returned 400: invalid_scope");
    });
  });

  describe("isPlainHttpNonLoopback", () => {
    it.each([
      ["http://192.168.1.5:4123/cb", true],
      ["http://shipit.tailnet.ts.net/cb", true],
      ["https://192.168.1.5/cb", false],
      ["http://localhost:4123/cb", false],
      ["http://app.localhost/cb", false],
      ["http://127.0.0.1:4123/cb", false],
      ["http://[::1]:4123/cb", false],
      ["not a url", false],
    ])("%s → %s", (uri, expected) => {
      expect(isPlainHttpNonLoopback(uri)).toBe(expected);
    });
  });

  describe("handleOAuthCallback", () => {
    it("exchanges code for tokens and persists with obtainedAt stamped", async () => {
      const { fetchImpl } = makeNotionDiscoveryFetch({ clientId: "dcr_cid" });
      const { state } = await startOAuthFlow({
        source: "notion_oauth",
        stateStore,
        redirectUri: REDIRECT,
        credentialStore: store,
        env: {},
        fetchImpl,
      });

      const exchangeFetch: typeof fetch = async (input: unknown, init: unknown) => {
        const body = ((init as { body?: string })?.body ?? "") as string;
        const params = new URLSearchParams(body);
        expect(input).toBe("https://mcp.notion.com/token");
        expect(params.get("grant_type")).toBe("authorization_code");
        expect(params.get("code")).toBe("the-code");
        expect(params.get("client_id")).toBe("dcr_cid");
        expect(params.get("code_verifier")).toBeTruthy();
        return new Response(
          JSON.stringify({
            access_token: "at_abc",
            refresh_token: "rt_abc",
            expires_in: 3600,
            scope: "read write",
            token_type: "Bearer",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };

      const result = await handleOAuthCallback({
        input: { state, code: "the-code" },
        stateStore,
        credentialStore: store,
        fetchImpl: exchangeFetch,
      });
      expect(result.source).toBe("notion_oauth");
      const persisted = store.getMcpOAuthTokens("notion_oauth");
      expect(persisted?.accessToken).toBe("at_abc");
      expect(persisted?.refreshToken).toBe("rt_abc");
      expect(persisted?.scope).toBe("read write");
      expect(persisted?.clientId).toBe("dcr_cid");
      expect(persisted?.obtainedAt).toBeTruthy();
      expect(persisted?.expiresAt).toBeGreaterThan(Date.now() + 30 * 60 * 1000);
      expect(stateStore.size()).toBe(0);
    });

    it("exchanges at the DISCOVERED token endpoint, not the registry value (docs/139 bug fix)", async () => {
      const { fetchImpl } = makeNotionDiscoveryFetch({ clientId: "dcr_cid" });
      const { state } = await startOAuthFlow({
        source: "notion_oauth",
        stateStore,
        redirectUri: REDIRECT,
        credentialStore: store,
        env: {},
        fetchImpl,
      });

      let exchangedAt = "";
      const exchangeFetch: typeof fetch = async (input: unknown) => {
        exchangedAt = String(input);
        return new Response(
          JSON.stringify({ access_token: "notion_at", token_type: "Bearer" }),
          { status: 200 },
        );
      };
      await handleOAuthCallback({
        input: { state, code: "code123" },
        stateStore,
        credentialStore: store,
        fetchImpl: exchangeFetch,
      });
      expect(exchangedAt).toBe("https://mcp.notion.com/token");
      expect(exchangedAt).not.toContain("api.notion.com");
      expect(store.getMcpOAuthTokens("notion_oauth")?.accessToken).toBe("notion_at");
      expect(store.getMcpOAuthTokens("notion_oauth")?.clientId).toBe("dcr_cid");
    });

    it("rejects an unknown state with 400 (covers CSRF)", async () => {
      await expect(
        handleOAuthCallback({
          input: { state: "never-issued", code: "x" },
          stateStore,
          credentialStore: store,
          fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch,
        }),
      ).rejects.toThrow(/unknown or expired/);
    });

    it("propagates a non-2xx response with body content in the error", async () => {
      const { fetchImpl } = makeNotionDiscoveryFetch({ clientId: "dcr_cid" });
      const { state } = await startOAuthFlow({
        source: "notion_oauth",
        stateStore,
        redirectUri: REDIRECT,
        credentialStore: store,
        env: {},
        fetchImpl,
      });
      const fakeFetch: typeof fetch = async () =>
        new Response('{"error":"invalid_grant"}', { status: 400 });
      await expect(
        handleOAuthCallback({
          input: { state, code: "x" },
          stateStore,
          credentialStore: store,
          fetchImpl: fakeFetch,
        }),
      ).rejects.toThrow(/400/);
    });
  });

  describe("refreshOAuthTokens", () => {
    it("uses the stored refresh token and persists the new access token", async () => {
      store.setMcpOAuthTokens("notion_oauth", {
        accessToken: "old",
        refreshToken: "rt1",
        clientId: "cid",
        expiresAt: Date.now() - 1000,
      });
      const fakeFetch: typeof fetch = async (input: unknown, init: unknown) => {
        const body = ((init as { body?: string })?.body ?? "") as string;
        const params = new URLSearchParams(body);
        expect(input).toBe("https://mcp.notion.com/token");
        expect(params.get("grant_type")).toBe("refresh_token");
        expect(params.get("refresh_token")).toBe("rt1");
        return new Response(
          JSON.stringify({
            access_token: "new_at",
            expires_in: 7200,
            token_type: "Bearer",
          }),
          { status: 200 },
        );
      };
      const next = await refreshOAuthTokens({
        source: "notion_oauth",
        credentialStore: store,
        fetchImpl: fakeFetch,
      });
      expect(next.accessToken).toBe("new_at");
      expect(next.refreshToken).toBe("rt1");
      const persisted = store.getMcpOAuthTokens("notion_oauth");
      expect(persisted?.accessToken).toBe("new_at");
      expect(persisted?.refreshToken).toBe("rt1");
    });

    it("refreshes Notion at the corrected registry endpoint (mcp.notion.com/token)", async () => {
      store.setMcpOAuthTokens("notion_oauth", {
        accessToken: "old",
        refreshToken: "rt1",
        clientId: "cid",
        expiresAt: Date.now() - 1000,
      });
      let refreshedAt = "";
      const fakeFetch: typeof fetch = async (input: unknown) => {
        refreshedAt = String(input);
        return new Response(
          JSON.stringify({ access_token: "new_at", token_type: "Bearer" }),
          { status: 200 },
        );
      };
      await refreshOAuthTokens({
        source: "notion_oauth",
        credentialStore: store,
        fetchImpl: fakeFetch,
      });
      expect(refreshedAt).toBe("https://mcp.notion.com/token");
      expect(refreshedAt).not.toContain("api.notion.com");
    });

    it("throws when no refresh token is on file", async () => {
      store.setMcpOAuthTokens("notion_oauth", {
        accessToken: "x",
        clientId: "cid",
      });
      await expect(
        refreshOAuthTokens({
          source: "notion_oauth",
          credentialStore: store,
          fetchImpl: (async () => new Response("{}")) as typeof fetch,
        }),
      ).rejects.toThrow(/refresh token/);
    });

    it("throws for unknown providers", async () => {
      await expect(
        refreshOAuthTokens({
          source: "wat",
          credentialStore: store,
          fetchImpl: (async () => new Response("{}")) as typeof fetch,
        }),
      ).rejects.toThrow(/Unknown MCP OAuth provider/);
    });
  });

  describe("refreshExpiredMcpOAuthTokens", () => {
    it("only refreshes tokens within the safety margin; reports both buckets", async () => {
      const now = 1_700_000_000_000;
      // Unexpired tokens skip provider lookup; only the refreshed fixture needs a real provider.
      store.setMcpOAuthTokens("sentry_oauth", {
        accessToken: "fresh",
        refreshToken: "rt-fresh",
        clientId: "cid",
        expiresAt: now + 60 * 60 * 1000,
      });
      store.setMcpOAuthTokens("notion_oauth", {
        accessToken: "old",
        refreshToken: "rt-old",
        clientId: "cid2",
        expiresAt: now + 60 * 1000,
      });
      let calls = 0;
      const fakeFetch: typeof fetch = async () => {
        calls++;
        return new Response(
          JSON.stringify({ access_token: "rotated", expires_in: 3600 }),
          { status: 200 },
        );
      };
      const result = await refreshExpiredMcpOAuthTokens({
        credentialStore: store,
        safetyMarginMs: 5 * 60 * 1000,
        now: () => now,
        fetchImpl: fakeFetch,
      });
      expect(result.refreshed).toEqual(["notion_oauth"]);
      expect(result.failed).toEqual([]);
      expect(calls).toBe(1);
      expect(store.getMcpOAuthTokens("sentry_oauth")?.accessToken).toBe("fresh");
      expect(store.getMcpOAuthTokens("notion_oauth")?.accessToken).toBe("rotated");
    });

    it("skips tokens with no expiresAt (Notion-style non-expiring workspace tokens)", async () => {
      store.setMcpOAuthTokens("notion_oauth", {
        accessToken: "wat",
        clientId: "cid",
      });
      const fakeFetch: typeof fetch = async () => {
        throw new Error("should not be called");
      };
      const result = await refreshExpiredMcpOAuthTokens({
        credentialStore: store,
        fetchImpl: fakeFetch,
      });
      expect(result.refreshed).toEqual([]);
      expect(result.failed).toEqual([]);
    });

    it("records failed sources without throwing", async () => {
      store.setMcpOAuthTokens("notion_oauth", {
        accessToken: "x",
        clientId: "cid",
        expiresAt: Date.now() - 1000,
      });
      const result = await refreshExpiredMcpOAuthTokens({
        credentialStore: store,
        fetchImpl: (async () => new Response("{}")) as typeof fetch,
      });
      expect(result.refreshed).toEqual([]);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0].source).toBe("notion_oauth");
    });
  });

  describe("normalizeTokenResponse", () => {
    it("handles expires_in (seconds)", () => {
      const t = normalizeTokenResponse({
        access_token: "x",
        expires_in: 3600,
        refresh_token: "r",
      });
      expect(t.accessToken).toBe("x");
      expect(t.refreshToken).toBe("r");
      expect(t.expiresAt).toBeGreaterThan(Date.now() + 30 * 60 * 1000);
    });

    it("handles expires_at as unix seconds", () => {
      const t = normalizeTokenResponse({
        access_token: "x",
        expires_at: 1_700_000_000,
      });
      expect(t.expiresAt).toBe(1_700_000_000_000);
    });

    it("handles expires_at as unix millis (already past 10^12)", () => {
      const t = normalizeTokenResponse({
        access_token: "x",
        expires_at: 2_000_000_000_000,
      });
      expect(t.expiresAt).toBe(2_000_000_000_000);
    });

    it("throws on missing access_token", () => {
      expect(() => normalizeTokenResponse({ refresh_token: "r" })).toThrow(
        /missing access_token/,
      );
    });

    it("carries client id/secret context when supplied", () => {
      const t = normalizeTokenResponse(
        { access_token: "x" },
        { clientId: "cid", clientSecret: "sec" },
      );
      expect(t.clientId).toBe("cid");
      expect(t.clientSecret).toBe("sec");
    });
  });

  describe("listMcpOAuthProviders + disconnectMcpOAuth", () => {
    it("reports a provider's connection state and scope from stored tokens", () => {
      store.setMcpOAuthTokens("notion_oauth", {
        accessToken: "x",
        clientId: "cid",
        scope: "read",
      });
      const list = listMcpOAuthProviders(store);
      const notion = list.find((p) => p.provider.id === "notion_oauth");
      expect(notion?.status.connected).toBe(true);
      expect(notion?.status.scope).toBe("read");
      expect(list.find((p) => p.provider.id === "linear_oauth")).toBeUndefined();
    });

    it("a cached registered client alone does NOT show as connected", () => {
      store.setMcpOAuthClient("notion_oauth", {
        clientId: "cid",
        registeredAt: Date.now(),
      });
      const notion = listMcpOAuthProviders(store).find(
        (p) => p.provider.id === "notion_oauth",
      );
      expect(notion?.status.connected).toBe(false);
    });

    it("disconnect removes tokens but keeps the cached client (reconnect skips re-registration)", () => {
      store.setMcpOAuthClient("notion_oauth", {
        clientId: "cid",
        registeredAt: Date.now(),
      });
      store.setMcpOAuthTokens("notion_oauth", { accessToken: "x", clientId: "cid" });
      disconnectMcpOAuth(store, "notion_oauth");
      expect(store.getMcpOAuthTokens("notion_oauth")).toBeUndefined();
      expect(store.getMcpOAuthClient("notion_oauth")?.clientId).toBe("cid");
    });

    it("disconnect throws 404 for unknown providers", () => {
      try {
        disconnectMcpOAuth(store, "wat");
        throw new Error("expected throw");
      } catch (err) {
        expect(err).toBeInstanceOf(ServiceError);
        expect((err as ServiceError).statusCode).toBe(404);
      }
    });
  });

  describe("InMemoryOAuthStateStore TTL", () => {
    it("evicts expired entries on read", () => {
      stateStore.put("s1", {
        source: "notion_oauth",
        codeVerifier: "v",
        redirectUri: REDIRECT,
        clientId: "cid",
        authorizationEndpoint: "https://mcp.notion.com/authorize",
        tokenEndpoint: "https://mcp.notion.com/token",
        createdAt: Date.now() - 11 * 60 * 1000,
      });
      stateStore.put("s2", {
        source: "notion_oauth",
        codeVerifier: "v",
        redirectUri: REDIRECT,
        clientId: "cid",
        authorizationEndpoint: "https://mcp.notion.com/authorize",
        tokenEndpoint: "https://mcp.notion.com/token",
        createdAt: Date.now(),
      });
      expect(stateStore.take("s1")).toBeUndefined();
      expect(stateStore.take("s2")).toBeTruthy();
    });

    it("take is single-use", () => {
      stateStore.put("s", {
        source: "notion_oauth",
        codeVerifier: "v",
        redirectUri: REDIRECT,
        clientId: "cid",
        authorizationEndpoint: "https://mcp.notion.com/authorize",
        tokenEndpoint: "https://mcp.notion.com/token",
        createdAt: Date.now(),
      });
      expect(stateStore.take("s")).toBeTruthy();
      expect(stateStore.take("s")).toBeUndefined();
    });
  });
});
