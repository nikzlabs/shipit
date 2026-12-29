import { describe, it, expect } from "vitest";
import { REPLAY_INLINE_BUDGET_BYTES } from "./services/replay.js";
import fs from "node:fs";
import {
  forgetStatusCardSpawn,
  statusCardSpawnValue,
} from "./session-status-spawn-record.js";
import { forgetMcpSignInSpawn, mcpSignInSpawnKey } from "./mcp-sign-in-spawn-record.js";
import type { AgentId, McpServerConfig, OAuthTokens, SessionInfo } from "../shared/types.js";
import {
  forgetServiceMcpSpawn,
  serviceMcpSetKey,
  serviceMcpSpawnKey,
  type SessionServiceMcp,
} from "./service-mcp.js";
import {
  buildAgentRunParams,
  type BuildAgentRunParamsDeps,
} from "./session-agent-run-params.js";
import { sessionInstructionsKey } from "./session-instructions-key.js";
import type {
  PrepareRunParamsFn,
  PrepareRunParamsInput,
} from "./agent-run-params-prep.js";

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "s1",
    createdAt: new Date().toISOString(),
    ...overrides,
  } as SessionInfo;
}

function setup(
  session: SessionInfo | undefined,
  connectionModel?: string,
  connectionReasoning?: string,
  opts: {
    sessionStatusCard?: boolean;
    agentCardsOff?: boolean;
    agentInstructions?: boolean;
    accountMcp?: Record<string, McpServerConfig>;
    serviceMcp?: SessionServiceMcp;
    agentSessionId?: string;
    compact?: boolean;
    claudeMemory?: boolean;
    claudeCompactWindow?: number | null;
    codeMode?: boolean;
    mcpOAuth?: Record<string, OAuthTokens>;
  } = {},
) {
  const captured: PrepareRunParamsInput[] = [];
  const codeModeWrites: boolean[] = [];
  const prep: PrepareRunParamsFn = (params, input) => {
    captured.push(input);
    return params;
  };
  const deps = {
    credentialStore: {
      getAgentSystemInstructionsEnabled: () => opts.agentInstructions === true,
      getAllMcpServers: () => opts.accountMcp ?? {},
      getMcpOAuthTokens: (source: string) => opts.mcpOAuth?.[source],
      getAutoCreatePr: () => true,
      getSessionStatusCard: () => opts.sessionStatusCard === true,
      getDeclaredSetting: (key: string) => {
        if (key === "advanced.claudeMemory") return opts.claudeMemory ?? true;
        if (key === "advanced.claudeAutoCompactWindow") return opts.claudeCompactWindow ?? null;
        return key === "advanced.codeMode.claude" ? opts.codeMode ?? false : undefined;
      },
    },
    githubAuthManager: { authenticated: true },
    sessionManager: {
      get: () => session,
      agentCardsOffBy: () => opts.agentCardsOff ? { sessionId: "s1", title: "" } : undefined,
      setAgentCodeMode: (_id: string, codeMode: boolean) => { codeModeWrites.push(codeMode); },
    },
    readSystemPrompt: async () => undefined,
    getSelectedModel: () => connectionModel,
    getSelectedReasoning: () => connectionReasoning,
    runParamsPreps: new Map<AgentId, PrepareRunParamsFn>([["claude", prep]]),
  } as unknown as BuildAgentRunParamsDeps;

  const run = () =>
    buildAgentRunParams({
      deps,
      sessionId: "s1",
      agentId: "claude" as AgentId,
      prompt: "hi",
      sessionDir: "/workspace",
      ...(opts.serviceMcp ? { serviceMcp: opts.serviceMcp } : {}),
      ...(opts.agentSessionId ? { agentSessionId: opts.agentSessionId } : {}),
      ...(opts.compact ? { compact: true } : {}),
    });

  return { run, captured, codeModeWrites };
}

