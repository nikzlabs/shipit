import { WarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../../design-tokens.js";
import type { BranchSyncStatus } from "../../../../server/shared/types/github-types.js";

/**
 * Shown when the merge button is not rendered, so the state stays visible without the
 * button's tooltip.
 */
export function BranchSyncIndicator({ sync }: { sync: BranchSyncStatus | undefined }) {
  const label = sync?.state === "ahead"
    ? `${sync.ahead} commit${sync.ahead === 1 ? "" : "s"} not on GitHub yet`
    : sync?.state === "diverged"
      ? "Branch has diverged from its remote"
      : null;
  if (!label) return null;

  return (
    <span
      className="h-6 text-(--color-warning) text-xs flex items-center gap-1 shrink-0"
      title={
        sync?.state === "ahead"
          ? "Merging now would ship the branch without these commits. ShipIt pushes them automatically;"
            + " this clears once they reach GitHub."
          : "This session's branch and its remote have both moved on. Merging now would ship the remote's"
            + " history, not this session's work — reconcile the branch first."
      }
    >
      <WarningIcon size={ICON_SIZE.SM} /> {label}
    </span>
  );
}
