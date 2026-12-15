import { getErrorMessage } from "../../shared/utils.js";
import type { McpOAuthTokenAuthMethod } from "../../shared/types/mcp-types.js";
import { oauthFetch, readJsonObject, requirePublicHttpsUrl } from "./mcp-oauth-net.js";
import { ServiceError } from "./types.js";

const DISCOVERY_FETCH_TIMEOUT_MS = 7_000;

export interface DiscoveredOAuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  codeChallengeMethods: string[];
  /** Absent when the metadata of a registered provider names none. */
  issuer?: string;
  resource: string;
  scopes: string[];
  tokenAuthMethods: string[];
  /** RFC 9207: the authorization server says it names itself in the callback. */
  issInCallback: boolean;
}

/**
 * - `registered-provider`: every host must be the origin ShipIt's registry names.
 * - `any-server`: the user added the server and confirms the login host, so the
 *   authorization server may be anywhere. Its identity is checked instead
 *   (docs/344-mcp-server-sign-in/plan.md → Threat model).
 */
export type OAuthTrust = "registered-provider" | "any-server";

interface CacheEntry {
  value: DiscoveredOAuthMetadata;
  expiresAt: number;
}

const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const discoveryCache = new Map<string, CacheEntry>();

export function _clearDiscoveryCache(): void {
  discoveryCache.clear();
}

