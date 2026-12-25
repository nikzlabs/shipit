import type { PrCardState } from "../../../stores/pr-store.js";
import { Spinner } from "../../Spinner.js";
import { CheckCircleIcon, XCircleIcon, CircleDashedIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../../design-tokens.js";
import { useCiDisplay } from "../../../hooks/useCiDisplay.js";

/**
 * "No checks" is a final state, so it gets a chip: blank space would look like a result still
 * to come (nikzlabs/shipit#1730).
 */
export function CiIndicator({ checks }: { checks: PrCardState["checks"] }) {
  const display = useCiDisplay(checks);

  if (display.kind === "unknown") return null;

  if (display.kind === "none") {
    return (
      <span
        className="h-6 text-(--color-text-tertiary) text-xs flex items-center gap-1 shrink-0"
        title="No CI checks ran for this pull request — no workflow matched the pull request event"
      >
        <CircleDashedIcon size={ICON_SIZE.SM} /> No checks
      </span>
    );
  }

  if (display.kind === "success") {
    return (
      <span className="h-6 text-(--color-success) text-xs flex items-center gap-1 shrink-0" title={`CI passed  ${display.total}/${display.total} checks`}>
        <CheckCircleIcon size={ICON_SIZE.SM} /> CI {display.total}/{display.total}
      </span>
    );
  }
  if (display.kind === "failure") {
    return (
      <span className="h-6 text-(--color-error) text-xs flex items-center gap-1 shrink-0" title={`CI failed  ${display.failed} of ${display.total}`}>
        <XCircleIcon size={ICON_SIZE.SM} /> CI {display.passed}/{display.total}
      </span>
    );
  }

  const pendingLabel = display.total === 0 ? "CI" : `CI ${display.passed}/${display.total}`;
  const pendingTitle = display.total === 0 ? "Waiting for CI checks to start" : `CI running  ${display.passed}/${display.total}`;
  return (
    <span className="h-6 text-(--color-warning) text-xs flex items-center gap-1 shrink-0 animate-pulse" title={pendingTitle}>
      <Spinner size={ICON_SIZE.SM} /> {pendingLabel}
    </span>
  );
}
