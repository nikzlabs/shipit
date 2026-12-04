import { describe, it, expect } from "vitest";
import { dispatchMessage } from "./index.js";
import type { HandlerContext } from "./types.js";
import type { InteractiveTerminalHandle } from "../../components/InteractiveTerminal.js";

function ctxWithTerminal(): { ctx: HandlerContext; written: string[] } {
  const written: string[] = [];
  const term: InteractiveTerminalHandle = { write: (d) => { written.push(d); } };
  return { ctx: { terminalRef: { current: term }, queuedMessageStash: new Map() }, written };
}

describe("terminal_reconnecting", () => {
  it("tells the user in the shell that a reconnect is under way, with the try count", () => {
    const { ctx, written } = ctxWithTerminal();
    dispatchMessage(ctx, { type: "terminal_reconnecting", attempt: 2, maxAttempts: 3 });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("Lost the connection to the session. Reconnecting (try 2 of 3)");
    // Starts on its own line; no trailing newline, so consecutive notices stack without gaps.
    expect(written[0]).toMatch(/^\r\n[^\r\n]+$/);
  });

  it("says the shell stopped when the server gives up (attempt past the limit)", () => {
    const { ctx, written } = ctxWithTerminal();
    dispatchMessage(ctx, { type: "terminal_reconnecting", attempt: 4, maxAttempts: 3 });
    expect(written[0]).toContain("Could not reconnect to the session. This shell has stopped.");
    expect(written[0]).not.toContain("Reconnecting");
  });

  it("does nothing when no shell is open", () => {
    const ctx: HandlerContext = { terminalRef: { current: null }, queuedMessageStash: new Map() };
    expect(() => dispatchMessage(ctx, { type: "terminal_reconnecting", attempt: 1, maxAttempts: 3 })).not.toThrow();
  });
});
