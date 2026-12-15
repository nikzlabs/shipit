import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { ClaudeAdapter } from "./adapter.js";
import type { AgentMcpBridge, McpServerConfig } from "../agent-process.js";

describe("ClaudeAdapter.writeMcpConfig (docs/155 hair 10, planning#130)", () => {
  let adapter: ClaudeAdapter;
  let onServerFailed: ReturnType<typeof vi.fn<(name: string, reason: string) => void>>;
  const writtenPaths: string[] = [];
  const shipitBridge: AgentMcpBridge = {
    tsxBin: "/opt/node",
    bridgePath: "/opt/dist/mcp-bridges/mcp-shipit-bridge.js",
  };

  beforeEach(() => {
    adapter = new ClaudeAdapter(new EventEmitter() as never);
    onServerFailed = vi.fn<(name: string, reason: string) => void>();
  });

  afterEach(() => {
    for (const p of writtenPaths) {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
    writtenPaths.length = 0;
  });

  function write(servers: McpServerConfig[] = [], bridge: AgentMcpBridge | null = shipitBridge): {
    config: Record<string, unknown>;
    cleanup?: () => void;
  } {
    const result = adapter.writeMcpConfig({
      servers,
      shipitBridge: bridge,
      onServerFailed,
    });
    if (!result.mcpConfigPath) throw new Error("expected mcpConfigPath");
    writtenPaths.push(result.mcpConfigPath);
    const raw = fs.readFileSync(result.mcpConfigPath, "utf-8");
    return { config: JSON.parse(raw) as Record<string, unknown>, cleanup: result.cleanup };
  }

  it("always emits the built-in playwright server", () => {
    const { config } = write();
    const servers = config.mcpServers as Record<string, unknown>;
    expect(servers.playwright).toBeDefined();
  });

  it("registers ONE consolidated shipit server selecting Claude's tool subset", () => {
    const { config } = write();
    const servers = config.mcpServers as Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    expect(servers["shipit-review"]).toBeUndefined();
    expect(servers["shipit-present"]).toBeUndefined();
    expect(servers["shipit-permission"]).toBeUndefined();
    expect(servers.shipit).toEqual({
      command: shipitBridge.tsxBin,
      args: [shipitBridge.bridgePath],
      env: { SHIPIT_MCP_TOOLS: "present,unpresent,voice,bug,permission,propose_actions,propose_repo_session,propose_session_message" },
    });
  });

  it("offers session_status instead of propose_actions while the card setting is on (docs/303 req 21)", () => {
    const result = adapter.writeMcpConfig({
      servers: [],
      shipitBridge,
      sessionStatusCard: true,
      onServerFailed,
    });
    writtenPaths.push(result.mcpConfigPath!);
    const config = JSON.parse(fs.readFileSync(result.mcpConfigPath!, "utf-8")) as {
      mcpServers: Record<string, { env: Record<string, string> }>;
    };
    expect(config.mcpServers.shipit.env.SHIPIT_MCP_TOOLS)
      .toBe("present,unpresent,voice,bug,permission,session_status,propose_repo_session,propose_session_message");
  });

  it("omits the shipit server when no bridge is available", () => {
    const { config } = write([], null);
    const servers = config.mcpServers as Record<string, unknown>;
    expect(servers.shipit).toBeUndefined();
  });

  it("substitutes $secret: placeholders against process.env", () => {
    process.env.mcp__linear__LINEAR_API_KEY = "lin_secret";
    try {
      const { config } = write([{
        name: "linear",
        type: "stdio",
        command: "npx",
        args: ["-y", "@linear/mcp-server"],
        env: { LINEAR_API_KEY: "$secret:mcp__linear__LINEAR_API_KEY" },
        enabled: true,
      }]);
      const servers = config.mcpServers as Record<string, { env: Record<string, string> }>;
      expect(servers.linear.env).toEqual({ LINEAR_API_KEY: "lin_secret" });
    } finally {
      delete process.env.mcp__linear__LINEAR_API_KEY;
    }
  });

  it("drops servers with missing secrets and reports them via onServerFailed", () => {
    const { config } = write([{
      name: "linear",
      type: "stdio",
      command: "linear-mcp",
      env: { LINEAR_API_KEY: "$secret:MISSING_KEY" },
      enabled: true,
    }]);
    const servers = config.mcpServers as Record<string, unknown>;
    expect(servers.linear).toBeUndefined();
    expect(onServerFailed).toHaveBeenCalledWith(
      "linear",
      expect.stringContaining("MISSING_KEY"),
    );
  });

  it("returns a cleanup that unlinks the per-turn config file", () => {
    const result = adapter.writeMcpConfig({
      servers: [],
      shipitBridge,
      onServerFailed,
    });
    expect(result.mcpConfigPath).toBeDefined();
    expect(fs.existsSync(result.mcpConfigPath!)).toBe(true);
    result.cleanup?.();
    expect(fs.existsSync(result.mcpConfigPath!)).toBe(false);
  });
});
