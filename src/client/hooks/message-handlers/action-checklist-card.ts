import type { WsActionChecklistCard } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleActionChecklistCard: Handler<WsActionChecklistCard> = (_ctx, data) => {
  appendCardOnce((m) => m.actionChecklist?.cardId === data.card.cardId, { actionChecklist: data.card });
};
