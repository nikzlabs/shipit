import { describe, it, expect, beforeEach } from "vitest";
import { useSessionStore } from "../../stores/session-store.js";
import type { ArmedItem, TimerCard } from "../../../server/shared/types.js";
import { dispatchMessage } from "./index.js";
import type { HandlerContext } from "./types.js";

const ctx: HandlerContext = { terminalRef: { current: null }, queuedMessageStash: new Map() };
const CARD: TimerCard = { timerId: "a", note: "n", dueAt: "2026-12-24T14:30:00.000Z", createdAt: "2026-12-24T13:00:00.000Z" };
const ITEM: ArmedItem = { id: "a", kind: "timer", title: "n", armedAt: CARD.createdAt, dueAt: CARD.dueAt };
const card = (over: Partial<TimerCard> = {}, sessionId = "s1") =>
  dispatchMessage(ctx, { type: "timer_card", sessionId, card: { ...CARD, ...over } });
const cards = () => useSessionStore.getState().messages.map((m) => m.timerCard);

beforeEach(() => useSessionStore.setState({ sessionId: "s1", messages: [], armedItems: [] }));

describe("armed items and timer cards on the socket (docs/354-session-timers)", () => {
  it("replaces the whole list, and drops one that belongs to another session", () => {
    dispatchMessage(ctx, { type: "armed_items", sessionId: "s1", items: [ITEM] });
    dispatchMessage(ctx, { type: "armed_items", sessionId: "s2", items: [] });
    expect(useSessionStore.getState().armedItems).toEqual([ITEM]);
    dispatchMessage(ctx, { type: "armed_items", sessionId: "s1", items: [] });
    expect(useSessionStore.getState().armedItems).toEqual([]);
  });

  it("adds a card once, puts its end on it, and a replay does not undo that", () => {
    card();
    card();
    card({ timerId: "b" });
    card({ ended: "fired", endedAt: CARD.dueAt });
    card();
    card({ timerId: "c" }, "s2");
    expect(cards().map((c) => [c?.timerId, c?.ended])).toEqual([["a", "fired"], ["b", undefined]]);
  });
});
