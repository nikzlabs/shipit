import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexAdapter } from "./adapter.js";
import type { AgentMcpBridge, McpServerConfig } from "../agent-process.js";

describe("CodexAdapter.writeMcpConfig (docs/125, docs/155 hair 10, planning#130)", () => {
  let codexHome: string;
  let adapter: CodexAdapter;
  const prevHome = process.env.CODEX_HOME;
  const shipitBridge: AgentMcpBridge = {
    tsxBin: "/opt/node",
    bridgePath: "/opt/dist/mcp-bridges/mcp-shipit-bridge.js",
  };
  let onServerFailed: ReturnType<typeof vi.fn<(name: string, reason: string) => void>>;

  beforeEach(() => {
    codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
    process.env.CODEX_HOME = codexHome;
    adapter = new CodexAdapter(() => false);
    onServerFailed = vi.fn<(name: string, reason: string) => void>();
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
    fs.rmSync(codexHome, { recursive: true, force: true });
  });

  function write(
    servers: McpServerConfig[] = [],
    bridge: AgentMcpBridge | null = shipitBridge,
  ): Record<string, string> | undefined {
    return adapter.writeMcpConfig({
      servers,
      shipitBridge: bridge,
      onServerFailed,
    }).runtimeEnv;
  }

  const configText = (): string => fs.readFileSync(path.join(codexHome, "config.toml"), "utf-8");

  /** Starts the configured server as Codex does: a base environment plus the variables it names. */
  function launch(server: string, spawnEnv: Record<string, string>): string {
    const block = configText().split(`[mcp_servers.${server}]\n`)[1]!.split("\n\n")[0]!;
    const setting = (key: string): unknown =>
      JSON.parse(new RegExp(`^${key} = (.*)$`, "m").exec(block)?.[1] ?? "[]");
    const names = setting("env_vars") as string[];
    return execFileSync(setting("command") as string, setting("args") as string[], {
      encoding: "utf-8",
      env: { PATH: process.env.PATH, ...Object.fromEntries(names.map((name) => [name, spawnEnv[name]])) },
    });
  }

  it("gives each stdio server its own value of a variable that two servers name", () => {
    const print = "process.stdout.write(JSON.stringify([process.env.API_KEY, process.env['-MODE'], process.argv.slice(1), Object.keys(process.env).filter((k) => k.startsWith('SHIPIT_MCP_'))]))";
    vi.stubEnv("mcp__alpha__API_KEY", "alpha $HOME 'x' \"y\"");
    vi.stubEnv("mcp__beta__API_KEY", "beta");
    try {
      const server = (name: string): McpServerConfig => ({
        name,
        type: "stdio",
        command: process.execPath,
        args: ["-e", print, "--", "an arg", "$HOME"],
        env: { API_KEY: `$secret:mcp__${name}__API_KEY`, "-MODE": name },
        enabled: true,
      });
      const runtimeEnv = write([server("alpha"), server("beta")])!;

      expect(JSON.parse(launch("alpha", runtimeEnv))).toEqual(["alpha $HOME 'x' \"y\"", "alpha", ["an arg", "$HOME"], []]);
      expect(JSON.parse(launch("beta", runtimeEnv))).toEqual(["beta", "beta", ["an arg", "$HOME"], []]);
      // Codex reads its own environment, so a server's variable must not be in it by that name.
      expect(runtimeEnv).not.toHaveProperty("API_KEY");
      expect(configText()).not.toContain("alpha $HOME");
      // An argument of any process is public in the container, so no credential is given to `env`.
      expect(configText()).toContain('export API_KEY=\\"$SHIPIT_MCP_ALPHA_ENV_0\\"');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("always emits the built-in playwright browser server (docs/079)", () => {
    write([], null);
    const cfg = configText();
    expect(cfg).toContain("[mcp_servers.playwright]");
    expect(cfg).toContain("--browser chromium");
  });

  it("starts the playwright server on the image's browser store, not the session's (SHI-#1558, docs/335)", () => {
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", "/session-state/playwright-browsers");
    try {
      const runtimeEnv = write([], null);
      const cfg = configText();
      expect(cfg).toContain("export PLAYWRIGHT_BROWSERS_PATH=/opt/playwright-browsers");
      expect(cfg).not.toContain('env_vars = ["PLAYWRIGHT_BROWSERS_PATH"]');
      expect(runtimeEnv?.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("appends a single managed [mcp_servers.shipit] block selecting Codex's tool subset", () => {
    const runtimeEnv = write();
    const cfg = configText();
    expect(cfg.match(/^\[mcp_servers\.shipit[^\]]*\]/gm)).toEqual(["[mcp_servers.shipit]"]);
    expect(cfg).toContain("mcp-shipit-bridge.js");
    expect(cfg).toMatch(/command = ".+node"/);
    expect(cfg).toContain('env_vars = ["SHIPIT_MCP_TOOLS"]');
    expect(runtimeEnv).toMatchObject({ SHIPIT_MCP_TOOLS: "present,unpresent,voice,ask,bug,propose_actions,propose_repo_session,propose_session_message" });
  });

  it("omits the shipit bridge when no bridge paths are supplied", () => {
    const runtimeEnv = write([], null);
    expect(configText()).not.toContain("[mcp_servers.shipit]");
    expect(runtimeEnv?.SHIPIT_MCP_TOOLS).toBeUndefined();
  });

  it("includes ask (docs/147) in the Codex tool subset but not permission", () => {
    const runtimeEnv = write();
    expect(runtimeEnv?.SHIPIT_MCP_TOOLS).toContain("ask");
    expect(runtimeEnv?.SHIPIT_MCP_TOOLS).not.toContain("permission");
  });

  it("includes propose_actions (docs/207) in the Codex tool subset", () => {
    const runtimeEnv = write();
    expect(runtimeEnv?.SHIPIT_MCP_TOOLS).toContain("propose_actions,propose_repo_session");
  });

  it("offers session_status instead of propose_actions while the card setting is on (docs/303 req 21)", () => {
    const runtimeEnv = adapter.writeMcpConfig({
      servers: [],
      shipitBridge,
      sessionStatusCard: true,
      onServerFailed,
    }).runtimeEnv;
    expect(runtimeEnv?.SHIPIT_MCP_TOOLS)
      .toBe("present,unpresent,voice,ask,bug,session_status,propose_repo_session,propose_session_message");
  });

  it("is idempotent — repeat calls do not duplicate the block", () => {
    write();
    write();
    const occurrences = configText().split("[mcp_servers.shipit]").length - 1;
    expect(occurrences).toBe(1);
  });

  it("preserves a user's pre-existing config (append, not clobber)", () => {
    const existing = '[mcp_servers.linear]\ncommand = "linear-mcp"\n';
    fs.writeFileSync(path.join(codexHome, "config.toml"), existing);
    write();
    const cfg = configText();
    expect(cfg).toContain("[mcp_servers.linear]");
    expect(cfg).toContain("[mcp_servers.shipit]");
  });

  it("writes enabled stdio MCP servers for Codex without persisting env secrets", () => {
    process.env.mcp__linear__LINEAR_API_KEY = "lin_secret";
    try {
      const runtimeEnv = write([{
        name: "linear",
        type: "stdio",
        command: "npx",
        args: ["-y", "@linear/mcp-server"],
        env: { LINEAR_API_KEY: "$secret:mcp__linear__LINEAR_API_KEY" },
        enabled: true,
      }]);

      const cfg = configText();
      expect(cfg).toContain("[mcp_servers.linear]");
      expect(cfg).toContain('"npx", "-y", "@linear/mcp-server"]');
      expect(cfg).toContain('env_vars = ["SHIPIT_MCP_LINEAR_ENV_0"]');
      expect(cfg).not.toContain("lin_secret");
      expect(runtimeEnv).toMatchObject({ SHIPIT_MCP_LINEAR_ENV_0: "lin_secret" });
    } finally {
      delete process.env.mcp__linear__LINEAR_API_KEY;
    }
  });

  it("writes enabled HTTP MCP bearer auth using Codex bearer_token_env_var", () => {
    process.env.MCP_PLATFORM_NOTION_OAUTH = "notion_token";
    try {
      const runtimeEnv = write([{
        name: "notion",
        type: "http",
        url: "https://mcp.notion.com/mcp",
        headers: { Authorization: "Bearer $platform:notion_oauth" },
        enabled: true,
      }]);

      const cfg = configText();
      expect(cfg).toContain("[mcp_servers.notion]");
      expect(cfg).toContain('url = "https://mcp.notion.com/mcp"');
      expect(cfg).toContain('bearer_token_env_var = "SHIPIT_MCP_NOTION_BEARER_TOKEN"');
      expect(cfg).not.toContain("env_http_headers");
      expect(cfg).not.toContain("notion_token");
      expect(runtimeEnv).toMatchObject({
        SHIPIT_MCP_NOTION_BEARER_TOKEN: "notion_token",
      });
    } finally {
      delete process.env.MCP_PLATFORM_NOTION_OAUTH;
    }
  });

  it("keeps non-Bearer HTTP MCP headers env-backed", () => {
    process.env.mcp__custom__API_KEY = "custom_secret";
    try {
      const runtimeEnv = write([{
        name: "custom",
        type: "http",
        url: "https://custom.example/mcp",
        headers: { "X-Api-Key": "$secret:mcp__custom__API_KEY" },
        enabled: true,
      }]);

      const cfg = configText();
      expect(cfg).toContain("[mcp_servers.custom]");
      expect(cfg).toContain('url = "https://custom.example/mcp"');
      expect(cfg).toContain('env_http_headers = { "X-Api-Key" = "SHIPIT_MCP_CUSTOM_HTTP_HEADER_0" }');
      expect(cfg).not.toContain("custom_secret");
      expect(runtimeEnv).toMatchObject({
        SHIPIT_MCP_CUSTOM_HTTP_HEADER_0: "custom_secret",
      });
    } finally {
      delete process.env.mcp__custom__API_KEY;
    }
  });

  it("replaces the managed block so removed servers do not linger", () => {
    write([{
      name: "linear",
      type: "stdio",
      command: "linear-mcp",
      enabled: true,
    }]);
    write([]);

    const cfg = configText();
    expect(cfg).not.toContain("[mcp_servers.linear]");
    expect(cfg).toContain("[mcp_servers.shipit]");
  });

  it("drops servers with missing secrets and reports them via onServerFailed", () => {
    write([{
      name: "linear",
      type: "stdio",
      command: "linear-mcp",
      env: { LINEAR_API_KEY: "$secret:MISSING_KEY" },
      enabled: true,
    }]);

    const cfg = configText();
    expect(cfg).not.toContain("[mcp_servers.linear]");
    expect(onServerFailed).toHaveBeenCalledWith(
      "linear",
      expect.stringContaining("MISSING_KEY"),
    );
  });
});
