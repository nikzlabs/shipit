import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { testDispatch } from "./dispatch-test-helpers.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { SystemTurnDeps } from "../session-runner.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitFor,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";

const executorDeps = vi.hoisted(() => [] as unknown[]);
const executorRunners = vi.hoisted(() => [] as ({ running: boolean; agentBusy: boolean } | null)[]);

vi.mock("../turn-executor.js", async () => {
  // eslint-disable-next-line no-restricted-syntax -- vitest's blessed form
  const real = await vi.importActual<typeof import("../turn-executor.js")>("../turn-executor.js");
  const executeAgentTurn: typeof real.executeAgentTurn = (runner, deps, agent, input) => {
    executorDeps.push(deps);
    executorRunners.push(runner);
    return real.executeAgentTurn(runner, deps, agent, input);
  };
  return { ...real, executeAgentTurn };
});

/**
 * A message from the composer builds its executor in `runAgentWithMessage`
 * (`ws-handlers/agent-execution.ts`), not in the runner's dispatch, and its resident CLI
 * starts turns of its own like any other. The unit tests inject the stand-down hooks, so
 * they stay green when this site does not pass them (docs/140-live-steering Phase 6.13).
 */
describe("Integration: a composer turn can stand down into a continuation", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let lastClaude: FakeClaudeProcess = null as never;
  let sessionManager: SessionManager;
  let credentialStore: ReturnType<typeof createTestCredentialStore>;

  beforeEach(async () => {
    executorDeps.length = 0;
    executorRunners.length = 0;
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-stand-down-"));
    lastClaude = null as never;

    sessionManager = new SessionManager(dbManager);
    credentialStore = createTestCredentialStore(tmpDir);
    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      chatHistoryManager: new ChatHistoryManager(dbManager),
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => {
        lastClaude = new FakeClaudeProcess();
        return lastClaude as never;
      },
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
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* cleanup only */ }
  });

  it("hands the executor stand-down hooks that start the continuation turn", async () => {
    const client = await TestClient.connect(port);
    client.send({ type: "send_message", text: "Do the work" });
    const first = await waitForClaude(() => lastClaude);
    first.initSession("turn-one");

    const deps = executorDeps[0] as SystemTurnDeps;
    const runner = executorRunners[0];
    expect(deps.recordStandDown).toBeTypeOf("function");

    // As the executor does: the stand-down is recorded at the stopped turn's result, and the
    // continuation starts once that turn's teardown is over.
    first.finish("turn-one");
    await waitFor(() => !runner?.running && !runner?.agentBusy, "the first turn's teardown");
    deps.recordStandDown?.({ sessionId: client.sessionId, agentId: "claude", cause: "auth" });
    await deps.continueAfterStandDown?.(client.sessionId);
    const continuation = await waitForClaude(() => lastClaude, first);

    const told = fs.readFileSync(
      new URL("../prompts/auth-continuation-wake.md", import.meta.url),
      "utf8",
    ).trim();
    expect(continuation.lastPrompt).toContain(told);

    continuation.initSession("turn-one");
    continuation.finish("turn-one");
  });

  it("does not take a steer into Plan during a Guarded turn for a refusal of Guarded", async () => {
    const client = await TestClient.connect(port);
    client.send({ type: "send_message", text: "Do the work", permissionMode: "guarded" });
    const claude = await waitForClaude(() => lastClaude);
    const runner = app.runnerRegistry.get(client.sessionId)!;
    await waitFor(() => runner.appliedPermissionMode === "guarded", "the turn runs in Guarded");
    runner.appliedPermissionMode = "plan";
    claude.emit("event", { type: "agent_init", agentId: "claude", sessionId: "turn-one", tools: [], permissionMode: "plan" });
    expect(runner.guardedUnavailable).toBe(false);
    claude.finish("turn-one");
  });

  it("keeps the mode when a dispatched turn's process dies without a result", async () => {
    credentialStore.setDeclaredSetting("advanced.retryTransientProviderErrors", true);
    const client = await TestClient.connect(port);
    client.send({ type: "send_message", text: "Hello" });
    const first = await waitForClaude(() => lastClaude);
    first.initSession("turn-one");
    first.finish("turn-one");
    const runner = app.runnerRegistry.get(client.sessionId)!;
    await waitFor(() => !runner.running && !runner.agentBusy, "the first turn's teardown");
    runner.dispatch(testDispatch({ text: "Do the work", permissionMode: "plan" }));
    const claude = await waitForClaude(() => lastClaude, first);
    claude.initSession("turn-one");
    // The agent changed the mode, so the dispatch no longer tells it.
    runner.appliedPermissionMode = "guarded";
    claude.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Partial" }] });
    claude.emit("log", "stderr", "API Error: 503 Service Unavailable");
    claude.emit("done", 1);
    const waiting = () => sessionManager.getQuotaResume(client.sessionId);
    await waitFor(() => waiting() !== undefined, "the continuation is recorded");
    expect(waiting()!.permissionMode).toBe("guarded");
  });

  it("takes Guarded as available when the process confirms it after a steer into Plan", async () => {
    const client = await TestClient.connect(port);
    client.send({ type: "send_message", text: "Do the work", permissionMode: "guarded" });
    const claude = await waitForClaude(() => lastClaude);
    const runner = app.runnerRegistry.get(client.sessionId)!;
    await waitFor(() => runner.appliedPermissionMode === "guarded", "the turn runs in Guarded");
    // An earlier account refused it.
    runner.guardedUnavailable = true;
    runner.appliedPermissionMode = "plan";
    claude.emit("event", { type: "agent_init", agentId: "claude", sessionId: "turn-one", tools: [], permissionMode: "auto" });
    expect(runner.guardedUnavailable).toBe(false);
    claude.finish("turn-one");
  });

  it.each([
    ["plan", "result"],
    ["guarded", "result"],
    ["plan", "process error"],
    ["guarded", "exit without a result"],
    [undefined, "result"],
  ] as const)("after a temporary provider error in %s mode (%s), the continuation runs in the same mode", async (permissionMode, how) => {
    credentialStore.setDeclaredSetting("advanced.retryTransientProviderErrors", true);
    const client = await TestClient.connect(port);
    client.send({ type: "send_message", text: "Do the work", ...(permissionMode ? { permissionMode } : {}) });
    const first = await waitForClaude(() => lastClaude);
    first.initSession("turn-one");
    const error = "API Error: 503 Service Unavailable";
    if (how === "result") {
      first.emit("event", { type: "agent_result", status: "error", error, sessionId: "turn-one" });
      first.emit("done", 1);
    } else if (how === "process error") {
      first.emit("error", new Error(error));
    } else {
      first.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "Partial" }] });
      first.emit("log", "stderr", error);
      first.emit("done", 1);
    }
    const waiting = () => sessionManager.getQuotaResume(client.sessionId);
    await waitFor(() => waiting() !== undefined, "the continuation is recorded");
    const runner = executorRunners[0];
    await waitFor(() => !runner?.running && !runner?.agentBusy, "the first turn's teardown");

    // The wait is over.
    sessionManager.setQuotaResume(client.sessionId, { ...waiting()!, notBefore: new Date(0).toISOString() });
    await (executorDeps[0] as SystemTurnDeps).continueAfterStandDown?.(client.sessionId);
    const continuation = await waitForClaude(() => lastClaude, first);

    expect(continuation.lastPermissionMode).toBe(permissionMode);
    // ShipIt dispatched this turn itself, and it fails too.
    continuation.initSession("turn-one");
    continuation.emit("event", { type: "agent_result", status: "error", error, sessionId: "turn-one" });
    continuation.emit("done", 1);
    await waitFor(() => waiting()?.transientRetry === 2, "the next continuation is recorded");
    expect(waiting()!.permissionMode).toBe(permissionMode);
  });
});
