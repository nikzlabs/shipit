import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { AgentRegistry, ALLOWED_ENV_KEYS, agentIdForModel, isAllowedAgentEnvKey, getAgentCapabilities } from "./agent-registry.js";

const ORIGINAL_OPENAI_KEY = process.env.OPENAI_API_KEY;

afterEach(() => {
  if (ORIGINAL_OPENAI_KEY === undefined) {
    delete process.env.OPENAI_API_KEY;
  } else {
    process.env.OPENAI_API_KEY = ORIGINAL_OPENAI_KEY;
  }
});

describe("AgentRegistry / deriveHasRunnableModels('codex')", () => {
  beforeEach(() => {
    delete process.env.OPENAI_API_KEY;
  });

  async function detect(opts: { fileAuth: boolean; envAuth: boolean }) {
    if (opts.envAuth) {
      process.env.OPENAI_API_KEY = "sk-test";
    }
    const registry = new AgentRegistry({
      checkBinary: () => Promise.resolve(true),
      checkClaudeAuth: () => true,
      checkCodexAuth: () => opts.fileAuth,
    });
    await registry.detect();
    const codex = registry.get("codex");
    if (!codex) throw new Error("codex agent missing from registry");
    return codex;
  }

  it("returns true when only the ChatGPT subscription file is present", async () => {
    const codex = await detect({ fileAuth: true, envAuth: false });
    expect(codex.hasRunnableModels).toBe(true);
  });

  it("returns true when only OPENAI_API_KEY is set", async () => {
    const codex = await detect({ fileAuth: false, envAuth: true });
    expect(codex.hasRunnableModels).toBe(true);
  });

  it("returns true when both auth modes are present", async () => {
    const codex = await detect({ fileAuth: true, envAuth: true });
    expect(codex.hasRunnableModels).toBe(true);
  });

  it("returns false when neither auth mode is present", async () => {
    const codex = await detect({ fileAuth: false, envAuth: false });
    expect(codex.hasRunnableModels).toBe(false);
  });

  it("refreshAuth picks up a freshly-written subscription file", async () => {
    let fileAuth = false;
    const registry = new AgentRegistry({
      checkBinary: () => Promise.resolve(true),
      checkClaudeAuth: () => true,
      checkCodexAuth: () => fileAuth,
    });
    await registry.detect();
    expect(registry.get("codex")?.hasRunnableModels).toBe(false);

    fileAuth = true;
    registry.refreshAuth("codex");
    expect(registry.get("codex")?.hasRunnableModels).toBe(true);
  });

  it("refreshAuth picks up a freshly-set OPENAI_API_KEY", async () => {
    const registry = new AgentRegistry({
      checkBinary: () => Promise.resolve(true),
      checkClaudeAuth: () => true,
      checkCodexAuth: () => false,
    });
    await registry.detect();
    expect(registry.get("codex")?.hasRunnableModels).toBe(false);

    process.env.OPENAI_API_KEY = "sk-fresh";
    registry.refreshAuth("codex");
    expect(registry.get("codex")?.hasRunnableModels).toBe(true);
  });

  it("defaults checkCodexAuth to false when not injected (env-only behavior)", async () => {
    const registry = new AgentRegistry({
      checkBinary: () => Promise.resolve(true),
      checkClaudeAuth: () => true,
    });
    await registry.detect();
    expect(registry.get("codex")?.hasRunnableModels).toBe(false);

    process.env.OPENAI_API_KEY = "sk-only";
    registry.refreshAuth("codex");
    expect(registry.get("codex")?.hasRunnableModels).toBe(true);
  });
});

describe("AgentRegistry / installed set (docs/252 phase 9, req 14)", () => {
  it("takes the declared harness set over a $PATH probe", async () => {
    const checkBinary = vi.fn(() => Promise.resolve(true));
    const registry = new AgentRegistry({
      checkBinary,
      checkClaudeAuth: () => true,
      checkCodexAuth: () => true,
      declaredHarnesses: () => ["codex"],
    });
    await registry.detect();

    expect(registry.get("claude")?.installed).toBe(false);
    expect(registry.get("codex")?.installed).toBe(true);
    expect(registry.available().map((a) => a.id)).toEqual(["codex"]);
    expect(checkBinary).not.toHaveBeenCalled();
  });

  it("falls back to probing when nothing is declared (a checkout, a test)", async () => {
    const registry = new AgentRegistry({
      checkBinary: (binary) => Promise.resolve(binary === "claude"),
      checkClaudeAuth: () => true,
      checkCodexAuth: () => true,
      declaredHarnesses: () => null,
    });
    await registry.detect();

    expect(registry.get("claude")?.installed).toBe(true);
    expect(registry.get("codex")?.installed).toBe(false);
  });

  it("still lists an uninstalled harness, so callers can say why it is unavailable", async () => {
    const registry = new AgentRegistry({
      checkBinary: () => Promise.resolve(true),
      checkClaudeAuth: () => true,
      checkCodexAuth: () => true,
      declaredHarnesses: () => ["codex"],
    });
    await registry.detect();

    expect(registry.list().map((a) => a.id).sort()).toEqual(["antigravity", "claude", "codex", "grok", "opencode", "opencode2"]);
  });
});

