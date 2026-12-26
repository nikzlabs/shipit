import { WarningCircleIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import type { DockerMemoryStats } from "../../server/shared/types.js";
import { isUnderBannerPressure, isUnderEvictionPressure, memoryUsedFraction, targetsOf } from "../../server/orchestrator/memory-pressure.js";

interface MemoryPressureBannerProps {
  stats: DockerMemoryStats | null;
}

function formatGiB(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

export function MemoryPressureBanner({ stats }: MemoryPressureBannerProps) {
  if (!stats || stats.totalBytes <= 0) return null;

  // Measure against the budget, not the host: a small budget on a large host would never warn
  // before reclaim (docs/284).
  const fraction = memoryUsedFraction(stats);
  if (fraction === null || !isUnderBannerPressure(stats)) return null;

  const { budgetBytes } = targetsOf(stats);
  const pct = Math.round(fraction * 100);
  const used = formatGiB(stats.usedBytes);
  const total = formatGiB(budgetBytes);
  const budgetIsSet = budgetBytes < stats.totalBytes;

  // A budget warns at 90% too, but nothing is stopped before it is reached (docs/284).
  const isCritical = budgetIsSet ? isUnderEvictionPressure(stats) : fraction >= 0.90;
  const tone = isCritical
    ? "bg-(--color-error-subtle) text-(--color-error) border-(--color-error)/30"
    : "bg-(--color-warning-subtle) text-(--color-warning) border-(--color-warning)/30";

  return (
    <div
      role="alert"
      aria-live="polite"
      className={`flex items-center gap-2 px-3 py-1.5 text-xs border-b ${tone}`}
      data-testid="memory-pressure-banner"
    >
      <WarningCircleIcon size={ICON_SIZE.SM} weight="fill" className="shrink-0" />
      {/* Always "Docker memory": the reading sums every running container on
          the host, ShipIt's or not, so calling it ShipIt's own usage would
          overstate what closing a session can give back. What changes with a
          budget is only the number it is measured against. */}
      <span className="font-medium tabular-nums">
        Docker memory: {used} / {total}{budgetIsSet ? " budget" : ""} ({pct}%)
      </span>
      <span className="hidden sm:inline opacity-90">
        {isCritical
          ? budgetIsSet
            ? "— at the memory budget. Idle sessions are being stopped; close inactive ones to choose what goes."
            : "— host is near OOM. Close inactive sessions or archive a few to free memory."
          : "— close inactive sessions to free memory before things get stopped."}
      </span>
    </div>
  );
}
