/**
 * PrStatusSection — full status breakdown for the PR detail panel.
 *
 * Reads from the SAME store slice the inline card reads (`pr-store`:
 * `cardBySession` + `statusBySession`), so the card and panel are always two
 * views of one model — never parallel state. This is the richer, wider
 * rendering of the compact card status row.
 *
 * Actionable controls (merge, auto-fix, auto-merge) remain on the card for
 * now; wiring them into the panel is docs/133 Phase 3 follow-up.
 */

import {
  CheckCircleIcon,
  XCircleIcon, GlobeIcon,
  WarningIcon,
  SealCheckIcon,
  EyeIcon,
} from "@phosphor-icons/react";
import { useState } from "react";
import { ICON_SIZE } from "../../design-tokens.js";
import type { PrReviewDecision } from "../../../server/shared/types.js";
import { usePrStore, useActiveAutoMerge } from "../../stores/pr-store.js";
import { useGitStore } from "../../stores/git-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import type { PrCardState } from "../../stores/pr-store.js";
import { useCiDisplay, type CiDisplay } from "../../hooks/useCiDisplay.js";
import {
  AutoMergeToggle,
  FixCIButton,
  MergeButton,
  ResolveConflictsButton,
  autoFixRunningLabel,
  useAutoFixHalt,
} from "../PrStatusControls.js";
import { PrActionsMenu } from "../PrActionsMenu.js";
import { Spinner } from "../Spinner.js";
import { Button } from "../ui/button.js";

function DraftToggleButton({ sessionId, isDraft }: { sessionId: string; isDraft: boolean }) {
  const setDraft = usePrStore((s) => s.setDraft);
  const setToast = useUiStore((s) => s.setToast);
  const [busy, setBusy] = useState(false);

  const handleClick = async () => {
    if (busy) return;
    setBusy(true);
    const error = await setDraft(sessionId, !isDraft);
    setBusy(false);
    if (error) setToast({ message: `${isDraft ? "Mark ready" : "Convert to draft"} failed: ${error}` });
  };

  return (
    <Button
      variant={isDraft ? "cta" : "ghost"}
      size="sm"
      onClick={() => void handleClick()}
      disabled={busy}
      className="shrink-0 h-6"
    >
      {isDraft ? "Ready for review" : "Convert to draft"}
    </Button>
  );
}

