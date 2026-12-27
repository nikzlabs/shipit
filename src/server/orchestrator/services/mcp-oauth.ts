import crypto from "node:crypto";
import type { CredentialStore } from "../credential-store.js";
import type {
  McpOAuthProviderConfig,
  McpOAuthTokenAuthMethod,
  McpServerConfig,
  McpServerGrantBinding,
  McpServerSignIn,
  OAuthTokens,
  McpOAuthStatus,
} from "../../shared/types/mcp-types.js";
import {
  MCP_OAUTH_PROVIDERS,
  getMcpOAuthProvider,
  serverOAuthSource,
} from "../mcp-oauth-providers.js";
import { ServiceError } from "./types.js";
import { requireSaved } from "./require-saved.js";
import { getErrorMessage } from "../../shared/utils.js";
import {
  chooseTokenAuthMethod,
  discoverOAuthMetadata,
  type DiscoveredOAuthMetadata,
} from "./mcp-oauth-discovery.js";
import { oauthFetch, readJsonObject, readOAuthError } from "./mcp-oauth-net.js";
import { authorizationHeaderOf } from "./mcp.js";

// Bound token and registration requests so they cannot hold agent startup indefinitely.
const OAUTH_FETCH_TIMEOUT_MS = 7_000;

// Longer: a server that rotates has used up the old refresh token once it has answered, so an
// answer ShipIt did not wait for ends the sign-in. Turn preparation has its own, shorter, limit.
const OAUTH_REFRESH_TIMEOUT_MS = 30_000;

function oauthFetchSignal(): AbortSignal {
  return AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS);
}

export interface OAuthFlowState {
  source: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  /** Preserve discovered endpoints for the callback instead of resolving them again. */
  authorizationEndpoint: string;
  tokenEndpoint: string;
  tokenAuthMethod?: McpOAuthTokenAuthMethod;
  /** Set for a hand-added server (docs/344). */
  server?: McpServerGrantBinding & { name: string; issInCallback: boolean };
  createdAt: number;
}

export class InMemoryOAuthStateStore {
  private readonly TTL_MS = 10 * 60 * 1000;
  private readonly store = new Map<string, OAuthFlowState>();
  private readonly epochs = new Map<string, number>();
  /** By source: the clients whose last sign-in did not complete. */
  private readonly unfinishedClients = new Map<string, Set<string>>();

  put(state: string, value: OAuthFlowState): void {
    this.evictExpired();
    this.store.set(state, value);
    const unfinished = this.unfinishedClients.get(value.source) ?? new Set();
    this.unfinishedClients.set(value.source, unfinished.add(value.clientId));
  }

  take(state: string): OAuthFlowState | undefined {
    this.evictExpired();
    const v = this.store.get(state);
    if (v) this.store.delete(state);
    return v;
  }

  /** Ends every sign-in for this source that has not stored its tokens yet. */
  cancel(source: string): void {
    for (const [state, flow] of this.store) {
      if (flow.source === source) this.store.delete(state);
    }
    this.epochs.set(source, this.epoch(source) + 1);
  }

  epoch(source: string): number {
    return this.epochs.get(source) ?? 0;
  }

  /**
   * An earlier sign-in with this client did not complete. A server that forgot the client can say so
   * on its own page alone, which ShipIt does not see, so the next sign-in registers a new one.
   */
  isClientUnfinished(source: string, clientId: string): boolean {
    return this.unfinishedClients.get(source)?.has(clientId) === true;
  }

  clientCompleted(source: string, clientId: string): void {
    this.unfinishedClients.get(source)?.delete(clientId);
  }

  sourceOf(state: string): string | undefined {
    this.evictExpired();
    return this.store.get(state)?.source;
  }

  size(): number {
    this.evictExpired();
    return this.store.size;
  }

  private evictExpired(): void {
    const cutoff = Date.now() - this.TTL_MS;
    for (const [k, v] of this.store) {
      if (v.createdAt < cutoff) this.store.delete(k);
    }
  }
}

function generateCodeVerifier(): string {
  return base64UrlEncode(crypto.randomBytes(32));
}

function deriveCodeChallenge(verifier: string): string {
  return base64UrlEncode(crypto.createHash("sha256").update(verifier).digest());
}

function generateState(): string {
  return base64UrlEncode(crypto.randomBytes(24));
}

