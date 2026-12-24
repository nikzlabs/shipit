import type { SessionManager } from "../sessions.js";
import type { PrStatusPoller } from "../pr-status-poller.js";
import type { ChatHistoryManager } from "../chat-history.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import type { AgentMergeClaim, AgentMergeClaimStore } from "../agent-merge-claims.js";
import { mergeRecordId } from "../agent-merge-claims.js";
import { persistNoticeUnattached } from "../chat-card-persistence.js";
import { ownerRepoFromRepoId, repoId } from "../git-utils.js";
import { storeAgentMergeEnded, tellAgentMergeEnded } from "./agent-merge-agent-notice.js";

export interface AgentMergeSettlementDeps {
  claims: AgentMergeClaimStore;
  sessionManager: SessionManager;
  chatHistoryManager: ChatHistoryManager;
  prStatusPoller?: PrStatusPoller;
  runnerRegistry?: SessionRunnerRegistry;
}

export type SettlementOutcome =
  // ownSession is false when the session had moved to another pull request and was left alone.
  | { result: "settled"; merged: true; ownSession: boolean }
  | { result: "not-merged" }
  | { result: "deferred"; reason: string };

/**
 * Direct merges return a command reply; automatic requests need a persisted result, which the
 * agent is told too (docs/343-agent-merge-cancel-notice). Recorded in the delete's transaction, so
 * a write that throws keeps the row for the next reconciliation.
 */
function releaseNotMerged(
  deps: AgentMergeSettlementDeps,
  claim: AgentMergeClaim,
  message: string,
): void {
  if (claim.origin !== "auto") {
    deps.claims.release(claim.sessionId, claim.expectedSha);
    return;
  }
  let stored = false;
  const released = deps.claims.releaseAfterRecording(claim.sessionId, claim.expectedSha, () => {
    persistNoticeUnattached(deps.chatHistoryManager, claim.sessionId, message, "warn");
    stored = storeAgentMergeEnded(deps.claims, claim.sessionId, claim.prNumber, message);
  });
  if (released && stored) tellAgentMergeEnded(deps.claims, claim.sessionId);
}

function sessionStillOwns(deps: AgentMergeSettlementDeps, claim: AgentMergeClaim): boolean {
  const session = deps.sessionManager.get(claim.sessionId);
  if (!session) return false;
  if (session.prNumber !== claim.prNumber) return false;
  if (session.prRepoId !== claim.repoId) return false;
  return repoId(session.remoteUrl ?? "") === claim.repoId;
}

function ownerRepoFor(claim: AgentMergeClaim): { owner: string; repo: string } | null {
  return ownerRepoFromRepoId(claim.repoId);
}

