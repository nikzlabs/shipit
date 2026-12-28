import type { WsBranchAutoResetCard } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleBranchAutoResetCard: Handler<WsBranchAutoResetCard> = (_ctx, data) => {
  appendCardOnce((m) => m.branchAutoReset?.cardId === data.card.cardId, { branchAutoReset: data.card });
};
