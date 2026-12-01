/** Unique for each server: Codex sets an MCP child's env for its whole process. */
export function bridgeHeaderEnvPrefix(serverName: string): string {
  return `SHIPIT_MCP_${serverName.toUpperCase()}_HEADER_`;
}