describe("buildAgentRunParams — planning#267 destructive-git guard", () => {
  it("arms the guard when the session has a recorded mergedHeadSha", async () => {
    const { run, captured } = setup(
      makeSession({ mergedAt: new Date().toISOString(), mergedHeadSha: "abc123" }),
    );
    await run();
    expect(captured[0]?.guardDestructiveGitActive).toBe(true);
  });

  it("leaves the guard off for an ordinary (unmerged) session", async () => {
    const { run, captured } = setup(makeSession());
    await run();
    expect(captured[0]?.guardDestructiveGitActive).toBe(false);
  });

  it("leaves the guard off once mergedHeadSha is cleared (post-reset / clearMerged)", async () => {
    const { run, captured } = setup(makeSession({ mergedAt: new Date().toISOString() }));
    await run();
    expect(captured[0]?.guardDestructiveGitActive).toBe(false);
  });

  it("leaves the guard off when the session row is missing entirely", async () => {
    const { run, captured } = setup(undefined);
    await run();
    expect(captured[0]?.guardDestructiveGitActive).toBe(false);
  });

  it("a sandbox session carries no merged anchor, so the guard stays off", async () => {
    const { run, captured } = setup(makeSession({ kind: "sandbox" }));
    await run();
    expect(captured[0]?.guardDestructiveGitActive).toBe(false);
    expect(captured[0]?.sandboxActive).toBe(true);
  });
});

describe("buildAgentRunParams — the model comes from the session row", () => {
  it("prefers the row over a stale per-connection selection", async () => {
    const { run } = setup(
      makeSession({
        model: "anthropic/claude-opus-5",
        serviceId: "vercel",
        billingMode: "key",
      }),
      "claude-sonnet-5",
    );
    const params = await run();
    expect(params.model).toBe("anthropic/claude-opus-5");
  });

  it("falls back to the connection when the row holds no model yet", async () => {
    const { run } = setup(makeSession({}), "claude-sonnet-5");
    const params = await run();
    expect(params.model).toBe("claude-sonnet-5");
  });
});

describe("buildAgentRunParams — the reasoning level comes from the session row", () => {
  it("prefers the row over a stale per-connection selection", async () => {
    const { run } = setup(
      makeSession({ reasoningEffort: "high" }),
      undefined,
      "low",
    );
    const params = await run();
    expect(params.reasoningEffort).toBe("high");
  });

  it("falls back to the connection when the row holds no level yet", async () => {
    const { run } = setup(makeSession({}), undefined, "low");
    const params = await run();
    expect(params.reasoningEffort).toBe("low");
  });
});

const promptSection = (name: string): string =>
  fs.readFileSync(new URL(`./prompts/${name}`, import.meta.url), "utf8").trim();

describe("buildAgentRunParams — Claude Code memory", () => {
  it("turns memory off for a Claude spawn only while the setting is off", async () => {
    expect((await setup(makeSession(), undefined, undefined, { claudeMemory: false }).run()).autoMemory).toBe(false);
    expect("autoMemory" in (await setup(makeSession()).run())).toBe(false);
  });
});

describe("buildAgentRunParams — Claude Code auto-compact window (docs/345-compaction-settings req 2)", () => {
  it("carries the window only while the setting holds one", async () => {
    const run = await setup(makeSession(), undefined, undefined, { claudeCompactWindow: 600_000 }).run();
    expect(run.autoCompactWindow).toBe(600_000);
    expect("autoCompactWindow" in (await setup(makeSession()).run())).toBe(false);
  });
});

describe("buildAgentRunParams — docs/303 session status card", () => {
  it("records the value this spawn carries, for the resident-reuse check", async () => {
    forgetStatusCardSpawn("s1");
    const { run } = setup(makeSession(), undefined, undefined, { sessionStatusCard: true });
    await run();
    expect(statusCardSpawnValue("s1")).toBe("status");

    const off = setup(makeSession());
    await off.run();
    expect(statusCardSpawnValue("s1")).toBe("actions");
    forgetStatusCardSpawn("s1");
  });

  it("carries the setting to the agent and picks the status-card prompt", async () => {
    const { run } = setup(makeSession(), undefined, undefined, {
      sessionStatusCard: true,
      agentInstructions: true,
    });
    const params = await run();
    expect(params.sessionStatusCard).toBe(true);
    expect(params.systemPrompt).toContain(promptSection("session-status.md"));
    expect(params.systemPrompt).not.toContain(promptSection("propose-actions.md"));
  });

  it("omits the flag and keeps the action-card prompt while the setting is off", async () => {
    const { run } = setup(makeSession(), undefined, undefined, { agentInstructions: true });
    const params = await run();
    expect(params.sessionStatusCard).toBeUndefined();
    expect(params.systemPrompt).toContain(promptSection("propose-actions.md"));
    expect(params.systemPrompt).not.toContain(promptSection("session-status.md"));
  });
});