function base64UrlEncode(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export interface StartOAuthFlowResult {
  authorizeUrl: string;
  state: string;
}

export interface OAuthCallbackInput {
  state: string;
  code: string;
  /** RFC 9207. */
  iss?: string;
}

export interface OAuthCallbackResult {
  source: string;
  label: string;
}

/** What the user confirms before ShipIt opens the login page of a server they added. */
export interface ServerSignInPrompt {
  serverHost: string;
  loginHost: string;
  /** Where the code and the refresh token go; shown when it is not the login host. */
  tokenHost: string;
  scopes: string[];
}

export interface StartServerOAuthFlowResult extends StartOAuthFlowResult {
  source: string;
  prompt: ServerSignInPrompt;
  /** docs/344 req 10: the login ends on a loopback page whose address the user pastes back. */
  pasteBack: boolean;
}

export async function startOAuthFlow(opts: {
  source: string;
  stateStore: InMemoryOAuthStateStore;
  redirectUri: string;
  credentialStore: CredentialStore;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<StartOAuthFlowResult> {
  const provider = getMcpOAuthProvider(opts.source);
  if (!provider) {
    throw new ServiceError(404, `Unknown MCP OAuth provider: ${opts.source}`);
  }
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl;

  let discovered: DiscoveredOAuthMetadata | undefined;
  try {
    discovered = await discoverOAuthMetadata({
      mcpUrl: provider.mcpUrl,
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    });
  } catch (err) {
    console.warn(
      `[mcp-oauth] discovery failed for ${provider.id}, falling back to registry endpoints:`,
      getErrorMessage(err),
    );
  }

  const authorizationEndpoint =
    discovered?.authorizationEndpoint ?? provider.authorizationEndpoint;
  const tokenEndpoint = discovered?.tokenEndpoint ?? provider.tokenEndpoint;
  const registrationEndpoint =
    discovered?.registrationEndpoint ?? provider.registrationEndpoint;

  let clientId: string | undefined;
  let clientSecret: string | undefined;

  const envClientId = provider.clientIdEnv ? env[provider.clientIdEnv] : undefined;
  if (envClientId) {
    clientId = envClientId;
    clientSecret = provider.clientSecretEnv ? env[provider.clientSecretEnv] : undefined;
  } else {
    const cached = opts.credentialStore.getMcpOAuthClient(provider.id);
    // A client is registered for one callback; ShipIt reached at another address needs its own.
    if (cached && (!registrationEndpoint
      || (cached.redirectUri === opts.redirectUri && !opts.stateStore.isClientUnfinished(provider.id, cached.clientId)))) {
      clientId = cached.clientId;
      clientSecret = cached.clientSecret;
    } else if (registrationEndpoint) {
      const registered = await registerOAuthClient({
        registrationEndpoint,
        redirectUri: opts.redirectUri,
        label: provider.label,
        ...(provider.clientIdEnv !== undefined ? { clientIdEnv: provider.clientIdEnv } : {}),
        ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      });
      opts.credentialStore.setMcpOAuthClient(provider.id, {
        clientId: registered.clientId,
        ...(registered.clientSecret !== undefined
          ? { clientSecret: registered.clientSecret }
          : {}),
        registeredAt: Date.now(),
        redirectUri: opts.redirectUri,
      });
      clientId = registered.clientId;
      clientSecret = registered.clientSecret;
    }
  }

  if (!clientId) {
    throw new ServiceError(
      400,
      `Missing OAuth client id for ${provider.label}. ` +
        `${provider.label} doesn't support dynamic client registration; set ` +
        `${provider.clientIdEnv ?? "the client id env var"} on the orchestrator process.`,
    );
  }

  return beginFlow(opts.stateStore, {
    source: provider.id,
    redirectUri: opts.redirectUri,
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    authorizationEndpoint,
    tokenEndpoint,
  }, provider.scopes);
}

/** Puts the flow's state and builds its authorize URL. */
function beginFlow(
  stateStore: InMemoryOAuthStateStore,
  flow: Omit<OAuthFlowState, "codeVerifier" | "createdAt">,
  scopes: readonly string[],
): StartOAuthFlowResult {
  const codeVerifier = generateCodeVerifier();
  const state = generateState();
  stateStore.put(state, { ...flow, codeVerifier, createdAt: Date.now() });

  const authorizeUrl = new URL(flow.authorizationEndpoint);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", flow.clientId);
  authorizeUrl.searchParams.set("redirect_uri", flow.redirectUri);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", deriveCodeChallenge(codeVerifier));
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  if (flow.server) authorizeUrl.searchParams.set("resource", flow.server.resource);
  if (scopes.length > 0) authorizeUrl.searchParams.set("scope", scopes.join(" "));
  return { authorizeUrl: authorizeUrl.toString(), state };
}

/** Why this server cannot be signed in to, or null. */
export function serverSignInRefusal(server: McpServerConfig | undefined): string | null {
  if (server?.type !== "http") return "Only an HTTP MCP server can be signed in to";
  if (authorizationHeaderOf(server) !== undefined) {
    return "This server has an Authorization header. Remove it to sign in instead.";
  }
  return null;
}

/**
 * docs/344-mcp-server-sign-in — the sign-in for a server the user added, with
 * everything taken from what the server advertises.
 */
export async function startServerOAuthFlow(opts: {
  serverName: string;
  stateStore: InMemoryOAuthStateStore;
  redirectUri: string;
  credentialStore: CredentialStore;
  fetchImpl?: typeof fetch;
}): Promise<StartServerOAuthFlowResult> {
  const server = opts.credentialStore.getMcpServer(opts.serverName);
  if (!server) throw new ServiceError(404, `MCP server "${opts.serverName}" not found`);
  const refusal = serverSignInRefusal(server);
  if (refusal !== null || server.type !== "http") throw new ServiceError(400, refusal ?? "Not an HTTP MCP server");

  // The newest Connect or Disconnect wins, whichever of them finishes last.
  const source = serverOAuthSource(server.name);
  opts.stateStore.cancel(source);
  const epoch = opts.stateStore.epoch(source);

  const meta = await discoverOAuthMetadata({
    mcpUrl: server.url,
    trust: "any-server",
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
  });
  if (!meta.issuer) throw new ServiceError(502, "The authorization server names no issuer");

  // docs/344 req 10: where a server refuses ShipIt's plain-HTTP address, the user pastes this one back.
  const loopback = isPlainHttpNonLoopback(opts.redirectUri) ? loopbackCallbackFor(opts.redirectUri) : undefined;
  let redirectUri = opts.redirectUri;

  // A client that completed a sign-in is reused; one that did not may be unknown to the server by now.
  const previous = opts.credentialStore.getMcpOAuthTokens(source);
  const previousRedirect = previous?.server?.redirectUri;
  let client: RegisteredClient | undefined;
  if (
    previous?.clientId
    && previous.server?.issuer === meta.issuer
    && previousRedirect === opts.redirectUri
    && (!meta.registrationEndpoint || !opts.stateStore.isClientUnfinished(source, previous.clientId))
  ) {
    client = clientOf(previous);
  } else if (meta.registrationEndpoint) {
    const { registrationEndpoint } = meta;
    const register = (uri: string) => registerOAuthClient({
      registrationEndpoint,
      redirectUri: uri,
      label: server.name,
      tokenAuthMethod: chooseTokenAuthMethod(meta.tokenAuthMethods),
      scopes: meta.scopes,
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    });
    try {
      client = await register(opts.redirectUri);
    } catch (err) {
      if (!(err instanceof RedirectRefusedError) || loopback === undefined) throw err;
      // ShipIt's own address is tried first each time, so a server that starts accepting it ends the paste step.
      client = previous?.clientId && previous.server?.issuer === meta.issuer && previousRedirect === loopback
        && !opts.stateStore.isClientUnfinished(source, previous.clientId)
        ? clientOf(previous)
        : await register(loopback);
      redirectUri = loopback;
    }
  }
  if (!client) {
    throw new ServiceError(
      502,
      "This server's sign-in has no dynamic client registration, so ShipIt has no client to sign in with",
    );
  }

  if (opts.stateStore.epoch(source) !== epoch) {
    throw new ServiceError(409, `The sign-in to "${server.name}" was replaced by a newer one, or disconnected.`);
  }
  const started = beginFlow(opts.stateStore, {
    source,
    redirectUri,
    clientId: client.clientId,
    ...(client.clientSecret !== undefined ? { clientSecret: client.clientSecret } : {}),
    ...(client.tokenAuthMethod !== undefined ? { tokenAuthMethod: client.tokenAuthMethod } : {}),
    authorizationEndpoint: meta.authorizationEndpoint,
    tokenEndpoint: meta.tokenEndpoint,
    server: {
      name: server.name,
      url: server.url,
      issuer: meta.issuer,
      resource: meta.resource,
      redirectUri,
      issInCallback: meta.issInCallback,
    },
  }, meta.scopes);
  return {
    ...started,
    source,
    prompt: {
      serverHost: new URL(server.url).host,
      loginHost: new URL(meta.authorizationEndpoint).host,
      tokenHost: new URL(meta.tokenEndpoint).host,
      scopes: meta.scopes,
    },
    pasteBack: redirectUri === loopback,
  };
}

/** docs/344 req 10: finishes a server's sign-in from the address its login page ended on. */
export async function finishServerSignInFromAddress(opts: {
  serverName: string;
  address: string;
  stateStore: InMemoryOAuthStateStore;
  credentialStore: CredentialStore;
  fetchImpl?: typeof fetch;
}): Promise<OAuthCallbackResult> {
  let url: URL;
  try {
    url = new URL(opts.address.trim());
  } catch {
    throw new ServiceError(400, "That is not an address. Copy the whole address of the page the sign-in ended on.");
  }
  const params = url.searchParams;
  const state = params.get("state");
  if (!state || opts.stateStore.sourceOf(state) !== serverOAuthSource(opts.serverName)) {
    throw new ServiceError(
      400,
      `This address is not from the sign-in to "${opts.serverName}" that is waiting. Connect again if you started another one.`,
    );
  }
  const error = params.get("error");
  if (error) {
    abandonOAuthFlow(opts.stateStore, state);
    throw new ServiceError(400, params.get("error_description") ?? error);
  }
  const code = params.get("code");
  if (!code) {
    throw new ServiceError(400, "This address has no sign-in code. Copy it from the page the sign-in ended on, after you approved.");
  }
  const iss = params.get("iss");
  return handleOAuthCallback({
    input: { code, state, ...(iss !== null ? { iss } : {}) },
    stateStore: opts.stateStore,
    credentialStore: opts.credentialStore,
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
  });
}

interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  tokenAuthMethod?: McpOAuthTokenAuthMethod;
}

/** A server refused ShipIt's plain-HTTP callback on a non-loopback host. */
class RedirectRefusedError extends ServiceError {}

function clientOf(stored: { clientId?: string; clientSecret?: string; tokenAuthMethod?: McpOAuthTokenAuthMethod }): RegisteredClient {
  return {
    clientId: stored.clientId ?? "",
    ...(stored.clientSecret !== undefined ? { clientSecret: stored.clientSecret } : {}),
    ...(stored.tokenAuthMethod !== undefined ? { tokenAuthMethod: stored.tokenAuthMethod } : {}),
  };
}

function loopbackCallbackFor(redirectUri: string): string {
  const url = new URL(redirectUri);
  url.hostname = "127.0.0.1";
  return url.toString();
}

/** OAuth 2.1 and RFC 8252 allow plain HTTP redirects only on a loopback address. */
export function isPlainHttpNonLoopback(redirectUri: string): boolean {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  return !(host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host));
}

function refusesRedirect(error: { code?: string; text: string }): boolean {
  return error.code === "invalid_redirect_uri"
    || (error.code === "invalid_client_metadata" && /redirect/i.test(error.text));
}

function plainHttpRedirectRefusal(label: string, redirectUri: string, providerText: string): string {
  return `${label} refused ShipIt's sign-in address ${redirectUri}, because it accepts a plain-HTTP `
    + "address only on localhost. Open ShipIt over HTTPS and connect again, or do this one sign-in "
    + "with ShipIt open at http://localhost or http://127.0.0.1 (an SSH port forward works). The "
    + `sign-in then keeps working from any address. (${label} said: ${providerText})`;
}

/** Use the same redirect URI for registration, authorization, and token exchange. */
async function registerOAuthClient(opts: {
  registrationEndpoint: string;
  redirectUri: string;
  label: string;
  clientIdEnv?: string;
  tokenAuthMethod?: McpOAuthTokenAuthMethod;
  scopes?: readonly string[];
  fetchImpl?: typeof fetch;
}): Promise<RegisteredClient> {
  const requested = opts.tokenAuthMethod ?? "none";
  const body = {
    client_name: "ShipIt",
    redirect_uris: [opts.redirectUri],
    token_endpoint_auth_method: requested,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    ...(opts.scopes && opts.scopes.length > 0 ? { scope: opts.scopes.join(" ") } : {}),
  };
  const f = opts.fetchImpl ?? oauthFetch;
  const fallbackHint = opts.clientIdEnv
    ? ` As a fallback, set ${opts.clientIdEnv} on the orchestrator process.`
    : "";
  let res: Response;
  try {
    res = await f(opts.registrationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: oauthFetchSignal(),
    });
  } catch (err) {
    throw new ServiceError(
      502,
      `Dynamic client registration request failed: ${getErrorMessage(err)}.${fallbackHint}`,
    );
  }
  if (!res.ok) {
    const error = await readOAuthError(res);
    if (isPlainHttpNonLoopback(opts.redirectUri) && refusesRedirect(error)) {
      throw new RedirectRefusedError(502, plainHttpRedirectRefusal(opts.label, opts.redirectUri, error.text));
    }
    throw new ServiceError(
      502,
      `Dynamic client registration for ${opts.label} returned ${res.status}: `
        + `${error.text}.${fallbackHint}`,
    );
  }
  const r = await readJsonObject(res);
  if (!r) {
    throw new ServiceError(502, "Dynamic client registration returned a non-object response");
  }
  const clientId = typeof r.client_id === "string" ? r.client_id : undefined;
  if (!clientId) {
    throw new ServiceError(502, "Dynamic client registration response missing client_id");
  }
  const clientSecret = typeof r.client_secret === "string" ? r.client_secret : undefined;
  // The server can register another method than the one asked for.
  const granted = r.token_endpoint_auth_method;
  const tokenAuthMethod = granted === "none" || granted === "client_secret_post" || granted === "client_secret_basic"
    ? granted
    : requested;
  return {
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    tokenAuthMethod: clientSecret !== undefined && tokenAuthMethod === "none" ? "client_secret_post" : tokenAuthMethod,
  };
}

