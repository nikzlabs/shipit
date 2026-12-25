import type { WsSubAgentConsultCard } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { Handler } from "./types.js";

/**
 * docs/144, planning#280: sent as `pending` at spawn and again with the same `cardId` at the
 * end, so it patches in place. That also makes a reconnect replay harmless.
 */
export const handleSubAgentConsultCard: Handler<WsSubAgentConsultCard> = (_ctx, data) => {
  const session = useSessionStore.getState();
  if (data.card.status !== "pending") session.removeSubAgentSpawn(data.card.spawnId);
  session.setMessages((prev) => {
    const idx = prev.findIndex((m) => m.subAgentConsult?.cardId === data.card.cardId);
    if (idx < 0) return [...prev, { role: "assistant" as const, text: "", subAgentConsult: data.card }];
    const next = prev.slice();
    next[idx] = { ...next[idx], subAgentConsult: data.card };
    return next;
  });
};
