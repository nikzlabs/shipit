// Stored by name (record[name].name === name); transported as arrays. Secrets stay separate.
export interface McpStdioServerConfig {
  name: string;
  type: "stdio";
  command: string;
  args?: string[];
  /** May contain $secret:<agentEnv-key> placeholders, resolved in the worker. */
  env?: Record<string, string>;
  npmPackage?: string;
  enabled: boolean;
}

export interface McpHttpServerConfig {
  name: string;
  type: "http";
  url: string;
  /** $secret: placeholders are substring-substituted, including within Bearer values. */
  headers?: Record<string, string>;
  /**
   * docs/358-private-mcp-servers — the orchestrator calls this server for the session, with a
   * key of its own (`CredentialStore.getMcpRelayKey`). Set when the server is added, never later.
   */
  viaShipIt?: true;
  enabled: boolean;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

/** docs/327 — an MCP server on a Compose service of the session, given to the agent through a stdio proxy. */
export interface ServiceMcpServer {
  name: string;
  url: string;
}

export type McpServerState = "loaded" | "failed" | "crashed" | "disabled";

export interface McpServerStatus {
  name: string;
  state: McpServerState;
  reason?: string;
}

export interface McpTool {
  name: string;
  description?: string;
}

export type McpTestResult =
  | { ok: true; tools: McpTool[] }
  | { ok: false; error: string };

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms; absent means no expiry. */
  expiresAt?: number;
  tokenType?: string;
  scope?: string;
  clientId?: string;
  clientSecret?: string;
  obtainedAt?: string;
  /** Where a refresh goes. Absent on a provider connection older than docs/344. */
  tokenEndpoint?: string;
  tokenAuthMethod?: McpOAuthTokenAuthMethod;
  /** The issuer rejected the refresh token, so only a new sign-in helps. */
  reconnectRequired?: boolean;
  /** When the user signed in; unlike `obtainedAt`, a refresh keeps it. */
  connectedAt?: string;
  /** Set for a hand-added server (docs/344), and absent for a registered provider. */
  server?: McpServerGrantBinding;
}

export type McpOAuthTokenAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

/** What a hand-added server's sign-in was issued for. */
export interface McpServerGrantBinding {
  /** The server URL the user signed in for; the token goes to this URL only. */
  url: string;
  issuer: string;
  /** RFC 8707, sent on every token request. */
  resource: string;
  /** The client is registered with this callback, so another one needs a new client. */
  redirectUri: string;
}

/** A hand-added server's sign-in as the settings row shows it. No token material. */
export interface McpServerSignIn {
  connected: boolean;
  needsReconnect: boolean;
  issuer: string;
}

/** Separate from tokens: registration alone must not report a connected account. */
export interface McpOAuthRegisteredClient {
  clientId: string;
  clientSecret?: string;
  registeredAt: number;
  /** A record without it predates #3439 and is registered again. */
  redirectUri?: string;
}

export interface McpOAuthProviderConfig {
  /** Matches [a-z][a-z0-9_]* for conversion to an MCP_PLATFORM_* variable. */
  id: string;
  label: string;
  description?: string;
  /** Fallback when discovery fails. */
  authorizationEndpoint: string;
  /** Refresh uses this directly; it must name the MCP authorization server. */
  tokenEndpoint: string;
  registrationEndpoint?: string;
  clientIdEnv?: string;
  clientSecretEnv?: string;
  scopes: string[];
  mcpUrl: string;
  defaultServerName: string;
}

export interface McpOAuthStatus {
  source: string;
  connected: boolean;
  /** Absent when not connected. */
  needsReconnect?: boolean;
  expiresAt?: number;
  obtainedAt?: string;
  scope?: string;
}
