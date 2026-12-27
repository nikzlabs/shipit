import { describe, it, expect } from "vitest";
import { createWorkerAgent } from "./session-worker.js";

describe("createWorkerAgent", () => {
  it.each([
    ["builds a Codex adapter for agentId 'codex'", "codex"],
    ["builds a Claude adapter for agentId 'claude'", "claude"],
    ["builds an OpenCode adapter for agentId 'opencode'", "opencode"],
    ["builds an OpenCode 2 adapter for agentId 'opencode2', not the v1 one", "opencode2"],
  ] as const)("%s", (_title, id) => {
    expect(createWorkerAgent(id).agentId).toBe(id);
  });
});
