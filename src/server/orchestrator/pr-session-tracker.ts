import type { PrStatusSummary } from "../shared/types/github-types.js";
import type { GraphQLPrNode } from "./pr-status-parser.js";

const BULK_QUERY_MAX = 30;
const BULK_QUERY_DISCOVERY_FLOOR = 5;

export class PrSessionTracker {
  readonly lastAutoPushAt = new Map<string, number>();
  readonly lastKnown = new Map<string, PrStatusSummary>();
  readonly sessionRepos = new Map<string, string>();
  readonly prTabActiveSessions = new Set<string>();
  readonly mergedSessions = new Set<string>();
  // Suppress the old terminal PR after re-arming, until a different PR appears.
  readonly supersededPrNumbers = new Map<string, number>();
  readonly inFlightVerify = new Set<string>();
  // Probe once per absence episode; clear when GraphQL returns the PR again.
  readonly verifiedAbsent = new Set<string>();
  readonly lastPrNodes = new Map<string, GraphQLPrNode>();

  untrack(sessionId: string): void {
    // Retain the terminal marker so re-tracking cannot promote the same merged PR again.
    this.sessionRepos.delete(sessionId);
    this.lastKnown.delete(sessionId);
    this.lastPrNodes.delete(sessionId);
    this.inFlightVerify.delete(sessionId);
    this.verifiedAbsent.delete(sessionId);
    this.supersededPrNumbers.delete(sessionId);
    this.prTabActiveSessions.delete(sessionId);
    this.lastAutoPushAt.delete(sessionId);
  }

  /** Undefined for a session that is not tracked, or whose repository key has no owner. */
  repoOf(sessionId: string): { repoKey: string; owner: string; repo: string } | undefined {
    const repoKey = this.sessionRepos.get(sessionId);
    const slash = repoKey?.indexOf("/") ?? -1;
    if (!repoKey || slash <= 0) return undefined;
    return { repoKey, owner: repoKey.slice(0, slash), repo: repoKey.slice(slash + 1) };
  }

  private isUnmergedIn(repoKey: string, sessionId: string): boolean {
    return this.sessionRepos.get(sessionId) === repoKey && !this.mergedSessions.has(sessionId);
  }

  private unmergedSessions(repoKey: string): string[] {
    return [...this.sessionRepos.keys()].filter((id) => this.isUnmergedIn(repoKey, id));
  }

  private knownPrNumbers(sessionIds: string[]): number[] {
    // The status can come from a stored row, whose shape nothing checked.
    return sessionIds.map((id) => this.lastKnown.get(id)?.prNumber).filter((n) => typeof n === "number");
  }

  repoHasTrackedSessions(repoKey: string): boolean {
    return this.unmergedSessions(repoKey).length > 0;
  }

  computeBulkFirst(repoKey: string): number {
    return Math.min(BULK_QUERY_MAX, Math.max(this.unmergedSessions(repoKey).length, BULK_QUERY_DISCOVERY_FLOOR));
  }

  collectFocusedPrNumbers(repoKey: string): number[] {
    return this.knownPrNumbers([...this.prTabActiveSessions].filter((id) => this.isUnmergedIn(repoKey, id)));
  }

  // Query known PRs by number so a busy repository cannot push them outside the bulk window.
  collectCoveragePrNumbers(repoKey: string): number[] {
    return this.knownPrNumbers(this.unmergedSessions(repoKey));
  }
}
