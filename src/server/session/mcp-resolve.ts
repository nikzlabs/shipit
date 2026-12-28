
import type { AgentMcpWriteContext, McpServerConfig } from "./agents/agent-process.js";
import { credentialLookupEnv } from "../shared/held-credentials.js";
import { substituteMcpPlaceholders } from "../shared/mcp-placeholders.js";

export interface ResolvedMcpServer {
  type?: "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface McpResolveResult {
  /** Null means a credential is missing; omit this server from the turn. */
  resolved: ResolvedMcpServer | null;
  missing: string[];
}

export function resolveMcpServer(
  server: McpServerConfig,
  env: Record<string, string | undefined> = credentialLookupEnv(),
): McpResolveResult {
  const missing: string[] = [];

  const subst = (value: string): string => substituteMcpPlaceholders(value, env, missing);

  const substRecord = (rec?: Record<string, string>): Record<string, string> | undefined => {
    if (!rec) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec)) out[k] = subst(v);
    return out;
  };

  let resolved: ResolvedMcpServer;
  if (server.type === "stdio") {
    resolved = {
      command: server.command,
      ...(server.args ? { args: server.args.map(subst) } : {}),
      ...(server.env ? { env: substRecord(server.env) } : {}),
    };
  } else {
    resolved = {
      type: "http",
      url: server.url,
      ...(server.headers ? { headers: substRecord(server.headers) } : {}),
    };
  }

  if (missing.length > 0) {
    return { resolved: null, missing: [...new Set(missing)] };
  }
  return { resolved, missing: [] };
}

/** Leaves out a server whose secret is missing, and reports it. */
export function resolveMcpServers(
  ctx: Pick<AgentMcpWriteContext, "servers" | "onServerFailed">,
): { server: McpServerConfig; resolved: ResolvedMcpServer }[] {
  return ctx.servers.flatMap((server) => {
    const { resolved, missing } = resolveMcpServer(server);
    if (resolved) return [{ server, resolved }];
    const reason = `missing secret: ${missing.join(", ")}`;
    console.warn(`[mcp] dropping server "${server.name}": ${reason}`);
    ctx.onServerFailed(server.name, reason);
    return [];
  });
}
