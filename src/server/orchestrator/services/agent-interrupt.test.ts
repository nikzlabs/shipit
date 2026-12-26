import { describe, it, expect, vi } from "vitest";
import { SessionRunner } from "../session-runner.js";
import { interruptAgentTurn } from "./agent-interrupt.js";
import { isOpsSafeLine } from "./host-session-logs.js";
import { beginTurnSetup, noteTurnSubmitted } from "../turn-stop-request.js";
import type { AgentId, AgentProcess } from "../../shared/types.js";

describe("Stop and a waiting automatic continuation (docs/342-transient-provider-retry req 4)", () => {
  const press = (runner: SessionRunner, cancelTransientRetry: (id: string) => boolean) =>
    interruptAgentTurn(
      {
        sessionManager: { dropPendingCompactionNote: vi.fn() },
        broadcastLog: vi.fn(),
        postInterruptCommitDeps: {} as never,
        cancelTransientRetry,
      },
      runner,
    );

  it("cancels it, and says Stop did something", () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/none", defaultAgentId: "claude" as AgentId });
    const cancel = vi.fn(() => true);

    expect(press(runner, cancel)).toBe("queue");
    expect(cancel).toHaveBeenCalledWith("s1");
    runner.dispose({ force: true });
  });

  it("reports nothing to stop when none waited either", () => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/none", defaultAgentId: "claude" as AgentId });

    expect(press(runner, () => false)).toBe("nothing");
    runner.dispose({ force: true });
  });
});

describe("the log line of a Stop", () => {
  it.each(["running", "in setup"])("can be read in an ops session, for a turn that is %s", (state) => {
    const runner = new SessionRunner({ sessionId: "s1", sessionDir: "/tmp/none", defaultAgentId: "claude" as AgentId });
    runner.running = true;
    beginTurnSetup(runner);
    if (state === "running") noteTurnSubmitted(runner);
    runner.setAgent({ on: vi.fn(), off: vi.fn(), interrupt: vi.fn(), kill: vi.fn() } as unknown as AgentProcess);
    const broadcastLog = vi.fn();

    expect(interruptAgentTurn({
      sessionManager: { dropPendingCompactionNote: vi.fn() },
      broadcastLog,
      postInterruptCommitDeps: {} as never,
    }, runner)).toBe("turn");

    const lines = broadcastLog.mock.calls.map((c) => c[1] as string);
    expect(lines).toHaveLength(1);
    expect(lines.map(isOpsSafeLine), lines[0]).toEqual([true]);
    runner.dispose({ force: true });
  });
});
