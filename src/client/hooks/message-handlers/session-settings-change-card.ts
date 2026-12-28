import type { WsSessionSettingsChangeCard } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleSessionSettingsChangeCard: Handler<WsSessionSettingsChangeCard> = (_ctx, data) => {
  appendCardOnce((m) => m.sessionSettingsChange?.cardId === data.card.cardId, { sessionSettingsChange: data.card });
};
