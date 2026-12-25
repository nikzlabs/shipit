import { WarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../../design-tokens.js";

export function MergeConflictIndicator() {
  return (
    <span
      className="h-6 text-(--color-warning) text-xs flex items-center gap-1 shrink-0"
      title="Branch has merge conflicts with the base branch. Use Resolve conflicts to rebase and let the agent fix them."
    >
      <WarningIcon size={ICON_SIZE.SM} /> Merge conflicts
    </span>
  );
}
