import { describe, it, expect, vi, afterEach } from "vitest";
import { SessionRunner } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import { executeAgentTurn } from "./turn-executor.js";
import { createPromptRepark } from "./turn-settlement.js";
import type { AgentId } from "../shared/types.js";
import {
  flushTurn as flush,
  makeFakeAgent as makeBaseFakeAgent,
  makeListenerDeps,
} from "./integration_tests/dispatch-test-helpers.js";

/**
 * planning#609 — WHERE in the terminal sequence a take goes back, which the end state
 * cannot show. A drained successor is a different turn and composes its own prompt, so a
 * take still spent when the drain runs is one that turn does not get. The queued message
 * is exactly the one that needs to be told its branch moved.
 */

function makeFakeAgent(opts: { confirmsSubmission: boolean }) {
  return Object.assign(makeBaseFakeAgent(), {
    // A proxied submission answers separately from the process's own events, so a worker
    // that never answers leaves the prompt unconfirmed however the process then ends.
    submissionSettled: opts.confirmsSubmission
      ? () => Promise.resolve()
      : () => new Promise<void>(() => { /* the worker never answers */ }),
  });
}

function makeDeps(): SystemTurnDeps {
  return {
    agentFactory: (() => makeFakeAgent({ confirmsSubmission: true })) as never,
    autoCommit: async () => ({
      commitHash: null,
      parentHash: null,
      conflictedFiles: [],
      rebaseInProgress: false,
      secretFindings: [],
      unreadable: null,
      hookFailure: null,
    }),
    scheduleAutoPush: vi.fn(),
    listenerDeps: makeListenerDeps(),
    buildRunParams: (async (_sid: string, _agentId: AgentId, prompt: string) => ({
      prompt,
      cwd: "/tmp/s1",
    })) as never,
  };
}

describe("a take goes back before the drain, not after it (planning#609)", () => {
  let runner: SessionRunner;
  afterEach(() => { runner?.dispose({ force: true }); vi.restoreAllMocks(); });

  const run = async (opts: { confirmsSubmission: boolean; failedQuotaRetry?: boolean }): Promise<string[]> => {
    const log: string[] = [];
    runner = new SessionRunner({
      sessionId: "s1",
      sessionDir: "/tmp/s1",
      defaultAgentId: "claude" as AgentId,
    });
    const deps = makeDeps();
    if (opts.failedQuotaRetry) deps.agentFactory = () => { throw new Error("no agent for the retry"); };
    runner.setSystemTurnDeps(deps);
    const agent = makeFakeAgent(opts);

    const turn = executeAgentTurn(runner, deps, agent as never, {
      agentId: "claude" as AgentId,
      sessionId: "s1",
      prompt: "[System] Your branch was reset to origin/main.\n\nnow add the rate limiter",
      userText: "now add the rate limiter",
      emitUserEcho: false,
      persistUserMessage: () => { /* not under test */ },
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext: async () => { log.push("drain"); },
      emit: () => { /* not under test */ },
      // The real repark, so its latch is under test too: the executor reaches the call
      // twice on this path and the take must go back exactly once.
      promptReparks: [createPromptRepark("the test take", () => { log.push("repark"); })],
    });
    await flush();

    if (opts.failedQuotaRetry) agent.emit("error", new Error("You've hit Claude's 5h usage limit. It resets at 2099-01-01T00:00:00.000Z."));
    else agent.emit("done", 0);
    await turn;
    for (let i = 0; i < 10; i += 1) await flush();
    return log;
  };

  it("reparks before the drain when the process dies with the prompt unconfirmed", async () => {
    const log = await run({ confirmsSubmission: false });
    // Settling and draining happen in one sequence, and the drain is sequenced first
    // (`turn-executor.ts`, the `done` handler). Reparking only at settlement therefore
    // restores the take one turn too late to be of any use to the turn that drained.
    expect(log).toEqual(["repark", "drain"]);
  });

  it("reparks nothing when the worker confirmed the prompt", async () => {
    // The agent read it; putting it back would tell the next turn a second time.
    expect(await run({ confirmsSubmission: true })).toEqual(["drain"]);
  });

  it("reparks before the drain when the retry after a quota refusal cannot start", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await run({ confirmsSubmission: false, failedQuotaRetry: true })).toEqual(["repark", "drain"]);
    expect(console.error).toHaveBeenCalledWith(
      "[turn] quota retry from the error path failed:",
      expect.objectContaining({ message: "no agent for the retry" }),
    );
  });
});
