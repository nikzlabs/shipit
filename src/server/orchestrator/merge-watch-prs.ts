import type { SessionMergeWatch, SessionMergeWatchPr } from "../shared/types.js";

// Past this many, a new PR is not kept; the child's PR snapshot still shows the latest one.
// A PR that was not delivered goes back in front without this limit, so that it takes the
// place of no PR that the watch already accepted.
export const MAX_UNREPORTED_PRS = 20;

interface PrOutcome {
  prNumber: number;
  outcome: "merged" | "closed";
}

export function samePrOutcome(a: PrOutcome | undefined, b: PrOutcome): boolean {
  return a?.prNumber === b.prNumber && a.outcome === b.outcome;
}

// One branch has one PR at a time, so its PRs are numbered in the order they resolved. A PR
// reported as closed can be reopened and merged under the same number.
export function mergedAfterReport(prNumber: number, reported: PrOutcome): boolean {
  return prNumber > reported.prNumber || (prNumber === reported.prNumber && reported.outcome === "closed");
}

/** The PRs that a parent's watch still owes its parent, oldest first. */
export function unreportedPrs(watch: SessionMergeWatch): SessionMergeWatchPr[] {
  return (watch.unreportedPrs ?? []).filter((pr) => !samePrOutcome(watch.reportedPr, pr));
}

export function addUnreportedPr(
  prs: SessionMergeWatchPr[],
  pr: SessionMergeWatchPr,
  where: "first" | "last",
): SessionMergeWatchPr[] {
  const others = prs.filter((kept) => !samePrOutcome(kept, pr));
  if (where === "first") return [pr, ...others];
  if (others.length < prs.length || prs.length >= MAX_UNREPORTED_PRS) return prs;
  return [...prs, pr];
}

export function withUnreportedPrs(watch: SessionMergeWatch, prs: SessionMergeWatchPr[]): SessionMergeWatch {
  const { unreportedPrs: _previous, ...rest } = watch;
  const owed = prs.filter((pr) => !samePrOutcome(rest.reportedPr, pr));
  return owed.length > 0 ? { ...rest, unreportedPrs: owed } : rest;
}
