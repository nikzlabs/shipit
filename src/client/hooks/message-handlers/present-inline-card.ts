import type { WsPresentInlineCard } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handlePresentInlineCard: Handler<WsPresentInlineCard> = (_ctx, data) => {
  appendCardOnce((m) => m.presentInline?.presentId === data.card.presentId, { presentInline: data.card });
};