export async function discoverOAuthMetadata(opts: {
  mcpUrl: string;
  trust?: OAuthTrust;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<DiscoveredOAuthMetadata> {
  const anyServer = opts.trust === "any-server";
  const now = (opts.now ?? Date.now)();
  // A user fixing their own server must see the fix at the next click.
  const cached = anyServer ? undefined : discoveryCache.get(opts.mcpUrl);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const f = opts.fetchImpl ?? oauthFetch;
  const mcpOrigin = originOf(opts.mcpUrl);
  if (!mcpOrigin) {
    throw new ServiceError(502, anyServer
      ? "Sign-in needs an https server URL, because the token is sent to it"
      : `Invalid MCP URL: ${opts.mcpUrl}`);
  }
  if (anyServer) requirePublicHttpsUrl(opts.mcpUrl, "server URL");

  const { prMeta, challengeScopes } = await fetchProtectedResource(opts.mcpUrl, mcpOrigin, f, anyServer);
  const advertised = stringField(prMeta, "resource");
  if (anyServer) requireResourceCovers(advertised ?? opts.mcpUrl, opts.mcpUrl);
  const resource = advertised ?? opts.mcpUrl;
  const asUrl = stringsField(prMeta, "authorization_servers")[0];
  if (!asUrl) {
    throw new ServiceError(
      502,
      "Protected-resource metadata did not advertise an authorization server",
    );
  }
  if (anyServer) requirePublicHttpsUrl(asUrl, "authorization server URL");
  else requireSameOrigin(asUrl, originOf(resource) ?? mcpOrigin, "authorization server");

  const asMeta = await fetchAuthServerMetadata(f, asUrl);
  const asOrigin = originOf(asUrl) ?? "";
  const issuer = stringField(asMeta, "issuer");
  if (anyServer && (!issuer || trimSlash(issuer) !== trimSlash(asUrl))) {
    throw new ServiceError(
      502,
      `The authorization server's metadata names issuer ${issuer ?? "(none)"}, and the MCP server names ${asUrl}`,
    );
  }

  const authorizationEndpoint = stringField(asMeta, "authorization_endpoint");
  const tokenEndpoint = stringField(asMeta, "token_endpoint");
  if (!authorizationEndpoint || !tokenEndpoint) {
    throw new ServiceError(
      502,
      "Authorization-server metadata missing authorization_endpoint or token_endpoint",
    );
  }
  const registrationEndpoint = stringField(asMeta, "registration_endpoint");
  const issInCallback = asMeta.authorization_response_iss_parameter_supported === true;
  if (anyServer) {
    requirePublicHttpsUrl(authorizationEndpoint, "authorization endpoint");
    requirePublicHttpsUrl(tokenEndpoint, "token endpoint");
    if (registrationEndpoint) requirePublicHttpsUrl(registrationEndpoint, "registration endpoint");
    // Mix-up: an issuer that sends the user to ANOTHER server's login page would receive the
    // code that server issues. Only that server naming itself in the callback tells them apart.
    if (originOf(authorizationEndpoint) !== asOrigin && !issInCallback) {
      throw new ServiceError(
        502,
        `The login page (${originOf(authorizationEndpoint)}) is on another host than the authorization server `
          + `(${asOrigin}), which does not identify itself in the callback (RFC 9207). ShipIt cannot tell `
          + "which of them issued the sign-in, so it does not continue.",
      );
    }
  } else {
    requireSameOrigin(authorizationEndpoint, asOrigin, "authorization_endpoint");
    requireSameOrigin(tokenEndpoint, asOrigin, "token_endpoint");
    if (registrationEndpoint) {
      requireSameOrigin(registrationEndpoint, asOrigin, "registration_endpoint");
    }
  }

  const codeChallengeMethods = stringsField(asMeta, "code_challenge_methods_supported");
  // The OAuth flow always sends S256. The MCP specification refuses a server that does not state it.
  if ((anyServer || codeChallengeMethods.length > 0) && !codeChallengeMethods.includes("S256")) {
    throw new ServiceError(
      502,
      "Authorization server doesn't support S256 PKCE (required by ShipIt)",
    );
  }

  const value: DiscoveredOAuthMetadata = {
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    codeChallengeMethods,
    ...(issuer ? { issuer } : {}),
    resource,
    scopes: challengeScopes ?? stringsField(prMeta, "scopes_supported"),
    tokenAuthMethods: stringsField(asMeta, "token_endpoint_auth_methods_supported"),
    issInCallback,
  };
  if (!anyServer) discoveryCache.set(opts.mcpUrl, { value, expiresAt: now + DISCOVERY_TTL_MS });
  return value;
}

/** ShipIt is a public client with PKCE; a secret is used only where the server has no other way. */
export function chooseTokenAuthMethod(supported: readonly string[]): McpOAuthTokenAuthMethod {
  if (supported.length === 0 || supported.includes("none")) return "none";
  return supported.includes("client_secret_post") ? "client_secret_post" : "client_secret_basic";
}

async function fetchProtectedResource(
  mcpUrl: string,
  mcpOrigin: string,
  f: typeof fetch,
  anyServer: boolean,
): Promise<{ prMeta: Record<string, unknown>; challengeScopes?: string[] }> {
  const challenge = await probeWwwAuthenticate(mcpUrl, f);
  const scope = challenge ? parseChallengeParam(challenge, "scope") : undefined;
  const challengeScopes = scope?.split(/\s+/).filter(Boolean);
  const scopes = challengeScopes && challengeScopes.length > 0 ? { challengeScopes } : {};

  // An advertised resource_metadata URL takes precedence over well-known paths.
  const headerUrl = challenge ? parseResourceMetadata(challenge) : undefined;
  if (headerUrl) {
    requireSameOrigin(headerUrl, mcpOrigin, "resource_metadata");
    return { prMeta: await fetchJson(f, headerUrl, "protected-resource metadata"), ...scopes };
  }
  for (const url of [
    `${mcpOrigin}/.well-known/oauth-protected-resource${pathSuffix(mcpUrl)}`,
    `${mcpOrigin}/.well-known/oauth-protected-resource`,
  ]) {
    const prMeta = await tryFetchJson(f, url);
    if (prMeta) return { prMeta, ...scopes };
  }
  // A server of the 2025-03-26 MCP specification is its own authorization server.
  if (anyServer && await tryFetchJson(f, buildWellKnown(mcpOrigin, "oauth-authorization-server"))) {
    return { prMeta: { resource: mcpUrl, authorization_servers: [mcpOrigin] }, ...scopes };
  }
  throw new ServiceError(
    502,
    anyServer
      ? "This server did not ask for OAuth sign-in: it published no protected-resource metadata"
      : "Couldn't discover OAuth configuration: no WWW-Authenticate challenge and no protected-resource metadata at the well-known paths",
  );
}

async function probeWwwAuthenticate(
  mcpUrl: string,
  f: typeof fetch,
): Promise<string | undefined> {
  try {
    const res = await f(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 0 }),
      redirect: "manual",
      signal: AbortSignal.timeout(DISCOVERY_FETCH_TIMEOUT_MS),
    });
    void res.body?.cancel().catch(() => undefined);
    return res.headers.get("www-authenticate") ?? undefined;
  } catch {
    return undefined;
  }
}

