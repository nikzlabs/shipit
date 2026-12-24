import type { WsArmedItems, WsTimerCard } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { Handler } from "./types.js";

export const handleArmedItems: Handler<WsArmedItems> = (_ctx, data) => {
  useSessionStore.setState((s) => ({ armedItems: data.items, armedItemsRevision: s.armedItemsRevision + 1 }));
};

// The server sends the card again when its timer ends, so a known card is replaced in place.
export const handleTimerCard: Handler<WsTimerCard> = (_ctx, data) => {
  useSessionStore.getState().setMessages((prev) => {
    const index = prev.findIndex((m) => m.timerCard?.timerId === data.card.timerId);
    if (index < 0) return [...prev, { role: "assistant" as const, text: "", timerCard: data.card }];
    // A replayed event must not undo an end that history already delivered.
    if (prev[index].timerCard?.ended || !data.card.ended) return prev;
    const next = prev.slice();
    next[index] = { ...prev[index], timerCard: data.card };
    return next;
  });
};
