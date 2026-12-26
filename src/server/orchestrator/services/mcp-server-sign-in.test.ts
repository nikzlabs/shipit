import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CredentialStore } from "../credential-store.js";
import { collectMcpAgentEnv } from "../secret-resolver.js";
import { mcpSignInKey } from "../mcp-sign-in-spawn-record.js";
import { AS_ORIGIN, ISSUER, MCP_ORIGIN, MCP_URL, startFakeMcpOAuth, type FakeMcpOAuth } from "../integration_tests/fake-mcp-oauth.js";
import { addMcpServer, removeMcpServer, updateMcpServer } from "./mcp.js";
import {
  InMemoryOAuthStateStore,
  accessTokenForServer,
  boundOAuthSource,
  disconnectServer,
  finishServerSignInFromAddress,
  handleOAuthCallback,
  listServerSignIns,
  refreshExpiredMcpOAuthTokens,
  refreshOAuthTokens,
  startServerOAuthFlow,
  tokenDigest,
} from "./mcp-oauth.js";

const REDIRECT = "https://shipit.example.org/api/mcp-servers/oauth/callback";
const SOURCE = "server_tunes";
const SERVER = { name: "tunes", type: "http", url: MCP_URL, enabled: true };

describe("sign-in to a hand-added MCP server (docs/344-mcp-server-sign-in)", () => {
  let dir: string;
  let store: CredentialStore;
  let states: InMemoryOAuthStateStore;
  let fake: FakeMcpOAuth;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sign-in-"));
    store = new CredentialStore(dir);
    states = new InMemoryOAuthStateStore();
    fake = await startFakeMcpOAuth();
    addMcpServer(store, SERVER, undefined);
  });

  afterEach(async () => {
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const start = (redirectUri = REDIRECT) => startServerOAuthFlow({
    serverName: "tunes", stateStore: states, redirectUri, credentialStore: store, fetchImpl: fake.fetchImpl,
  });
  const finish = (input: { code: string; state: string; iss?: string }) => handleOAuthCallback({
    input, stateStore: states, credentialStore: store, fetchImpl: fake.fetchImpl,
  });
  const connect = async () => finish(fake.approve((await start()).authorizeUrl));
  const tokens = () => store.getMcpOAuthTokens(SOURCE)!;
  const token = (rejected?: string, url = MCP_URL) => accessTokenForServer({
    credentialStore: store, serverName: "tunes", url, fetchImpl: fake.fetchImpl,
    ...(rejected !== undefined ? { rejected } : {}),
  });
  const patchTokens = (patch: object) => store.setMcpOAuthTokens(SOURCE, { ...tokens(), ...patch });
  const expire = () => patchTokens({ expiresAt: Date.now() - 1000 });

  describe("connecting", () => {
    it("signs in through an authorization server on another origin", async () => {
      const started = await start();
      const url = new URL(started.authorizeUrl);
      expect(url.origin).toBe(AS_ORIGIN);
      expect(url.searchParams.get("resource")).toBe(MCP_URL);
      expect(url.searchParams.get("scope")).toBe("library:read offline_access");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(started.prompt).toEqual({
        serverHost: "mcp.example.com", loginHost: "login.example.net", tokenHost: "login.example.net",
        scopes: ["library:read", "offline_access"],
      });
      const registration = fake.requests.find((r) => r.url.endsWith("/register"))!;
      expect(JSON.parse(registration.body)).toMatchObject({
        redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", scope: "library:read offline_access",
      });

      expect(listServerSignIns(store)).toEqual({});
      expect(await finish(fake.approve(started.authorizeUrl))).toEqual({ source: SOURCE, label: "tunes" });
      expect(listServerSignIns(store)).toEqual({ tunes: { connected: true, needsReconnect: false, issuer: ISSUER } });
      expect(tokens()).toMatchObject({
        clientId: "fake-client", tokenEndpoint: `${AS_ORIGIN}/api/oauth/token`,
        server: { url: MCP_URL, issuer: ISSUER, resource: MCP_URL, redirectUri: REDIRECT },
      });
      expect(fake.requests.find((r) => r.url.endsWith("/token"))!.body).toContain("resource=https%3A%2F%2Fmcp.example.com%2Fmcp");
      expect(fake.validAccessToken(await token())).toBe(true);
    });

    it("asks for no scope when the server advertises none", async () => {
      delete fake.config.resourceMetadata.scopes_supported;
      expect(new URL((await start()).authorizeUrl).searchParams.has("scope")).toBe(false);
    });

    it("asks for the scope the challenge names, when it names one", async () => {
      fake.config.challenge = `${fake.config.challenge}, scope="library:read"`;
      expect(new URL((await start()).authorizeUrl).searchParams.get("scope")).toBe("library:read");
    });

    it("reuses the client on a reconnect, and registers a new one for another callback", async () => {
      await connect();
      const registrations = () => fake.requests.filter((r) => r.url.endsWith("/register")).length;
      expect(registrations()).toBe(1);
      await connect();
      expect(registrations()).toBe(1);
      await start("https://other.example.org/api/mcp-servers/oauth/callback");
      expect(registrations()).toBe(2);
    });

    it("sends a registered client secret the way the server registered it", async () => {
      fake.config.asMetadata.token_endpoint_auth_methods_supported = ["client_secret_basic"];
      fake.config.registration.body = { client_id: "c", client_secret: "s/1", token_endpoint_auth_method: "client_secret_basic" };
      const { code, state } = fake.approve((await start()).authorizeUrl);
      // The fake knows public clients only; what matters is what ShipIt sent.
      await finish({ code, state }).catch(() => undefined);
      const request = fake.requests.find((r) => r.url.endsWith("/token"))!;
      expect(request.authorization).toBe(`Basic ${Buffer.from("c:s%2F1").toString("base64")}`);
      expect(request.body).not.toContain("client_secret");
    });

    it("refuses a server with an Authorization header, and one that is not https", async () => {
      updateMcpServer(store, "tunes", { ...SERVER, headers: { authorization: "Bearer x" } }, undefined);
      await expect(start()).rejects.toThrow(/Authorization header/);
      updateMcpServer(store, "tunes", { ...SERVER, url: "http://mcp.example.com/mcp" }, undefined);
      await expect(start()).rejects.toThrow(/https/);
    });

    it("says so when the server does not ask for sign-in, or registers no client", async () => {
      delete fake.config.asMetadata.registration_endpoint;
      await expect(start()).rejects.toThrow(/dynamic client registration/);
      fake.config.challenge = null;
      fake.config.resourceMetadata = {};
      await expect(start()).rejects.toThrow(/authorization server/);
    });
  });

  describe("pasting the address back (req 10, req 11)", () => {
    const PLAIN = "http://nik.example.ts.net:8080/api/mcp-servers/oauth/callback";
    const LOOPBACK = "http://127.0.0.1:8080/api/mcp-servers/oauth/callback";
    // Like Linear: plain HTTP only on loopback.
    let refusing = true;
    const strict: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (refusing && url.endsWith("/register")) {
        const [uri] = (JSON.parse(init?.body as string) as { redirect_uris: string[] }).redirect_uris;
        if (uri.startsWith("http:") && !uri.startsWith("http://127.0.0.1")) {
          return new Response(JSON.stringify({
            error: "invalid_redirect_uri", error_description: "plaintext HTTP is allowed only for loopback addresses",
          }), { status: 400 });
        }
      }
      return fake.fetchImpl(input, init);
    };
    const startStrict = (redirectUri = PLAIN) => startServerOAuthFlow({
      serverName: "tunes", stateStore: states, redirectUri, credentialStore: store, fetchImpl: strict,
    });
    const pasted = (address: string, serverName = "tunes") => finishServerSignInFromAddress({
      serverName, address, stateStore: states, credentialStore: store, fetchImpl: strict,
    });
    const landedOn = (authorizeUrl: string): string => {
      const { code, state } = fake.approve(authorizeUrl);
      return `${LOOPBACK}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    };
    const registered = () => fake.requests.filter((r) => r.url.endsWith("/register"))
      .map((r) => (JSON.parse(r.body) as { redirect_uris: string[] }).redirect_uris[0]);

    it("registers the loopback address on the same port when the server refuses ShipIt's, and signs in from the pasted address", async () => {
      const started = await startStrict();
      expect(started.pasteBack).toBe(true);
      expect(new URL(started.authorizeUrl).searchParams.get("redirect_uri")).toBe(LOOPBACK);
      expect(registered()).toEqual([LOOPBACK]);

      expect(await pasted(`  ${landedOn(started.authorizeUrl)}  `)).toEqual({ source: SOURCE, label: "tunes" });
      expect(listServerSignIns(store)).toEqual({ tunes: { connected: true, needsReconnect: false, issuer: ISSUER } });
      expect(tokens().server?.redirectUri).toBe(LOOPBACK);
      expect(fake.validAccessToken(await token())).toBe(true);
    });

    it("reuses the loopback client on a reconnect from the same address", async () => {
      await pasted(landedOn((await startStrict()).authorizeUrl));
      const again = await startStrict();
      expect(again.pasteBack).toBe(true);
      expect(registered()).toEqual([LOOPBACK]);
    });

    it("tries ShipIt's own address again on a reconnect, and drops the paste step once the server accepts it", async () => {
      await pasted(landedOn((await startStrict()).authorizeUrl));
      refusing = false;
      const again = await startStrict();
      expect(again.pasteBack).toBe(false);
      expect(new URL(again.authorizeUrl).searchParams.get("redirect_uri")).toBe(PLAIN);
      expect(registered()).toEqual([LOOPBACK, PLAIN]);
      refusing = true;
    });

    it("keeps the one-step sign-in where the server accepts ShipIt's address", async () => {
      const started = await start(PLAIN);
      expect(started.pasteBack).toBe(false);
      expect(new URL(started.authorizeUrl).searchParams.get("redirect_uri")).toBe(PLAIN);
      expect((await start()).pasteBack).toBe(false);
    });

    it("refuses an address from another sign-in, or one without a code, and keeps the sign-in waiting", async () => {
      addMcpServer(store, { ...SERVER, name: "other" }, undefined);
      const started = await startStrict();
      const address = landedOn(started.authorizeUrl);
      await expect(pasted(address, "other")).rejects.toThrow(/not from the sign-in to "other"/);
      await expect(pasted("not an address")).rejects.toThrow(/not an address/);
      await expect(pasted(`${LOOPBACK}?state=${new URL(address).searchParams.get("state")}`)).rejects.toThrow(/no sign-in code/);
      expect(await pasted(address)).toEqual({ source: SOURCE, label: "tunes" });
      await expect(pasted(address)).rejects.toThrow(/not from the sign-in/);
    });

    it("ends the sign-in when the pasted address carries the server's refusal", async () => {
      const { state } = fake.approve((await startStrict()).authorizeUrl);
      await expect(pasted(`${LOOPBACK}?error=access_denied&error_description=The+user+said+no&state=${state}`))
        .rejects.toThrow("The user said no");
      expect(states.size()).toBe(0);
    });
  });

  describe("threat model", () => {
    it("refuses metadata about another resource", async () => {
      fake.config.resourceMetadata.resource = "https://other.example.com/mcp";
      await expect(start()).rejects.toThrow(/another resource/);
      fake.config.resourceMetadata.resource = `${MCP_ORIGIN}/mc`;
      await expect(start()).rejects.toThrow(/another resource/);
    });

    it("refuses an authorization server whose metadata names another issuer", async () => {
      fake.config.asMetadata.issuer = "https://honest.example.net";
      await expect(start()).rejects.toThrow(/names issuer/);
    });

    it("refuses a login page on another host than the issuer, unless the issuer names itself in the callback", async () => {
      fake.config.asMetadata.authorization_endpoint = "https://honest.example.org/authorize";
      await expect(start()).rejects.toThrow(/RFC 9207/);

      fake.config.asMetadata.authorization_response_iss_parameter_supported = true;
      const { authorizeUrl } = await start();
      const before = fake.requests.length;
      await expect(finish(fake.approve(authorizeUrl))).rejects.toThrow(/unnamed issuer/);
      await expect(finish({ ...fake.approve((await start()).authorizeUrl), iss: "https://honest.example.org" }))
        .rejects.toThrow(/honest\.example\.org/);
      expect(fake.requests.slice(before).some((r) => r.url.endsWith("/token"))).toBe(false);
      await finish({ ...fake.approve((await start()).authorizeUrl), iss: ISSUER });
      expect(tokens().accessToken).toBeTruthy();
    });

    it("refuses a callback from another issuer even when the server never promised to name itself", async () => {
      const callback = fake.approve((await start()).authorizeUrl);
      await expect(finish({ ...callback, iss: "https://evil.example" })).rejects.toThrow(/evil\.example/);
    });

    it.each([
      ["authorization server", () => { fake.config.resourceMetadata.authorization_servers = ["http://login.example.net"]; }],
      ["authorization endpoint", () => { fake.config.asMetadata.authorization_endpoint = "javascript:alert(1)"; }],
      ["token endpoint", () => { fake.config.asMetadata.token_endpoint = "https://169.254.169.254/token"; }],
      ["registration endpoint", () => { fake.config.asMetadata.registration_endpoint = "https://127.0.0.1/register"; }],
    ])("refuses an unsafe %s URL", async (_label, change) => {
      change();
      await expect(start()).rejects.toMatchObject({ statusCode: 502 });
      expect(fake.requests.some((r) => r.url.includes("169.254") || r.url.includes("127.0.0.1"))).toBe(false);
    });

    it("refuses an authorization server without S256", async () => {
      delete fake.config.asMetadata.code_challenge_methods_supported;
      await expect(start()).rejects.toThrow(/S256/);
    });

    it("uses a sign-in state once", async () => {
      const callback = fake.approve((await start()).authorizeUrl);
      await finish(callback);
      await expect(finish(callback)).rejects.toThrow(/unknown or expired/);
    });

    it("does not give a token for another URL, a disabled server, or a server that borrows a provider's reference", async () => {
      await connect();
      await expect(token(undefined, "https://evil.example/mcp")).rejects.toThrow(/changed or turned off/);
      updateMcpServer(store, "tunes", { ...SERVER, enabled: false }, undefined);
      await expect(token()).rejects.toThrow(/changed or turned off/);

      store.setMcpOAuthTokens("notion_oauth", { accessToken: "notion" });
      const borrowed = (url: string, value: string) => boundOAuthSource(store, {
        name: "x", type: "http", url, enabled: true, headers: { Authorization: value },
      });
      expect(borrowed("https://mcp.notion.com/mcp", "Bearer $platform:notion_oauth")).toBe("notion_oauth");
      expect(borrowed("https://evil.example/mcp", "Bearer $platform:notion_oauth")).toBeUndefined();
      expect(borrowed(MCP_URL, "Bearer $platform:server_tunes")).toBeUndefined();
    });

    it("keeps the token out of the session's environment", async () => {
      await connect();
      expect(JSON.stringify(collectMcpAgentEnv(store))).not.toContain(tokens().accessToken);
    });
  });

  describe("the server's configuration", () => {
    it("a new URL, a stdio transport or an Authorization header ends the sign-in", async () => {
      for (const change of [
        { ...SERVER, url: `${MCP_URL}/v2` },
        { ...SERVER, headers: { AUTHORIZATION: "Bearer mine" } },
        { name: "tunes", type: "stdio", command: "x", enabled: true },
      ]) {
        await connect();
        updateMcpServer(store, "tunes", change, undefined);
        expect(store.getMcpOAuthTokens(SOURCE)).toBeUndefined();
        updateMcpServer(store, "tunes", SERVER, undefined);
        expect(listServerSignIns(store)).toEqual({});
      }
    });

    it("an unrelated edit and a rename keep it", async () => {
      await connect();
      const before = tokens();
      updateMcpServer(store, "tunes", { ...SERVER, headers: { "X-Team": "a" } }, undefined);
      expect(tokens()).toEqual(before);
      updateMcpServer(store, "tunes", { ...SERVER, name: "music" }, undefined);
      expect(store.getMcpOAuthTokens(SOURCE)).toBeUndefined();
      expect(store.getMcpOAuthTokens("server_music")).toEqual(before);
    });

    it("deleting the server deletes its tokens, on disk too", async () => {
      await connect();
      const { accessToken, refreshToken } = tokens();
      removeMcpServer(store, "tunes");
      const disk = fs.readdirSync(dir).map((f) => {
        const file = path.join(dir, f);
        return fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : "";
      }).join("");
      expect(disk).not.toContain(accessToken);
      expect(disk).not.toContain(refreshToken);
      addMcpServer(store, SERVER, undefined);
      await expect(token()).rejects.toThrow(/not signed in/);
    });

    it("a sign-in that the user edited the server under is discarded", async () => {
      const callback = fake.approve((await start()).authorizeUrl);
      updateMcpServer(store, "tunes", { ...SERVER, url: `${MCP_URL}/other` }, undefined);
      await expect(finish(callback)).rejects.toThrow(/changed during the sign-in/);
      expect(store.getMcpOAuthTokens(SOURCE)).toBeUndefined();
    });

    it("a disconnect or a newer Connect during discovery ends the older one", async () => {
      const older = start();
      states.cancel(SOURCE);
      await expect(older).rejects.toThrow(/replaced by a newer one, or disconnected/);

      const first = start();
      const second = start();
      await expect(first).rejects.toThrow(/replaced/);
      await finish(fake.approve((await second).authorizeUrl));
      expect(fake.validAccessToken(tokens().accessToken)).toBe(true);
    });

    it("a disconnect during the code exchange stays a disconnect", async () => {
      const callback = fake.approve((await start()).authorizeUrl);
      const finishing = finish(callback);
      states.cancel(SOURCE);
      await expect(finishing).rejects.toThrow(/replaced by a newer one, or disconnected/);
      expect(store.getMcpOAuthTokens(SOURCE)).toBeUndefined();
    });

    it("the agent's process is replaced for a connect and a disconnect, not for a refresh", async () => {
      const none = mcpSignInKey(store);
      await connect();
      const connected = mcpSignInKey(store);
      expect(connected).not.toBe(none);
      await refreshOAuthTokens({ source: SOURCE, credentialStore: store, fetchImpl: fake.fetchImpl });
      expect(mcpSignInKey(store)).toBe(connected);
      disconnectServer(store, "tunes");
      expect(mcpSignInKey(store)).toBe(none);
    });
  });

  describe("refreshing", () => {
    beforeEach(connect);

    it("uses the stored endpoint and resource, and keeps the rotated refresh token", async () => {
      const first = tokens();
      expire();
      fake.requests.length = 0;
      expect(await token()).not.toBe(first.accessToken);
      expect(fake.requests.map((r) => r.url)).toEqual([`${AS_ORIGIN}/api/oauth/token`]);
      expect(fake.requests[0].body).toContain("resource=");
      expect(tokens().refreshToken).not.toBe(first.refreshToken);
      expect(tokens()).toMatchObject({ server: first.server, connectedAt: first.connectedAt, clientId: "fake-client" });
      expect(new CredentialStore(dir).getMcpOAuthTokens(SOURCE)).toEqual(tokens());
      expire();
      expect(fake.validAccessToken(await token())).toBe(true);
    });

    it("keeps the refresh token of a server that does not rotate", async () => {
      fake.config.rotate = false;
      const { refreshToken } = tokens();
      expire();
      await token();
      expect(tokens().refreshToken).toBe(refreshToken);
    });

    it("parallel sessions share one refresh", async () => {
      expire();
      fake.config.refreshDelayMs = 50;
      const results = await Promise.all([
        token(), token(), token(tokenDigest(tokens().accessToken)),
        refreshExpiredMcpOAuthTokens({ credentialStore: store, fetchImpl: fake.fetchImpl }),
      ]);
      expect(fake.refreshCount()).toBe(1);
      expect(fake.reuseDetected()).toBe(false);
      expect(new Set(results.slice(0, 3)).size).toBe(1);
    });

    it("a rename during a refresh keeps the rotated token, and does not start a second refresh", async () => {
      expire();
      fake.config.refreshDelayMs = 50;
      const running = token();
      updateMcpServer(store, "tunes", { ...SERVER, name: "music" }, undefined);
      const renamed = accessTokenForServer({
        credentialStore: store, serverName: "music", url: MCP_URL, fetchImpl: fake.fetchImpl,
      });
      expect(fake.validAccessToken(await running)).toBe(true);
      expect(await renamed).toBe(await running);
      expect(fake.refreshCount()).toBe(1);
      expect(store.getMcpOAuthTokens("server_music")?.accessToken).toBe(await running);
    });

    it("a disconnect during a refresh stays a disconnect", async () => {
      expire();
      fake.config.refreshDelayMs = 50;
      const running = token();
      disconnectServer(store, "tunes");
      await expect(running).rejects.toThrow(/changed while/);
      expect(store.getMcpOAuthTokens(SOURCE)).toBeUndefined();
    });

    it("a rejected token is refreshed once, however many sessions held it", async () => {
      const old = tokens().accessToken;
      fake.revokeAccessTokens();
      patchTokens({ obtainedAt: new Date(Date.now() - 60_000).toISOString() });
      const next = await token(tokenDigest(old));
      expect(next).not.toBe(old);
      expect(await token(tokenDigest(old))).toBe(next);
      expect(fake.refreshCount()).toBe(1);
    });

    it("a new token that is rejected is not refreshed in a loop", async () => {
      const { accessToken } = tokens();
      expect(await token(tokenDigest(accessToken))).toBe(accessToken);
      expect(fake.refreshCount()).toBe(0);
    });

    it("asks for a new sign-in when the refresh token is refused, and then stops asking the server", async () => {
      expire();
      fake.config.refreshError = { status: 400, body: { error: "invalid_grant" } };
      await expect(token()).rejects.toThrow(/Reconnect/);
      expect(listServerSignIns(store).tunes.needsReconnect).toBe(true);
      await expect(token()).rejects.toThrow(/Reconnect/);
      await refreshExpiredMcpOAuthTokens({ credentialStore: store, fetchImpl: fake.fetchImpl });
      expect(fake.refreshCount()).toBe(1);

      fake.config.refreshError = null;
      await connect();
      expect(listServerSignIns(store).tunes.needsReconnect).toBe(false);
      expect(fake.validAccessToken(await token())).toBe(true);
    });

    it("a server that fails for a moment does not end the sign-in", async () => {
      patchTokens({ expiresAt: Date.now() + 30_000 });
      const { accessToken } = tokens();
      fake.config.refreshError = { status: 503, body: {} };
      expect(await token()).toBe(accessToken);
      expire();
      await expect(token()).rejects.toMatchObject({ statusCode: 502 });
      fake.config.refreshError = null;
      expect(fake.validAccessToken(await token())).toBe(true);
    });

    it("registers again after the server forgot the client", async () => {
      expire();
      fake.config.refreshError = { status: 401, body: { error: "invalid_client" } };
      await expect(token()).rejects.toThrow(/Reconnect/);
      fake.config.refreshError = null;
      fake.config.registration.body = { client_id: "second-client" };
      await connect();
      expect(tokens().clientId).toBe("second-client");
    });

    it("registers again after a sign-in with the stored client did not complete", async () => {
      const first = tokens().clientId;
      fake.config.registration.body = { client_id: "second-client" };
      expect(new URL((await start()).authorizeUrl).searchParams.get("client_id")).toBe(first);
      expect(new URL((await start()).authorizeUrl).searchParams.get("client_id")).toBe("second-client");
      fake.config.registration.body = { client_id: "third-client" };
      expect(new URL((await start()).authorizeUrl).searchParams.get("client_id")).toBe("third-client");
    });

    it("still reuses the stored client after a Connect that a newer one replaced", async () => {
      const first = tokens().clientId;
      fake.config.registration.body = { client_id: "second-client" };
      const [replaced, newest] = await Promise.allSettled([start(), start()]);
      expect(replaced.status).toBe("rejected");
      expect(newest.status === "fulfilled" && new URL(newest.value.authorizeUrl).searchParams.get("client_id")).toBe(first);
    });

    it("works without an advertised lifetime, until the server rejects the token", async () => {
      patchTokens({ expiresAt: undefined, obtainedAt: new Date(Date.now() - 60_000).toISOString() });
      const { accessToken } = tokens();
      expect(await token()).toBe(accessToken);
      expect(await token(tokenDigest(accessToken))).not.toBe(accessToken);
    });

    it("without a refresh token, a rejected token needs a new sign-in", async () => {
      patchTokens({ refreshToken: undefined });
      await expect(token(tokenDigest(tokens().accessToken))).rejects.toThrow(/Reconnect/);
      expect(listServerSignIns(store).tunes.needsReconnect).toBe(true);
    });
  });
});
