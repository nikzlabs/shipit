import type {
  AgentProcess,
  AgentRunParams,
  AgentMcpBridge,
  AgentMcpWriteResult,
  McpServerConfig,
} from "./agents/agent-process.js";
import { resolveBridge } from "./mcp-bridge-paths.js";
import { credentialLookupEnv } from "../shared/held-credentials.js";
import { substituteMcpPlaceholders } from "../shared/mcp-placeholders.js";
import type { McpHttpServerConfig, ServiceMcpServer } from "../shared/types/mcp-types.js";
import { bridgeHeaderEnvPrefix } from "../shared/mcp-bridge-headers.js";
import type { WorkerSSEEvent } from "./sse-broadcaster.js";

/** The other headers go through env, so that no value is in the process list. */
export function signedInEntry(
  server: McpHttpServerConfig,
  bridge: AgentMcpBridge,
  workerUrl: string,
): McpServerConfig {
  const prefix = bridgeHeaderEnvPrefix(server.name);
  const headers = Object.entries(server.headers ?? {})
    .filter(([name]) => name.trim().toLowerCase() !== "authorization");
  return {
    name: server.name,
    type: "stdio",
    command: bridge.tsxBin,
    args: [bridge.bridgePath, server.name, server.url, workerUrl],
    ...(headers.length > 0
      ? { env: Object.fromEntries(headers.map(([name, value], i) => [`${prefix}${i}`, `${name}: ${value}`])) }
      : {}),
    enabled: true,
  };
}

export interface McpConfigDeps {
  broadcast: (event: WorkerSSEEvent) => void;
}

export class McpConfigController {
  constructor(private readonly deps: McpConfigDeps) {}

  invokeAgentMcpWriter(
    agent: AgentProcess,
    params?: AgentRunParams,
  ): AgentMcpWriteResult {
    return agent.writeMcpConfig({
      servers: params?.mcpServers ?? [],
      shipitBridge: this.shipitBridgePaths(),
      sessionStatusCard: params?.sessionStatusCard === true,
      onServerFailed: (name, reason) => {
        this.deps.broadcast({
          type: "mcp_server_status",
          data: { name, state: "failed", reason },
        });
      },
    });
  }

  shipitBridgePaths(): AgentMcpBridge | null {
    return resolveBridge("mcp-shipit-bridge");
  }

  /**
   * docs/344-mcp-server-sign-in — a signed-in HTTP server becomes a stdio entry for its
   * bridge, which adds a current token to each request. A header the agent holds would be
   * the one of its start, and an access token can expire within a turn.
   */
  withSignedInMcpServers(params: AgentRunParams): AgentRunParams {
    const names = new Set(params.signedInMcpServers ?? []);
    if (names.size === 0) return params;
    const bridge = resolveBridge("mcp-oauth-bridge");
    const workerUrl = `http://127.0.0.1:${process.env.WORKER_PORT || "9100"}`;
    return {
      ...params,
      mcpServers: (params.mcpServers ?? []).flatMap((server): McpServerConfig[] => {
        if (server.type !== "http" || !names.has(server.name)) return [server];
        if (!bridge) {
          const reason = "ShipIt's MCP sign-in bridge is missing from this session image";
          this.deps.broadcast({ type: "mcp_server_status", data: { name: server.name, state: "failed", reason } });
          return [];
        }
        return [signedInEntry(server, bridge, workerUrl)];
      }),
    };
  }

  /**
   * docs/327 — each declared server becomes an ordinary stdio entry, so every
   * adapter writes it, and Claude's allowlist covers it, as for an account server.
   */
  withServiceMcpServers(params: AgentRunParams): AgentRunParams {
    const declared = params.serviceMcpServers ?? [];
    if (declared.length === 0) return params;
    const entries = this.serviceMcpEntries(declared);
    if (!entries) {
      for (const server of declared) {
        this.deps.broadcast({
          type: "mcp_server_status",
          data: { name: server.name, state: "failed", reason: "ShipIt's MCP service proxy is missing from this session image" },
        });
      }
      return params;
    }
    const names = new Set(declared.map((s) => s.name.toLowerCase()));
    return {
      ...params,
      mcpServers: [
        ...(params.mcpServers ?? []).filter((s) => !names.has(s.name.toLowerCase())),
        ...entries,
      ],
    };
  }

  /** Null when this image has no proxy bundle. */
  serviceMcpEntries(declared: readonly ServiceMcpServer[]): McpServerConfig[] | null {
    const proxy = this.serviceProxyPaths();
    if (!proxy) return null;
    return declared.map((server) => ({
      name: server.name,
      type: "stdio",
      command: proxy.tsxBin,
      // An argument, not env: Codex sets an MCP child's env for the whole process.
      args: [proxy.bridgePath, server.url],
      enabled: true,
    }));
  }

  serviceProxyPaths(): AgentMcpBridge | null {
    return resolveBridge("mcp-service-proxy");
  }

  // Use the adapter's placeholder rules so the connectivity test sends the same credentials.
  resolveMcpServerConfig(
    server: McpServerConfig,
  ): { ok: true; config: McpServerConfig } | { ok: false; error: string } {
    const missing: string[] = [];
    const lookup = credentialLookupEnv();
    const subst = (value: string): string =>
      substituteMcpPlaceholders(value, lookup, missing);
    const substRecord = (rec?: Record<string, string>): Record<string, string> | undefined => {
      if (!rec) return undefined;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(rec)) out[k] = subst(v);
      return out;
    };

    let config: McpServerConfig;
    if (server.type === "stdio") {
      config = {
        ...server,
        ...(server.args ? { args: server.args.map(subst) } : {}),
        ...(server.env ? { env: substRecord(server.env) } : {}),
      };
    } else {
      config = {
        ...server,
        ...(server.headers ? { headers: substRecord(server.headers) } : {}),
      };
    }
    if (missing.length > 0) {
      return { ok: false, error: `missing secret: ${[...new Set(missing)].join(", ")}` };
    }
    return { ok: true, config };
  }
}
