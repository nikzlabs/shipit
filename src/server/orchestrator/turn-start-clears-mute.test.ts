import { describe, it, expect, vi } from "vitest";
import { SessionRunner } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import type { AgentId, SessionInfo } from "../shared/types.js";
import {
  makeDispatchTurnDeps,
  makeFakeAgent,
  makeListenerDeps,
  testDispatch,
  waitForTurn as waitFor,
  type FakeAgent,
} from "./integration_tests/dispatch-test-helpers.js";

async function startTurn(muteCleared: boolean): Promise<{
  setMuted: ReturnType<typeof vi.fn>;
  eventsBeforeRun: string[];
}> {
  const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/s1", defaultAgentId: "claude" as AgentId });
  const agents: FakeAgent[] = [];
  const events: string[] = [];
  let agentStarted = false;
  const eventsBeforeRun: string[] = [];

  const setMuted = vi.fn(() => (muteCleared ? ({ id: "s1" } as SessionInfo) : null));

  const deps: SystemTurnDeps = {
    ...makeDispatchTurnDeps(agents, []).deps,
    agentFactory: () => {
      const a = makeFakeAgent(() => {
        agentStarted = true;
        eventsBeforeRun.push(...events);
      });
      agents.push(a);
      return a as unknown as ReturnType<SystemTurnDeps["agentFactory"]>;
    },
    listenerDeps: makeListenerDeps({
      sessionManager: { setMuted },
      sseBroadcast: vi.fn((event: string) => {
        if (!agentStarted) events.push(event);
      }),
    }),
  };
  runner.setSystemTurnDeps(deps);

  runner.dispatch(testDispatch({ text: "do work" }));
  await waitFor(() => agents.length === 1 && agents[0]!.run.mock.calls.length === 1, "agent run");
  runner.dispose({ force: true });
  return { setMuted, eventsBeforeRun };
}

describe("docs/277 — a started turn clears the mute", () => {
  it("clears the mute and broadcasts the new session list before the agent runs", async () => {
    const { setMuted, eventsBeforeRun } = await startTurn(true);
    expect(setMuted).toHaveBeenCalledWith("s1", null);
    expect(eventsBeforeRun.filter((e) => e === "session_list")).toHaveLength(2);
    expect(eventsBeforeRun.indexOf("session_list")).toBeLessThan(eventsBeforeRun.indexOf("session_agent_started"));
  });

  it("sends only the list that follows the agent's start when the session was not muted", async () => {
    const { setMuted, eventsBeforeRun } = await startTurn(false);
    expect(setMuted).toHaveBeenCalledWith("s1", null);
    expect(eventsBeforeRun.filter((e) => e === "session_list")).toHaveLength(1);
    expect(eventsBeforeRun.indexOf("session_list")).toBeGreaterThan(eventsBeforeRun.indexOf("session_agent_started"));
  });
});
