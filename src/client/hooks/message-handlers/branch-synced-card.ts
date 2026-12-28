import type { WsBranchSyncedCard } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleBranchSyncedCard: Handler<WsBranchSyncedCard> = (_ctx, data) => {
  appendCardOnce((m) => m.branchSynced?.cardId === data.card.cardId, { branchSynced: data.card });
};
