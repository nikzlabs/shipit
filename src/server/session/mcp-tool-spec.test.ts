import { describe, it, expect } from "vitest";
import { shipitToolSpec } from "./mcp-tool-spec.js";
import { GrokAdapter } from "./agents/grok/adapter.js";
import { AntigravityAdapter } from "./agents/antigravity/adapter.js";
import { OpencodeAdapter } from "./agents/opencode/adapter.js";
import type { AgentMcpBridge } from "./agents/agent-process.js";

const bridge: AgentMcpBridge = { tsxBin: "/usr/bin/tsx", bridgePath: "/opt/bridge.ts" };

describe("shipitToolSpec (docs/303 req 21)", () => {
  it("returns the spec untouched while the session status card is off", () => {
    const spec = "present,voice,bug,ask,propose_actions,propose_repo_session,propose_session_message";
    expect(shipitToolSpec(spec, {})).toBe(spec);
    expect(shipitToolSpec(spec, { sessionStatusCard: false })).toBe(spec);
  });

  it("swaps only the offer tool while it is on, keeping the order", () => {
    expect(
      shipitToolSpec("present,voice,bug,ask,propose_actions,propose_repo_session,propose_session_message", {
        sessionStatusCard: true,
      }),
    ).toBe("present,voice,bug,ask,session_status,propose_repo_session,propose_session_message");
  });

  it("drops the offer tool from a bridge list and from Claude's allowlist while the cards are off (docs/359)", () => {
    for (const sessionStatusCard of [false, true]) {
      const ctx = { agentCardsOff: true, sessionStatusCard };
      expect(shipitToolSpec("ask,propose_actions,propose_repo_session", ctx)).toBe("ask,propose_repo_session");
      expect(shipitToolSpec("Read,mcp__shipit__propose_actions,mcp__shipit__propose_repo_session", ctx))
        .toBe("Read,mcp__shipit__propose_repo_session");
    }
  });
});

/** The spec each harness hands its bridge, read without spawning the CLI. */
function bridgeSpec(servers: Record<string, unknown>): string {
  const shipit = servers.shipit as {
    env?: Record<string, string>;
    environment?: Record<string, string>;
  };
  return (shipit.env?.SHIPIT_MCP_TOOLS ?? shipit.environment?.SHIPIT_MCP_TOOLS)!;
}

function pendingServers(adapter: unknown): Record<string, unknown> {
  return (adapter as { pendingMcpServers: Record<string, unknown> }).pendingMcpServers;
}

describe.each([
  ["grok", () => new GrokAdapter(), "present,unpresent,voice,bug,ask,propose_actions,propose_repo_session,propose_session_message"],
  ["antigravity", () => new AntigravityAdapter(), "present,unpresent,voice,bug,ask,propose_actions,propose_repo_session,propose_session_message"],
  ["opencode", () => new OpencodeAdapter(), "present,unpresent,voice,bug,ask,propose_actions,propose_repo_session,propose_session_message"],
])("%s bridge tool list", (_name, make, offSpec) => {
  it("is byte for byte the pre-card list while the setting is off", () => {
    const adapter = make();
    adapter.writeMcpConfig({ servers: [], shipitBridge: bridge, onServerFailed: () => undefined });
    expect(bridgeSpec(pendingServers(adapter))).toBe(offSpec);
  });

  it("offers session_status instead of propose_actions while the setting is on", () => {
    const adapter = make();
    adapter.writeMcpConfig({
      servers: [],
      shipitBridge: bridge,
      sessionStatusCard: true,
      onServerFailed: () => undefined,
    });
    const spec = bridgeSpec(pendingServers(adapter));
    expect(spec).toBe(offSpec.replace("propose_actions", "session_status"));
  });

  it("offers neither while the agent cards are off (docs/359)", () => {
    const adapter = make();
    adapter.writeMcpConfig({
      servers: [], shipitBridge: bridge, agentCardsOff: true, onServerFailed: () => undefined,
    });
    expect(bridgeSpec(pendingServers(adapter))).toBe(offSpec.replace("propose_actions,", ""));
  });
});