describe("buildAgentRunParams — docs/359 agent cards per session", () => {
  it.each([true, false])("sends neither tool nor section while the cards are off, with the setting %s", async (sessionStatusCard) => {
    const { run } = setup(makeSession(), undefined, undefined, {
      sessionStatusCard, agentCardsOff: true, agentInstructions: true,
    });
    const params = await run();
    expect(params.agentCardsOff).toBe(true);
    expect(params.sessionStatusCard).toBeUndefined();
    expect(params.systemPrompt).not.toContain(promptSection("session-status.md"));
    expect(params.systemPrompt).not.toContain(promptSection("propose-actions.md"));
    expect(statusCardSpawnValue("s1")).toBe("none");
    forgetStatusCardSpawn("s1");
  });
});

describe("buildAgentRunParams — docs/327 MCP servers on Compose services", () => {
  const account = (name: string): McpServerConfig => ({ name, type: "http", url: `https://${name}.example/mcp`, enabled: true });
  const verseshot = { name: "verseshot", url: "http://verseshot:8787/mcp" };

  it("sends the session's declared servers and the names a plugin's server can still take", async () => {
    forgetServiceMcpSpawn("s1");
    const { run } = setup(makeSession(), undefined, undefined, {
      accountMcp: { linear: account("linear") },
      serviceMcp: { servers: [verseshot], candidates: ["verseshot", "requirements"] },
    });

    const params = await run();

    expect(params.serviceMcpServers).toEqual([verseshot]);
    expect(params.serviceMcpCandidates).toEqual(["verseshot", "requirements"]);
    expect(params.mcpServers?.map((s) => s.name)).toEqual(["linear"]);
    expect(serviceMcpSpawnKey("s1")).toBe(serviceMcpSetKey([verseshot]));
  });

  it("gives a server that ShipIt calls without its address, also while shipit.yaml cannot be read (docs/358)", async () => {
    forgetServiceMcpSpawn("s1");
    const planner: McpServerConfig = {
      name: "planner", type: "http", url: "http://100.64.0.1/mcp", viaShipIt: true, enabled: true,
    };
    const params = await setup(makeSession(), undefined, undefined, {
      accountMcp: { linear: account("linear"), planner },
    }).run();

    const relayed = [{ name: "planner", url: "http://127.0.0.1:9100/agent-ops/mcp/relay/planner" }];
    expect(params.serviceMcpServers).toEqual(relayed);
    expect(params.mcpServers?.map((s) => s.name)).toEqual(["linear"]);
    expect(JSON.stringify(params)).not.toContain("100.64.0.1");
    expect(serviceMcpSpawnKey("s1")).toBe(serviceMcpSetKey(relayed));
  });

  it("names the signed-in servers, and records the sign-ins the process starts with (docs/344)", async () => {
    forgetMcpSignInSpawn("s1");
    const { run } = setup(makeSession(), undefined, undefined, {
      accountMcp: { linear: account("linear"), tunes: account("tunes") },
      mcpOAuth: {
        server_tunes: {
          accessToken: "at-secret", connectedAt: "t1",
          server: { url: "https://tunes.example/mcp", issuer: "i", resource: "r", redirectUri: "c" },
        },
      },
    });

    const params = await run();

    expect(params.signedInMcpServers).toEqual(["tunes"]);
    expect(JSON.stringify(params)).not.toContain("at-secret");
    expect(mcpSignInSpawnKey("s1")).toBe(JSON.stringify([["tunes", "t1"]]));
  });

  it("records an empty set for a session that declares none", async () => {
    const { run } = setup(makeSession());

    const params = await run();

    expect(params.serviceMcpServers).toBeUndefined();
    expect(serviceMcpSpawnKey("s1")).toBe(serviceMcpSetKey([]));
  });
});

