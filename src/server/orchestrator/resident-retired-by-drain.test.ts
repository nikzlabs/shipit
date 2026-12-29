import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionRunner } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import type { TurnOutcome } from "./turn-settlement.js";
import type { AgentId } from "../shared/types.js";
import { forgetMcpSignInSpawn, recordMcpSignInSpawn } from "./mcp-sign-in-spawn-record.js";
import { forgetStatusCardSpawn, recordStatusCardSpawn } from "./session-status-spawn-record.js";
import { forgetServiceMcpSpawn, recordServiceMcpSpawn } from "./service-mcp.js";
import {
  flushTurn as flush,
  makeFakeAgent,
  makeListenerDeps,
  testDispatch,
  waitForTurn as waitFor,
  type FakeAgent,
} from "./integration_tests/dispatch-test-helpers.js";

const SESSION = "s-retired";

interface Harness {
  runner: SessionRunner;
  agents: FakeAgent[];
  deps: SystemTurnDeps;
  session: { model: string; agentResumeAt?: string };
}

/**
 * With live steering on, the next turn can need a process of its own while the finished turn's
 * pull request step still runs. The finished turn keeps its lease, and its push stays last
 * (CLAUDE.md, post-turn invariant 5).
 */
describe("a resident process retired while its turn's post-turn sequence runs", () => {
  let repoDir: string;
  let order: string[];
  let releasePrFlow: () => void;

  function setup(): Harness {
    const agents: FakeAgent[] = [];
    const session: Harness["session"] = { model: "opus" };
    const runner = new SessionRunner({ sessionId: SESSION, sessionDir: repoDir, defaultAgentId: "claude" as AgentId });
    let commits = 0;
    let prFlows = 0;
    const gate = new Promise<void>((resolve) => { releasePrFlow = resolve; });
    const deps = {
      agentFactory: () => {
        const a = makeFakeAgent();
        agents.push(a);
        return a as unknown as ReturnType<SystemTurnDeps["agentFactory"]>;
      },
      autoCommit: vi.fn(),
      scheduleAutoPush: vi.fn(),
      steerInputs: () => ({ liveSteering: true, steeringCapable: true }),
      commitTurn: vi.fn(async ({ deferPushArm }) => {
        const n = ++commits;
        order.push(`commit-${n}`);
        deferPushArm?.(() => order.push(`push-${n}`));
        return `abc${n}`;
      }),
      postTurnPrFlow: vi.fn(async () => {
        const n = ++prFlows;
        order.push(`pr-start-${n}`);
        if (n === 1) await gate;
        order.push(`pr-end-${n}`);
      }),
      postTurnReleaseFlow: vi.fn(async () => { order.push("release-flow"); }),
      listenerDeps: makeListenerDeps({ sessionManager: { get: vi.fn(() => session) } }),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
    } as unknown as SystemTurnDeps;
    runner.setSystemTurnDeps(deps);
    return { runner, agents, deps, session };
  }

  beforeEach(() => {
    order = [];
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-retired-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    forgetMcpSignInSpawn(SESSION);
    forgetStatusCardSpawn(SESSION);
    forgetServiceMcpSpawn(SESSION);
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  const result = (agent: FakeAgent): void => {
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
  };
  const started = (h: Harness, n: number): Promise<void> =>
    waitFor(() => h.agents[n - 1]?.run.mock.calls.length === 1, `agent ${n} started`);

  const RETIREMENTS: [string, (h: Harness) => void][] = [
    ["account failover", (h) => {
      let owed = true;
      h.deps.needsAccountFailover = () => { const now = owed; owed = false; return now; };
    }],
    ["a changed model", (h) => { h.runner.appliedSpawnIdentity = "claude::fable::default"; }],
    ["a pending rewind", (h) => { h.session.agentResumeAt = "msg-1"; }],
    ["a changed status card setting", (h) => {
      recordStatusCardSpawn(SESSION, "actions");
      h.deps.agentCardMode = () => "status";
    }],
    ["changed service MCP servers", (h) => {
      recordServiceMcpSpawn(SESSION, [{ name: "gone" }] as never);
      Object.assign(h.runner, { serviceMcp: () => ({ servers: [] }) });
    }],
    ["a changed MCP sign-in", (h) => {
      recordMcpSignInSpawn(SESSION, "old");
      h.deps.mcpSignInKey = () => "new";
    }],
  ];

  describe.each(RETIREMENTS)("%s", (_name, retire) => {
    it.each(["queued before the result", "sent during the pull request step"])(
      "keeps the finished turn's lease and push order for a message %s",
      async (when) => {
        const h = setup();
        const { runner, agents } = h;
        const outcomes: TurnOutcome[] = [];
        runner.dispatch(testDispatch({ text: "first", onTurnComplete: (o) => outcomes.push(o) }));
        await started(h, 1);

        const queuedFirst = when === "queued before the result";
        if (queuedFirst) runner.enqueue({ text: "second", execution: "dispatched" });
        else {
          result(agents[0]!);
          await waitFor(() => order.includes("pr-start-1"), "the pull request step");
        }
        retire(h);
        if (queuedFirst) result(agents[0]!);
        else runner.dispatch(testDispatch({ text: "second" }));
        await started(h, 2);
        await waitFor(() => order.includes("pr-start-1"), "the pull request step");
        await flush();

        expect(agents[0]!.kill).toHaveBeenCalled();
        expect(order).toEqual(["commit-1", "pr-start-1"]);
        expect(runner.postTurnWorkInFlight).toBe(true);
        expect(outcomes.map((o) => o.status)).toEqual(["completed"]);

        // The second turn ends while the first one's step is still open.
        result(agents[1]!);
        await waitFor(() => order.includes("push-2"), "the second turn's push");
        await flush();
        expect(runner.running).toBe(false);
        expect(order).not.toContain("push-1");
        expect(runner.agentBusy).toBe(true);

        releasePrFlow();
        await waitFor(() => order.includes("push-1"), "the first turn's push");
        await flush();
        expect(order.indexOf("push-1")).toBeGreaterThan(order.indexOf("pr-end-1"));
        for (const step of ["commit-1", "pr-start-1", "push-1", "commit-2", "pr-start-2", "push-2"]) {
          expect(order.filter((s) => s === step), step).toHaveLength(1);
        }
        expect(order).toHaveLength(9);
        expect(agents).toHaveLength(2);
        expect(outcomes).toHaveLength(1);
        expect(runner.postTurnWorkInFlight).toBe(false);
        expect(runner.turnCommitPending).toBe(false);
        expect(runner.agentBusy).toBe(false);
        runner.dispose({ force: true });
      },
    );
  });

  it("keeps both holds when the process is retired before the commit starts", async () => {
    const h = setup();
    h.runner.dispatch(testDispatch({ text: "first" }));
    await started(h, 1);
    result(h.agents[0]!);
    expect(order).toEqual([]);

    h.agents[0]!.emit("superseded");

    expect(h.runner.postTurnWorkInFlight).toBe(true);
    expect(h.runner.turnCommitPending).toBe(true);
    releasePrFlow();
    await waitFor(() => !h.runner.postTurnWorkInFlight, "the lease ended");
    expect(order).toEqual(["commit-1", "pr-start-1", "pr-end-1", "release-flow", "push-1"]);
    expect(h.runner.turnCommitPending).toBe(false);
    h.runner.dispose({ force: true });
  });

  it("keeps the lease and the push behind the release step too", async () => {
    const h = setup();
    let releaseReleaseFlow: () => void = () => {};
    const gate = new Promise<void>((resolve) => { releaseReleaseFlow = resolve; });
    h.deps.postTurnReleaseFlow = vi.fn(async () => {
      order.push("release-start");
      await gate;
      order.push("release-end");
    });
    releasePrFlow();
    h.runner.dispatch(testDispatch({ text: "first" }));
    await started(h, 1);
    h.runner.enqueue({ text: "second", execution: "dispatched" });
    h.runner.appliedSpawnIdentity = "claude::fable::default";
    result(h.agents[0]!);
    await started(h, 2);
    await waitFor(() => order.includes("release-start"), "the release step");
    await flush();

    // The second turn still runs, so the first one's release step is not skipped.
    expect(order).toEqual(["commit-1", "pr-start-1", "pr-end-1", "release-start"]);
    expect(h.runner.postTurnWorkInFlight).toBe(true);
    releaseReleaseFlow();
    await waitFor(() => !h.runner.postTurnWorkInFlight, "the lease ended");
    expect(order.slice(-2)).toEqual(["release-end", "push-1"]);
    h.runner.dispose({ force: true });
  });

  it("does the same when the next turn reuses the process", async () => {
    const h = setup();
    const { runner, agents } = h;
    runner.dispatch(testDispatch({ text: "first" }));
    await started(h, 1);
    runner.enqueue({ text: "second", execution: "dispatched" });
    result(agents[0]!);
    await waitFor(() => agents[0]!.sendUserMessage.mock.calls.length === 1, "the process was reused");
    await waitFor(() => order.includes("pr-start-1"), "the pull request step");

    expect(order).toEqual(["commit-1", "pr-start-1"]);
    expect(runner.postTurnWorkInFlight).toBe(true);
    releasePrFlow();
    await waitFor(() => !runner.postTurnWorkInFlight, "the lease ended");
    expect(order.at(-1)).toBe("push-1");
    runner.dispose({ force: true });
  });

  it("arms the push and ends the lease when the pull request step of a retired turn throws", async () => {
    const h = setup();
    h.deps.postTurnPrFlow = vi.fn(async () => { throw new Error("GitHub is down"); });
    h.runner.dispatch(testDispatch({ text: "first" }));
    await started(h, 1);
    h.runner.enqueue({ text: "second", execution: "dispatched" });
    h.runner.appliedSpawnIdentity = "claude::fable::default";
    result(h.agents[0]!);
    await started(h, 2);
    await waitFor(() => !h.runner.postTurnWorkInFlight, "the lease ended");

    expect(order.filter((s) => s === "push-1")).toHaveLength(1);
    h.runner.dispose({ force: true });
  });

  it("holds nothing and commits nothing for a turn superseded before its result", async () => {
    const h = setup();
    const outcomes: TurnOutcome[] = [];
    h.runner.dispatch(testDispatch({ text: "first", onTurnComplete: (o) => outcomes.push(o) }));
    await started(h, 1);

    h.agents[0]!.emit("superseded");
    await flush();

    expect(outcomes.map((o) => o.status)).toEqual(["interrupted"]);
    expect(order).toEqual([]);
    expect(h.runner.postTurnWorkInFlight).toBe(false);
    expect(h.runner.turnCommitPending).toBe(false);
    h.runner.dispose({ force: true });
  });

  it("adds nothing for a turn superseded after its sequence ended", async () => {
    const h = setup();
    releasePrFlow();
    h.runner.dispatch(testDispatch({ text: "first" }));
    await started(h, 1);
    result(h.agents[0]!);
    await waitFor(() => order.includes("push-1") && !h.runner.postTurnWorkInFlight, "the sequence ended");
    const before = [...order];

    h.agents[0]!.emit("superseded");
    await flush();

    expect(order).toEqual(before);
    expect(h.runner.postTurnWorkInFlight).toBe(false);
    h.runner.dispose({ force: true });
  });
});
