import type { WsCompactionCard } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

/** Idempotent by id: history load and buffer replay can both deliver the card. */
export const handleCompactionCard: Handler<WsCompactionCard> = (_ctx, data) => {
  useSessionStore.getState().setCompacting(false);
  appendCardOnce((m) => m.compaction?.id === data.card.id, { compaction: data.card });
};