/** A failed or declined sign-in: ends the flow and names whose it was. */
export function abandonOAuthFlow(stateStore: InMemoryOAuthStateStore, state: string): string | undefined {
  return stateStore.take(state)?.source;
}

export async function handleOAuthCallback(opts: {
  input: OAuthCallbackInput;
  stateStore: InMemoryOAuthStateStore;
  credentialStore: CredentialStore;
  fetchImpl?: typeof fetch;
}): Promise<OAuthCallbackResult> {
  const flow = opts.stateStore.take(opts.input.state);
  if (!flow) {
    throw new ServiceError(400, "OAuth state token is unknown or expired");
  }
  const provider = getMcpOAuthProvider(flow.source);
  if (!provider && !flow.server) {
    throw new ServiceError(400, `Unknown OAuth provider for state: ${flow.source}`);
  }
  if (flow.server) requireIssuer(flow.server, opts.input.iss);
  const epoch = opts.stateStore.epoch(flow.source);
  const requireServer = (): void => {
    const server = flow.server;
    if (!server) return;
    if (opts.stateStore.epoch(flow.source) !== epoch) {
      throw new ServiceError(409, `The sign-in to "${server.name}" was replaced by a newer one, or disconnected.`);
    }
    const current = opts.credentialStore.getMcpServer(server.name);
    if (serverSignInRefusal(current) !== null || current?.type !== "http" || current.url !== server.url) {
      throw new ServiceError(409, `The "${server.name}" MCP server changed during the sign-in. Connect it again.`);
    }
  };
  // Again after the exchange: the user can edit the server while it runs.
  requireServer();
  let tokens: OAuthTokens;
  try {
    tokens = await exchangeCodeForTokens(flow, opts.input.code, opts.fetchImpl);
  } catch (err) {
    if (err instanceof TokenEndpointError && err.code === "invalid_client") {
      forgetClient(opts.credentialStore, flow.source, flow.clientId);
    }
    throw err;
  }
  requireServer();
  const { name: _name, issInCallback: _iss, ...binding } = flow.server ?? { name: "", issInCallback: false };
  saveTokens(opts.credentialStore, flow.source, {
    ...tokens,
    tokenEndpoint: flow.tokenEndpoint,
    ...(flow.tokenAuthMethod !== undefined ? { tokenAuthMethod: flow.tokenAuthMethod } : {}),
    connectedAt: new Date().toISOString(),
    ...(flow.server ? { server: binding as McpServerGrantBinding } : {}),
  });
  opts.stateStore.clientCompleted(flow.source, flow.clientId);
  return { source: flow.source, label: provider?.label ?? flow.server?.name ?? flow.source };
}

