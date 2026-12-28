import type { WsSessionReportCard } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleSessionReportCard: Handler<WsSessionReportCard> = (_ctx, data) => {
  appendCardOnce((m) => m.sessionReport?.cardId === data.card.cardId, { sessionReport: data.card });
};
