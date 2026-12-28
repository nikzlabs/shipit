import type { WsChildMergedCard } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleChildMergedCard: Handler<WsChildMergedCard> = (_ctx, data) => {
  appendCardOnce((m) => m.childMerged?.cardId === data.card.cardId, { childMerged: data.card });
};
