import { describe, it, expect } from "vitest";
import { handleStackError } from "../app-lifecycle.js";
import type { SessionRunnerInterface } from "../session-runner.js";
import type { WsServerMessage, LogSource } from "../../shared/types.js";

function makeFakeRunner(sessionId: string): {
  runner: SessionRunnerInterface;
  emitted: WsServerMessage[];
} {
  const emitted: WsServerMessage[] = [];
  const runner = {
    sessionId,
    emitMessage: (msg: WsServerMessage) => { emitted.push(msg); },
  } as unknown as SessionRunnerInterface;
  return { runner, emitted };
}

describe("handleStackError (docs/124 §1.1)", () => {
  it("broadcasts a server log entry", () => {
    const { runner } = makeFakeRunner("sess-1");
    const calls: { sid: string; source: LogSource; text: string }[] = [];
    const broadcastLog = (sid: string, source: LogSource, text: string) => {
      calls.push({ sid, source, text });
    };

    handleStackError(runner, new Error("compose up exited 1"), broadcastLog);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      sid: "sess-1",
      source: "server",
      text: "[compose] Stack error: compose up exited 1",
    });
  });

  // The preview banner comes from the runner's own stack_error listener (compose_error), not from here.
  it("emits only a log_append to attached viewers", () => {
    const { runner, emitted } = makeFakeRunner("sess-2");

    handleStackError(runner, new Error("daemon unreachable"));

    expect(emitted.map((m) => m.type)).toEqual(["log_append"]);

    const logAppend = emitted.find((m) => m.type === "log_append");
    expect(logAppend).toMatchObject({
      type: "log_append",
      channel: "agent",
      records: [{
        source: "server",
        text: expect.stringContaining("Stack error: daemon unreachable") as string,
      }],
    });
  });

  it("works without a broadcastLog when none is wired", () => {
    const { runner, emitted } = makeFakeRunner("sess-3");

    expect(() => handleStackError(runner, new Error("boom"))).not.toThrow();
    expect(emitted.map((m) => m.type)).toEqual(["log_append"]);
  });
});
