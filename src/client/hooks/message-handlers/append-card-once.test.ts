import { beforeEach, describe, expect, it } from "vitest";
import { useSessionStore } from "../../stores/session-store.js";
import { handleChildMergedCard } from "./child-merged.js";
import type { HandlerContext } from "./types.js";
import type { WsChildMergedCard } from "../../../server/shared/types.js";

const ctx: HandlerContext = { terminalRef: { current: null }, queuedMessageStash: new Map() };

const event = (cardId: string): WsChildMergedCard => ({
  type: "child_merged_card",
  sessionId: "s1",
  card: {
    cardId,
    childSessionId: "child-1",
    childTitle: "Fix the parser",
    outcome: "merged",
    prNumber: 7,
    prUrl: "https://github.com/o/r/pull/7",
    createdAt: "2026-08-04T11:34:00.000Z",
  },
});

describe("appendCardOnce", () => {
  beforeEach(() => useSessionStore.setState({ messages: [{ role: "user", text: "hi" }] }));

  it("appends the card after the rows that are there", () => {
    handleChildMergedCard(ctx, event("c1"));
    expect(useSessionStore.getState().messages).toEqual([
      { role: "user", text: "hi" },
      { role: "assistant", text: "", childMerged: event("c1").card },
    ]);
  });

  it("appends a replayed card once, and another card beside it", () => {
    handleChildMergedCard(ctx, event("c1"));
    handleChildMergedCard(ctx, event("c1"));
    handleChildMergedCard(ctx, event("c2"));
    expect(useSessionStore.getState().messages.map((m) => m.childMerged?.cardId)).toEqual([undefined, "c1", "c2"]);
  });
});
