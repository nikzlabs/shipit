import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { SessionWorker } from "../../session/session-worker.js";
import { DatabaseManager } from "../../shared/database.js";
import { GitManager } from "../../shared/git.js";
import type { AgentId } from "../../shared/types.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import { ChatHistoryManager } from "../chat-history.js";
import { ContainerSessionRunner } from "../container-session-runner.js";
import type { CredentialStore } from "../credential-store.js";
import { buildApp } from "../index.js";
import { SessionRunner, type SessionRunnerInterface, type SystemTurnDeps } from "../session-runner.js";
import { SessionManager } from "../sessions.js";
import type { TurnOutcome } from "../turn-settlement.js";
import { UsageManager } from "../usage.js";
import { FakeWorkerAgent, waitFor } from "./container-test-helpers.js";
import { testDispatch } from "./dispatch-test-helpers.js";
import {
  StubAuthManager,
  TestClient,
  createTestCredentialStore,
  createTestDatabaseManager,
  createTestSession,
} from "./test-helpers.js";

type RunnerKind = "container" | "local";
const RUNNERS: RunnerKind[] = ["container", "local"];

/** Outlives the interrupt; exits on a kill, a moment later. */
class OneShotAgent extends FakeWorkerAgent {
  onRun?: () => void;
  override run(params: Parameters<FakeWorkerAgent["run"]>[0]): void {
    this.onRun?.();
    super.run(params);
  }
  override kill(): void {
    if (this.killed) return;
    super.kill();
    setTimeout(() => { this.emit("done", 143); }, 20);
  }
  say(text: string): void {
    this.emit("event", { type: "agent_assistant", content: [{ type: "text", text }] });
  }
  result(): void {
    this.emit("event", { type: "agent_result", status: "success", sessionId: "conversation-1" });
  }
}

async function startWorker(agentFactory: (agentId: AgentId) => OneShotAgent): Promise<{ worker: SessionWorker; workerUrl: string }> {
  const worker = new SessionWorker({ agentFactory, port: 0, host: "127.0.0.1" });
  const address = await worker.start();
  return { worker, workerUrl: `http://127.0.0.1:${/:(\d+)$/.exec(address)![1]}` };
}

const quiet = () => new Promise((r) => setTimeout(r, 150));