function ChecksSummary({ display, checks }: { display: CiDisplay; checks: PrCardState["checks"] }) {
  if (display.kind === "unknown") {
    return <p className="text-sm text-(--color-text-tertiary)">No CI checks for this PR.</p>;
  }
  if (display.kind === "none") {

    return (
      <p className="text-sm text-(--color-text-tertiary)">
        No CI checks ran for this PR — no workflow matched the pull request event.
      </p>
    );
  }

  let icon: React.ReactNode;
  let label: string;
  if (display.kind === "success") {
    icon = <CheckCircleIcon size={ICON_SIZE.SM} className="text-(--color-success)" />;
    label = `${display.total}/${display.total} checks passed`;
  } else if (display.kind === "failure") {
    icon = <XCircleIcon size={ICON_SIZE.SM} className="text-(--color-error)" />;
    label = `${display.failed} of ${display.total} checks failing`;
  } else {
    icon = <Spinner size={ICON_SIZE.SM} className="text-(--color-warning)" />;
    label = display.total === 0 ? "Waiting for CI to start" : `${display.passed}/${display.total} checks complete`;
  }

  return (
    <div>
      <div className="flex items-center gap-2 text-sm text-(--color-text-secondary)">
        {icon} {label}
      </div>
      {checks?.failedChecks && checks.failedChecks.length > 0 && (
        <ul className="mt-1.5 space-y-1 pl-6">
          {checks.failedChecks.map((c) => (
            <li key={c.name} className="text-xs text-(--color-text-secondary)">
              <XCircleIcon size={12} className="inline text-(--color-error)" /> {c.name}
              {c.summary && <span className="text-(--color-text-tertiary)"> — {c.summary}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ReviewSummary({ reviewDecision }: { reviewDecision: PrReviewDecision | undefined }) {
  if (!reviewDecision || reviewDecision === "none") return null;

  let icon: React.ReactNode;
  let label: string;
  if (reviewDecision === "approved") {
    icon = <SealCheckIcon size={ICON_SIZE.SM} className="text-(--color-success)" />;
    label = "Approved";
  } else if (reviewDecision === "changes_requested") {
    icon = <XCircleIcon size={ICON_SIZE.SM} className="text-(--color-error)" />;
    label = "Changes requested";
  } else {
    icon = <EyeIcon size={ICON_SIZE.SM} className="text-(--color-warning)" />;
    label = "Review required before merging";
  }

  return (
    <div className="flex items-center gap-2 text-sm text-(--color-text-secondary)">
      {icon} {label}
    </div>
  );
}

export function PrStatusSection({ sessionId, card }: { sessionId: string; card: PrCardState }) {
  const status = usePrStore((s) => s.statusBySession[sessionId]);
  const pr = card.pr;
  const deployments = status?.deployments ?? [];
  const mergeable = status?.mergeable;
  const reviewDecision = status?.reviewDecision;
  const rebaseStatus = useGitStore((s) => s.rebaseStatus);
  const autoFixHalt = useAutoFixHalt(sessionId);
  const checks = card.checks ?? (status ? status.checks : undefined);
  const ciDisplay = useCiDisplay(checks);
  const autoFix = card.autoFix;

  const autoMerge = useActiveAutoMerge(sessionId);
  const isCiFailed = ciDisplay.kind === "failure";
  const isCiPassed = ciDisplay.kind === "success";
  const isCiNone = ciDisplay.kind === "none";
  const isConflicting = mergeable === "conflicting";

  const isReviewBlocked = reviewDecision === "review_required" || reviewDecision === "changes_requested";
  const isAutoFixRunning = autoFix?.status === "running";
  const isAutoFixExhausted = autoFix?.status === "exhausted";
  const showConflictUi = isConflicting && rebaseStatus === "idle" && card.phase === "open" && pr;
  const canMerge = (isCiPassed || isCiNone) && !isConflicting && !isReviewBlocked;
  const showMergeButton = card.phase === "open" && canMerge && !autoMerge?.enabled;

  const showFixButton = card.phase === "open" && isCiFailed && !isAutoFixRunning
    && (autoFixHalt !== undefined || isAutoFixExhausted);
  const showAutoMergeToggle = card.phase === "open" && (!isCiFailed || isCiPassed);
  return (
    <section className="px-4 py-3 border-b border-(--color-border-primary) space-y-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-(--color-text-tertiary)">
        Status
      </h3>

      <ChecksSummary display={ciDisplay} checks={checks} />

      <ReviewSummary reviewDecision={reviewDecision} />

      {card.phase === "open" && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-(--color-border-primary) bg-(--color-bg-secondary)/40 p-2">
          {showMergeButton && <MergeButton sessionId={sessionId} autoMerge={autoMerge} />}
          {showFixButton && <FixCIButton sessionId={sessionId} />}
          {showAutoMergeToggle && <AutoMergeToggle sessionId={sessionId} autoMerge={autoMerge} />}
          {showConflictUi && (
            <ResolveConflictsButton sessionId={sessionId} baseBranch={pr.baseBranch} />
          )}
          {pr && <DraftToggleButton sessionId={sessionId} isDraft={pr.isDraft === true} />}
          {/* PR actions (Sync / Copy branch / Close) live next to the merge
              controls — where the user looks for merge-related actions —
              rather than tucked into the panel header. `ml-auto` keeps the ⋮
              at the trailing edge of the action row. */}
          <div className="ml-auto">
            <PrActionsMenu sessionId={sessionId} />
          </div>
        </div>
      )}

      {card.phase === "open" && autoMerge?.enabled && !isCiPassed && !isCiNone && (
        <div className="text-xs text-(--color-text-secondary)">
          Will merge when CI passes.
        </div>
      )}
      {card.phase === "open" && autoMerge?.error && (
        <div className="flex items-center gap-1 text-xs text-(--color-warning)">
          <WarningIcon size={12} /> {autoMerge.error.message}
        </div>
      )}
      {isAutoFixRunning && autoFix && (
        <div className="flex items-center gap-2 text-xs text-(--color-warning)">
          <Spinner size={12} />
          {autoFixRunningLabel(autoFix, autoFixHalt)}
        </div>
      )}
      {isAutoFixExhausted && autoFix && (
        <div className="text-xs text-(--color-text-tertiary)">
          Auto-fix exhausted ({autoFix.maxAttempts}/{autoFix.maxAttempts} attempts)
        </div>
      )}

      {mergeable === "conflicting" && (
        <div className="flex items-center gap-2 text-sm text-(--color-warning)">
          <WarningIcon size={ICON_SIZE.SM} /> Branch has merge conflicts with the base branch.
        </div>
      )}

      {deployments.length > 0 && (
        <div className="space-y-1">
          {deployments.map((d, i) => {
            const isActive = d.state === "success";
            const isPending = d.state === "pending" || d.state === "in_progress" || d.state === "queued";
            const isFailed = d.state === "failure" || d.state === "error";
            return (
              <div key={`${d.environment}-${i}`} className="flex items-center gap-1.5 text-xs">
                {isPending && <Spinner size={12} className="text-(--color-warning) shrink-0" />}
                {isActive && <GlobeIcon size={12} className="text-(--color-success) shrink-0" />}
                {isFailed && <XCircleIcon size={12} className="text-(--color-error) shrink-0" />}
                {!isPending && !isActive && !isFailed && <GlobeIcon size={12} className="text-(--color-text-tertiary) shrink-0" />}
                <span className="text-(--color-text-secondary)">{d.environment}</span>
                {d.environmentUrl && (
                  <a href={d.environmentUrl} target="_blank" rel="noopener noreferrer" className="text-(--color-text-link) hover:text-(--color-accent) truncate max-w-xs">
                    {(() => { try { return new URL(d.environmentUrl).hostname; } catch { return d.environmentUrl; } })()}
                  </a>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
