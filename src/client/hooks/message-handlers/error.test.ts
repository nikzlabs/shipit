import { describe, it, expect, beforeEach } from "vitest";
import { useSessionStore } from "../../stores/session-store.js";
import { handleError } from "./error.js";
import type { HandlerContext } from "./types.js";

const ctx: HandlerContext = {
  terminalRef: { current: null },
  queuedMessageStash: new Map(),
};

const signInError = { type: "error" as const, sessionId: "s1", message: "Not signed in.", id: "error-1" };

describe("handleError", () => {
  beforeEach(() => {
    useSessionStore.setState({ messages: [], isLoading: false });
  });

  it("ignores a replayed error that history already holds, and leaves the turn after it running", () => {
    const messages = [
      { role: "assistant" as const, text: "Error: Not signed in.", isError: true, noticeId: "error-1" },
      { role: "assistant" as const, text: "The next turn's ans", streaming: true },
    ];
    useSessionStore.setState({ messages, isLoading: true });
    handleError(ctx, signInError);
    expect(useSessionStore.getState().messages).toEqual(messages);
    expect(useSessionStore.getState().isLoading).toBe(true);
  });

  it("shows a live error once when the event arrives again", () => {
    handleError(ctx, signInError);
    handleError(ctx, signInError);
    expect(useSessionStore.getState().messages).toMatchObject([{ text: "Error: Not signed in.", isError: true }]);
  });

  it("shows each of two equal errors that are not in history", () => {
    const refusal = { type: "error" as const, message: "Invalid rewind position" };
    handleError(ctx, refusal);
    handleError(ctx, refusal);
    expect(useSessionStore.getState().messages).toHaveLength(2);
  });
});