// Only the container runner drops the exit of a process that left the slot; a fake that keeps
// its listeners hides the fault.
describe.each(RUNNERS)("an answer sent before the asking one-shot turn's result (%s runner)", (kind) => {
  let app: FastifyInstance;
  let tmpDir: string;
  let worker: SessionWorker;
  let workerUrl: string;
  let agents: OneShotAgent[];
  let onRunByTurn: (() => void)[];
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let credentialStore: CredentialStore;
  let client: TestClient;
  let sessionId: string;
  let sessionDir: string;

  beforeEach(async () => {
    agents = [];
    onRunByTurn = [];
    const agentFactory = (agentId: AgentId): OneShotAgent => {
      const agent = new OneShotAgent({ agentId });
      const onRun = onRunByTurn[agents.length];
      if (onRun) agent.onRun = onRun;
      agents.push(agent);
      return agent;
    };
    ({ worker, workerUrl } = await startWorker(agentFactory));
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "one-shot-answer-"));
    dbManager = createTestDatabaseManager();
    sessionManager = new SessionManager(dbManager);
    credentialStore = createTestCredentialStore(tmpDir);
    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory,
      ...(kind === "container"
        ? { runnerFactory: (o) => new ContainerSessionRunner({ ...o, workerUrl }) }
        : {}),
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    ({ sessionId, sessionDir } = await createTestSession(sessionManager, tmpDir, "One-shot answer"));
    client = await TestClient.connect(Number(/:(\d+)$/.exec(address)![1]), sessionId);
    await client.receive();
  });

  afterEach(async () => {
    client.close();
    await app.close();
    await worker.stop();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const runner = (): SessionRunnerInterface => app.runnerRegistry.get(sessionId)!;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: sessionDir, encoding: "utf8" });
  const subjects = () => git("log", "--format=%s", "--", "asking.txt", "answered.txt").trim().split("\n").filter(Boolean);

  async function ask(): Promise<void> {
    const questions = [{ question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red", description: "" }, { label: "Blue", description: "" }] }];
    if (kind === "container") {
      const res = await fetch(`${workerUrl}/agent-ops/ask/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ questions }),
      });
      expect(res.status).toBe(200);
    } else {
      agents[0]!.emit("event", {
        type: "agent_assistant",
        content: [{ type: "tool_use", id: "ask-1", name: "AskUserQuestion", input: { questions } }],
      });
    }
    await waitFor(() => agents[0]!.interrupted, 3000, "the question interrupts the process");
  }

  async function askWithWork(): Promise<void> {
    client.send({ type: "send_message", text: "Start the work", sessionId });
    await waitFor(() => agents[0]?.runCalled ?? false, 5000, "the asking turn runs");
    fs.writeFileSync(path.join(sessionDir, "asking.txt"), "the asking turn's work");
    agents[0]!.say("Prepared the palette");
    await ask();
  }

  const answer = () =>
    client.send({ type: "answer_question", toolUseId: "ask-1", answers: { "0": "Blue" }, text: "Blue", requestId: "answer:ask-1:1" });

  it("commits the asking turn's work under its own summary before the answer's turn runs", async () => {
    const committedAtRun: string[][] = [];
    onRunByTurn[1] = () => { committedAtRun.push(subjects()); };
    await askWithWork();
    answer();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the answer starts a turn");

    expect(agents[0]!.killed).toBe(true);
    expect(agents[1]!.lastParams?.prompt).toContain("Blue");
    expect(committedAtRun).toEqual([["Prepared the palette"]]);

    fs.writeFileSync(path.join(sessionDir, "answered.txt"), "the answer's work");
    agents[1]!.say("Painted it blue");
    agents[1]!.result();
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner().agentBusy && subjects().length === 2, 5000, "the answer's turn ends");
    expect(subjects()).toEqual(["Painted it blue", "Prepared the palette"]);
    await quiet();
    expect(agents).toHaveLength(2);
  });

  it("keeps the asking turn's work when the answer's turn resets the tree", async () => {
    onRunByTurn[1] = () => { git("reset", "--hard", "HEAD"); git("clean", "-fd"); };
    await askWithWork();
    answer();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the answer starts a turn");
    expect(fs.existsSync(path.join(sessionDir, "asking.txt"))).toBe(true);
  });

  it("does the same when live steering was switched off during the asking turn", async () => {
    credentialStore.setLiveSteering(true);
    const committedAtRun: string[][] = [];
    onRunByTurn[1] = () => { committedAtRun.push(subjects()); };
    await askWithWork();
    expect(runner().isStreamingActive).toBe(true);
    credentialStore.setLiveSteering(false);
    answer();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the answer starts a turn");
    expect(agents[0]!.killed).toBe(true);
    expect(committedAtRun).toEqual([["Prepared the palette"]]);
  });

  it("keeps the process and waits for the result with live steering on", async () => {
    credentialStore.setLiveSteering(true);
    await askWithWork();
    answer();
    await waitFor(() => runner().queueLength === 1, 3000, "the answer waits");
    await quiet();
    expect(agents[0]!.killed).toBe(false);
    agents[0]!.result();
    await waitFor(() => agents[0]!.sentMessages.some((m) => m.includes("Blue")), 5000, "the answer enters the process");
    expect(subjects()).toEqual(["Prepared the palette"]);
    expect(agents).toHaveLength(1);
  });

  it("shows the question, then the answer, and no error", async () => {
    await askWithWork();
    answer();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the answer starts a turn");
    agents[1]!.say("Painted it blue");
    agents[1]!.result();
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner().agentBusy, 5000, "the answer's turn ends");
    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/history` });
    const { messages } = res.json() as { messages: { role: string; text: string; isError?: boolean; toolUse?: unknown[] }[] };
    // The empty row is the voice note that announces the question.
    expect(messages.map((m) => (m.isError ? "error" : m.text))).toEqual(
      ["Start the work", "Prepared the palette", "", "Blue", "Painted it blue"],
    );
    expect(messages[1]!.toolUse).toHaveLength(1);
  });

  it("stops the answer's turn on a Stop", async () => {
    await askWithWork();
    answer();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the answer starts a turn");
    client.send({ type: "interrupt_agent" });
    await waitFor(() => agents[1]!.interrupted || agents[1]!.killed, 5000, "the Stop reaches the answer's process");
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner().agentBusy, 5000, "the stopped turn ends");
    await quiet();
    expect(agents).toHaveLength(2);
  });
});

const ONE_SHOT_AGENTS: AgentId[] = ["claude", "codex", "opencode", "grok", "antigravity"];
const CASES = RUNNERS.flatMap((kind) => ONE_SHOT_AGENTS.map((agentId) => ({ kind, agentId })));

