import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { SessionWorker } from "../../session/session-worker.js";
import { ContainerSessionRunner, PLACEHOLDER_WORKER_URL } from "../container-session-runner.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager, type PersistedMessage } from "../chat-history.js";
import { UsageManager } from "../usage.js";
import { DatabaseManager } from "../../shared/database.js";
import { resetRunnerTurnState } from "../session-runner.js";
import type { SessionRunnerRegistry, SubagentEvent, SystemTurnDeps } from "../session-runner.js";
import type { SessionContainerManager } from "../session-container.js";
import { reattachInFlightTurns } from "../restart-turn-reattach.js";
import { emitNoticeInTurn } from "../chat-card-persistence.js";
import { recordSteeredMessage } from "../ws-handlers/agent-message-builder.js";
import { handleContainerExited } from "../startup-tasks.js";
import { testDispatch } from "./dispatch-test-helpers.js";
import type {
  AgentProcess,
  AgentProcessEvents,
  AgentId,
  AgentRunParams,
  PermissionMode,
  SubAgentConsultCard,
  WorkerAgentStatus,
} from "../../shared/types.js";

class FakeWorkerAgent extends EventEmitter<AgentProcessEvents> implements AgentProcess {
  readonly agentId: AgentId = "claude";
  runCalled = false;
  lastParams: AgentRunParams | null = null;
  sentMessages: string[] = [];
  killed = false;
  readonly isStreaming = true;

