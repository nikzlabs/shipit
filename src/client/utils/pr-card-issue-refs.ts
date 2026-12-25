/**
 * Issue references for a PR card, from the PR body and the session's first user message
 * (docs/206). Processed strongest intent first, so duplicates keep it. A reference to an
 * undeclared tracker still renders, but opens nothing in ShipIt
 * (docs/248-declared-issue-trackers req 11).
 */

import type { ParsedIssueRef } from "../../server/shared/issue-ref.js";
import { extractIssueRefsFromText } from "../../server/shared/issue-ref.js";
import { parsePrBodyIssueRefs } from "../../server/shared/pr-issue-refs.js";
import { resolveParsedIssueRef } from "../../server/shared/issue-ref-resolution.js";
import type { TrackerDestination } from "../../server/shared/declared-tracker.js";
import type { TrackerId } from "../../server/shared/types.js";

export type IssueIntent = "origin" | "refs" | "closes";

export interface IssueChipRef {
  intent: IssueIntent;

  identifier: string;

  tracker?: TrackerId;
  issueId?: string;
  url?: string;
}

const INTENT_RANK: Record<IssueIntent, number> = { origin: 1, refs: 2, closes: 3 };

export function collectPrCardIssueRefs(args: {
  prBody?: string | null;
  firstUserMessage?: string | null;
  destinations?: TrackerDestination[];
}): IssueChipRef[] {
  const { closes, refs } = parsePrBodyIssueRefs(args.prBody);
  const origin = extractIssueRefsFromText(args.firstUserMessage);
  const destinations = args.destinations ?? [];

  const byKey = new Map<string, IssueChipRef>();
  const consider = (ref: ParsedIssueRef, intent: IssueIntent) => {
    if (!ref.issueId) return;
    const resolution = resolveParsedIssueRef(ref, destinations);
    const chip: IssueChipRef = resolution.ok
      ? {
          intent,
          identifier: resolution.ref.identifier,
          tracker: resolution.ref.tracker,
          issueId: resolution.ref.issueId,
          ...(resolution.ref.url ? { url: resolution.ref.url } : {}),
        }
      : { intent, identifier: ref.identifier, ...(ref.url ? { url: ref.url } : {}) };
    const key = chip.tracker ? `${chip.tracker}:${chip.issueId}` : chip.identifier;
    const existing = byKey.get(key);
    if (existing && INTENT_RANK[existing.intent] >= INTENT_RANK[intent]) return;
    byKey.set(key, chip);
  };

  closes.forEach((r) => consider(r, "closes"));
  refs.forEach((r) => consider(r, "refs"));
  origin.forEach((r) => consider(r, "origin"));

  return [...byKey.values()];
}
