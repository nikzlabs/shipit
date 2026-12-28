import crypto from "node:crypto";
import type { CredentialStore } from "../credential-store.js";
import type {
  McpServerConfig,
  McpStdioServerConfig,
  McpHttpServerConfig,
} from "../../shared/types/mcp-types.js";
import { serverOAuthSource } from "../mcp-oauth-providers.js";
import { isLocalRuntime } from "../local-agent-credentials.js";
import { secretKeysReferencedIn } from "../../shared/mcp-placeholders.js";
import { ServiceError } from "./types.js";

export const MAX_ENABLED_MCP_SERVERS = 10;

const RESERVED_NAMES = new Set(["playwright", "shipit"]);

// Names become part of mcp__<name>__<KEY> environment keys, so exclude hyphens.
const NAME_RE = /^[a-z][a-z0-9]*$/;

const SHELL_METACHAR_RE = /[;&|`$(){}<>\n\r]/;

export function listMcpServers(credentialStore: CredentialStore): McpServerConfig[] {
  return Object.values(credentialStore.getAllMcpServers()).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

export function validateMcpServerConfig(raw: unknown): McpServerConfig {
  if (!raw || typeof raw !== "object") {
    throw new ServiceError(400, "MCP server config must be an object");
  }
  const cfg = raw as Record<string, unknown>;
  const name = typeof cfg.name === "string" ? cfg.name.trim() : "";
  if (!NAME_RE.test(name)) {
    throw new ServiceError(
      400,
      "MCP server name must be lowercase alphanumeric, starting with a letter (no hyphens)",
    );
  }
  if (RESERVED_NAMES.has(name)) {
    throw new ServiceError(400, `"${name}" is a reserved MCP server name`);
  }
  const enabled = cfg.enabled === undefined ? true : Boolean(cfg.enabled);

  if (cfg.type === "stdio") {
    const command = typeof cfg.command === "string" ? cfg.command.trim() : "";
    if (!command) {
      throw new ServiceError(400, "stdio MCP server requires a command");
    }
    if (SHELL_METACHAR_RE.test(command)) {
      throw new ServiceError(400, "MCP server command must not contain shell metacharacters");
    }
    const args = validateStringArray(cfg.args, "args");
    const env = validateStringRecord(cfg.env, "env");
    const npmPackage =
      typeof cfg.npmPackage === "string" ? cfg.npmPackage.trim() || undefined : undefined;
    const out: McpStdioServerConfig = { name, type: "stdio", command, enabled };
    if (args) out.args = args;
    if (env) out.env = env;
    if (npmPackage) out.npmPackage = npmPackage;
    return out;
  }

  if (cfg.type === "http") {
    const url = typeof cfg.url === "string" ? cfg.url.trim() : "";
    if (!url) {
      throw new ServiceError(400, "http MCP server requires a url");
    }
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("bad protocol");
      }
    } catch {
      throw new ServiceError(400, "http MCP server url must be a valid http(s) URL");
    }
    const headers = validateStringRecord(cfg.headers, "headers");
    const out: McpHttpServerConfig = { name, type: "http", url, enabled };
    if (cfg.viaShipIt !== undefined && typeof cfg.viaShipIt !== "boolean") {
      throw new ServiceError(400, "MCP server viaShipIt must be true or false");
    }
    if (cfg.viaShipIt === true) {
      if (headers && Object.keys(headers).length > 0) {
        throw new ServiceError(400, "A server that ShipIt calls takes no headers: ShipIt sends a key it makes itself");
      }
      const { username, password } = new URL(url);
      if (username || password) {
        throw new ServiceError(400, "The url of a server that ShipIt calls must not contain a user name or password");
      }
      out.viaShipIt = true;
      return out;
    }
    if (headers) out.headers = headers;
    return out;
  }

  throw new ServiceError(400, 'MCP server type must be "stdio" or "http"');
}

function validateStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new ServiceError(400, `MCP server ${field} must be an array of strings`);
  }
  return value as string[];
}

function validateStringRecord(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ServiceError(400, `MCP server ${field} must be an object`);
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "string") {
      throw new ServiceError(400, `MCP server ${field}.${k} must be a string`);
    }
  }
  return value as Record<string, string>;
}

function validateMcpSecrets(
  serverName: string,
  raw: unknown,
): Record<string, string> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ServiceError(400, "secrets must be an object");
  }
  const prefix = `mcp__${serverName}__`;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string") {
      throw new ServiceError(400, `Secret ${k} must be a string`);
    }
    if (!k.startsWith(prefix) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new ServiceError(
        400,
        `Secret key ${k} must be in the "${prefix}" namespace and a valid env var identifier`,
      );
    }
    out[k] = v;
  }
  return out;
}

function requireEnabledCapacity(credentialStore: CredentialStore, excludeName?: string): void {
  const enabled = Object.values(credentialStore.getAllMcpServers()).filter(
    (s) => s.enabled && s.name !== excludeName,
  ).length;
  if (enabled + 1 > MAX_ENABLED_MCP_SERVERS) {
    throw new ServiceError(400, `Cannot enable more than ${MAX_ENABLED_MCP_SERVERS} MCP servers at once`);
  }
}

const isViaShipIt = (config: McpServerConfig): boolean => config.type === "http" && config.viaShipIt === true;

/** docs/358-private-mcp-servers. ShipIt makes the key, so no session can have seen it before. */
export function renewMcpRelayKey(credentialStore: CredentialStore, id: string): string {
  const server = credentialStore.getMcpServer(id);
  if (!server) throw new ServiceError(404, `MCP server "${id}" not found`);
  if (!isViaShipIt(server)) throw new ServiceError(400, `ShipIt does not call the MCP server "${id}" itself`);
  const key = newRelayKey();
  credentialStore.setMcpRelayKey(id, key);
  return key;
}

const newRelayKey = (): string => crypto.randomBytes(32).toString("base64url");

/** Local mode has no session worker to pass a call on (docs/358). */
export function requireRelaySupported(config: McpServerConfig): void {
  if (isViaShipIt(config) && isLocalRuntime()) {
    throw new ServiceError(400, "ShipIt cannot call an MCP server for its sessions in local mode");
  }
}

export function addMcpServer(
  credentialStore: CredentialStore,
  rawConfig: unknown,
  rawSecrets: unknown,
): McpServerConfig {
  const config = validateMcpServerConfig(rawConfig);
  if (credentialStore.getMcpServer(config.name)) {
    throw new ServiceError(409, `An MCP server named "${config.name}" already exists`);
  }
  requireRelaySupported(config);
  const secrets = validateMcpSecrets(config.name, rawSecrets);
  if (isViaShipIt(config) && Object.keys(secrets).length > 0) {
    throw new ServiceError(400, "A server that ShipIt calls takes no secrets: ShipIt sends a key it makes itself");
  }
  if (config.enabled) requireEnabledCapacity(credentialStore);
  credentialStore.deleteMcpOAuthTokens(serverOAuthSource(config.name));
  if (isViaShipIt(config)) credentialStore.setRelayedMcpServer(config, newRelayKey());
  else credentialStore.setMcpServer(config.name, config);
  for (const [k, v] of Object.entries(secrets)) {
    credentialStore.setMcpSecret(k, v);
  }
  return config;
}

/**
 * The keys under `prefix` that this config's `$secret:` references point at.
 * Every string in the config is scanned, not just the `env` / `headers` bag: a
 * reference also resolves inside `args` (`session/mcp-resolve.ts`), and a
 * reference missed here is a credential deleted as unreferenced.
 */
function referencedSecretKeys(config: McpServerConfig, prefix: string): string[] {
  return configStrings(config)
    .flatMap((value) => secretKeysReferencedIn(value))
    .filter((key) => key.startsWith(prefix));
}

function configStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(configStrings);
  if (value && typeof value === "object") return Object.values(value).flatMap(configStrings);
  return [];
}

function mapConfigStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return (value as unknown[]).map((v) => mapConfigStrings(v, fn));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, mapConfigStrings(v, fn)]),
    );
  }
  return value;
}

/**
 * A renamed server's own references follow it. The caller is not required to
 * rewrite them — the edit form cannot rewrite the ones in `args` at all — and a
 * reference left under the old name would be read as unreferenced and cleared.
 * References into *another* server's namespace are left alone.
 */
function renameOwnReferences(config: McpServerConfig, oldName: string): McpServerConfig {
  const from = `$secret:mcp__${oldName}__`;
  const to = `$secret:mcp__${config.name}__`;
  return mapConfigStrings(config, (s) => s.replaceAll(from, () => to)) as McpServerConfig;
}

/**
 * Keeps the secrets the new config references plus those submitted, and reports the rest as cleared,
 * except a key another server still references.
 * A value comes from the submitted secrets, else from the old name's key, else from the stored key.
 * The old name counts because the edit form shows stored values only as "(unchanged)" and submits
 * none, so a rename would lose them (planning#565).
 */
function reconcileSecrets(
  credentialStore: CredentialStore,
  oldName: string,
  config: McpServerConfig,
  secrets: Record<string, string>,
): { keep: Map<string, string>; cleared: string[] } {
  const oldPrefix = `mcp__${oldName}__`;
  const newPrefix = `mcp__${config.name}__`;
  const env = credentialStore.getAllAgentEnv();

  const keep = new Map<string, string>();
  for (const key of new Set([
    ...referencedSecretKeys(config, newPrefix),
    ...Object.keys(secrets),
  ])) {
    // An explicitly submitted empty value clears the secret rather than carrying one.
    const value =
      key in secrets ? secrets[key] : env[oldPrefix + key.slice(newPrefix.length)] ?? env[key];
    if (value) keep.set(key, value);
  }

  // A key another server references is cleared only by an explicit empty value.
  const usedElsewhere = new Set(
    Object.values(credentialStore.getAllMcpServers())
      .filter((s) => s.name !== oldName && s.name !== config.name)
      .flatMap((s) => configStrings(s).flatMap(secretKeysReferencedIn)),
  );

  const cleared = Object.keys(env).filter(
    (key) =>
      (key.startsWith(oldPrefix) || key.startsWith(newPrefix))
      && !keep.has(key)
      && (!usedElsewhere.has(key) || key in secrets),
  );
  return { keep, cleared };
}

export function authorizationHeaderOf(server: McpServerConfig): string | undefined {
  if (server.type !== "http") return undefined;
  return Object.entries(server.headers ?? {})
    .find(([name]) => name.trim().toLowerCase() === "authorization")?.[1];
}

/**
 * docs/344-mcp-server-sign-in req 6. A sign-in is for one URL: it follows a rename, and ends
 * when the URL changes or the user gives the server an Authorization header instead.
 */
function reconcileSignIn(credentialStore: CredentialStore, oldName: string, config: McpServerConfig): void {
  const oldSource = serverOAuthSource(oldName);
  const newSource = serverOAuthSource(config.name);
  const tokens = credentialStore.getMcpOAuthTokens(oldSource);
  if (oldSource !== newSource) credentialStore.deleteMcpOAuthTokens(newSource);
  const keep = tokens?.server !== undefined
    && config.type === "http"
    && config.url === tokens.server.url
    && authorizationHeaderOf(config) === undefined;
  if (keep && oldSource === newSource) return;
  credentialStore.deleteMcpOAuthTokens(oldSource);
  if (keep) credentialStore.setMcpOAuthTokens(newSource, tokens);
}

/** Push clearedSecretKeys to the worker as empty strings to remove stale environment values. */
export function updateMcpServer(
  credentialStore: CredentialStore,
  id: string,
  rawConfig: unknown,
  rawSecrets: unknown,
): { config: McpServerConfig; clearedSecretKeys: string[] } {
  const existing = credentialStore.getMcpServer(id);
  if (!existing) {
    throw new ServiceError(404, `MCP server "${id}" not found`);
  }
  const validated = validateMcpServerConfig(rawConfig);
  if (isViaShipIt(validated) !== isViaShipIt(existing)) {
    throw new ServiceError(400, "Whether ShipIt calls the server is chosen when it is added. Delete it and add it again to change that");
  }
  const isRename = validated.name !== id;
  if (isRename && credentialStore.getMcpServer(validated.name)) {
    throw new ServiceError(409, `An MCP server named "${validated.name}" already exists`);
  }
  const config = isRename ? renameOwnReferences(validated, id) : validated;
  const secrets = validateMcpSecrets(config.name, rawSecrets);
  if (isViaShipIt(config) && Object.keys(secrets).length > 0) {
    throw new ServiceError(400, "A server that ShipIt calls takes no secrets: ShipIt sends a key it makes itself");
  }

  if (config.enabled) requireEnabledCapacity(credentialStore, id);

  const { keep, cleared } = reconcileSecrets(credentialStore, id, config, secrets);
  reconcileSignIn(credentialStore, id, config);
  if (isViaShipIt(config)) {
    credentialStore.setRelayedMcpServer(config, credentialStore.getMcpRelayKey(id), id);
    return { config, clearedSecretKeys: cleared };
  }
  if (isRename) credentialStore.deleteMcpServer(id);
  for (const key of cleared) {
    credentialStore.deleteMcpSecret(key);
  }

  credentialStore.setMcpServer(config.name, config);
  for (const [k, v] of keep) {
    credentialStore.setMcpSecret(k, v);
  }
  return { config, clearedSecretKeys: cleared };
}

/**
 * Not {@link updateMcpServer}: that would clear stored secrets the config does not reference,
 * which {@link addMcpServer} accepts (docs/299-agent-settings-access).
 */
export function setMcpServerEnabled(
  credentialStore: CredentialStore,
  id: string,
  enabled: boolean,
): McpServerConfig {
  const existing = credentialStore.getMcpServer(id);
  if (!existing) {
    throw new ServiceError(404, `MCP server "${id}" not found`);
  }
  if (enabled) requireEnabledCapacity(credentialStore, id);
  const config: McpServerConfig = { ...existing, enabled };
  credentialStore.setMcpServer(id, config);
  return config;
}

export function removeMcpServer(
  credentialStore: CredentialStore,
  id: string,
): { clearedSecretKeys: string[] } {
  if (!credentialStore.getMcpServer(id)) {
    throw new ServiceError(404, `MCP server "${id}" not found`);
  }
  const prefix = `mcp__${id}__`;
  const clearedSecretKeys = Object.keys(credentialStore.getAllAgentEnv()).filter((k) =>
    k.startsWith(prefix),
  );
  // First: a failed write then leaves a server to sign in to again, not tokens without a server.
  credentialStore.deleteMcpOAuthTokens(serverOAuthSource(id));
  credentialStore.deleteMcpServer(id);
  credentialStore.deleteMcpSecretsForServer(id);
  return { clearedSecretKeys };
}