async function fetchAuthServerMetadata(
  f: typeof fetch,
  issuer: string,
): Promise<Record<string, unknown>> {
  const candidates = [...new Set([
    buildWellKnown(issuer, "oauth-authorization-server"),
    buildWellKnown(issuer, "openid-configuration"),
    // OpenID Connect Discovery appends to the issuer's path.
    `${trimSlash(issuer)}/.well-known/openid-configuration`,
  ])];
  let lastError = "";
  for (const url of candidates) {
    try {
      return await fetchJson(f, url, "authorization-server metadata");
    } catch (err) {
      lastError = getErrorMessage(err);
    }
  }
  throw new ServiceError(
    502,
    `Couldn't discover OAuth configuration: ${lastError || "authorization-server metadata unreachable"}`,
  );
}

export function parseResourceMetadata(header: string): string | undefined {
  return parseChallengeParam(header, "resource_metadata");
}

function parseChallengeParam(header: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(?:"([^"]*)"|([^\\s,]+))`, "i").exec(header);
  return m ? (m[1] ?? m[2]) || undefined : undefined;
}

// RFC 8414 places the well-known segment before the issuer's path.
export function buildWellKnown(issuer: string, segment: string): string {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/$/, "");
  if (path === "" || path === "/") {
    return `${u.origin}/.well-known/${segment}`;
  }
  return `${u.origin}/.well-known/${segment}${path}`;
}

function pathSuffix(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/$/, "");
    return path === "/" ? "" : path;
  } catch {
    return "";
  }
}

function originOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

function requireSameOrigin(url: string, expectedOrigin: string, label: string): void {
  const origin = originOf(url);
  if (!origin) {
    throw new ServiceError(502, `Discovered ${label} URL is not a valid HTTPS URL`);
  }
  if (origin !== expectedOrigin) {
    throw new ServiceError(
      502,
      `Discovered ${label} origin (${origin}) does not match expected origin (${expectedOrigin})`,
    );
  }
}

async function fetchJson(
  f: typeof fetch,
  url: string,
  label: string,
): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await f(url, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(DISCOVERY_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ServiceError(502, `Couldn't fetch ${label}: ${getErrorMessage(err)}`);
  }
  if (!res.ok) {
    throw new ServiceError(502, `Couldn't fetch ${label}: ${url} returned ${res.status}`);
  }
  const parsed = await readJsonObject(res);
  if (!parsed) throw new ServiceError(502, `${label} returned a non-object body`);
  return parsed;
}

async function tryFetchJson(f: typeof fetch, url: string): Promise<Record<string, unknown> | null> {
  try {
    return await fetchJson(f, url, "metadata");
  } catch {
    return null;
  }
}

/**
 * RFC 9728: the metadata must be about the server the user added, or one server could
 * have the user sign in for another one's resource.
 */
function requireResourceCovers(resource: string, mcpUrl: string): void {
  const covers = ((): boolean => {
    try {
      const r = new URL(resource);
      const u = new URL(mcpUrl);
      const base = trimSlash(r.pathname);
      return r.origin === u.origin && (trimSlash(u.pathname) === base || u.pathname.startsWith(`${base}/`));
    } catch {
      return false;
    }
  })();
  if (!covers) {
    throw new ServiceError(502, `The server's metadata is about another resource (${resource}) than ${mcpUrl}`);
  }
}

function trimSlash(s: string): string {
  return s.replace(/\/$/, "");
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" ? v : undefined;
}

function stringsField(obj: Record<string, unknown>, key: string): string[] {
  const v = obj[key];
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
}
