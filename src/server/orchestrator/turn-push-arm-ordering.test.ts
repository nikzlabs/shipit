import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionRunner } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import type { AgentId } from "../shared/types.js";
import {
  flushTurn as flush,
  makeFakeAgent,
  makeListenerDeps,
  testDispatch,
  waitForTurn as waitFor,
  type FakeAgent,
} from "./integration_tests/dispatch-test-helpers.js";

describe("post-turn auto-push arm ordering", () => {
  let repoDir: string;
  let order: string[];

  function setup(over: Partial<SystemTurnDeps> = {}) {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: repoDir, defaultAgentId: "claude" as AgentId });
    const agents: FakeAgent[] = [];
    runner.setSystemTurnDeps({
      agentFactory: () => {
        const a = makeFakeAgent();
        agents.push(a);
        return a as unknown as ReturnType<SystemTurnDeps["agentFactory"]>;
      },
      autoCommit: vi.fn(),
      scheduleAutoPush: vi.fn(),
      commitTurn: vi.fn(async ({ deferPushArm }) => {
        order.push("commit");
        deferPushArm?.(() => order.push("push-armed"));
        return "abc1234";
      }),
      listenerDeps: makeListenerDeps(),
      buildRunParams: vi.fn().mockResolvedValue({ prompt: "p", cwd: repoDir }),
      ...over,
    } as SystemTurnDeps);
    return { runner, agents };
  }

  async function runOneTurn(runner: SessionRunner, agents: FakeAgent[]): Promise<void> {
    runner.dispatch(testDispatch({ text: "do the thing" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn started");
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);
    await waitFor(() => order.includes("push-armed"), "push armed");
  }

  beforeEach(() => {
    order = [];
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-push-arm-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it("arms the push after the PR flow, which does its own synchronous push", async () => {
    const { runner, agents } = setup({
      postTurnPrFlow: vi.fn(async () => {
        order.push("pr-flow-start");
        await new Promise((r) => setTimeout(r, 5));
        order.push("pr-flow-end");
      }),
    });

    await runOneTurn(runner, agents);

    expect(order).toEqual(["commit", "pr-flow-start", "pr-flow-end", "push-armed"]);
    runner.dispose({ force: true });
  });

  it("arms after the release flow too — it can publish a branch of its own", async () => {
    const { runner, agents } = setup({
      postTurnReleaseFlow: vi.fn(async () => { order.push("release-flow"); }),
    });

    await runOneTurn(runner, agents);

    expect(order).toEqual(["commit", "release-flow", "push-armed"]);
    runner.dispose({ force: true });
  });

  it("still arms when a post-turn flow throws — the commit is already made", async () => {
    const { runner, agents } = setup({
      postTurnPrFlow: vi.fn(async () => {
        order.push("pr-flow");
        throw new Error("GitHub is down");
      }),
    });

    await runOneTurn(runner, agents);

    expect(order).toEqual(["commit", "pr-flow", "push-armed"]);
    runner.dispose({ force: true });
  });

  it("arms when the turn is superseded after committing, even with no `done`", async () => {
    const { runner, agents } = setup();

    runner.dispatch(testDispatch({ text: "first" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn 1 started");
    runner.dispatch(testDispatch({ text: "second" }));
    expect(runner.queueLength).toBe(1);

    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    await waitFor(() => agents.length === 2, "turn 2 started (turn 1 superseded)");
    expect(order).toContain("commit");

    await waitFor(() => order.includes("push-armed"), "push armed despite supersession");
    runner.dispose({ force: true });
  });

  it("arms exactly once, however many terminal paths reach the post-turn flow", async () => {
    const { runner, agents } = setup();

    runner.dispatch(testDispatch({ text: "do the thing" }));
    await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "turn started");
    agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
    agents[0]!.emit("done", 0);
    agents[0]!.emit("done", 0);
    await waitFor(() => order.includes("push-armed"), "push armed");
    await flush();

    expect(order.filter((e) => e === "push-armed")).toHaveLength(1);
    runner.dispose({ force: true });
  });
});
