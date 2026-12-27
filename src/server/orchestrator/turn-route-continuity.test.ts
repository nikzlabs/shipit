import { describe, it, expect, vi } from "vitest";
import { SessionRunner } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import type { AgentId } from "../shared/types.js";
import {
  makeDispatchTurnDeps,
  makeListenerDeps,
  testDispatch,
  waitForTurn as waitFor,
  type FakeAgent,
} from "./integration_tests/dispatch-test-helpers.js";

/**
 * docs/260-turn-level-account-routing req 8: a session stays on its account even when
 * its CLI process ended between turns. The resident route dies with the process, so
 * the turn must hand the router the account its previous turn ran on — without it,
 * `balanced` sent every such turn to the other account.
 */

type EnvOpts = Parameters<NonNullable<SystemTurnDeps["prepareAgentEnv"]>>[2];

function harness(lastRouteId: string | undefined) {
  const envCalls: EnvOpts[] = [];
  const agents: FakeAgent[] = [];
  const runner = new SessionRunner({
    sessionId: "s1",
    sessionDir: "/tmp/turn-route-continuity",
    defaultAgentId: "claude" as AgentId,
  });
  const deps: SystemTurnDeps = {
    ...makeDispatchTurnDeps(agents, []).deps,
    prepareAgentEnv: async (_sessionId, _agentId, opts) => {
      envCalls.push(opts);
      return undefined;
    },
    listenerDeps: makeListenerDeps({
      sessionManager: { get: (id: string) => ({ id }) },
      usageManager: {
        record: vi.fn(),
        getSessionUsage: vi.fn(),
        getSessionTokenTotals: vi.fn(),
        lastTurnCredentialRouteId: () => lastRouteId,
      } as never,
    }),
  };
  runner.setSystemTurnDeps(deps);
  return { runner, envCalls, agents };
}

async function runOneTurn(h: ReturnType<typeof harness>): Promise<void> {
  h.runner.dispatch(testDispatch({ text: "next step" }));
  await waitFor(() => h.agents.length === 1 && h.agents[0]!.run.mock.calls.length === 1, "the turn to start");
  h.agents[0]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
  h.agents[0]!.emit("done", 0);
  await waitFor(() => !h.runner.running, "the turn to finish");
  h.runner.dispose({ force: true });
}

describe("a turn keeps the session's account after its process ended (docs/260-turn-level-account-routing req 8)", () => {
  it("hands the router the account the previous turn ran on", async () => {
    const h = harness("acct-previous");
    await runOneTurn(h);

    expect(h.envCalls).toHaveLength(1);
    expect(h.envCalls[0]).toMatchObject({ previousRouteId: "acct-previous" });
    expect(h.envCalls[0]).not.toHaveProperty("residentRoute");
  });

  it("passes no previous account for a session that has never run a turn", async () => {
    const h = harness(undefined);
    await runOneTurn(h);

    expect(h.envCalls[0]).not.toHaveProperty("previousRouteId");
  });
});