/** Set witnessed only when this process received a successful merge response. */
export async function settleAgentMerge(
  deps: AgentMergeSettlementDeps,
  claim: AgentMergeClaim,
  opts: {
    witnessed: boolean;
    turn?: TurnToken | null;
    stillSafeToSettle?: () => boolean;
  },
): Promise<SettlementOutcome> {
  const live = deps.claims.get(claim.sessionId);
  if (live?.armId !== claim.armId || live.expectedSha !== claim.expectedSha) {
    return { result: "deferred", reason: "the claim has already been resolved" };
  }
  // A pending request has not been attempted; reconciliation must not discard it.
  if (live.state === "pending") {
    return { result: "deferred", reason: "this is a merge request the executor has not attempted" };
  }
  if (!deps.prStatusPoller) return { result: "deferred", reason: "no pull-request poller" };
  const target = ownerRepoFor(claim);
  if (!target) return { result: "deferred", reason: "the claim has no readable repository" };
  // A settling row stores a merge response received before it could be recorded.
  const witnessed = opts.witnessed || live.state === "settling";

  if (!sessionStillOwns(deps, claim)) {
    return settleWithoutSession(deps, claim, target, { witnessed, settling: live.state === "settling" });
  }

  if (opts.witnessed && deps.runnerRegistry) {
    const active = captureTurn(deps.runnerRegistry, claim.sessionId);
    if (active !== null && !isSameTurn(active, opts.turn)) {
      return { result: "deferred", reason: "the turn that claimed this merge has ended" };
    }
  }

  if (opts.stillSafeToSettle && !opts.stillSafeToSettle()) {
    return { result: "deferred", reason: "a turn started on this session" };
  }


  const read = await deps.prStatusPoller.promoteMergedPrByNumber({
    sessionId: claim.sessionId,
    owner: target.owner,
    repo: target.repo,
    prNumber: claim.prNumber,
    mergedHeadSha: claim.expectedSha,
    // Recheck after the GitHub await, before promotion writes session state.
    guard: (pr) => {
      if (opts.stillSafeToSettle && !opts.stillSafeToSettle()) return false;
      // Witnessed merges pinned expected_sha; branch deletion can change head_sha.
      if (!witnessed && pr.merged_at !== null && pr.head_sha !== claim.expectedSha) return false;
      return true;
    },
  });
  if (!read) return { result: "deferred", reason: "GitHub did not answer" };
  const facts = read.pr;

  if (facts.merged_at === null) {
    // Recheck the row after the await; a replacement merge may now be in flight.
    const now = deps.claims.get(claim.sessionId);
    if (
      now?.armId !== claim.armId || now.expectedSha !== claim.expectedSha
      || now.state !== live.state || deps.claims.isMergeInFlight(claim.sessionId)
    ) {
      return { result: "deferred", reason: "the claim changed while GitHub was answering" };
    }
    // Settling already has a successful merge response; an open reading is stale.
    if (live.state === "settling") {
      return { result: "deferred", reason: "the pull request does not read as merged yet" };
    }
    releaseNotMerged(
      deps, claim,
      `ShipIt checked, and pull request #${claim.prNumber} did not merge at `
      + `${claim.expectedSha.slice(0, 8)}. Nothing was merged; ask again to retry.`,
    );
    return { result: "not-merged" };
  }

  if (!witnessed && facts.head_sha !== claim.expectedSha) {
    console.warn(
      `[agent-merge] ${mergeRecordId(claim)} — PR #${claim.prNumber} merged at `
      + `${facts.head_sha ?? "an unknown commit"}, not the claimed commit. Recording nothing.`,
    );
    releaseNotMerged(
      deps, claim,
      `Pull request #${claim.prNumber} merged at a different commit than the `
      + `${claim.expectedSha.slice(0, 8)} this session asked ShipIt to merge. Nothing this session `
      + "asked for was merged.",
    );
    return { result: "not-merged" };
  }

  if (!read.promoted) return { result: "deferred", reason: "a turn started on this session" };

  const merged = witnessed
    ? `Merged pull request #${claim.prNumber} at ${claim.expectedSha.slice(0, 8)}.`
    // Recovery proves the commit merged, but not who merged it.
    : `The commit this session asked to merge (${claim.expectedSha.slice(0, 8)}) is now merged as `
      + `pull request #${claim.prNumber}.`;
  // docs/288-agent-merge-arming req 9: an --auto merge leaves the branch for the next turn's reset.
  const message = claim.origin === "auto"
    ? `${merged} The branch stays on the merged commit for now; the next turn moves it to the `
      + "latest base when that is safe and the “start from the latest base” setting is on."
    : merged;

  deps.claims.releaseAfterRecording(claim.sessionId, claim.expectedSha, () => {
    persistNoticeUnattached(deps.chatHistoryManager, claim.sessionId, message, "info");
  });

  return { result: "settled", merged: true, ownSession: true };
}

