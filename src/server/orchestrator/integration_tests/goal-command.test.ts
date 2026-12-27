import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { AgentRegistry } from "../../shared/agent-registry.js";
import type { FastifyInstance } from "fastify";
import type {
  AgentGoal,
  AgentGoalCommand,
  AgentGoalCommandResult,
  AgentId,
  AgentProcess,
  AgentProcessEvents,
  AgentRunParams,
} from "../../shared/types.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitFor,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import type { DatabaseManager } from "../../shared/database.js";

const GOAL: AgentGoal = {
  objective: "Make the suite green",
  status: "active",
  tokenBudget: null,
  tokensUsed: 0,
  timeUsedSeconds: 0,
  updatedAt: 1,
};

let goalAnswer: AgentGoalCommandResult = { goal: null };

// docs/297 — Claude Code answers `get` and `clear` from a control process; a
// `set` never reaches the adapter, so this fake would record one if it did.
let claudeGoalAnswer: AgentGoalCommandResult = { goal: null };
let claudeGoalCalls: { threadId: string; command: AgentGoalCommand }[] = [];

class FakeGoalClaude extends FakeClaudeProcess {
  goalCommand(threadId: string, command: AgentGoalCommand): Promise<AgentGoalCommandResult> {
    claudeGoalCalls.push({ threadId, command });
    return Promise.resolve(claudeGoalAnswer);
  }
}

/** docs/298 — Grok's real catalogue entry decides the gate; this only records what reached the agent. */
class FakeGoalAgent extends EventEmitter<AgentProcessEvents> implements AgentProcess {
  readonly isStreaming = false;
  runCalled = false;
  lastParams: AgentRunParams | null = null;
  goalCalls: { threadId: string; command: AgentGoalCommand }[] = [];

  constructor(readonly agentId: AgentId) {
    super();
  }

  get lastPrompt(): string | null {
    return this.lastParams?.prompt ?? null;
  }
  run(params: AgentRunParams): void {
    this.runCalled = true;
    this.lastParams = params;
  }
  writeStdin(): void {}
  sendUserMessage(): void {}
  interrupt(): void {}
  kill(): void {}
  writeMcpConfig(): Record<string, never> {
    return {};
  }
  goalCommand(threadId: string, command: AgentGoalCommand): Promise<AgentGoalCommandResult> {
    this.goalCalls.push({ threadId, command });
    return Promise.resolve(goalAnswer);
  }
  finish(threadId: string): void {
    this.emit("event", { type: "agent_result", status: "success", sessionId: threadId });
    this.emit("done", 0);
  }
}

const receiveText = async (client: TestClient, type: "error" | "system_notice"): Promise<string> =>
  ((await client.receiveType(type)) as { message: string }).message;

