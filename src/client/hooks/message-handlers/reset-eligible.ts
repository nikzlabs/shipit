import type { WsResetEligible } from "../../../server/shared/types.js";
import { usePrStore } from "../../stores/pr-store.js";
import type { Handler } from "./types.js";

// docs/295: must not touch the composer's tick. Eligibility fails closed on a git read, so one
// `false` would undo the user's choice.
export const handleResetEligible: Handler<WsResetEligible> = (_ctx, data) => {
  usePrStore.getState().setResetEligible(data.sessionId, data.eligible, data.compactionSpent === true);
};
