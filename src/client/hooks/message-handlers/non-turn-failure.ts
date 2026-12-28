import type { WsNonTurnFailureCard, WsNonTurnFailureDismissed } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleNonTurnFailureCard: Handler<WsNonTurnFailureCard> = (_ctx, data) => {
  appendCardOnce((m) => m.nonTurnFailure?.cardId === data.card.cardId, { nonTurnFailure: data.card });
};

export const handleNonTurnFailureDismissed: Handler<WsNonTurnFailureDismissed> = (_ctx, data) => {
  useSessionStore.getState().setMessages((prev) =>
    prev.map((m) =>
      m.nonTurnFailure?.cardId === data.cardId
        ? { ...m, nonTurnFailure: { ...m.nonTurnFailure, dismissedAt: data.dismissedAt } }
        : m,
    ),
  );
};