describe("Integration: /goal (docs/154)", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessions: SessionManager;
  let chatHistory: ChatHistoryManager;
  let codexes: FakeGoalAgent[];
  let groks: FakeGoalAgent[];
  let lastClaude: FakeClaudeProcess | null;
  let savedOpenAIKey: string | undefined;
  let savedXaiKey: string | undefined;
  let savedInstallReport: string | undefined;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    codexes = [];
    groks = [];
    lastClaude = null;
    goalAnswer = { goal: null };
    claudeGoalAnswer = { goal: null };
    claudeGoalCalls = [];
    savedOpenAIKey = process.env.OPENAI_API_KEY;
    savedXaiKey = process.env.XAI_API_KEY;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-goal-"));
    // Make harness availability independent of the host's installed CLIs.
    savedInstallReport = process.env.SHIPIT_AGENTS_INSTALL_REPORT;
    const reportPath = path.join(tmpDir, "installed.json");
    fs.writeFileSync(reportPath, JSON.stringify({ harnesses: ["claude", "codex", "grok"] }));
    process.env.SHIPIT_AGENTS_INSTALL_REPORT = reportPath;
    sessions = new SessionManager(dbManager);
    chatHistory = new ChatHistoryManager(dbManager);

    const registry = new AgentRegistry({
      checkBinary: async (binary) => binary === "claude" || binary === "codex" || binary === "grok",
      checkClaudeAuth: () => true,
    });
    await registry.detect();
    process.env.OPENAI_API_KEY = "test-key-for-codex";
    registry.refreshAuth("codex");
    process.env.XAI_API_KEY = "test-key-for-grok";
    registry.refreshAuth("grok");

    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager: sessions,
      chatHistoryManager: chatHistory,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentRegistry: registry,
      agentFactory: (agentId: AgentId) => {
        if (agentId === "codex") {
          const codex = new FakeGoalAgent("codex");
          codexes.push(codex);
          return codex;
        }
        if (agentId === "grok") {
          const grok = new FakeGoalAgent("grok");
          groks.push(grok);
          return grok;
        }
        lastClaude = new FakeGoalClaude();
        return lastClaude as unknown as AgentProcess;
      },
      defaultAgentId: "codex" as AgentId,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    if (savedOpenAIKey !== undefined) process.env.OPENAI_API_KEY = savedOpenAIKey;
    else delete process.env.OPENAI_API_KEY;
    if (savedXaiKey !== undefined) process.env.XAI_API_KEY = savedXaiKey;
    else delete process.env.XAI_API_KEY;
    if (savedInstallReport !== undefined) process.env.SHIPIT_AGENTS_INSTALL_REPORT = savedInstallReport;
    else delete process.env.SHIPIT_AGENTS_INSTALL_REPORT;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  /** One ordinary turn, so the session has a Codex thread to hold a goal. */
  async function runTurn(client: TestClient, during?: (turn: FakeGoalAgent) => void): Promise<void> {
    client.send({ type: "send_message", text: "Work on it" });
    await waitFor(() => codexes.some((c) => c.runCalled));
    const turn = codexes.find((c) => c.runCalled)!;
    during?.(turn);
    turn.finish("thread-1");
    await waitFor(() => sessions.get(client.sessionId)?.agentSessionId === "thread-1");
  }

  it("shows a goal the model created, then clears it without a turn (reqs 1, 2, 4)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    await runTurn(client, (turn) => { turn.emit("event", { type: "agent_goal_updated", goal: GOAL }); });
    await waitFor(() => sessions.get(client.sessionId)?.agentGoal?.objective === GOAL.objective);

    client.send({ type: "send_message", text: "/goal clear" });
    expect(await receiveText(client, "system_notice")).toBe("Goal cleared.");

    const answered = codexes.filter((c) => c.goalCalls.length > 0);
    expect(answered).toHaveLength(1);
    expect(answered[0].goalCalls).toEqual([{ threadId: "thread-1", command: { action: "clear" } }]);
    expect(codexes.filter((c) => c.runCalled)).toHaveLength(1);
    expect(sessions.get(client.sessionId)?.agentGoal).toBeUndefined();
    // The command has no bubble; its notice is what a reload shows.
    await waitFor(() => chatHistory.load(client.sessionId).some((m) => m.notice && m.text === "Goal cleared."));
    client.close();
  });

  it("reads a never-read goal when the session is opened, once, without a turn (req 6)", async () => {
    // A session from before this feature: it has a Codex thread but its goal was never read.
    const first = await TestClient.connect(port);
    await first.receive();
    const sessionId = first.sessionId;
    first.close();
    sessions.setAgentSessionId(sessionId, "thread-old");
    goalAnswer = { goal: GOAL };

    const client = await TestClient.connect(port, sessionId);
    await client.receive();
    await waitFor(() => sessions.get(sessionId)?.agentGoal?.objective === GOAL.objective);
    expect(codexes.flatMap((c) => c.goalCalls)).toEqual([{ threadId: "thread-old", command: { action: "get" } }]);
    expect(codexes.some((c) => c.runCalled)).toBe(false);
    client.close();

    const again = await TestClient.connect(port, sessionId);
    await again.receive();
    await new Promise((r) => setTimeout(r, 100));
    expect(codexes.flatMap((c) => c.goalCalls)).toHaveLength(1);
    again.close();
  });

  it("sets a goal and keeps it on the session (reqs 3, 6)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    await runTurn(client);

    goalAnswer = { goal: GOAL };
    client.send({ type: "send_message", text: "/goal Make the suite green" });
    expect(await receiveText(client, "system_notice")).toBe("Goal set: Make the suite green");
    expect(codexes.flatMap((c) => c.goalCalls)).toEqual([
      { threadId: "thread-1", command: { action: "set", objective: "Make the suite green" } },
    ]);
    expect(sessions.get(client.sessionId)?.agentGoal).toEqual(GOAL);
    client.close();
  });

  it("asks for a first message when there is no conversation yet", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "/goal ship it" });
    expect(await receiveText(client, "system_notice")).toMatch(/first message/);
    expect(codexes).toHaveLength(0);
    client.close();
  });

  it("keeps the full vocabulary for Codex (docs/297 req 8)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    await runTurn(client);

    goalAnswer = { goal: GOAL };
    for (const text of ["/goal", "/goal pause", "/goal resume"]) {
      client.send({ type: "send_message", text });
      await receiveText(client, "system_notice");
    }
    expect(codexes.flatMap((c) => c.goalCalls).map((c) => c.command.action))
      .toEqual(["get", "pause", "resume"]);
    // Every one was answered out of band; none became a turn.
    expect(codexes.filter((c) => c.runCalled)).toHaveLength(1);
    client.close();
  });

  // docs/298 — Grok's set and resume run its planner and verifier, so they must take the
  // ordinary turn path, where the transcript, the auto-commit and interrupt all apply.
  it.each(["/goal Make the suite green", "/goal resume"])(
    "sends %s to Grok as an ordinary prompt, not as a command ShipIt answers",
    async (text) => {
      const client = await TestClient.connect(port, undefined, { agent: "grok" });
      await client.receive();

      client.send({ type: "send_message", text });
      await waitFor(() => groks.some((g) => g.lastPrompt !== null));
      expect(groks.find((g) => g.lastPrompt !== null)?.lastPrompt).toContain(text);
      expect(groks.flatMap((g) => g.goalCalls)).toEqual([]);
      client.close();
    },
  );

  // docs/298 — measured: text after the command stops Grok reading it as a command at all.
  // docs/299 — the refusal is an `error`, which settles the optimistic bubble and
  // spinner the browser has already shown for a "turn" action; a notice cannot.
  it("refuses a /goal that carries attachments rather than breaking the command", async () => {
    const client = await TestClient.connect(port, undefined, { agent: "grok" });
    await client.receive();

    client.send({
      type: "send_message",
      text: "/goal ship it",
      files: [{ path: "src/a.ts" }],
    });
    expect(await receiveText(client, "error")).toMatch(/cannot carry attachments/);
    expect(groks.flatMap((g) => (g.lastPrompt === null ? [] : [g.lastPrompt]))).toEqual([]);
    client.close();
  });

  // docs/298 — a pending notice would otherwise be prepended, and Grok then reads the
  // whole message as a prompt instead of its own command. It is left pending rather
  // than eaten, so the next ordinary turn still carries it.
  it("sends a /goal turn verbatim even with a pending notice, and leaves the notice pending", async () => {
    const client = await TestClient.connect(port, undefined, { agent: "grok" });
    await client.receive();
    sessions.setPendingAgentNotice(client.sessionId, "The branch was reset.");

    client.send({ type: "send_message", text: "/goal Make the suite green" });
    await waitFor(() => groks.some((g) => g.lastPrompt !== null));
    expect(groks.find((g) => g.lastPrompt !== null)?.lastPrompt).toBe("/goal Make the suite green");
    expect(sessions.consumePendingAgentNotice(client.sessionId)).toBe("The branch was reset.");
    client.close();
  });

  // takeRoleStandingInstructions is a take: reading it on a verbatim turn would
  // destroy the role's brief, since the verbatim prompt cannot carry it.
  it("leaves a role's standing instructions unconsumed by a verbatim /goal turn", async () => {
    const client = await TestClient.connect(port, undefined, { agent: "grok" });
    await client.receive();
    sessions.setRoleName(client.sessionId, "GrokSub");

    client.send({ type: "send_message", text: "/goal Make the suite green" });
    await waitFor(() => groks.some((g) => g.lastPrompt !== null));
    expect(groks.find((g) => g.lastPrompt !== null)?.lastPrompt).toBe("/goal Make the suite green");
    expect(sessions.get(client.sessionId)?.originRoleName).toBeUndefined();
    client.close();
  });

  it("answers Grok's /goal status out of band, with no turn (docs/298)", async () => {
    const client = await TestClient.connect(port, undefined, { agent: "grok" });
    await client.receive();

    client.send({ type: "send_message", text: "Work on it" });
    await waitFor(() => groks.some((g) => g.lastPrompt !== null));
    const turn = groks.find((g) => g.lastPrompt !== null)!;
    turn.emit("event", { type: "agent_result", status: "success", sessionId: "grok-thread" });
    turn.emit("done", 0);
    await waitFor(() => sessions.get(client.sessionId)?.agentSessionId === "grok-thread");

    goalAnswer = { goal: { ...GOAL, status: "user_paused" } };
    client.send({ type: "send_message", text: "/goal status" });
    expect(await receiveText(client, "system_notice")).toBe("Goal (paused): Make the suite green");
    expect(groks.flatMap((g) => g.goalCalls).map((c) => c.command)).toEqual([{ action: "get" }]);
    client.close();
  });

  describe("Claude Code (docs/297)", () => {
    /** Give the session a Claude thread, the way a first turn does. */
    async function claudeSession(): Promise<TestClient> {
      const client = await TestClient.connect(port, undefined, { model: "claude-opus-5" });
      await client.receive();
      client.send({ type: "send_message", text: "Work on it" });
      const claude = await waitForClaude(() => lastClaude);
      claude.emit("event", { type: "result", subtype: "success", session_id: "claude-thread" });
      claude.emit("done", 0);
      await waitFor(() => sessions.get(client.sessionId)?.agentSessionId === "claude-thread");
      return client;
    }

    it("lets /goal <objective> ride the turn, verbatim (reqs 1, 7)", async () => {
      const client = await claudeSession();
      const first = lastClaude;
      // A notice would otherwise be prepended, which stops the CLI reading the
      // line as a command at all; context appended would become the objective.
      sessions.setPendingAgentNotice(client.sessionId, "A previous PR was merged.");

      client.send({ type: "send_message", text: "/goal the suite is green" });
      const claude = await waitForClaude(() => lastClaude, first);

      expect(claude.lastPrompt).toBe("/goal the suite is green");
      // The notice was not eaten by the command; it rides the next ordinary turn.
      expect(sessions.consumePendingAgentNotice(client.sessionId)).toBe("A previous PR was merged.");
      // Only the read-on-open reached the adapter; a set out of band would be CLI
      // work with no ShipIt turn behind it.
      expect(claudeGoalCalls.map((c) => c.command.action)).not.toContain("set");
      client.close();
    });

    it("re-reads the goal after the turn, so one the CLI met silently disappears (req 2)", async () => {
      const client = await claudeSession();
      const first = lastClaude;
      claudeGoalCalls = [];

      client.send({ type: "send_message", text: "/goal the suite is green" });
      const claude = await waitForClaude(() => lastClaude, first);
      // What the adapter reports from the CLI's set acknowledgement (unit-tested
      // in claude/adapter.test.ts); ShipIt shows the goal from that alone.
      claude.emit("event", {
        type: "agent_goal_updated",
        goal: { ...GOAL, objective: "the suite is green" },
      });
      await waitFor(() => sessions.get(client.sessionId)?.agentGoal?.objective === "the suite is green");

      // The turn ends with the condition met, which the CLI clears without a word.
      claudeGoalAnswer = { goal: null };
      claude.emit("event", { type: "result", subtype: "success", session_id: "claude-thread" });
      claude.emit("done", 0);

      await waitFor(() => sessions.get(client.sessionId)?.agentGoal === undefined, "the goal cleared", 8000);
      expect(claudeGoalCalls.map((c) => c.command.action)).toContain("get");
      client.close();
    });

    it("answers /goal and /goal clear out of band (req 3)", async () => {
      const client = await claudeSession();
      claudeGoalAnswer = { goal: GOAL };

      client.send({ type: "send_message", text: "/goal" });
      expect(await receiveText(client, "system_notice")).toBe("Goal (active): Make the suite green");

      claudeGoalAnswer = { goal: null };
      client.send({ type: "send_message", text: "/goal clear" });
      expect(await receiveText(client, "system_notice")).toBe("Goal cleared.");

      expect(claudeGoalCalls.map((c) => c.command)).toEqual([{ action: "get" }, { action: "clear" }]);
      client.close();
    });

    it("refuses a /goal that carries attachments rather than folding them into the objective", async () => {
      const client = await claudeSession();
      const first = lastClaude;

      client.send({
        type: "send_message",
        text: "/goal the suite is green",
        images: [{ data: "aGk=", mediaType: "image/png" }],
      });
      expect(await receiveText(client, "error")).toMatch(/cannot carry attachments/);

      // Measured: an appended context block lands inside the condition, so the
      // message must not reach the CLI at all.
      expect(lastClaude).toBe(first);
      client.close();
    });

    it("refuses an action Claude Code does not have, and never sends the keyword on (req 4)", async () => {
      const client = await claudeSession();
      const first = lastClaude;

      client.send({ type: "send_message", text: "/goal pause" });
      expect(await receiveText(client, "system_notice")).toBe(
        "Claude Code has no goal pause. Use `/goal clear` to remove the goal.",
      );

      // Measured: the CLI's clear keywords are `clear stop off reset none cancel`,
      // so an un-refused `/goal pause` sets a goal literally named "pause".
      expect(claudeGoalCalls).toEqual([]);
      expect(lastClaude).toBe(first);
      client.close();
    });

  });
});
