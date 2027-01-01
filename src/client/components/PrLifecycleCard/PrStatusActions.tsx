/**
 * Status chips and secondary controls for an open PR. Inline in the title row on desktop; a
 * full-width row on mobile, where the icon cluster narrows every row beside it.
 */

import { useState } from "react";
import { Spinner } from "../Spinner.js";
import { usePrStore, useActiveAutoMerge } from "../../stores/pr-store.js";
import type { PrCardState } from "../../stores/pr-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { useGitStore } from "../../stores/git-store.js";
import { useCommentStore } from "../../stores/comment-store.js";
import { useCheckRunDisplay } from "../../hooks/useCiDisplay.js";
import { Button } from "../ui/button.js";
import {
  AutoMergeToggle,
  FixCIButton,
  MergeButton,
  ResolveConflictsButton,
  useAutoFixHalt,
} from "../PrStatusControls.js";
import { PaperPlaneTiltIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import { DiffStats, PreviouslyMergedNote, useOpenPrDiff } from "./shared.js";
import {
  BranchSyncIndicator,
  CiIndicator,
  ReviewIndicator,
  MergeConflictIndicator,
} from "./indicators/index.js";

function PendingReviewButton({ sessionId, count }: { sessionId: string; count: number }) {
  const [submitting, setSubmitting] = useState(false);
  const clearComments = useCommentStore((s) => s.clearComments);
  const setToast = useUiStore((s) => s.setToast);

  const handleSubmit = async () => {
    if (submitting || count === 0) return;
    const comments = useCommentStore.getState().getAllComments(sessionId);
    if (comments.length === 0) return;
    setSubmitting(true);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/review`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          comments: comments.map((comment) => ({
            path: comment.filePath,
            line: comment.line,
            body: comment.text,
          })),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        setToast({ message: data.error || "Failed to send review", variant: "error" });
        return;
      }
      clearComments(sessionId);
      setToast({ message: `Sent review with ${comments.length} comment${comments.length === 1 ? "" : "s"}` });
    } catch (err) {
      setToast({
        message: err instanceof Error ? err.message : "Failed to send review",
        variant: "error",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Button
      size="md"
      variant="ghost"
      onClick={handleSubmit}
      disabled={submitting}
      className="shrink-0 border border-(--color-border-secondary)"
      title="Send local diff comments to GitHub as one review"
    >
      {submitting ? (
        <Spinner size={14} />
      ) : (
        <PaperPlaneTiltIcon size={ICON_SIZE.SM} />
      )}
      {submitting ? "Sending..." : `Send review (${count})`}
    </Button>
  );
}

export function useCanMerge(card: PrCardState, sessionId: string): boolean {
  const mergeable = usePrStore((s) => s.statusBySession[sessionId]?.mergeable);
  const reviewDecision = usePrStore((s) => s.statusBySession[sessionId]?.reviewDecision);
  const ciDisplay = useCheckRunDisplay(card.checks);
  const isCiPassed = ciDisplay.kind === "success";
  // "unknown" means the poller has not answered yet, and it must not allow a merge.
  const isCiNone = ciDisplay.kind === "none";
  const isReviewBlocked = reviewDecision === "review_required" || reviewDecision === "changes_requested";
  return (isCiPassed || isCiNone) && mergeable !== "conflicting" && !isReviewBlocked;
}

/**
 * `basis-full` forces a separate line, so the toggle and the button never wrap among the
 * chips.
 */
export function PrMergeActions({
  card,
  sessionId,
  canAutoMerge,
}: {
  card: PrCardState;
  sessionId: string;
  canAutoMerge?: boolean;
}) {
  const canMerge = useCanMerge(card, sessionId);

  const autoMerge = useActiveAutoMerge(sessionId);
  const branchSync = usePrStore((s) => s.statusBySession[sessionId]?.branchSync);
  const showMergeButton = canMerge && !autoMerge?.enabled;
  // The merge button carries the same fact in its tooltip, but it is not
  // rendered while auto-merge is armed — which is exactly when the hold is
  // invisible and the PR just never merges.
  const showSyncHold = !showMergeButton
    && (branchSync?.state === "ahead" || branchSync?.state === "diverged");

  if (!card.pr || (!canAutoMerge && !showMergeButton && !showSyncHold)) return null;

  return (
    <div className="w-full basis-full mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 md:gap-x-3">
      {/* `pl-0` aligns the switch and its hover background with the title text above. */}
      {canAutoMerge && <AutoMergeToggle sessionId={sessionId} autoMerge={autoMerge} className="pl-0" />}
      {showMergeButton && <MergeButton sessionId={sessionId} autoMerge={autoMerge} />}
      {showSyncHold && <BranchSyncIndicator sync={branchSync} />}
    </div>
  );
}

export function PrStatusActions({
  card,
  sessionId,
}: {
  card: PrCardState;
  sessionId: string;
}) {
  const pr = card.pr;
  const mergeable = usePrStore((s) => s.statusBySession[sessionId]?.mergeable);
  const reviewDecision = usePrStore((s) => s.statusBySession[sessionId]?.reviewDecision);
  const rebaseStatus = useGitStore((s) => s.rebaseStatus);
  const pendingReviewCount = useCommentStore((s) => s.getCommentCount(sessionId));
  const autoFixHalt = useAutoFixHalt(sessionId);
  const openDiff = useOpenPrDiff(pr?.baseBranch);
  const ciDisplay = useCheckRunDisplay(card.checks);
  if (!pr) return null;

  const autoFix = card.autoFix;
  const isAutoFixRunning = autoFix?.status === "running";
  const isAutoFixExhausted = autoFix?.status === "exhausted";
  const isCiFailed = ciDisplay.kind === "failure";
  const isConflicting = mergeable === "conflicting";

  const showFixButton = isCiFailed && !isAutoFixRunning && (autoFixHalt !== undefined || isAutoFixExhausted);

  const showConflictUi = isConflicting && rebaseStatus === "idle";

  return (
    <>
      <DiffStats ins={pr.insertions} del={pr.deletions} onClick={openDiff} />
      {pendingReviewCount > 0 && (
        <PendingReviewButton sessionId={sessionId} count={pendingReviewCount} />
      )}
      <CiIndicator checks={card.checks} />
      <ReviewIndicator reviewDecision={reviewDecision} />
      {card.previousMergedPr && (
        <PreviouslyMergedNote previousMergedPr={card.previousMergedPr} />
      )}
      {showConflictUi && <MergeConflictIndicator />}
      {showConflictUi && (
        <ResolveConflictsButton sessionId={sessionId} baseBranch={pr.baseBranch} />
      )}
      {showFixButton && <FixCIButton sessionId={sessionId} />}
    </>
  );
}