  run(params: AgentRunParams): void {
    this.runCalled = true;
    this.lastParams = params;
  }
  writeStdin(_data: string): void {}
  sendUserMessage(text: string): void { this.sentMessages.push(text); }
  interrupt(): void {}
  kill(): void { this.killed = true; }
  writeMcpConfig(): { mcpConfigPath?: string; runtimeEnv?: Record<string, string>; cleanup?: () => void } {
    return {};
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 3000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor(${label}) timed out after ${timeoutMs}ms`);
}

const SESSION_ID = "restart-session";

describe("Integration: adopting a turn that outlived the orchestrator (docs/240)", () => {
  let worker: SessionWorker;
  let workerUrl: string;
  let lastAgent: FakeWorkerAgent;
  let allAgents: FakeWorkerAgent[];
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let chatHistoryManager: ChatHistoryManager;
  // Writes what the orchestrator before the restart saved.
  let earlierProcess: ChatHistoryManager;
  let usageManager: UsageManager;
  let runners: ContainerSessionRunner[];
  let commits: number;
  let pushes: string[];
  let sseEvents: { event: string; data: unknown }[];

  beforeEach(async () => {
    lastAgent = null as unknown as FakeWorkerAgent;
    allAgents = [];
    runners = [];
    commits = 0;
    pushes = [];
    sseEvents = [];
    worker = new SessionWorker({
      agentFactory: () => {
        lastAgent = new FakeWorkerAgent();
        allAgents.push(lastAgent);
        return lastAgent;
      },
      port: 0,
      host: "127.0.0.1",
    });
    const address = await worker.start();
    const port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
    workerUrl = `http://127.0.0.1:${port}`;

    dbManager = new DatabaseManager(":memory:");
    sessionManager = new SessionManager(dbManager);
    chatHistoryManager = new ChatHistoryManager(dbManager);
    earlierProcess = new ChatHistoryManager(dbManager);
    usageManager = new UsageManager(dbManager);
    sessionManager.track(SESSION_ID, "Restarted session", "/tmp/restart-session");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const r of runners) r.dispose({ force: true });
    await worker.stop();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
  });

  function makeRunner(statusCard = false, url = workerUrl): ContainerSessionRunner {
    const runner = new ContainerSessionRunner({
      sessionId: SESSION_ID,
      sessionDir: "/tmp/restart-session",
      defaultAgentId: "claude",
      workerUrl: url,
    });
    const deps: SystemTurnDeps = {
      agentFactory: (agentId) => runner.createAgent(agentId),
      autoCommit: async () => ({
        commitHash: null, parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [], unreadable: null, hookFailure: null,
      }),
      scheduleAutoPush: (dir) => { pushes.push(dir); },
      commitTurn: async ({ sessionDir }) => {
        commits++;
        pushes.push(sessionDir);
        return "commit-hash-1";
      },
      buildRunParams: async (_sessionId, _agentId, prompt) => ({ prompt, cwd: "/workspace" }),
      statusCardEnabled: () => statusCard,
      listenerDeps: {
        sessionManager,
        chatHistoryManager,
        usageManager,
        sseBroadcast: (event, data) => { sseEvents.push({ event, data }); },
        broadcastLog: () => {},
        getSelectedModel: () => undefined,
      },
    };
    runner.setSystemTurnDeps(deps);
    runners.push(runner);
    return runner;
  }

  async function startPreRestartTurn(runToken = "pre-restart-token", permissionMode?: PermissionMode): Promise<void> {
    const res = await fetch(`${workerUrl}/agent/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: "claude",
        runToken,
        params: { prompt: "refactor the parser", cwd: "/workspace", useStreaming: true, ...(permissionMode ? { permissionMode } : {}) },
      }),
    });
    expect(res.status).toBe(200);
    await waitFor(() => lastAgent?.runCalled, 2000, "worker started the agent");
    lastAgent.emit("event", {
      type: "agent_init",
      agentId: "claude",
      sessionId: "cli-session-1",
      model: "claude-sonnet-4-6",
      tools: [],
    });
    lastAgent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: "MIDTURN_TEXT" }],
    });
  }

  async function openWorkerPermissionRequest(): Promise<string> {
    const res = await fetch(`${workerUrl}/agent-ops/permission/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: "Bash", input: { command: "curl example.com" }, toolUseId: "toolu_live" }),
    });
    const { requestId } = await res.json() as { requestId: string };
    return requestId;
  }

  function savePendingCard(requestId: string, inProgress = false): void {
    earlierProcess.append(SESSION_ID, {
      role: "assistant",
      text: "",
      permissionPrompt: { requestId, phase: "pending", toolName: "Bash", createdAt: new Date().toISOString() },
      ...(inProgress ? { inProgress: true } : {}),
    });
  }

  const cardPhase = (requestId: string) =>
    chatHistoryManager.load(SESSION_ID).find((m) => m.permissionPrompt?.requestId === requestId)?.permissionPrompt?.phase;

  function seedPreCrashHistory(): void {
    earlierProcess.append(SESSION_ID, { role: "user", text: "refactor the parser" });
    earlierProcess.append(SESSION_ID, {
      role: "assistant",
      text: "MIDTURN_TEXT",
      inProgress: true,
    });
  }

  it("worker reports a turn as in flight until agent_result, separately from process residency", async () => {
    const idle = await (await fetch(`${workerUrl}/agent/status`)).json() as WorkerAgentStatus;
    expect(idle.running).toBe(false);
    expect(idle.turnActive).toBe(false);

    await startPreRestartTurn("token-abc");
    const live = await (await fetch(`${workerUrl}/agent/status`)).json() as WorkerAgentStatus;
    expect(live.turnActive).toBe(true);
    expect(live.runToken).toBe("token-abc");
    expect(live.agentId).toBe("claude");
    expect(live.streaming).toBe(true);
    expect(live.turnStartSseSeq).toBeLessThan(live.latestSseSeq);

    lastAgent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-session-1" });
    const done = await (await fetch(`${workerUrl}/agent/status`)).json() as WorkerAgentStatus;
    expect(done.running).toBe(true);
    expect(done.turnActive).toBe(false);
  });

  it("reattaches a live turn: the session comes back running and the replay lands", async () => {
    await startPreRestartTurn();
    seedPreCrashHistory();

    const runner = makeRunner();
    const adopted = await runner.resumeInFlightTurn();

    expect(adopted).toBe(true);
    expect(runner.running).toBe(true);
    await waitFor(() => runner.accumulatedText.includes("MIDTURN_TEXT"), 3000, "replayed assistant text");
    expect(sseEvents.some((e) => e.event === "session_agent_started")).toBe(true);
  });

  it("persists the replayed turn exactly once, replacing the pre-crash partial rows", async () => {
    await startPreRestartTurn();
    seedPreCrashHistory();
    expect(chatHistoryManager.load(SESSION_ID)).toHaveLength(2);

    const runner = makeRunner();
    await runner.resumeInFlightTurn();
    await waitFor(() => runner.accumulatedText.includes("MIDTURN_TEXT"), 3000, "replay");

    lastAgent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "text", text: " and DONE_TEXT" }],
    });
    lastAgent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-session-1" });
    await waitFor(() => !runner.running, 3000, "turn finished");

    const history = chatHistoryManager.load(SESSION_ID);
    expect(history.filter((m) => m.role === "user")).toHaveLength(1);
    const assistantText = history.filter((m) => m.role === "assistant").map((m) => m.text).join("");
    expect(assistantText).toContain("MIDTURN_TEXT");
    expect(assistantText).toContain("DONE_TEXT");
    const occurrences = history
      .map((m) => m.text ?? "")
      .join("\n")
      .split("MIDTURN_TEXT").length - 1;
    expect(occurrences).toBe(1);
    expect(history.some((m) => m.inProgress)).toBe(false);
  });

  it("keeps a card the turn posted before the restart, where it was, through the replayed rows", async () => {
    await startPreRestartTurn();
    seedPreCrashHistory();
    earlierProcess.append(SESSION_ID, {
      role: "assistant",
      text: "",
      inProgress: true,
      settingsProposal: {
        cardId: "set-before-restart",
        target: { key: "roles[].harness", item: "AstraOpenCode" },
        label: "Harness",
        description: "d",
        path: "Settings › Roles",
        from: "claude",
        to: "opencode2",
        phase: "pending",
        createdAt: new Date().toISOString(),
      },
    });

    const runner = makeRunner();
    await runner.resumeInFlightTurn();
    await waitFor(() => runner.accumulatedText.includes("MIDTURN_TEXT"), 3000, "replay");
    lastAgent.emit("event", { type: "agent_assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }] });
    lastAgent.emit("event", { type: "agent_tool_result", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] });
    lastAgent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "DONE_TEXT" }] });
    lastAgent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-session-1" });
    await waitFor(() => !runner.running, 3000, "turn finished");

    const rows = chatHistoryManager.load(SESSION_ID).map((m) => m.settingsProposal?.cardId ?? m.text);
    expect(rows.filter((r) => r === "set-before-restart")).toHaveLength(1);
    expect(rows.indexOf("set-before-restart")).toBeGreaterThan(rows.findIndex((r) => r.includes("MIDTURN_TEXT")));
    expect(rows.indexOf("set-before-restart")).toBeLessThan(rows.findIndex((r) => r.includes("DONE_TEXT")));
  });

  function toolCall(id: string, text: string): void {
    lastAgent.emit("event", { type: "agent_assistant", content: [
      { type: "text", text }, { type: "tool_use", id, name: "Bash", input: { command: "ls" } },
    ] });
    lastAgent.emit("event", { type: "agent_tool_result", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] });
  }

  function saveToolCall(id: string, text: string): void {
    earlierProcess.append(SESSION_ID, {
      role: "assistant", text, inProgress: true,
      toolUse: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }],
      toolResults: [{ toolUseId: id, content: "ok" }],
    });
  }

  const rowTexts = () => chatHistoryManager.load(SESSION_ID).map((m) => m.text);

  it("never saves less than the earlier process did while the replay arrives", async () => {
    await startPreRestartTurn();
    toolCall("t1", "");
    toolCall("t2", "STEP_TWO");
    toolCall("t3", "STEP_THREE");
    earlierProcess.append(SESSION_ID, { role: "user", text: "refactor the parser" });
    saveToolCall("t1", "MIDTURN_TEXT");
    saveToolCall("t2", "STEP_TWO");
    saveToolCall("t3", "STEP_THREE");
    const saved: string[][] = [];
    const replace = chatHistoryManager.replaceInProgress.bind(chatHistoryManager);
    chatHistoryManager.replaceInProgress = (id, rows) => { replace(id, rows); saved.push(rowTexts()); };

    const runner = makeRunner();
    await runner.resumeInFlightTurn();
    await waitFor(() => runner.accumulatedText.includes("STEP_THREE"), 3000, "replay");
    toolCall("t4", "AFTER_REPLAY");
    await waitFor(() => rowTexts().includes("AFTER_REPLAY"), 3000, "row after the replay");

    for (const texts of saved) expect(texts).toContain("STEP_THREE");
    // Once for the whole replay, once for the tool result after it.
    expect(saved).toHaveLength(2);
    expect(rowTexts()).toEqual(["refactor the parser", "MIDTURN_TEXT", "STEP_TWO", "STEP_THREE", "AFTER_REPLAY"]);
  });

  // The worker keeps only its last events, so the replay of a long turn starts in the middle of it.
  function keepLastEvents(count: number): void {
    const { sse } = worker as unknown as { sse: { buffer: unknown[] } };
    sse.buffer.splice(0, sse.buffer.length - count);
  }

  /** The earlier process saved its rows after the worker's latest event. */
  function savedNow(): void {
    const { sse } = worker as unknown as { sse: { latestSeq: number } };
    earlierProcess.replaceInProgress(SESSION_ID, earlierProcess.loadInProgress(SESSION_ID), sse.latestSeq);
  }

  function say(text: string): void {
    lastAgent.emit("event", { type: "agent_assistant", content: [{ type: "text", text }] });
  }

  function saveCard(card: Partial<PersistedMessage>): void {
    earlierProcess.append(SESSION_ID, { role: "assistant", text: "", inProgress: true, ...card });
  }

  const consult = (cardId: string): Partial<PersistedMessage> => ({
    subAgentConsult: { cardId, spawnId: cardId, subAgentId: "codex", status: "success", createdAt: new Date().toISOString() } satisfies SubAgentConsultCard,
  });

  const rowLabels = () => chatHistoryManager.load(SESSION_ID).map((m) => m.subAgentConsult?.cardId ?? m.text);
  // The revision counts every row that is inserted, updated or deleted.
  const rowsWritten = () => chatHistoryManager.transcriptRevision(SESSION_ID);

  it("keeps the rows and card places of a turn that is replayed only from its middle, and then writes one row per save", async () => {
    await startPreRestartTurn();
    earlierProcess.append(SESSION_ID, { role: "user", text: "refactor the parser" });
    toolCall("t0", "");
    saveToolCall("t0", "MIDTURN_TEXT");
    for (let i = 1; i <= 8; i++) {
      toolCall(`t${i}`, `STEP_${i}`);
      saveToolCall(`t${i}`, `STEP_${i}`);
      if (i === 2) saveCard(consult("CONSULT_1"));
      if (i === 7) {
        saveCard(consult("CONSULT_2"));
        saveCard({ text: "NOTICE", notice: true, noticeId: "n1" });
        earlierProcess.append(SESSION_ID, { role: "user", text: "MY_STEER", clientRequestId: "req-1", inProgress: true });
      }
    }
    savedNow();
    // Ended after the last save, so only the replay has it.
    toolCall("t9", "STEP_9");
    keepLastEvents(7);
    const expected = [
      "refactor the parser", "MIDTURN_TEXT", "STEP_1", "STEP_2", "CONSULT_1", "STEP_3", "STEP_4", "STEP_5", "STEP_6",
      "STEP_7", "MY_STEER", "CONSULT_2", "NOTICE", "STEP_8", "STEP_9",
    ];

    const runner = makeRunner();
    await runner.resumeInFlightTurn();
    await waitFor(() => rowTexts().includes("STEP_9"), 3000, "replayed turn saved");
    expect(rowLabels()).toEqual(expected);

    for (let i = 10; i <= 12; i++) {
      const before = rowsWritten();
      toolCall(`t${i}`, `STEP_${i}`);
      await waitFor(() => rowTexts().includes(`STEP_${i}`), 3000, `row ${i}`);
      expect(rowsWritten() - before).toBe(1);
    }
    expect(rowLabels()).toEqual([...expected, "STEP_10", "STEP_11", "STEP_12"]);
  });

  it("keeps the saved rows when the replay starts after the last of them", async () => {
    await startPreRestartTurn();
    toolCall("t1", "");
    toolCall("t2", "STEP_TWO");
    earlierProcess.append(SESSION_ID, { role: "user", text: "refactor the parser" });
    saveToolCall("t1", "MIDTURN_TEXT");
    saveToolCall("t2", "STEP_TWO");
    saveCard(consult("CONSULT"));
    savedNow();
    toolCall("t3", "NEVER_SAVED");
    toolCall("t4", "STEP_FOUR");
    keepLastEvents(2);

    await makeRunner().resumeInFlightTurn();
    await waitFor(() => rowTexts().includes("STEP_FOUR"), 3000, "replayed turn saved");
    expect(rowLabels()).toEqual(["refactor the parser", "MIDTURN_TEXT", "STEP_TWO", "CONSULT", "STEP_FOUR"]);
  });

  it("does not repeat text that a card saved before its tool call", async () => {
    await startPreRestartTurn();
    toolCall("t1", "");
    toolCall("t2", "STEP_TWO");
    earlierProcess.append(SESSION_ID, { role: "user", text: "refactor the parser" });
    saveToolCall("t1", "MIDTURN_TEXT");
    saveToolCall("t2", "STEP_TWO");
    earlierProcess.append(SESSION_ID, { role: "assistant", text: "STEP_THREE", inProgress: true });
    saveCard(consult("CONSULT"));
    say("STEP_THREE");
    savedNow();
    toolCall("t3", "");
    keepLastEvents(4);

    await makeRunner().resumeInFlightTurn();
    await waitFor(() => chatHistoryManager.load(SESSION_ID).some((m) => m.toolUse?.[0]?.id === "t3"), 3000, "replayed turn saved");
    expect(rowLabels()).toEqual(["refactor the parser", "MIDTURN_TEXT", "STEP_TWO", "STEP_THREE", "CONSULT"]);
  });

  it("adds a subagent's work to its call when the replay starts after that call", async () => {
    await startPreRestartTurn();
    const step = (id: string): void => {
      lastAgent.emit("event", { type: "agent_assistant", parentToolUseId: "a1", content: [{ type: "tool_use", id, name: "Read", input: {} }] });
      lastAgent.emit("event", { type: "agent_tool_result", parentToolUseId: "a1", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] });
    };
    lastAgent.emit("event", { type: "agent_assistant", content: [{ type: "tool_use", id: "a1", name: "Agent", input: {} }] });
    for (const id of ["s1", "s2"]) step(id);
    earlierProcess.append(SESSION_ID, { role: "user", text: "refactor the parser" });
    earlierProcess.append(SESSION_ID, {
      role: "assistant", text: "MIDTURN_TEXT", inProgress: true,
      toolUse: [{ type: "tool_use", id: "a1", name: "Agent", input: {} }],
      subagentEvents: ["s1", "s2"].flatMap((id): SubagentEvent[] => [
        { kind: "assistant", parentToolUseId: "a1", text: "", toolUse: [{ type: "tool_use", id, name: "Read", input: {} }] },
        { kind: "tool_result", parentToolUseId: "a1", toolResults: [{ toolUseId: id, content: "ok" }] },
      ]),
    });
    savedNow();
    step("s3");
    keepLastEvents(4);

    await makeRunner().resumeInFlightTurn();
    const calls = () => chatHistoryManager.load(SESSION_ID).at(-1)?.subagentEvents?.flatMap((e) => e.kind === "assistant" ? e.toolUse.map((t) => t.id) : [e.toolResults[0].toolUseId]);
    await waitFor(() => (calls()?.length ?? 0) > 4, 3000, "replayed turn saved");
    expect(rowTexts()).toEqual(["refactor the parser", "MIDTURN_TEXT"]);
    expect(calls()).toEqual(["s1", "s1", "s2", "s2", "s3", "s3"]);
  });

  it("keeps a late result where it was, and text and rows once over two restarts", async () => {
    await startPreRestartTurn();
    earlierProcess.append(SESSION_ID, { role: "user", text: "refactor the parser" });
    const use = (id: string): void => {
      lastAgent.emit("event", { type: "agent_assistant", content: [{ type: "tool_use", id, name: "Bash", input: {} }] });
    };
    const result = (id: string): void => {
      lastAgent.emit("event", { type: "agent_tool_result", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] });
    };
    const restart = async (events: number): Promise<ContainerSessionRunner> => {
      keepLastEvents(events);
      chatHistoryManager = new ChatHistoryManager(dbManager);
      const runner = makeRunner();
      await runner.resumeInFlightTurn();
      return runner;
    };
    const first = await restart(2);
    use("slow");
    use("fast");
    result("fast");
    say("UPDATE");
    result("slow");
    say("AAAA");
    say("AAAA");
    await waitFor(() => first.accumulatedText.endsWith("AAAA"), 3000, "text of the first process");
    const goAway = (runner: ContainerSessionRunner): void => {
      (runner as unknown as { receiveSSEEvent(): void }).receiveSSEEvent = () => undefined;
    };
    goAway(first);

    const expected = ["refactor the parser", "MIDTURN_TEXT", "UPDATE", "AAAAAAAA"];
    const second = await restart(4);
    await waitFor(() => rowTexts().length === 4, 3000, "first replay saved");
    expect(rowTexts()).toEqual(expected);
    expect(chatHistoryManager.load(SESSION_ID)[2].toolResults?.map((r) => r.toolUseId)).toEqual(["slow"]);
    goAway(second);

    say("END");
    await restart(2);
    await waitFor(() => rowTexts().at(-1)!.includes("END"), 3000, "second replay saved");
    expect(rowTexts()).toEqual([...expected.slice(0, 3), "AAAAAAAAEND"]);
  });

  it("keeps the saved rows when the worker lost the events of the replay before it came", async () => {
    await startPreRestartTurn();
    earlierProcess.append(SESSION_ID, { role: "user", text: "refactor the parser" });
    toolCall("t1", "");
    saveToolCall("t1", "MIDTURN_TEXT");
    savedNow();
    say("LOST");
    const runner = makeRunner();
    const inner = runner as unknown as { reconcileWorkerTurnBeforeFirstConnect(): Promise<unknown>; sse: { connect(): Promise<void> } };
    await inner.reconcileWorkerTurnBeforeFirstConnect();
    toolCall("t2", "STEP_TWO");
    keepLastEvents(2);

    void inner.sse.connect();
    await waitFor(() => rowTexts().includes("STEP_TWO"), 3000, "row after the lost events");
    expect(rowTexts()).toEqual(["refactor the parser", "MIDTURN_TEXT", "STEP_TWO"]);
  });

  it("keeps text after a tool result without content in a row of its own", async () => {
    await startPreRestartTurn();
    earlierProcess.append(SESSION_ID, { role: "user", text: "refactor the parser" });
    lastAgent.emit("event", { type: "agent_tool_result", content: [] });
    earlierProcess.append(SESSION_ID, { role: "assistant", text: "MIDTURN_TEXT", inProgress: true });
    saveCard({ text: "NOTICE", notice: true });
    savedNow();
    say("NEXT");
    await makeRunner().resumeInFlightTurn();
    await waitFor(() => rowTexts().some((text) => text.includes("NEXT")), 3000, "replay saved");
    expect(rowTexts()).toEqual(["refactor the parser", "MIDTURN_TEXT", "NOTICE", "NEXT"]);
  });

  it("keeps the saved rows over a second restart when none of the held events came", async () => {
    await startPreRestartTurn();
    seedPreCrashHistory();
    savedNow();
    say("LOST");
    const runner = makeRunner();
    const inner = runner as unknown as {
      reconcileWorkerTurnBeforeFirstConnect(): Promise<unknown>; receiveSSEEvent(): void; sse: { connect(): Promise<void> };
    };
    await inner.reconcileWorkerTurnBeforeFirstConnect();
    say("STILL_OPEN");
    keepLastEvents(1);
    void inner.sse.connect();
    await waitFor(() => runner.accumulatedText.includes("STILL_OPEN"), 3000, "event after the lost ones");
    inner.receiveSSEEvent = () => undefined;

    chatHistoryManager = new ChatHistoryManager(dbManager);
    await makeRunner().resumeInFlightTurn();
    await waitFor(() => rowTexts().some((text) => text.includes("STILL_OPEN")), 3000, "second replay saved");
    expect(rowTexts().join("|")).toBe("refactor the parser|MIDTURN_TEXTSTILL_OPEN");
  });

  it("counts no event as saved when the save after the replay fails", async () => {
    await startPreRestartTurn();
    toolCall("t1", "");
    toolCall("t2", "STEP_TWO");
    seedPreCrashHistory();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const replace = vi.spyOn(chatHistoryManager, "replaceInProgress").mockImplementation(() => { throw new Error("disk full"); });

    const runner = makeRunner();
    await runner.resumeInFlightTurn();
    await waitFor(() => replace.mock.calls.length > 0, 3000, "save after the replay");
    expect(runner.accumulatedText).toContain("STEP_TWO");
    expect(runner.lastPersistedBufferIndex).toBe(0);

    replace.mockRestore();
    toolCall("t3", "AFTER");
    await waitFor(() => rowTexts().includes("AFTER"), 3000, "next save");
    expect(rowTexts()).toContain("STEP_TWO");
    expect(runner.lastPersistedBufferIndex).toBeGreaterThan(0);
  });

  it("saves the replayed turn at once, with what came during the hold behind it", async () => {
    await startPreRestartTurn();
    toolCall("t1", "");
    toolCall("t2", "DURING_THE_RESTART");
    seedPreCrashHistory();
    const runner = makeRunner();
    await (runner as unknown as { reconcileWorkerTurnBeforeFirstConnect(): Promise<unknown> }).reconcileWorkerTurnBeforeFirstConnect();
    recordSteeredMessage(runner, "STEER_IN_HOLD", { assembledPrompt: "STEER_IN_HOLD" });
    emitNoticeInTurn(runner, SESSION_ID, "NOTICE_IN_HOLD", chatHistoryManager);
    expect(rowTexts()).toEqual(["refactor the parser", "MIDTURN_TEXT", "STEER_IN_HOLD", "NOTICE_IN_HOLD"]);

    const { sse } = runner as unknown as { sse: { connect(): Promise<void> } };
    void sse.connect();
    await waitFor(() => rowTexts().includes("DURING_THE_RESTART"), 3000, "replayed turn saved");

    expect(rowTexts()).toEqual([
      "refactor the parser", "MIDTURN_TEXT", "DURING_THE_RESTART", "STEER_IN_HOLD", "NOTICE_IN_HOLD",
    ]);
  });

  it("does not hand the rest of a replay to the next turn", async () => {
    await startPreRestartTurn(undefined, "guarded");
    const requestId = await openWorkerPermissionRequest();
    seedPreCrashHistory();
    savePendingCard(requestId, true);
    const runner = makeRunner();
    const inner = runner as unknown as {
      reconcileWorkerTurnBeforeFirstConnect(): Promise<unknown>;
      sse: { connect(): Promise<void> };
    };
    await inner.reconcileWorkerTurnBeforeFirstConnect();
    // The adopted turn ends without an event, and the next one starts before the stream is back.
    chatHistoryManager.finalizeInProgress(SESSION_ID);
    resetRunnerTurnState(runner);

    void inner.sse.connect();
    toolCall("t9", "NEXT_TURN");
    await waitFor(() => rowTexts().includes("NEXT_TURN"), 3000, "next turn's row");

    expect(chatHistoryManager.load(SESSION_ID).filter((m) => m.permissionPrompt?.requestId === requestId)).toHaveLength(1);
    expect(rowTexts().filter((t) => t === "MIDTURN_TEXT")).toHaveLength(1);
  });

  it("keeps the saved rows when the stream stops in the middle of the replay", async () => {
    await startPreRestartTurn();
    toolCall("t1", "");
    toolCall("t2", "STEP_TWO");
    earlierProcess.append(SESSION_ID, { role: "user", text: "refactor the parser" });
    saveToolCall("t1", "MIDTURN_TEXT");
    saveToolCall("t2", "STEP_TWO");
    const runner = makeRunner();
    const inner = runner as unknown as { receiveSSEEvent(event: { seq?: number }): void };
    const receive = inner.receiveSSEEvent.bind(runner);
    let received = 0;
    inner.receiveSSEEvent = (event) => { if (++received <= 4) receive(event); };
    await runner.resumeInFlightTurn();
    await waitFor(() => received > 4, 3000, "part of the replay");

    handleContainerExited(
      SESSION_ID, 137, undefined,
      { get: () => runner } as unknown as SessionRunnerRegistry,
      undefined, chatHistoryManager, () => {},
    );

    const rows = chatHistoryManager.load(SESSION_ID);
    expect(rows.slice(0, 3).map((m) => m.text)).toEqual(["refactor the parser", "MIDTURN_TEXT", "STEP_TWO"]);
    expect(rows[2]!.toolResults).toHaveLength(1);
  });

  it("keeps the saved rows when the container dies before the replay", async () => {
    await startPreRestartTurn(undefined, "guarded");
    const requestId = await openWorkerPermissionRequest();
    seedPreCrashHistory();
    savePendingCard(requestId, true);
    const runner = makeRunner();
    // Adopts the turn; the stream that replays it is not open yet.
    await (runner as unknown as { reconcileWorkerTurnBeforeFirstConnect(): Promise<unknown> }).reconcileWorkerTurnBeforeFirstConnect();
    expect(runner.running).toBe(true);
    runner.awaitingPermissionIds.add(requestId);

    handleContainerExited(
      SESSION_ID, 137, undefined,
      { get: () => runner } as unknown as SessionRunnerRegistry,
      undefined, chatHistoryManager, () => {},
    );

    expect(rowTexts().slice(0, 3)).toEqual(["refactor the parser", "MIDTURN_TEXT", ""]);
    expect(cardPhase(requestId)).toBe("denied");
    expect(chatHistoryManager.load(SESSION_ID).some((m) => m.inProgress)).toBe(false);
  });

  it("keeps a message the user sent into the turn before the restart, where it was", async () => {
    await startPreRestartTurn();
    toolCall("t1", "");
    seedPreCrashHistory();
    earlierProcess.append(SESSION_ID, { role: "user", text: "MY_STEER", clientRequestId: "req-1", inProgress: true });

    const runner = makeRunner();
    await runner.resumeInFlightTurn();
    await waitFor(() => runner.accumulatedText.includes("MIDTURN_TEXT"), 3000, "replay");
    toolCall("t2", "AFTER_REPLAY");
    lastAgent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-session-1" });
    await waitFor(() => !runner.running, 3000, "turn finished");

    expect(rowTexts()).toEqual(["refactor the parser", "MIDTURN_TEXT", "MY_STEER", "AFTER_REPLAY"]);
    expect(runner.queueLength).toBe(0);
    expect(allAgents).toHaveLength(1);
  });

  it("leaves a saved approval alone when the replay asks for it again", async () => {
    await startPreRestartTurn(undefined, "guarded");
    const requestId = await openWorkerPermissionRequest();
    toolCall("t1", "LAST_REPLAYED");
    seedPreCrashHistory();
    earlierProcess.append(SESSION_ID, {
      role: "assistant", text: "", inProgress: true,
      permissionPrompt: { requestId, phase: "approved", toolName: "Bash", createdAt: new Date().toISOString() },
    });

    const runner = makeRunner();
    await runner.resumeInFlightTurn();
    await waitFor(() => runner.accumulatedText.includes("LAST_REPLAYED"), 3000, "replay");

    expect(cardPhase(requestId)).toBe("approved");
    expect(runner.awaitingPermissionIds.has(requestId)).toBe(false);
  });

  it("does not repeat a saved card that the replay holds too", async () => {
    await startPreRestartTurn(undefined, "guarded");
    lastAgent.emit("event", { type: "agent_compacted", trigger: "auto", preTokens: 900, postTokens: 100 });
    const requestId = await openWorkerPermissionRequest();
    toolCall("t1", "LAST_REPLAYED");
    seedPreCrashHistory();
    earlierProcess.append(SESSION_ID, {
      role: "assistant", text: "", inProgress: true,
      compaction: { id: "compaction-saved", createdAt: new Date().toISOString(), trigger: "auto", preTokens: 900, postTokens: 100 },
    });
    savePendingCard(requestId, true);

    const runner = makeRunner();
    await runner.resumeInFlightTurn();
    await waitFor(() => runner.accumulatedText.includes("LAST_REPLAYED"), 3000, "replay");
    lastAgent.emit("event", { type: "agent_compacted", trigger: "auto", preTokens: 900, postTokens: 100 });
    toolCall("t2", "AFTER_REPLAY");
    await waitFor(() => rowTexts().includes("AFTER_REPLAY"), 3000, "row after the replay");

    const rows = chatHistoryManager.load(SESSION_ID);
    expect(rows.filter((m) => m.permissionPrompt?.requestId === requestId)).toHaveLength(1);
    const compactions = rows.filter((m) => m.compaction).map((m) => m.compaction!.id);
    expect(compactions).toEqual(["compaction-saved", expect.not.stringContaining("saved")]);
  });

  it("runs the post-turn commit + push flow off the replayed agent_result", async () => {
    await startPreRestartTurn();
    seedPreCrashHistory();

    const runner = makeRunner();
    await runner.resumeInFlightTurn();
    await waitFor(() => runner.accumulatedText.includes("MIDTURN_TEXT"), 3000, "replay");

    expect(commits).toBe(0);
    lastAgent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-session-1" });

    await waitFor(() => commits > 0, 3000, "post-turn commit");
    expect(commits).toBe(1);
    expect(pushes).toContain("/tmp/restart-session");
  });

  it("keeps the adopted turn's run token so its agent_done is not ignored as a stale spawn", async () => {
    await startPreRestartTurn("token-xyz");
    seedPreCrashHistory();

    const runner = makeRunner();
    await runner.resumeInFlightTurn();
    await waitFor(() => runner.accumulatedText.includes("MIDTURN_TEXT"), 3000, "replay");

    lastAgent.emit("done", 0);
    await waitFor(() => !runner.running, 3000, "done handled");
    expect(runner.isStreamingActive).toBe(false);
  });

  it("does not adopt (or replay) a turn that already finished before the restart", async () => {
    await startPreRestartTurn();
    lastAgent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-session-1" });
    lastAgent.emit("done", 0);
    const status = await (await fetch(`${workerUrl}/agent/status`)).json() as WorkerAgentStatus;
    expect(status.running).toBe(false);
    expect(status.turnActive).toBe(false);

    const runner = makeRunner();
    const adopted = await runner.resumeInFlightTurn();

    expect(adopted).toBe(false);
    expect(runner.running).toBe(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(runner.accumulatedText).toBe("");
    expect(commits).toBe(0);
  });

  it("keeps a saved card the adopted worker still waits on and denies one it no longer holds (docs/193)", async () => {
    savePendingCard("perm_from_an_older_turn");
    // Claude in Auto mode raises no card (docs/193-sensitive-file-permission req 9).
    await startPreRestartTurn(undefined, "guarded");
    const liveId = await openWorkerPermissionRequest();
    seedPreCrashHistory();
    savePendingCard(liveId, true);

    const runner = makeRunner();
    expect(await runner.resumeInFlightTurn()).toBe(true);

    expect(cardPhase("perm_from_an_older_turn")).toBe("denied");
    expect(runner.awaitingPermissionIds.has(liveId)).toBe(true);
    expect(sseEvents).toContainEqual({ event: "session_attention", data: { sessionId: SESSION_ID, awaitingPermission: true } });
    await waitFor(() => cardPhase(liveId) === "pending", 3000, "replayed live card");
  });

  it("denies a saved card when no adopted turn can relay the answer (docs/193)", async () => {
    // A background subagent's request still waits after the main turn ended.
    await startPreRestartTurn(undefined, "guarded");
    lastAgent.emit("event", { type: "agent_assistant", content: [{ type: "tool_use", id: "agent-bg", name: "Agent", input: {} }] });
    lastAgent.emit("event", { type: "agent_tool_result", content: [{ type: "tool_result", tool_use_id: "agent-bg", content: "launched" }] });
    lastAgent.emit("event", {
      type: "agent_assistant",
      content: [{ type: "tool_use", id: "toolu_live", name: "Bash", input: { command: "curl example.com" } }],
      parentToolUseId: "agent-bg",
    });
    const orphanId = await openWorkerPermissionRequest();
    lastAgent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-session-1" });
    const status = await (await fetch(`${workerUrl}/agent/status`)).json() as WorkerAgentStatus;
    expect(status.turnActive).toBe(false);
    expect(status.pendingPermissionIds).toEqual([orphanId]);
    savePendingCard(orphanId, true);

    const runner = makeRunner();
    expect(await runner.resumeInFlightTurn()).toBe(false);

    expect(cardPhase(orphanId)).toBe("denied");
    expect(runner.awaitingPermissionIds.size).toBe(0);
    // Finalized, so the next turn's in-progress rewrite keeps the denied card.
    expect(chatHistoryManager.load(SESSION_ID).some((m) => m.inProgress)).toBe(false);
  });

  it("denies a saved card when the session gets a new container (docs/193)", async () => {
    savePendingCard("perm_from_the_old_container", true);

    const runner = makeRunner(false, PLACEHOLDER_WORKER_URL);
    runner.attachViewer();

    await waitFor(() => cardPhase("perm_from_the_old_container") === "denied", 3000, "card denied");
    expect(runner.awaitingPermissionIds.size).toBe(0);
  });

  function restartSweep(): Promise<number> {
    return reattachInFlightTurns({
      containerManager: {
        getAll: () => [{ sessionId: SESSION_ID, workerUrl, status: "running", workerBuildId: "current-build" }],
        isStandby: () => false,
        destroyAgentContainer: async () => {},
      } as unknown as SessionContainerManager,
      runnerRegistry: { get: () => undefined, getOrCreate: () => makeRunner() } as unknown as SessionRunnerRegistry,
      sessionManager,
      defaultAgentId: "claude",
      chatHistoryManager,
      orchestratorBuildId: "current-build",
    });
  }

  // The last two cases skip the sweep, as when its probe of this worker failed.
  it.each([
    ["the boot sweep", "sweep"],
    ["the first connect, when a viewer opens the session", "view"],
    ["the first connect, when a message arrives first", "dispatch"],
  ])("keeps the saved part of a turn that finished while the orchestrator was down, through %s", async (_label, path) => {
    await startPreRestartTurn();
    lastAgent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-session-1" });
    lastAgent.emit("done", 0);
    seedPreCrashHistory();

    if (path === "sweep") expect(await restartSweep()).toBe(0);
    const runner = makeRunner();
    if (path === "view") expect(await runner.resumeInFlightTurn()).toBe(false);
    runner.dispatch(testDispatch({ text: "next task" }));
    await waitFor(() => allAgents.length === 2 && allAgents[1]!.runCalled, 3000, "next turn started");
    allAgents[1]!.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "NEXT_TEXT" }] });
    allAgents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "cli-session-1" });
    await waitFor(() => !runner.running, 3000, "next turn finished");

    const history = chatHistoryManager.load(SESSION_ID);
    const text = history.map((m) => m.text ?? "").join("\n");
    expect(text).toContain("NEXT_TEXT");
    expect(text).toContain("MIDTURN_TEXT");
    expect(history.some((m) => m.inProgress)).toBe(false);
  });

  it("leaves a live turn's saved rows to adoption, which saves the turn once", async () => {
    await startPreRestartTurn();
    seedPreCrashHistory();

    expect(await restartSweep()).toBe(1);
    const runner = runners.at(-1)!;
    await waitFor(() => runner.accumulatedText.includes("MIDTURN_TEXT"), 3000, "replay");
    lastAgent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-session-1" });
    await waitFor(() => !runner.running, 3000, "turn finished");

    const history = chatHistoryManager.load(SESSION_ID);
    expect(history.map((m) => m.text ?? "").join("\n").split("MIDTURN_TEXT")).toHaveLength(2);
    expect(history.some((m) => m.inProgress)).toBe(false);
  });

  it("starts no agent when the runner is disposed during the install wait", async () => {
    const runner = makeRunner();
    let installed = (): void => {};
    const waiting = new Promise<void>((resolve) => {
      vi.spyOn(runner as unknown as { _waitForInstallBeforeAgent(): Promise<void> }, "_waitForInstallBeforeAgent")
        .mockImplementation(() => { resolve(); return new Promise<void>((r) => { installed = r; }); });
    });
    runner.dispatch(testDispatch({ text: "do work" }));
    await waiting;
    runner.dispose({ force: true });

    installed();
    await new Promise((r) => setTimeout(r, 200));

    expect(allAgents).toHaveLength(0);
    expect(chatHistoryManager.load(SESSION_ID).some((m) => m.isError)).toBe(false);
    expect(sessionManager.get(SESSION_ID)?.lastTurnErrored ?? false).toBe(false);
  });

  it("does not kill its replacement's agent when it is disposed between two start attempts", async () => {
    await startPreRestartTurn("replacement-token");
    const runner = makeRunner();
    const started = (runner as unknown as { postAgentStart(body: unknown): Promise<void> })
      .postAgentStart({ agentId: "claude", params: { prompt: "old prompt", cwd: "/workspace" } });
    await new Promise((r) => setTimeout(r, 50));
    runner.dispose({ force: true });

    await expect(started).rejects.toThrow("stopped before the agent started");
    expect(allAgents).toHaveLength(1);
    expect(lastAgent.killed).toBe(false);
  });

  it("does not adopt a turn a live runner already owns (no double-wiring)", async () => {
    const runner = makeRunner();
    runner.attachViewer();
    await waitFor(() => !runner.running, 500).catch(() => {});

    const proxy = runner.createAgent("claude");
    proxy.run({ prompt: "hello", cwd: "/workspace" });
    await waitFor(() => lastAgent?.runCalled, 3000, "agent started");

    const adopted = await runner.resumeInFlightTurn();
    expect(adopted).toBe(false);
    expect(runner.getAgent()).toBe(proxy);
  });
});