// Use the claim's repository after a session moves; do not promote its new PR.
async function settleWithoutSession(
  deps: AgentMergeSettlementDeps,
  claim: AgentMergeClaim,
  target: { owner: string; repo: string },
  opts: { witnessed: boolean; settling: boolean },
): Promise<SettlementOutcome> {
  const { witnessed } = opts;
  const recordId = mergeRecordId(claim);
  if (!deps.sessionManager.get(claim.sessionId)) {
    deps.claims.release(claim.sessionId, claim.expectedSha);
    return { result: "not-merged" };
  }
  // A settling row is the merge response itself, and a moved session has nothing to promote.
  if (!opts.settling) {
    const facts = await deps.prStatusPoller?.readPrByNumber(target.owner, target.repo, claim.prNumber);
    if (facts === undefined || facts === null) {
      return { result: "deferred", reason: "GitHub did not answer about the moved pull request" };
    }
    if (facts.merged_at === null || (!witnessed && facts.head_sha !== claim.expectedSha)) {
      console.warn(
        `[agent-merge] ${recordId} — the session's pull request moved on, and the claimed commit is `
        + "not merged. Nothing to record.",
      );
      releaseNotMerged(
        deps, claim,
        `ShipIt checked, and the commit this session asked to merge (${claim.expectedSha.slice(0, 8)}) `
        + `is not merged in pull request #${claim.prNumber}. Nothing was merged.`,
      );
      return { result: "not-merged" };
    }
  }
  const merged = witnessed
    ? `Merged pull request #${claim.prNumber} in ${target.owner}/${target.repo} at `
      + `${claim.expectedSha.slice(0, 8)}.`
    : `The commit this session asked to merge (${claim.expectedSha.slice(0, 8)}) is now merged as `
      + `pull request #${claim.prNumber} in ${target.owner}/${target.repo}.`;
  deps.claims.releaseAfterRecording(claim.sessionId, claim.expectedSha, () => {
    persistNoticeUnattached(
      deps.chatHistoryManager,
      claim.sessionId,
      `${merged} This session has since moved to a different pull request, so its own state is `
      + "unchanged.",
      "info",
    );
  });
  return { result: "settled", merged: true, ownSession: false };
}

export async function reconcileAgentMergeClaims(
  deps: AgentMergeSettlementDeps,
  opts: { sessionId?: string } = {},
): Promise<void> {
  const claims = opts.sessionId
    ? [deps.claims.getAttempt(opts.sessionId)].filter((c): c is AgentMergeClaim => c !== null)
    : deps.claims.list();

  for (const claim of claims) {
    if (hasActiveTurn(deps, claim)) continue;
    if (!deps.claims.beginSettlement(claim.sessionId)) continue;
    try {
      const outcome = await settleAgentMerge(deps, claim, {
        witnessed: false,
        stillSafeToSettle: () => !hasActiveTurn(deps, claim),
      });
      if (outcome.result === "deferred") {
        console.warn(
          `[agent-merge] claim for ${claim.sessionId} PR #${claim.prNumber} deferred: ${outcome.reason}`,
        );
      }
    } catch (err) {
      console.error(`[agent-merge] reconciling ${claim.sessionId} PR #${claim.prNumber} failed:`, err);
    } finally {
      deps.claims.endSettlement(claim.sessionId);
    }
  }
}

// A merge request can be in flight with no runner or active turn.
function hasActiveTurn(deps: AgentMergeSettlementDeps, claim: AgentMergeClaim): boolean {
  if (deps.claims.isMergeInFlight(claim.sessionId)) return true;
  const runner = deps.runnerRegistry?.get(claim.sessionId);
  if (!runner) return false;
  return runner.agentBusy || runner.running;
}

// Include runner identity because a replacement runner restarts the epoch at zero.
export interface TurnToken {
  runner: object;
  epoch: number;
}

export function captureTurn(
  runnerRegistry: SessionRunnerRegistry | undefined,
  sessionId: string,
): TurnToken | null {
  const runner = runnerRegistry?.get(sessionId);
  if (!runner?.running) return null;
  return { runner, epoch: runner.turnEpoch ?? 0 };
}

export function isSameTurn(active: TurnToken, claimed: TurnToken | null | undefined): boolean {
  return claimed?.runner === active.runner && claimed.epoch === active.epoch;
}