describe("buildAgentRunParams — a replay only starts a conversation (docs/007)", () => {
  const replay = "You are continuing a conversation.\nUser: add the billing routes\nAssistant: done";

  it("resumes a stored id and never lets a stored replay displace it", async () => {
    const { run } = setup(makeSession({ conversationReplay: replay }), undefined, undefined, {
      agentSessionId: "stored-conversation",
    });

    const params = await run();

    expect(params.sessionId).toBe("stored-conversation");
    expect(params.prompt).toBe("hi");
    expect(params.systemPrompt ?? "").not.toContain("add the billing routes");
  });

  it("carries the replay on every spawn until the CLI reports a conversation", async () => {
    // The fake has no way to write the row, so a build that took the replay would throw.
    const { run } = setup(makeSession({ conversationReplay: replay }));

    const first = await run();
    const second = await run();

    expect(first.sessionId).toBeUndefined();
    expect(first.prompt).toContain("add the billing routes");
    expect(second.prompt).toContain("add the billing routes");
  });

  // req 8 — the CLI stores the first user message; it does not store a system prompt.
  it("puts the replay in front of the first prompt, not in the system prompt", async () => {
    const { run } = setup(makeSession({ conversationReplay: replay }), undefined, undefined, { agentInstructions: true });

    const params = await run();

    expect(params.prompt).toBe(`${replay}\n\nhi`);
    expect(params.systemPrompt).toBeDefined();
    expect(params.systemPrompt).not.toContain("add the billing routes");
  });

  it("starts the conversation with the replay alone when a compaction comes first: there is nothing to compact", async () => {
    const { run } = setup(makeSession({ conversationReplay: replay }), undefined, undefined, { compact: true });

    const params = await run();

    expect(params.prompt).toBe(replay);
    expect(params).not.toHaveProperty("compact");
  });

  it("compacts a stored conversation as asked", async () => {
    const { run } = setup(makeSession({ conversationReplay: replay }), undefined, undefined, {
      compact: true,
      agentSessionId: "stored-conversation",
    });

    const params = await run();

    expect(params).toMatchObject({ prompt: "hi", compact: true, sessionId: "stored-conversation" });
  });

  it("bounds a stored replay too large for the spawn request", async () => {
    const huge = Array.from({ length: 20_000 }, (_, i) => `User: message ${i} ${"x".repeat(40)}`).join("\n");
    const { run } = setup(makeSession({ conversationReplay: huge }));

    const params = await run();

    const sent = params.prompt.slice(0, -"\n\nhi".length);
    expect(Buffer.byteLength(sent, "utf8")).toBeLessThanOrEqual(REPLAY_INLINE_BUDGET_BYTES);
    expect(params.prompt).toContain("message 19999 ");
  });
});

describe("buildAgentRunParams — the session's instructions (docs/360-session-instructions)", () => {
  it("puts them in the system prompt, also for an ops session and a compaction, and marks the process", async () => {
    const { run } = setup(makeSession({ instructions: "Answer in French.", kind: "ops" }), undefined, undefined, {
      agentSessionId: "stored-conversation", compact: true,
    });
    const params = await run();
    expect(params.systemPrompt).toBe("Answer in French.");
    expect(params.sessionInstructionsKey).toBe(sessionInstructionsKey("Answer in French."));
  });

  it("adds nothing for a session without them", async () => {
    const params = await setup(makeSession()).run();
    expect(params).not.toHaveProperty("systemPrompt");
    expect(params).not.toHaveProperty("sessionInstructionsKey");
  });
});

describe("buildAgentRunParams — a rewind point (docs/007 req 4)", () => {
  it("forks the stored conversation at the point", async () => {
    const { run } = setup(makeSession({ agentResumeAt: "msg-7" }), undefined, undefined, {
      agentSessionId: "stored-conversation",
    });

    const params = await run();

    expect(params).toMatchObject({ sessionId: "stored-conversation", resumeAt: "msg-7" });
  });

  it("names no point without a stored conversation to fork", async () => {
    const { run } = setup(makeSession({ agentResumeAt: "msg-7" }));

    const params = await run();

    expect(params.sessionId).toBeUndefined();
    expect(params).not.toHaveProperty("resumeAt");
  });
});

describe("buildAgentRunParams — Claude Code's Code Mode (docs/341-code-mode-setting req 7)", () => {
  it("stores the setting with the conversation it starts", async () => {
    const { run, codeModeWrites } = setup(makeSession(), undefined, undefined, { codeMode: true });
    expect((await run()).codeMode).toBe(true);
    expect(codeModeWrites).toEqual([true]);
  });

  it("resumes with the stored value after the setting changed, and does not store again", async () => {
    const started = makeSession({ agentSessionId: "c1", agentCodeMode: true });
    const off = setup(started, undefined, undefined, { agentSessionId: "c1", codeMode: false });
    expect((await off.run()).codeMode).toBe(true);
    expect(off.codeModeWrites).toEqual([]);

    const ordinary = makeSession({ agentSessionId: "c1" });
    const on = setup(ordinary, undefined, undefined, { agentSessionId: "c1", codeMode: true });
    expect((await on.run()).codeMode).toBe(false);
  });
});