/** RFC 9207: a code that another issuer sent must not reach this one's token endpoint. */
function requireIssuer(server: NonNullable<OAuthFlowState["server"]>, iss: string | undefined): void {
  if (iss === undefined && !server.issInCallback) return;
  if (iss !== server.issuer) {
    throw new ServiceError(
      400,
      `The sign-in came back from ${iss ?? "an unnamed issuer"}, and ShipIt started it with ${server.issuer}`,
    );
  }
}

function saveTokens(credentialStore: CredentialStore, source: string, tokens: OAuthTokens): void {
  const { outcome } = credentialStore.transact(() => credentialStore.setMcpOAuthTokens(source, tokens));
  if (outcome.status !== "applied") {
    throw new ServiceError(500, outcome.detail ?? "ShipIt could not save the sign-in");
  }
}

function forgetClient(credentialStore: CredentialStore, source: string, clientId: string): void {
  if (credentialStore.getMcpOAuthClient(source)?.clientId === clientId) {
    credentialStore.deleteMcpOAuthClient(source);
  }
  const current = credentialStore.getMcpOAuthTokens(source);
  if (current?.clientId === clientId && current.server) {
    const { clientId: _id, clientSecret: _secret, ...rest } = current;
    credentialStore.setMcpOAuthTokens(source, rest);
  }
}

