import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { AgentProcess, AgentRunParams } from "../shared/types/agent-types.js";
import type {
  AgentMcpWriteContext,
  AgentMcpWriteResult,
} from "../shared/types/agent-types.js";
import type { McpServerConfig } from "../shared/types/mcp-types.js";
import type { CredentialRoute } from "../shared/types.js";
import type { AccountAgentEnvSource } from "./session-agent-env.js";
import { readCredential } from "../shared/held-credentials.js";
import { applyLocalMcp, localMcpSpawnEnv } from "./local-agent-mcp.js";

function credentialStore(
  agentEnv: Record<string, string> = {},
  mcpOAuth: Record<string, { accessToken: string }> = {},
  credentialRoutes: CredentialRoute[] = [],
  secrets: Record<string, string> = {},
): AccountAgentEnvSource {
  return {
    getAllAgentEnv: () => ({ ...agentEnv }),
    getAllMcpOAuthTokens: () => mcpOAuth as never,
    listCredentialRoutes: () => credentialRoutes.map((r) => ({ ...r })),
    getCredentialSecret: (routeId: string) => secrets[routeId],
  };
}

interface FakeAgent extends AgentProcess {
  writeCtx: AgentMcpWriteContext | null;
  runParams: AgentRunParams | null;
  envAtWrite: Record<string, string | undefined>;
  envAtRun: Record<string, string | undefined>;
}

function fakeAgent(
  result: AgentMcpWriteResult | (() => AgentMcpWriteResult) = {},
  watchKeys: string[] = [],
): FakeAgent {
  const snapshot = () =>
    Object.fromEntries(watchKeys.map((k) => [k, readCredential(k)]));
  const agent = new EventEmitter() as unknown as FakeAgent;
  agent.writeCtx = null;
  agent.runParams = null;
  agent.envAtWrite = {};
  agent.envAtRun = {};
  agent.writeMcpConfig = (ctx: AgentMcpWriteContext): AgentMcpWriteResult => {
    agent.writeCtx = ctx;
    agent.envAtWrite = snapshot();
    return typeof result === "function" ? result() : result;
  };
  agent.run = (params: AgentRunParams): void => {
    agent.runParams = params;
    agent.envAtRun = snapshot();
  };
  return agent;
}

const baseParams: AgentRunParams = { prompt: "hi", cwd: "/tmp/s1" };

describe("localMcpSpawnEnv", () => {
  it("is the compose-less worker push payload: agent env + MCP OAuth tokens", () => {
    const env = localMcpSpawnEnv(
      credentialStore(
        { mcp__linear__TOKEN: "sk-1", GITHUB_TOKEN: "gh-1" },
        { notion_oauth: { accessToken: "at-1" } },
      ),
    );
    expect(env).toEqual({
      mcp__linear__TOKEN: "sk-1",
      GITHUB_TOKEN: "gh-1",
      MCP_PLATFORM_NOTION_OAUTH: "at-1",
    });
  });
});

