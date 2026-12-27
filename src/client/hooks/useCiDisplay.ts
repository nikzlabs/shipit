/**
 * Every CI surface must read through this, so that they agree. `pending` with `total: 0` is the
 * poller's grace override (`CiGraceTracker`), not a GitHub reading. The client expires it at
 * `graceUntil` itself, because polling can pause with no viewers and a persisted pending state
 * could otherwise spin forever (nikzlabs/shipit#1730).
 */

// eslint-disable-next-line no-restricted-imports -- useEffect: setTimeout subscription with cleanup, armed at the grace deadline so an open card retires its spinner on time (browser-timer escape hatch)
import { useEffect, useState } from "react";
import type { PrCardState } from "../stores/pr-store.js";

type Checks = PrCardState["checks"];

export type CiDisplay =

  | { kind: "unknown" }

  | { kind: "none" }
  | { kind: "pending"; passed: number; total: number }
  | { kind: "success"; total: number }
  | { kind: "failure"; passed: number; failed: number; total: number };

/** What the CI surfaces show: GitHub's checks plus the workflows that did not start. */
export function deriveCiDisplay(checks: Checks, now: number = Date.now()): CiDisplay {
  const notStarted = checks?.startupFailures?.length ?? 0;
  if (!checks || notStarted === 0) return deriveCheckRunDisplay(checks, now);
  return {
    kind: "failure",
    passed: checks.passed,
    failed: checks.failed + notStarted,
    total: checks.total + notStarted,
  };
}

/** GitHub's checks alone, for the merge and Fix CI controls: a workflow that did not start gates no merge and has no log. */
export function deriveCheckRunDisplay(checks: Checks, now: number = Date.now()): CiDisplay {
  if (!checks) return { kind: "unknown" };

  switch (checks.state) {
    case "success":
      return { kind: "success", total: checks.total };
    case "failure":
      return {
        kind: "failure",
        passed: checks.passed,
        failed: checks.failed,
        total: checks.total,
      };
    case "none":
      return { kind: "none" };
    case "pending": {

      if (
        checks.total === 0
        && checks.graceUntil !== undefined
        && now >= checks.graceUntil
      ) {
        return { kind: "none" };
      }
      return { kind: "pending", passed: checks.passed, total: checks.total };
    }
  }
}

/** The workflows that did not start come first, so that a capped list keeps them. */
export function listCiFailures(checks: Checks): { name: string; summary: string }[] {
  return [...(checks?.startupFailures ?? []), ...(checks?.failedChecks ?? [])];
}

export function useCiDisplay(checks: Checks): CiDisplay {
  useGraceExpiry(checks);
  return deriveCiDisplay(checks);
}

export function useCheckRunDisplay(checks: Checks): CiDisplay {
  useGraceExpiry(checks);
  return deriveCheckRunDisplay(checks);
}

function useGraceExpiry(checks: Checks): void {
  const [, forceRender] = useState(0);
  const graceUntil = checks?.state === "pending" && checks.total === 0
    ? checks.graceUntil
    : undefined;

  // eslint-disable-next-line no-restricted-syntax -- the deadline is wall-clock, not a render input: nothing re-renders this card at the instant grace expires, so a timer is the only way to flip the spinner without user interaction.
  useEffect(() => {
    if (graceUntil === undefined) return;
    const delay = graceUntil - Date.now();
    if (delay <= 0) return;
    const timer = setTimeout(() => { forceRender((n) => n + 1); }, delay + 100);
    return () => { clearTimeout(timer); };
  }, [graceUntil]);
}
