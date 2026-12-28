import type { WsIssueRefCard } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleIssueRefCard: Handler<WsIssueRefCard> = (_ctx, data) => {
  appendCardOnce((m) => m.issueRef?.cardId === data.card.cardId, { issueRef: data.card });
};
