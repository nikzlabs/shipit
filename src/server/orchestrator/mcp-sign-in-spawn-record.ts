import type { CredentialStore } from "./credential-store.js";
import { boundOAuthSource } from "./services/mcp-oauth.js";

/**
 * docs/344-mcp-server-sign-in — the sign-ins each session's agent process started with. A
 * resident process keeps its MCP servers, and one it could not reach at its start stays
 * failed, so a server that is signed in to later needs a new process
 * (`resident-spawn-guard.ts`). A session with no record is left alone.
 */
const spawnedWith = new Map<string, string>();

/** A refresh does not change it: the bridge reads the new token. */
export function mcpSignInKey(
  credentialStore: Pick<CredentialStore, "getAllMcpServers" | "getMcpOAuthTokens">,
): string {
  const signedIn = Object.values(credentialStore.getAllMcpServers()).flatMap((server) => {
    const source = server.enabled ? boundOAuthSource(credentialStore, server) : undefined;
    return source ? [[server.name, credentialStore.getMcpOAuthTokens(source)?.connectedAt ?? ""]] : [];
  });
  return JSON.stringify(signedIn.sort(([a], [b]) => a.localeCompare(b)));
}

export function recordMcpSignInSpawn(sessionId: string, key: string): void {
  spawnedWith.set(sessionId, key);
}

export function mcpSignInSpawnKey(sessionId: string): string | undefined {
  return spawnedWith.get(sessionId);
}

export function forgetMcpSignInSpawn(sessionId: string): void {
  spawnedWith.delete(sessionId);
}
