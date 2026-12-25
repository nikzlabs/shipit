import type { WsUsageUpdate } from "../../../server/shared/types.js";
import { useUiStore } from "../../stores/ui-store.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { Handler } from "./types.js";

export const handleUsageUpdate: Handler<WsUsageUpdate> = (_ctx, data) => {
  // These fields are session-less globals for the session on screen (planning#482).
  if (data.sessionId !== useSessionStore.getState().sessionId) return;
  const ui = useUiStore.getState();
  const update = data;
  ui.setCurrentSessionUsage({
    sessionId: update.sessionId,
    totals: update.totals,

    groups: update.groups,
    totalDurationMs: update.totalDurationMs,
    turnCount: update.turnCount,
  });
  // Never sets `contextTokens`: nothing here measures current occupancy (planning#482).
  ui.setCumulativeTokens(
    update.cumulativeInputTokens ?? 0,
    update.cumulativeOutputTokens ?? 0,
  );
};
