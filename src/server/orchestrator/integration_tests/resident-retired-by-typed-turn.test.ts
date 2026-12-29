import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { SessionRunnerInterface, SystemTurnDeps } from "../session-runner.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitFor,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";

const flow = vi.hoisted(() => ({
  order: [] as string[],
  commits: 0,
  prFlows: 0,
  gate: Promise.resolve(),
}));

// The composer's turns build their own deps, so the commit and network steps are replaced here.
vi.mock("../turn-executor.js", async () => {
  // eslint-disable-next-line no-restricted-syntax -- vitest's blessed form
  const real = await vi.importActual<typeof import("../turn-executor.js")>("../turn-executor.js");
  const executeAgentTurn: typeof real.executeAgentTurn = (runner, deps, agent, input) => {
    const stubbed: SystemTurnDeps = {
      ...deps,
      commitTurn: async ({ deferPushArm }) => {
        const n = ++flow.commits;
        flow.order.push(`commit-${n}`);
        deferPushArm?.(() => flow.order.push(`push-${n}`));
        return `abc${n}`;
      },
      postTurnPrFlow: async () => {
        const n = ++flow.prFlows;
        flow.order.push(`pr-start-${n}`);
        if (n === 1) await flow.gate;
        flow.order.push(`pr-end-${n}`);
      },
    };
    return real.executeAgentTurn(runner, stubbed, agent, input);
  };
  return { ...real, executeAgentTurn };
});

/** The composer's path of `resident-retired-by-drain.test.ts`, with a credential release of its own. */
describe("Integration: a typed message retires the resident process", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let lastClaude: FakeClaudeProcess = null as never;
  let releasePrFlow: () => void;

  beforeEach(async () => {
    flow.order.length = 0;
    flow.commits = 0;
    flow.prFlows = 0;
    flow.gate = new Promise<void>((resolve) => { releasePrFlow = resolve; });
    // Gives the session a route that is not the one its resident process claims below.
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-typed-retire-"));
    lastClaude = null as never;
    const credentialStore = createTestCredentialStore(tmpDir);
    credentialStore.setLiveSteering(true);
    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager: new SessionManager(dbManager),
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
    releasePrFlow();
    await app.close();
    dbManager.close();
    vi.unstubAllEnvs();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* cleanup only */ }
  });

  const RETIREMENTS: [string, (runner: SessionRunnerInterface) => void][] = [
    ["its credential is released", (r) => { r.residentRoute = { kind: "account", id: "gone" }; }],
    ["the model changed", (r) => { r.appliedSpawnIdentity = "claude::other::default"; }],
  ];

  describe.each(RETIREMENTS)("because %s", (_name, retire) => {
    it.each(["queued before the result", "sent during the pull request step"])(
      "and the finished turn keeps its lease and push order for a message %s",
      async (when) => {
        const client = await TestClient.connect(port);
        client.send({ type: "send_message", text: "first" });
        const first = await waitForClaude(() => lastClaude);
        first.initSession("agent-sid");
        const runner = app.runnerRegistry.get(client.sessionId)!;
        expect(first.lastUseStreaming).toBe(true);

        if (when === "queued before the result") {
          runner.enqueue({ text: "second", execution: "interactive" });
          retire(runner);
          first.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
        } else {
          first.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
          await waitFor(() => flow.order.includes("pr-start-1"), "the pull request step");
          retire(runner);
          client.send({ type: "send_message", text: "second" });
        }
        const second = await waitForClaude(() => lastClaude, first);
        await waitFor(() => flow.order.includes("pr-start-1"), "the pull request step");

        expect(first.killed).toBe(true);
        expect(flow.order).toEqual(["commit-1", "pr-start-1"]);
        expect(runner.postTurnWorkInFlight).toBe(true);

        second.initSession("agent-sid");
        second.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
        await waitFor(() => flow.order.includes("push-2"), "the second turn's push");
        expect(flow.order).not.toContain("push-1");
        expect(runner.agentBusy).toBe(true);

        releasePrFlow();
        await waitFor(() => !runner.agentBusy, "both turns' leases ended");
        expect(runner.turnCommitPending).toBe(false);
        expect(flow.order.indexOf("push-1")).toBeGreaterThan(flow.order.indexOf("pr-end-1"));
        expect([...flow.order].sort()).toEqual([
          "commit-1", "commit-2", "pr-end-1", "pr-end-2", "pr-start-1", "pr-start-2", "push-1", "push-2",
        ]);
        client.close();
      },
    );
  });
});
