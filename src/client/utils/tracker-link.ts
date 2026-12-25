import type { TrackerDestination } from "../../server/shared/declared-tracker.js";
import { resolveIssueRef } from "../../server/shared/issue-ref-resolution.js";
import type { TrackerId } from "../../server/shared/types.js";

export interface TrackerIssueLink {
  tracker: TrackerId;

  identifier: string;

  issueId?: string;

  url: string;
}

/**
 * Resolves a markdown href to a tracker issue that ShipIt can open in-app, or `null` to keep
 * the external link. Uses the same resolver as `shipit issue`. An issue in neither a declared
 * destination nor the session's own repository is `null` too (docs/248-declared-issue-trackers
 * req 11), and so is a bare key or a name form, which has no external fallback.
 */
export function parseTrackerIssueLink(
  href: string | undefined | null,
  destinations: TrackerDestination[],
): TrackerIssueLink | null {
  if (!href) return null;
  const resolution = resolveIssueRef(href, destinations);
  if (!resolution.ok) return null;
  const ref = resolution.ref;
  if (!ref.url) return null;
  return {
    tracker: ref.tracker,
    identifier: ref.identifier,
    issueId: ref.issueId,
    url: ref.url,
  };
}