describe.each(CASES)("a queued turn that starts at a one-shot $agentId turn's result ($kind runner)", ({ kind, agentId }) => {
  const SESSION_ID = "one-shot-session";
  const SESSION_DIR = "/tmp/one-shot-session";
  let worker: SessionWorker;
  let workerUrl: string;
  let runner: SessionRunnerInterface;
  let agents: OneShotAgent[];
  let db: DatabaseManager;
  let order: string[];
  let prFlow: Promise<void>;

  beforeEach(async () => {
    agents = [];
    order = [];
    prFlow = Promise.resolve();
    const agentFactory = (id: AgentId): OneShotAgent => {
      const agent = new OneShotAgent({ agentId: id });
      const n = agents.push(agent);
      agent.onRun = () => { order.push(`run ${n}`); };
      return agent;
    };
    ({ worker, workerUrl } = await startWorker(agentFactory));
    db = new DatabaseManager(":memory:");
    const sessionManager = new SessionManager(db);
    sessionManager.track(SESSION_ID, "Session", SESSION_DIR);
    const options = { sessionId: SESSION_ID, sessionDir: SESSION_DIR, defaultAgentId: agentId };
    const container = kind === "container" ? new ContainerSessionRunner({ ...options, workerUrl }) : null;
    runner = container ?? new SessionRunner(options);
    let commits = 0;
    const deps: SystemTurnDeps = {
      agentFactory: (id) => container?.createAgent(id) ?? agentFactory(id),
      autoCommit: vi.fn(),
      scheduleAutoPush: () => {},
      commitTurn: async ({ deferPushArm, summary }) => {
        commits += 1;
        const n = commits;
        order.push(`commit ${n}: ${summary}`);
        deferPushArm?.(() => { order.push(`push ${n}`); });
        return `hash-${n}`;
      },
      postTurnPrFlow: async (_sid, _dir, hash) => {
        order.push(`pr ${hash}`);
        await prFlow;
        order.push(`pr done ${hash}`);
      },
      postTurnReleaseFlow: async (_sid, _dir, text) => { order.push(`release: ${text}`); },
      buildRunParams: async (_s, _a, prompt) => ({ prompt, cwd: "/workspace" }),
      listenerDeps: {
        sessionManager,
        chatHistoryManager: new ChatHistoryManager(db),
        usageManager: new UsageManager(db),
        sseBroadcast: () => {},
        broadcastLog: () => {},
        getSelectedModel: () => undefined,
      },
    };
    runner.setSystemTurnDeps!(deps);
    runner.on("idle", () => { order.push("idle"); });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    runner.dispose({ force: true });
    await worker.stop();
    db.close();
  });

  it("runs the first turn's pull request and release steps, then arms its push", async () => {
    let releasePrFlow = (): void => {};
    prFlow = new Promise((resolve) => { releasePrFlow = resolve; });
    const outcomes: TurnOutcome[] = [];
    runner.dispatch(testDispatch({ text: "first", onTurnComplete: (o) => { outcomes.push(o); } }));
    await waitFor(() => agents[0]?.runCalled ?? false, 3000, "the first turn runs");
    runner.dispatch(testDispatch({ text: "second" }), { whenBusy: "queue" });
    const firstProcess = runner.getAgent();
    agents[0]!.say("First work");
    agents[0]!.result();
    await waitFor(() => runner.getAgent() !== firstProcess, 3000, "the queued turn takes the slot");
    agents[0]!.emit("done", 0);
    await waitFor(() => agents[1]?.runCalled ?? false, 3000, "the queued turn runs");
    await waitFor(() => order.includes("pr hash-1"), 1000, "the first turn's pull request step").catch(() => {});
    await quiet();

    expect(order).toContain("pr hash-1");
    expect(order).not.toContain("push 1");
    expect(runner.agentBusy).toBe(true);
    releasePrFlow();
    await waitFor(() => order.includes("push 1"), 3000, "the first turn's push");

    agents[1]!.say("Second work");
    agents[1]!.result();
    agents[1]!.emit("done", 0);
    await waitFor(() => !runner.agentBusy && order.includes("idle"), 3000, "the session is idle");
    await quiet();

    expect(order.filter((step) => !step.startsWith("run"))).toEqual([
      "commit 1: First work", "pr hash-1", "pr done hash-1", "release: First work", "push 1",
      "commit 2: Second work", "pr hash-2", "pr done hash-2", "release: Second work", "push 2",
      "idle",
    ]);
    expect(order.indexOf("commit 1: First work")).toBeLessThan(order.indexOf("run 2"));
    expect(agents).toHaveLength(2);
    expect(outcomes.map((o) => o.status)).toEqual(["completed"]);
  });
});
