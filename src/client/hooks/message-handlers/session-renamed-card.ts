import type { WsSessionRenamedCard } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleSessionRenamedCard: Handler<WsSessionRenamedCard> = (_ctx, data) => {
  appendCardOnce((m) => m.sessionRenamed?.cardId === data.card.cardId, { sessionRenamed: data.card });
};
