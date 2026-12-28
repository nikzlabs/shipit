import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectInvalidShipitConfig } from "../shared/shipit-config-test-guard.js";
import type { PluginComposeService } from "./plugin-compose.js";
import { pluginServiceMcpServers, relayedMcpServers, resolveServiceMcp } from "./service-mcp.js";

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "service-mcp-"));
});

afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

const writeConfig = (body: string): void => {
  fs.writeFileSync(path.join(workspaceDir, "shipit.yaml"), body);
};

const plugins = (...servers: { name: string; url: string }[]) => ({ pluginMcpServers: () => servers });

describe("resolveServiceMcp (docs/327)", () => {
  it("gives the project's servers, then the plugins'", () => {
    writeConfig("mcp:\n  verseshotdev:\n    service: api\n    port: 8787\n");

    expect(resolveServiceMcp(workspaceDir, plugins({ name: "verseshot", url: "http://verseshot:4300/mcp" }))?.servers)
      .toEqual([
        { name: "verseshotdev", url: "http://api:8787/mcp" },
        { name: "verseshot", url: "http://verseshot:4300/mcp" },
      ]);
  });

  it("lets the project's server win a name over a plugin's", () => {
    writeConfig("mcp:\n  Verseshot:\n    service: api\n    port: 8787\n    path: /v1\n");

    expect(resolveServiceMcp(workspaceDir, plugins({ name: "verseshot", url: "http://verseshot:4300/mcp" }))?.servers)
      .toEqual([{ name: "Verseshot", url: "http://api:8787/v1" }]);
  });

  const relayed = (name: string) => ({ name, url: `http://127.0.0.1:9100/agent-ops/mcp/relay/${name}` });

  it("gives neither a project's nor a plugin's server the name of one that ShipIt calls (docs/358)", () => {
    writeConfig([
      "mcp:", "  Planner:", "    service: api", "    port: 8787", "  own:", "    service: api", "    port: 8788",
      "plugins:", "  repos:", "    - repo: acme/tools", "      name: tools",
      "  use:", "    - { plugin: wiki, from: tools }", "    - { plugin: verseshot, from: tools }", "",
    ].join("\n"));

    expect(resolveServiceMcp(workspaceDir, plugins({ name: "wiki", url: "http://wiki:1/mcp" }), [relayed("planner"), relayed("wiki")]))
      .toEqual({
        servers: [relayed("planner"), relayed("wiki"), { name: "own", url: "http://api:8788/mcp" }],
        candidates: ["verseshot"],
      });
  });

  it("gives only the servers that are on and that ShipIt calls, without their address", () => {
    const server = { type: "http" as const, url: "http://100.64.0.1/mcp", enabled: true };
    expect(relayedMcpServers({
      planner: { ...server, name: "planner", viaShipIt: true },
      off: { ...server, name: "off", viaShipIt: true, enabled: false },
      public: { ...server, name: "public" },
    })).toEqual([relayed("planner")]);
  });

  it("is empty for a session with no shipit.yaml and no service manager", () => {
    expect(resolveServiceMcp(workspaceDir, null)).toEqual({ servers: [], candidates: [] });
  });

  it("names every used plugin as a candidate, before its version is live, and leaves out a name no server can take", () => {
    writeConfig([
      "plugins:",
      "  repos:",
      "    - repo: acme/tools",
      "      name: tools",
      "  use:",
      "    - { plugin: verseshot, from: tools }",
      "    - { plugin: verseshot, from: tools, alias: second }",
      "    - { plugin: dotted.name, from: tools }",
      "",
    ].join("\n"));

    expect(resolveServiceMcp(workspaceDir, plugins())).toEqual({ servers: [], candidates: ["verseshot"] });
  });

  it("is null while shipit.yaml cannot be parsed, so a resident keeps its servers", () => {
    expectInvalidShipitConfig(() => writeConfig("compose: {}\n"));
    expect(resolveServiceMcp(workspaceDir, plugins())).toBeNull();
  });
});

describe("pluginServiceMcpServers (docs/327)", () => {
  const service = (over: Partial<PluginComposeService>): PluginComposeService => ({
    name: "verseshot",
    sourceName: "verseshot",
    alias: "verseshot",
    repo: "tools",
    plugin: "verseshot",
    preview: "auto",
    definition: {},
    credentials: [],
    externalVolumes: [],
    self: false,
    ...over,
  });

  it("reaches a plugin's server by the service's compose name and the consumer's port", () => {
    expect(pluginServiceMcpServers([
      service({ name: "verse-api", port: 4300, mcp: { name: "verseshot", path: "/mcp" } }),
      service({ name: "worker" }),
    ])).toEqual([{ name: "verseshot", url: "http://verse-api:4300/mcp" }]);
  });

  it("gives nothing for a service without a port", () => {
    expect(pluginServiceMcpServers([service({ mcp: { name: "verseshot", path: "/mcp" } })])).toEqual([]);
  });
});
