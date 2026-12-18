import type { WsPrLifecycleUpdate } from "../../../server/shared/types.js";
import { usePrStore } from "../../stores/pr-store.js";
import type { Handler } from "./types.js";

export const handlePrLifecycleUpdate: Handler<WsPrLifecycleUpdate> = (_ctx, data) => {
  // The lifecycle card does not carry the draft flag; keep the one the poll gave this PR.
  const knownPr = usePrStore.getState().cardBySession[data.sessionId]?.pr;
  usePrStore.getState().updateCard(data.sessionId, {
    cardId: data.cardId,
    phase: data.phase,
    headBranch: data.headBranch,
    files: data.files,
    totalInsertions: data.totalInsertions,
    totalDeletions: data.totalDeletions,
    pr: data.pr && knownPr?.number === data.pr.number ? { isDraft: knownPr.isDraft, ...data.pr } : data.pr,
    checks: data.checks,
    autoMerge: data.autoMerge,
    errorMessage: data.errorMessage,
    previousMergedPr: data.previousMergedPr,
  });

  if (data.notableFiles) {
    usePrStore.getState().setNotableFiles(data.sessionId, data.cardId, data.notableFiles);
  }
};