class TokenEndpointError extends Error {
  constructor(message: string, readonly code: string | undefined) {
    super(message);
  }
}

async function tokenRequest(opts: {
  label: string;
  tokenEndpoint: string;
  params: Record<string, string>;
  client: RegisteredClient;
  resource?: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): Promise<OAuthTokens> {
  const { clientId, clientSecret, tokenAuthMethod } = opts.client;
  const body = new URLSearchParams(opts.params);
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (tokenAuthMethod === "client_secret_basic" && clientSecret) {
    const pair = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
    headers.Authorization = `Basic ${Buffer.from(pair).toString("base64")}`;
  } else {
    body.set("client_id", clientId);
    if (clientSecret) body.set("client_secret", clientSecret);
  }
  if (opts.resource) body.set("resource", opts.resource);

  const f = opts.fetchImpl ?? oauthFetch;
  let res: Response;
  try {
    res = await f(opts.tokenEndpoint, {
      method: "POST",
      headers,
      body: body.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    throw new Error(`${opts.label} request failed: ${getErrorMessage(err)}`, { cause: err });
  }
  if (!res.ok) {
    const error = await readOAuthError(res);
    throw new TokenEndpointError(`${opts.label} returned ${res.status}: ${error.text}`, error.code);
  }
  return normalizeTokenResponse(await readJsonObject(res), {
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
  });
}

async function exchangeCodeForTokens(
  flow: OAuthFlowState,
  code: string,
  fetchImpl: typeof fetch | undefined,
): Promise<OAuthTokens> {
  const tokens = await tokenRequest({
    label: "Token endpoint",
    tokenEndpoint: flow.tokenEndpoint,
    params: {
      grant_type: "authorization_code",
      code,
      redirect_uri: flow.redirectUri,
      code_verifier: flow.codeVerifier,
    },
    client: flow,
    ...(flow.server ? { resource: flow.server.resource } : {}),
    timeoutMs: OAUTH_FETCH_TIMEOUT_MS,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });
  if (flow.server && tokens.tokenType?.toLowerCase() !== "bearer") {
    throw new Error(`The server issued a ${tokens.tokenType} token, and ShipIt can send Bearer tokens only`);
  }
  return tokens;
}

export function normalizeTokenResponse(
  raw: unknown,
  ctx?: { clientId?: string; clientSecret?: string },
): OAuthTokens {
  if (!raw || typeof raw !== "object") {
    throw new Error("Token endpoint returned non-object response");
  }
  const r = raw as Record<string, unknown>;
  const accessToken = typeof r.access_token === "string" ? r.access_token : undefined;
  if (!accessToken) throw new Error("Token endpoint response missing access_token");
  const refreshToken = typeof r.refresh_token === "string" ? r.refresh_token : undefined;
  const tokenType = typeof r.token_type === "string" ? r.token_type : "Bearer";
  const scope = typeof r.scope === "string" ? r.scope : undefined;
  let expiresAt: number | undefined;
  if (typeof r.expires_in === "number" && Number.isFinite(r.expires_in)) {
    expiresAt = Date.now() + r.expires_in * 1000;
  } else if (typeof r.expires_at === "number" && Number.isFinite(r.expires_at)) {
    // Accept expires_at in either seconds or milliseconds.
    expiresAt = r.expires_at < 1e12 ? r.expires_at * 1000 : r.expires_at;
  }
  const out: OAuthTokens = { accessToken, tokenType };
  if (refreshToken) out.refreshToken = refreshToken;
  if (expiresAt !== undefined) out.expiresAt = expiresAt;
  if (scope) out.scope = scope;
  if (ctx?.clientId) out.clientId = ctx.clientId;
  if (ctx?.clientSecret) out.clientSecret = ctx.clientSecret;
  return out;
}

/**
 * One refresh per stored refresh token, whoever asks: sessions share the store, and a server
 * that rotates treats a second use of one refresh token as theft and ends the sign-in.
 */
const refreshesInFlight = new WeakMap<CredentialStore, Map<string, Promise<OAuthTokens>>>();

export function refreshOAuthTokens(opts: {
  source: string;
  credentialStore: CredentialStore;
  fetchImpl?: typeof fetch;
}): Promise<OAuthTokens> {
  // Not keyed by source: a renamed server keeps its refresh token.
  const key = opts.credentialStore.getMcpOAuthTokens(opts.source)?.refreshToken ?? `source:${opts.source}`;
  let flights = refreshesInFlight.get(opts.credentialStore);
  if (!flights) {
    flights = new Map();
    refreshesInFlight.set(opts.credentialStore, flights);
  }
  const running = flights.get(key);
  if (running) return running;
  const flight = refreshOnce(opts).finally(() => flights.delete(key));
  flights.set(key, flight);
  return flight;
}

async function refreshOnce(opts: {
  source: string;
  credentialStore: CredentialStore;
  fetchImpl?: typeof fetch;
}): Promise<OAuthTokens> {
  const { source, credentialStore } = opts;
  const current = credentialStore.getMcpOAuthTokens(source);
  const tokenEndpoint = current?.tokenEndpoint ?? getMcpOAuthProvider(source)?.tokenEndpoint;
  if (!tokenEndpoint) {
    throw new Error(`Unknown MCP OAuth provider: ${source}`);
  }
  if (!current?.refreshToken) {
    throw new Error(`No refresh token on file for ${source}`);
  }
  if (!current.clientId) {
    throw new Error(`No client_id on file for ${source}; reconnect required`);
  }
  // Where the refresh token is now: gone after a disconnect, under another name after a rename.
  const holder = (): string | undefined =>
    Object.entries(credentialStore.getAllMcpOAuthTokens())
      .find(([, tokens]) => tokens.refreshToken === current.refreshToken)?.[0];

  let next: OAuthTokens;
  try {
    next = await tokenRequest({
      label: "Refresh endpoint",
      tokenEndpoint,
      params: { grant_type: "refresh_token", refresh_token: current.refreshToken },
      client: {
        clientId: current.clientId,
        ...(current.clientSecret !== undefined ? { clientSecret: current.clientSecret } : {}),
        ...(current.tokenAuthMethod !== undefined ? { tokenAuthMethod: current.tokenAuthMethod } : {}),
      },
      ...(current.server ? { resource: current.server.resource } : {}),
      timeoutMs: OAUTH_REFRESH_TIMEOUT_MS,
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    });
  } catch (err) {
    const code = err instanceof TokenEndpointError ? err.code : undefined;
    const at = holder();
    if (at !== undefined && (code === "invalid_grant" || code === "invalid_client")) {
      markReconnectRequired(credentialStore, at);
      if (code === "invalid_client") forgetClient(credentialStore, at, current.clientId);
    }
    throw err;
  }
  // A disconnect, a new sign-in or a new server URL in the meantime wins.
  const at = holder();
  if (at === undefined) throw new Error(`The connection changed while ${source} was refreshed`);
  const { expiresAt: _expired, obtainedAt: _obtained, reconnectRequired: _reconnect, ...kept } = current;
  saveTokens(credentialStore, at, {
    ...kept,
    ...next,
    // Providers can omit an unchanged refresh token or scope; retain it for the next refresh.
    refreshToken: next.refreshToken ?? current.refreshToken,
  });
  return credentialStore.getMcpOAuthTokens(at) ?? next;
}

function markReconnectRequired(credentialStore: CredentialStore, source: string): void {
  const current = credentialStore.getMcpOAuthTokens(source);
  if (current) credentialStore.setMcpOAuthTokens(source, { ...current, reconnectRequired: true });
}

/** The stored sign-in cannot give a working token without the user. */
export function needsReconnect(tokens: OAuthTokens, now: number = Date.now()): boolean {
  if (tokens.reconnectRequired) return true;
  return tokens.expiresAt !== undefined && tokens.expiresAt <= now && !tokens.refreshToken;
}

/** Every hand-added server's sign-in, by server name. */
export function listServerSignIns(credentialStore: CredentialStore): Record<string, McpServerSignIn> {
  const out: Record<string, McpServerSignIn> = {};
  for (const server of Object.values(credentialStore.getAllMcpServers())) {
    const tokens = credentialStore.getMcpOAuthTokens(serverOAuthSource(server.name));
    if (!tokens?.server || server.type !== "http" || tokens.server.url !== server.url) continue;
    out[server.name] = {
      connected: true,
      needsReconnect: needsReconnect(tokens),
      issuer: tokens.server.issuer,
    };
  }
  return out;
}

export function disconnectServer(credentialStore: CredentialStore, serverName: string): void {
  if (!credentialStore.getMcpServer(serverName)) {
    throw new ServiceError(404, `MCP server "${serverName}" not found`);
  }
  const { outcome } = credentialStore.transact(() =>
    credentialStore.deleteMcpOAuthTokens(serverOAuthSource(serverName)));
  if (outcome.status === "failed") {
    throw new ServiceError(500, outcome.detail ?? "ShipIt could not disconnect the server");
  }
}

/**
 * The OAuth source whose token belongs to this server's URL, or undefined. A registered
 * provider's token is bound by its registry URL, so a server that only borrows the
 * `$platform:` reference for another host is not bound.
 */
export function boundOAuthSource(
  credentialStore: Pick<CredentialStore, "getMcpOAuthTokens">,
  server: McpServerConfig,
): string | undefined {
  if (server.type !== "http") return undefined;
  const header = authorizationHeaderOf(server);
  if (header !== undefined) {
    const id = /^Bearer \$platform:([a-z][a-z0-9_]*)$/i.exec(header.trim())?.[1];
    const provider = id ? getMcpOAuthProvider(id) : undefined;
    return provider?.mcpUrl === server.url && credentialStore.getMcpOAuthTokens(provider.id)
      ? provider.id
      : undefined;
  }
  const source = serverOAuthSource(server.name);
  return credentialStore.getMcpOAuthTokens(source)?.server?.url === server.url ? source : undefined;
}

export function tokenDigest(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

const TOKEN_EXPIRY_MARGIN_MS = 60_000;
// A server that rejects a token this new does not reject it for its age.
const FRESH_TOKEN_MS = 30_000;

/**
 * A token for one request to `url`. `rejected` is the digest of a token the server answered
 * 401 to: when the store already holds another one, that is the answer, and no refresh runs.
 */
export async function accessTokenForServer(opts: {
  credentialStore: CredentialStore;
  serverName: string;
  /** Where the caller will send it. A long-lived agent can hold a URL from before an edit. */
  url: string;
  rejected?: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const { credentialStore, serverName } = opts;
  const server = credentialStore.getMcpServer(serverName);
  if (server?.type !== "http" || !server.enabled || server.url !== opts.url) {
    throw new ServiceError(409, `The "${serverName}" MCP server was changed or turned off. A new agent turn takes the change.`);
  }
  const source = boundOAuthSource(credentialStore, server);
  const tokens = source ? credentialStore.getMcpOAuthTokens(source) : undefined;
  if (!source || !tokens) {
    throw new ServiceError(409, `The "${serverName}" MCP server is not signed in. ${CONNECT_HINT}`);
  }
  const signInAgain = new ServiceError(409, `The sign-in to "${serverName}" has ended. ${RECONNECT_HINT}`);
  if (needsReconnect(tokens)) throw signInAgain;
  const refresh = async (): Promise<string> => (await refreshOAuthTokens({
    source,
    credentialStore,
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
  })).accessToken;

  if (opts.rejected !== undefined && opts.rejected === tokenDigest(tokens.accessToken)) {
    if (!tokens.refreshToken) {
      markReconnectRequired(credentialStore, source);
      throw signInAgain;
    }
    const age = Date.now() - Date.parse(tokens.obtainedAt ?? "");
    const expired = tokens.expiresAt !== undefined && tokens.expiresAt <= Date.now();
    if (age < FRESH_TOKEN_MS && !expired) return tokens.accessToken;
  } else if (tokens.expiresAt === undefined || tokens.expiresAt > Date.now() + TOKEN_EXPIRY_MARGIN_MS || !tokens.refreshToken) {
    return tokens.accessToken;
  }
  try {
    return await refresh();
  } catch (err) {
    const after = credentialStore.getMcpOAuthTokens(source);
    if (after && needsReconnect(after)) throw signInAgain;
    const stillValid = opts.rejected === undefined && tokens.expiresAt !== undefined && tokens.expiresAt > Date.now();
    if (stillValid && after) return after.accessToken;
    throw new ServiceError(502, `ShipIt could not refresh the sign-in to "${serverName}": ${getErrorMessage(err)}`);
  }
}

const CONNECT_HINT = "Connect it under Settings › Integrations › MCP servers.";
const RECONNECT_HINT = "Press Reconnect on it under Settings › Integrations › MCP servers.";

export function listMcpOAuthProviders(
  credentialStore: CredentialStore,
): { provider: McpOAuthProviderConfig; status: McpOAuthStatus }[] {
  return MCP_OAUTH_PROVIDERS.map((provider) => {
    const tokens = credentialStore.getMcpOAuthTokens(provider.id);
    const status: McpOAuthStatus = tokens
      ? {
          source: provider.id,
          connected: true,
          needsReconnect: needsReconnect(tokens),
          ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
          ...(tokens.obtainedAt !== undefined ? { obtainedAt: tokens.obtainedAt } : {}),
          ...(tokens.scope !== undefined ? { scope: tokens.scope } : {}),
        }
      : { source: provider.id, connected: false };
    return { provider, status };
  });
}

export function disconnectMcpOAuth(credentialStore: CredentialStore, source: string): void {
  if (!getMcpOAuthProvider(source)) {
    throw new ServiceError(404, `Unknown MCP OAuth provider: ${source}`);
  }
  requireSaved(credentialStore.transact(() => credentialStore.deleteMcpOAuthTokens(source)).outcome);
}

/** Refresh ahead of expiry so tokens remain valid between agent startup and tool calls. */
export async function refreshExpiredMcpOAuthTokens(opts: {
  credentialStore: CredentialStore;
  safetyMarginMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
}): Promise<{ refreshed: string[]; failed: { source: string; error: string }[] }> {
  const safetyMarginMs = opts.safetyMarginMs ?? 5 * 60 * 1000;
  const now = (opts.now ?? Date.now)();
  const all = opts.credentialStore.getAllMcpOAuthTokens();
  const refreshed: string[] = [];
  const failed: { source: string; error: string }[] = [];
  // Together: one slow server must not hold the others back past the caller's time limit.
  await Promise.all(Object.entries(all).map(async ([source, tokens]) => {
    if (tokens.expiresAt === undefined || tokens.expiresAt > now + safetyMarginMs) return;
    if (tokens.reconnectRequired) return;
    if (!tokens.refreshToken) {
      failed.push({ source, error: "expired and no refresh token on file" });
      return;
    }
    try {
      await refreshOAuthTokens({
        source,
        credentialStore: opts.credentialStore,
        ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
      });
      refreshed.push(source);
    } catch (err) {
      failed.push({ source, error: getErrorMessage(err) });
    }
  }));
  return { refreshed, failed };
}
