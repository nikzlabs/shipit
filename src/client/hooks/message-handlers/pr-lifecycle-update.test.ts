import { describe, it, expect, beforeEach } from "vitest";
import { handlePrLifecycleUpdate } from "./pr-lifecycle-update.js";
import { usePrStore } from "../../stores/pr-store.js";
import type { WsPrLifecycleUpdate } from "../../../server/shared/types.js";

const pr = {
  number: 7, title: "T", url: "https://github.com/o/r/pull/7",
  baseBranch: "main", headBranch: "feat", insertions: 1, deletions: 0,
};

function update(over: Partial<WsPrLifecycleUpdate> = {}): WsPrLifecycleUpdate {
  return { type: "pr_lifecycle_update", sessionId: "s1", cardId: "c1", phase: "open", pr, ...over };
}

describe("handlePrLifecycleUpdate", () => {
  beforeEach(() => usePrStore.getState().reset());

  it("keeps the known draft flag for the same PR", () => {
    usePrStore.getState().updateCard("s1", { cardId: "c1", phase: "open", pr: { ...pr, isDraft: true } });
    handlePrLifecycleUpdate({} as never, update());
    expect(usePrStore.getState().cardBySession.s1?.pr?.isDraft).toBe(true);
  });

  it("does not carry the draft flag onto a different PR", () => {
    usePrStore.getState().updateCard("s1", { cardId: "c1", phase: "open", pr: { ...pr, isDraft: true } });
    handlePrLifecycleUpdate({} as never, update({ pr: { ...pr, number: 8 } }));
    expect(usePrStore.getState().cardBySession.s1?.pr?.isDraft).toBeUndefined();
  });
});