describe("reasoning capability metadata (docs/217)", () => {
  it("exposes the verified Claude --effort levels", () => {
    const values = getAgentCapabilities("claude")?.reasoning?.options.map((o) => o.value);
    expect(values).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("exposes the verified Codex model_reasoning_effort levels", () => {
    const values = getAgentCapabilities("codex")?.reasoning?.options.map((o) => o.value);
    expect(values).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  });

  it("gives each agent a distinct option set (named differently per backend)", () => {
    const claude = getAgentCapabilities("claude")?.reasoning;
    const codex = getAgentCapabilities("codex")?.reasoning;
    expect(claude?.label).not.toBe(codex?.label);
    expect(codex?.options.some((o) => o.value === "none")).toBe(true);
    expect(claude?.options.some((o) => o.value === "max")).toBe(true);
    expect(claude?.options.some((o) => o.value === "none")).toBe(false);
    expect(codex?.options.some((o) => o.value === "max")).toBe(true);
  });
});

describe("model capability metadata", () => {
  it("offers the latest explicit Claude and Codex models first where applicable", () => {
    const claudeModels = getAgentCapabilities("claude")?.models;
    const codexModels = getAgentCapabilities("codex")?.models;

    expect(claudeModels).toContain("claude-sonnet-5");
    expect(codexModels?.slice(0, 5)).toEqual([
      "gpt-6.1-sol",
      "gpt-6.3-astra",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
    ]);
    expect(codexModels).not.toContain("gpt-5.6");
  });
});

describe("isAllowedAgentEnvKey (docs/088)", () => {
  it("accepts literal allowlist entries", () => {
    for (const key of ALLOWED_ENV_KEYS) {
      expect(isAllowedAgentEnvKey(key)).toBe(true);
    }
  });

  it("accepts any mcp__* key", () => {
    expect(isAllowedAgentEnvKey("mcp__linear__LINEAR_API_KEY")).toBe(true);
    expect(isAllowedAgentEnvKey("mcp__sentry__SENTRY_AUTH_TOKEN")).toBe(true);
    expect(isAllowedAgentEnvKey("mcp__a__b")).toBe(true);
  });

  it("rejects unknown keys, empty strings, and near-misses", () => {
    expect(isAllowedAgentEnvKey("")).toBe(false);
    expect(isAllowedAgentEnvKey("RANDOM_SECRET")).toBe(false);
    expect(isAllowedAgentEnvKey("mcp_linear_KEY")).toBe(false);
    expect(isAllowedAgentEnvKey("MCP__linear__KEY")).toBe(false);
  });
});

describe("agentIdForModel (docs/269 req 5)", () => {
  // Kimi K3 is a Zen row both OpenCode harnesses carry and no other harness does.
  it("picks OpenCode 2 for a model both OpenCode harnesses run", () => {
    expect(agentIdForModel("kimi-k3", ["claude", "opencode", "opencode2"])).toBe("opencode2");
  });

  it("does not name OpenCode 2 on an install that lacks it", () => {
    expect(agentIdForModel("kimi-k3", ["claude", "codex", "opencode"])).toBe("opencode");
  });

  it("falls back to the binaries on PATH when there is no install report", () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "agent-for-model-bin-"));
    try {
      fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\n", { mode: 0o755 });
      vi.stubEnv("PATH", bin);
      expect(agentIdForModel("kimi-k3", null)).toBe("opencode");
      fs.writeFileSync(path.join(bin, "opencode2"), "#!/bin/sh\n", { mode: 0o755 });
      expect(agentIdForModel("kimi-k3", null)).toBe("opencode2");
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it("still names an owner when no owner is installed, and none for an unknown model", () => {
    expect(agentIdForModel("kimi-k3", ["claude"])).toBe("opencode2");
    expect(agentIdForModel("no-such-model", null)).toBeUndefined();
  });
});
