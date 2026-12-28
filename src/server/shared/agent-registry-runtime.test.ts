import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { AgentRegistry, ALLOWED_ENV_KEYS } from "./agent-registry.js";

describe("AgentRegistry", () => {
  let savedOpenAIKey: string | undefined;

  beforeEach(() => {
    savedOpenAIKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
  });

  afterEach(() => {
    if (savedOpenAIKey !== undefined) process.env.OPENAI_API_KEY = savedOpenAIKey;
    else delete process.env.OPENAI_API_KEY;
  });

  function createRegistry(opts: {
    installedBinaries?: string[];
    claudeAuth?: boolean;
  } = {}) {
    const installed = new Set(opts.installedBinaries ?? ["claude"]);
    return new AgentRegistry({
      checkBinary: async (binary) => installed.has(binary),
      checkClaudeAuth: () => opts.claudeAuth ?? true,
    });
  }

  it("detects installed binaries", async () => {
    const registry = createRegistry({ installedBinaries: ["claude", "codex"] });
    await registry.detect();

    const claude = registry.get("claude");
    expect(claude).toMatchObject({ installed: true, name: "Claude Code", binary: "claude" });

    const codex = registry.get("codex");
    expect(codex).toMatchObject({ installed: true, name: "Codex", binary: "codex" });
  });

  it("list() returns all agents", async () => {
    const registry = createRegistry({ installedBinaries: ["claude"] });
    await registry.detect();

    const agents = registry.list();
    expect(agents).toHaveLength(6);
    // opencode2 before opencode: list order is the tie-break for a shared model (docs/269 req 5).
    expect(agents.map((a) => a.id)).toEqual(["claude", "codex", "opencode2", "opencode", "grok", "antigravity"]);
  });

  it("checks Claude auth via checkClaudeAuth callback", async () => {
    const registry = createRegistry({ claudeAuth: false });
    await registry.detect();
    expect(registry.get("claude")!.hasRunnableModels).toBe(false);

    const registry2 = createRegistry({ claudeAuth: true });
    await registry2.detect();
    expect(registry2.get("claude")!.hasRunnableModels).toBe(true);
  });

  it("available() returns only installed + auth-configured agents", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const registry = createRegistry({
      installedBinaries: ["claude", "codex"],
      claudeAuth: true,
    });
    await registry.detect();

    const available = registry.available();
    expect(available).toHaveLength(2);
    expect(available.map((a) => a.id)).toEqual(["claude", "codex"]);
  });

  it("keeps the model list of a harness that has no credential", async () => {
    const registry = createRegistry({ installedBinaries: ["codex"] });
    await registry.detect();
    expect(registry.get("codex")).toMatchObject({ hasRunnableModels: false });
    expect(registry.get("codex")!.capabilities.models)
      .toEqual(expect.arrayContaining(["gpt-6.1-sol", "gpt-6-luna"]));
  });

  it("every shipped harness reports supportsReview=true", async () => {
    const registry = createRegistry();
    await registry.detect();
    for (const agent of registry.list()) expect(agent.capabilities.supportsReview, agent.id).toBe(true);
    // A chat-native review runs through these tools.
    expect(registry.get("opencode")!.capabilities.toolNames).toEqual(expect.arrayContaining(["bash", "task"]));
    expect(registry.get("codex")!.capabilities.toolNames).toContain("shell");
  });
});

describe("ALLOWED_ENV_KEYS", () => {
  it("contains expected keys", () => {
    expect(ALLOWED_ENV_KEYS.has("OPENAI_API_KEY")).toBe(true);
  });

  it("does not contain arbitrary keys", () => {
    expect(ALLOWED_ENV_KEYS.has("PATH")).toBe(false);
    expect(ALLOWED_ENV_KEYS.has("HOME")).toBe(false);
  });
});
