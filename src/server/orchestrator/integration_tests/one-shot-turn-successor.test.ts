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
import { POST_TURN_HOLD_MAX_MS } from "../post-turn-hold.js";
import { nextSendOrder } from "../queue-identity.js";
import { buildApp } from "../index.js";
import { SessionRunner, type SessionRunnerInterface, type SystemTurnDeps } from "../session-runner.js";
import { takeSessionHold } from "../session-hold.js";
import { SessionManager } from "../sessions.js";
import type { TurnOutcome } from "../turn-settlement.js";
import { recordSteeredMessage } from "../ws-handlers/agent-message-builder.js";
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
  ignoresKill = false;
  override run(params: Parameters<FakeWorkerAgent["run"]>[0]): void {
    this.onRun?.();
    super.run(params);
  }
  override kill(): void {
    if (this.killed) return;
    super.kill();
    if (this.ignoresKill) return;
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
  let commitGate: Promise<void>;
  let committing: boolean;
  let headGate: Promise<void>;
  let duringInstall: (() => Promise<void>) | null;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let credentialStore: CredentialStore;
  let client: TestClient;
  let sessionId: string;
  let sessionDir: string;

  beforeEach(async () => {
    agents = [];
    onRunByTurn = [];
    commitGate = Promise.resolve();
    committing = false;
    headGate = Promise.resolve();
    duringInstall = null;
    class GatedGit extends GitManager {
      override async getHeadHash(): ReturnType<GitManager["getHeadHash"]> {
        await headGate;
        return super.getHeadHash();
      }
      override async commitPaths(...args: Parameters<GitManager["commitPaths"]>): ReturnType<GitManager["commitPaths"]> {
        await duringInstall?.();
        return super.commitPaths(...args);
      }
      override async autoCommit(...args: Parameters<GitManager["autoCommit"]>): ReturnType<GitManager["autoCommit"]> {
        committing = true;
        await commitGate;
        return super.autoCommit(...args);
      }
    }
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
      createGitManager: (dir: string) => new GatedGit(dir),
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

  async function askWithWork(
    start = () => { client.send({ type: "send_message", text: "Start the work", sessionId }); },
  ): Promise<void> {
    start();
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

  async function finishWithoutExit(): Promise<void> {
    client.send({ type: "send_message", text: "Start the work", sessionId });
    await waitFor(() => agents[0]?.runCalled ?? false, 5000, "the turn runs");
    fs.writeFileSync(path.join(sessionDir, "asking.txt"), "work");
    agents[0]!.say("Prepared the palette");
    agents[0]!.result();
    await waitFor(() => !runner().running, 5000, "the result ends the turn");
    expect(subjects()).toEqual([]);
  }

  async function exitAndExpectCommit(): Promise<void> {
    expect(agents[0]!.killed).toBe(false);
    agents[0]!.emit("done", 0);
    await waitFor(() => subjects().length === 1 && !runner().agentBusy, 5000, "the turn's work is committed");
    expect(subjects()).toEqual(["Prepared the palette"]);
  }

  const addKey = () => app.inject({
    method: "POST",
    url: "/api/credential-routes",
    payload: { serviceId: "deepseek", billingMode: "key", secret: "test-key" },
  });

  it("commits a turn when a credential changes between its result and its exit", async () => {
    await finishWithoutExit();
    expect((await addKey()).statusCode).toBe(200);
    await quiet();
    await exitAndExpectCommit();
  });

  it.each(["disconnect", "sign out", "remove key"])("refuses to %s until the finished turn is committed", async (action) => {
    let id: string;
    let url: string;
    if (action === "remove key") {
      id = (await addKey()).json<{ route: { id: string } }>().route.id;
      url = `/api/credential-routes/${id}`;
    } else {
      const created = await app.inject({ method: "POST", url: "/api/provider-accounts", payload: { provider: "claude", label: "A" } });
      id = created.json<{ account: { id: string } }>().account.id;
      url = action === "disconnect" ? `/api/provider-accounts/claude/${id}` : "/api/provider-accounts/claude";
    }
    await finishWithoutExit();
    runner().residentRoute = { kind: action === "remove key" ? "reserved" : "account", id };

    expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(409);
    await exitAndExpectCommit();
    expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(200);
  });

  it.each([false, true])("leaves a finished turn alone when a rebase abort finds no rebase (a sync prepares: %s)", async (preparing) => {
    await finishWithoutExit();
    const hold = preparing ? takeSessionHold(runner()) : null;
    const res = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/git/rebase/abort` });
    expect(res.statusCode).toBe(200);
    hold?.release();
    await exitAndExpectCommit();
  });

  it("still ends a conflict-resolution process on a rebase abort after its result", async () => {
    await finishWithoutExit();
    const hold = takeSessionHold(runner());
    fs.mkdirSync(path.join(sessionDir, ".git", "rebase-merge"));
    await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/git/rebase/abort` });
    await waitFor(() => agents[0]!.killed, 5000, "the process ends");
    hold.release();
  });

  const installPlugin = () => {
    const catalog = path.join(tmpDir, "marketplace-cache", "claude-plugins-official");
    const skill = path.join(catalog, "plugins", "demo", "skills", "hello");
    fs.mkdirSync(skill, { recursive: true });
    fs.mkdirSync(path.join(catalog, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(catalog, ".claude-plugin", "marketplace.json"), JSON.stringify({
      name: "claude-plugins-official",
      plugins: [{ name: "demo", description: "Demo", source: "./plugins/demo" }],
    }));
    fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: hello\ndescription: say hi\n---\n\nSay hi.\n");
    return app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/plugins/install`,
      payload: { marketplaceId: "claude-plugins-official", pluginName: "demo" },
    });
  };

  it("refuses to install a plugin until the finished turn is committed", async () => {
    await finishWithoutExit();
    expect((await installPlugin()).statusCode).toBe(409);
    await exitAndExpectCommit();
    expect((await installPlugin()).statusCode).toBe(200);
  });

  it("leaves a turn alone that started while a plugin was installed", async () => {
    duringInstall = finishWithoutExit;
    expect((await installPlugin()).statusCode).toBe(200);
    await exitAndExpectCommit();
  });

  it.each([-1000, 1])("holds the commit afresh at a later result, %i ms from the first hold's end", async (offset) => {
    await finishWithoutExit();
    agents[0]!.emit("event", { type: "agent_self_wake", taskId: "bg-1", status: "completed" });
    await waitFor(() => runner().running, 5000, "the process starts a turn of its own");
    const held = () => [runner().turnCommitPending, runner().postTurnWorkInFlight];
    const later = Date.now() + POST_TURN_HOLD_MAX_MS + offset;
    vi.useFakeTimers({ now: later, toFake: ["Date"] });
    try {
      agents[0]!.result();
      await vi.waitFor(() => expect(runner().running).toBe(false), { timeout: 5000 });
      await quiet();
      vi.setSystemTime(later + 5000);
      expect(held()).toEqual([true, true]);
      agents[0]!.emit("done", 0);
      await vi.waitFor(() => expect(subjects()).toEqual(["Prepared the palette"]), { timeout: 5000 });
      await vi.waitFor(() => expect(held()).toEqual([false, false]), { timeout: 5000 });
    } finally {
      vi.useRealTimers();
    }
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

  it("runs the answer before a steer that the asking process never read", async () => {
    credentialStore.setLiveSteering(true);
    await askWithWork();
    recordSteeredMessage(runner(), "also this", { assembledPrompt: "also this" });
    credentialStore.setLiveSteering(false);
    answer();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the answer starts a turn");
    expect(agents[1]!.lastParams?.prompt).toContain("Blue");
    expect(runner().messageQueue.map((m) => m.text)).toEqual(["also this"]);
    runner().clearQueue();
  });

  it("leaves the ended turn's process alone when a queued turn already sets up", async () => {
    await askWithWork();
    client.send({ type: "send_message", text: "Queued work", sessionId });
    await waitFor(() => runner().queueLength === 1, 5000, "the message waits");
    let openSetup = (): void => {};
    let settingUp = false;
    runner().on("message", (m) => {
      if (m.type !== "queue_updated" || !m.dequeued || settingUp) return;
      settingUp = true;
      headGate = new Promise((resolve) => { openSetup = resolve; });
    });
    agents[0]!.result();
    await waitFor(() => settingUp && runner().running, 5000, "the queued turn sets up");
    answer();
    await waitFor(() => runner().queueLength === 1, 5000, "the answer waits");
    expect(agents[0]!.killed).toBe(false);
    openSetup();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the queued turn runs");
    expect(agents[1]!.lastParams?.prompt).toContain("Queued work");
    agents[1]!.result();
    agents[1]!.emit("done", 0);
    await waitFor(() => agents[2]?.runCalled ?? false, 5000, "the answer runs");
    expect(agents[2]!.lastParams?.prompt).toContain("Blue");
  });

  it("keeps an unread steer when the queue is full", async () => {
    credentialStore.setLiveSteering(true);
    await askWithWork();
    recordSteeredMessage(runner(), "also this", { assembledPrompt: "also this", sendOrder: nextSendOrder() });
    runner().enqueue({ text: "sent later", execution: "dispatched" });
    runner().messageQueue.unshift({ text: "sent first", execution: "dispatched", sendOrder: 0 });
    for (let i = runner().queueLength; i < 50; i++) runner().enqueue({ text: `waiting ${i}`, execution: "dispatched" });
    credentialStore.setLiveSteering(false);
    answer();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the answer starts a turn");
    expect(agents[1]!.lastParams?.prompt).toContain("Blue");
    expect(runner().queueLength).toBe(51);
    expect(runner().messageQueue.slice(0, 3).map((m) => m.text)).toEqual(["sent first", "also this", "sent later"]);
    runner().clearQueue();
  });

  it("settles the asking turn when its result committed but no queued turn took its place", async () => {
    const outcomes: TurnOutcome[] = [];
    await askWithWork(() => {
      app.runnerRegistry.getOrCreate(sessionId, sessionDir, "claude")
        .dispatch(testDispatch({ text: "Start the work", onTurnComplete: (o) => { outcomes.push(o); } }));
    });
    // The question holds an automatic turn: the drain commits for it and then starts nothing.
    runner().dispatch(testDispatch({ text: "Automatic work", automatic: true }), { whenBusy: "queue" });
    runner().enqueue({ text: "More automatic work", execution: "dispatched", automatic: true });
    agents[0]!.result();
    await waitFor(() => subjects().length === 1 && !runner().turnCommitPending && runner().queueLength === 0, 5000, "the commit settles");
    // Before the exit, which the next kill makes the runner drop.
    await waitFor(() => !runner().postTurnWorkInFlight && outcomes.length > 0, 5000, "the asking turn ends");
    expect(outcomes.map((o) => o.status)).toEqual(["completed"]);
    answer();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the answer starts a turn");
    expect(subjects()).toEqual(["Prepared the palette"]);
  });

  it("leaves the order of what already waits as the browser shows it", async () => {
    await askWithWork();
    runner().enqueue({ text: "a follow-up", execution: "dispatched" });
    runner().messageQueue.push({ text: "restored automatic work", execution: "dispatched", automatic: true });
    let openGate = (): void => {};
    commitGate = new Promise((resolve) => { openGate = resolve; });
    answer();
    await waitFor(() => committing, 5000, "the asking turn's commit is open");
    expect(runner().getQueueSnapshot().map((m) => m.text)).toEqual(["Blue", "a follow-up", "restored automatic work"]);
    runner().clearQueue();
    openGate();
  });

  it("does not wait for the exit of a process that never ends", async () => {
    await askWithWork();
    agents[0]!.ignoresKill = true;
    answer();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the answer starts a turn");
    expect(subjects()).toEqual(["Prepared the palette"]);
  });

  it("settles a dispatched asking turn as interrupted, so its sender does not deliver it again", async () => {
    const outcomes: TurnOutcome[] = [];
    await askWithWork(() => {
      app.runnerRegistry.getOrCreate(sessionId, sessionDir, "claude")
        .dispatch(testDispatch({ text: "Start the work", onTurnComplete: (o) => { outcomes.push(o); } }));
    });
    answer();
    await waitFor(() => (agents[1]?.runCalled ?? false) && outcomes.length > 0, 5000, "the asking turn settles");
    expect(outcomes.map((o) => o.status)).toEqual(["interrupted"]);
  });

  it("runs the answer ahead of a queue that is full", async () => {
    await askWithWork();
    for (let i = runner().queueLength; i < 50; i++) runner().enqueue({ text: `waiting ${i}`, execution: "dispatched" });
    answer();
    await waitFor(() => agents[1]?.runCalled ?? false, 5000, "the answer starts a turn");
    expect(agents[1]!.lastParams?.prompt).toContain("Blue");
    expect(subjects()).toEqual(["Prepared the palette"]);
    expect(runner().queueLength).toBe(50);
    runner().clearQueue();
  });

  it("does not report the asking turn as dropped when the runner goes away during its commit", async () => {
    let openGate = (): void => {};
    commitGate = new Promise((resolve) => { openGate = resolve; });
    const outcomes: TurnOutcome[] = [];
    await askWithWork(() => {
      app.runnerRegistry.getOrCreate(sessionId, sessionDir, "claude")
        .dispatch(testDispatch({ text: "Start the work", onTurnComplete: (o) => { outcomes.push(o); } }));
    });
    answer();
    await waitFor(() => committing, 5000, "the asking turn's commit is open");
    runner().dispose({ force: true });
    openGate();
    await waitFor(() => outcomes.length > 0, 5000, "the asking turn settles");
    expect(outcomes.map((o) => o.status)).toEqual(["interrupted"]);
  });

  it("starts no turn after a Stop during the asking turn's commit, which still finishes", async () => {
    let openGate = (): void => {};
    commitGate = new Promise((resolve) => { openGate = resolve; });
    await askWithWork();
    answer();
    await waitFor(() => committing, 5000, "the asking turn's commit is open");
    client.send({ type: "interrupt_agent" });
    await waitFor(() => runner().queueLength === 0, 5000, "the Stop returns the answer");
    openGate();
    await waitFor(() => !runner().agentBusy && subjects().length === 1, 5000, "the commit finishes");
    await quiet();
    expect(agents).toHaveLength(1);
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
  let commitGate: Promise<void>;

  beforeEach(async () => {
    agents = [];
    // Of this test alone: a turn that the last one cut off can still write to its own.
    const steps: string[] = [];
    order = steps;
    prFlow = Promise.resolve();
    commitGate = Promise.resolve();
    const agentFactory = (id: AgentId): OneShotAgent => {
      const agent = new OneShotAgent({ agentId: id });
      const n = agents.push(agent);
      agent.onRun = () => { steps.push(`run ${n}`); };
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
        steps.push(`commit ${n}: ${summary}`);
        await commitGate;
        deferPushArm?.(() => { steps.push(`push ${n}`); });
        return `hash-${n}`;
      },
      postTurnPrFlow: async (_sid, _dir, hash) => {
        steps.push(`pr ${hash}`);
        await prFlow;
        steps.push(`pr done ${hash}`);
      },
      postTurnReleaseFlow: async (_sid, _dir, text) => { steps.push(`release: ${text}`); },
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
    runner.on("idle", () => { steps.push("idle"); });
  });

  afterEach(async () => {
    runner.dispose({ force: true });
    await worker.stop();
    db.close();
  });

  it("does the same when the process loses its slot during the first turn's commit", async () => {
    let openCommit = (): void => {};
    commitGate = new Promise((resolve) => { openCommit = resolve; });
    const outcomes: TurnOutcome[] = [];
    runner.dispatch(testDispatch({ text: "first", onTurnComplete: (o) => { outcomes.push(o); } }));
    await waitFor(() => agents[0]?.runCalled ?? false, 3000, "the first turn runs");
    runner.dispatch(testDispatch({ text: "second" }), { whenBusy: "queue" });
    agents[0]!.say("First work");
    agents[0]!.result();
    await waitFor(() => order.includes("commit 1: First work"), 3000, "the commit is open");
    // As an account sign-out does.
    runner.getAgent()!.kill();
    runner.setAgent(null);
    openCommit();
    await waitFor(() => order.includes("push 1"), 3000, "the first turn's push");
    await waitFor(() => !runner.postTurnWorkInFlight && outcomes.length > 0, 3000, "the first turn ends");
    expect(order.filter((step) => !step.startsWith("run"))).toEqual(
      ["commit 1: First work", "pr hash-1", "pr done hash-1", "release: First work", "push 1"],
    );
    expect(outcomes.map((o) => o.status)).toEqual(["completed"]);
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
    await waitFor(() => order.includes("pr hash-1"), 3000, "the first turn's pull request step");
    await quiet();
    expect(order).not.toContain("push 1");
    expect(runner.postTurnWorkInFlight).toBe(true);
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