describe("applyLocalMcp", () => {
  it("writes the MCP config before the spawn and threads the path into run", () => {
    const agent = fakeAgent({ mcpConfigPath: "/tmp/mcp-config-1.json" });
    const servers: McpServerConfig[] = [
      { name: "linear", type: "http", url: "https://x", enabled: true } as McpServerConfig,
    ];
    applyLocalMcp(agent, { credentialStore: credentialStore() });

    agent.run({ ...baseParams, mcpServers: servers });

    expect(agent.writeCtx?.servers).toEqual(servers);
    expect(agent.runParams?.mcpConfigPath).toBe("/tmp/mcp-config-1.json");
  });

  it("puts a signed-in server's token in its header, because local mode has no bridge (docs/344)", () => {
    const agent = fakeAgent();
    const url = "https://tunes.example/mcp";
    applyLocalMcp(agent, {
      credentialStore: credentialStore({}, { server_tunes: { accessToken: "at", server: { url } } as never }),
    });
    const server: McpServerConfig = { name: "tunes", type: "http", url, enabled: true };
    agent.run({ ...baseParams, mcpServers: [server], signedInMcpServers: ["tunes"] });
    expect(agent.writeCtx?.servers).toEqual([{ ...server, headers: { Authorization: "Bearer at" } }]);
  });

  it("reports a server that ShipIt calls as failed, because there is no worker (docs/358)", () => {
    const failed: string[] = [];
    const agent = fakeAgent();
    applyLocalMcp(agent, { credentialStore: credentialStore(), onServerFailed: (name) => failed.push(name) });
    agent.run({
      ...baseParams,
      serviceMcpServers: [{ name: "planner", url: "http://127.0.0.1:9100/agent-ops/mcp/relay/planner" }],
    });
    expect(failed).toEqual(["planner"]);
  });

  it("gives a local spawn no `shipit` bridge — its tools are worker transports", () => {
    const agent = fakeAgent();
    applyLocalMcp(agent, { credentialStore: credentialStore() });
    agent.run(baseParams);
    expect(agent.writeCtx?.shipitBridge).toBeNull();
  });

  it("holds the MCP credentials for the placeholder resolution AND the spawn, outside process.env", () => {
    let inProcessEnv: string | undefined = "not-read";
    const agent = fakeAgent(() => {
      inProcessEnv = process.env.mcp__linear__TOKEN;
      return {};
    }, ["mcp__linear__TOKEN", "MCP_PLATFORM_NOTION_OAUTH"]);
    applyLocalMcp(agent, {
      credentialStore: credentialStore(
        { mcp__linear__TOKEN: "sk-1" },
        { notion_oauth: { accessToken: "at-1" } },
      ),
    });

    agent.run(baseParams);

    expect(agent.envAtWrite.mcp__linear__TOKEN).toBe("sk-1");
    expect(agent.envAtRun.mcp__linear__TOKEN).toBe("sk-1");
    expect(agent.envAtRun.MCP_PLATFORM_NOTION_OAUTH).toBe("at-1");
    expect(inProcessEnv).toBeUndefined();
  });

  it("releases the credentials after the spawn and leaves process.env alone", () => {
    process.env.LOCAL_MCP_PREEXISTING = "keep-me";
    try {
      const agent = fakeAgent();
      applyLocalMcp(agent, {
        credentialStore: credentialStore({
          mcp__linear__TOKEN: "sk-1",
          LOCAL_MCP_PREEXISTING: "temporary",
        }),
      });

      agent.run(baseParams);

      expect(readCredential("mcp__linear__TOKEN")).toBeUndefined();
      expect(process.env.LOCAL_MCP_PREEXISTING).toBe("keep-me");
    } finally {
      delete process.env.LOCAL_MCP_PREEXISTING;
    }
  });

  it("applies `runtimeEnv` for the spawn only (Codex env indirection)", () => {
    const toolsBeforeRun = process.env.SHIPIT_MCP_TOOLS;
    const browsersBeforeRun = process.env.PLAYWRIGHT_BROWSERS_PATH;
    const agent = fakeAgent(
      { runtimeEnv: { SHIPIT_MCP_TOOLS: "present", PLAYWRIGHT_BROWSERS_PATH: "/opt/pb" } },
      ["SHIPIT_MCP_TOOLS", "PLAYWRIGHT_BROWSERS_PATH"],
    );
    applyLocalMcp(agent, { credentialStore: credentialStore() });

    agent.run(baseParams);

    expect(agent.envAtRun.SHIPIT_MCP_TOOLS).toBe("present");
    expect(agent.envAtRun.PLAYWRIGHT_BROWSERS_PATH).toBe("/opt/pb");
    expect(process.env.SHIPIT_MCP_TOOLS).toBe(toolsBeforeRun);
    expect(process.env.PLAYWRIGHT_BROWSERS_PATH).toBe(browsersBeforeRun);
  });

  it("registers the config cleanup on the process's `done` event", () => {
    const cleanup = vi.fn();
    const agent = fakeAgent({ mcpConfigPath: "/tmp/c.json", cleanup });
    applyLocalMcp(agent, { credentialStore: credentialStore() });

    agent.run(baseParams);
    expect(cleanup).not.toHaveBeenCalled();

    agent.emit("done", 0);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("forwards a dropped server to the failure reporter", () => {
    const onServerFailed = vi.fn();
    const agent = fakeAgent();
    agent.writeMcpConfig = (ctx: AgentMcpWriteContext): AgentMcpWriteResult => {
      ctx.onServerFailed("linear", "missing secret: mcp__linear__TOKEN");
      return {};
    };
    applyLocalMcp(agent, { credentialStore: credentialStore(), onServerFailed });

    agent.run(baseParams);

    expect(onServerFailed).toHaveBeenCalledWith("linear", "missing secret: mcp__linear__TOKEN");
  });

  it("still spawns — without MCP — when the config write throws", () => {
    const agent = fakeAgent();
    agent.writeMcpConfig = () => {
      throw new Error("EACCES: /tmp");
    };
    applyLocalMcp(agent, { credentialStore: credentialStore() });

    agent.run(baseParams);

    expect(agent.runParams?.prompt).toBe("hi");
    expect(agent.runParams?.mcpConfigPath).toBeUndefined();
  });

  it("preserves every other run param", () => {
    const agent = fakeAgent({ mcpConfigPath: "/tmp/c.json" });
    applyLocalMcp(agent, { credentialStore: credentialStore() });

    agent.run({ ...baseParams, sessionId: "resume-me", model: "opus", useStreaming: true });

    expect(agent.runParams).toMatchObject({
      prompt: "hi",
      cwd: "/tmp/s1",
      sessionId: "resume-me",
      model: "opus",
      useStreaming: true,
      mcpConfigPath: "/tmp/c.json",
    });
  });
});
