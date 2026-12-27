import { randomUUID } from "node:crypto";
import type { CredentialStore } from "./credential-store.js";
import type { GitHubAuthManager } from "./github-auth.js";
import type { SessionManager } from "./sessions.js";
import type { ChatHistoryManager, PersistedMessage } from "./chat-history.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import type { IssueRef, IssueWriteCard, SessionIssueClaim, TrackerId, WsServerMessage } from "../shared/types.js";
import {
  setIssueStatusForTracker,
  commentOnIssueForTracker,
  type IssueWriteOutcome,
} from "./services/issues.js";
import { noteAgentWrite, type IssueTriggers } from "./services/issue-sessions.js";
import { assignIssueIfFree, giveBackIssue, isIssueClaimOpen, sessionsArchivedWith } from "./services/issue-claim.js";
import { ServiceError } from "./services/types.js";
import { buildSystemNotice, emitChatCard } from "./chat-card-persistence.js";
import { getErrorMessage } from "./validation.js";
import { resolveGitHubTrackerContext } from "./api-routes-issues.js";
import { buildTrackerRegistry, type GitHubTrackerContext } from "./trackers/index.js";
import { parseIssueRef, type ParsedIssueRef } from "../shared/issue-ref.js";
import { resolveParsedIssueRef } from "../shared/issue-ref-resolution.js";
import { declaredTrackerId, type DeclaredTracker, type TrackerDestination } from "../shared/declared-tracker.js";
import { addressedAsPluginRepo } from "../shared/plugin-feedback.js";
import { githubTrackerId, isGitHubTracker, parseGitHubTrackerId, parseLinearTrackerId } from "../shared/tracker-id.js";
import { parsePrBodyIssueRefs } from "../shared/pr-issue-refs.js";

export interface IssueLifecycleDeps {
  credentialStore: CredentialStore;
  trackerFetchImpl?: typeof fetch;
  githubAuthManager: GitHubAuthManager;
  sessionManager: SessionManager;
  chatHistoryManager: ChatHistoryManager;
  runnerRegistry: SessionRunnerRegistry;
  /** Not optional: without it, ShipIt's own comment can wake a session (docs/350-issue-event-triggers req 7). */
  issueTriggers: IssueTriggers | undefined;
}

export interface MergedPrInfo {
  sessionId: string;
  prNumber: number;
  prUrl: string;
  prTitle: string;
  body: string | null | undefined;
}

function surfaceWriteCard(
  deps: IssueLifecycleDeps,
  sessionId: string,
  trackerId: TrackerId,
  trackerName: string | undefined,
  issueId: string,
  outcome: IssueWriteOutcome,
  cardId?: string,
): void {
  noteAgentWrite(deps.issueTriggers, trackerId, outcome, githubContext(deps, sessionId));
  // Archival suppresses the card, not the completed tracker write.
  const session = deps.sessionManager.get(sessionId);
  if (!session || session.archived || session.userArchived) return;

  const card: IssueWriteCard = {
    cardId: cardId ?? `issue-write-${randomUUID()}`,
    tracker: trackerId,
    ...(trackerName ? { trackerName } : {}),
    issueId: issueId || outcome.issue.id,
    identifier: outcome.issue.identifier,
    title: outcome.issue.title,
    ...(outcome.issue.url ? { url: outcome.issue.url } : {}),
    verb: outcome.verb,
    summary: outcome.summary,
    ...(outcome.content ? { content: outcome.content } : {}),
    attribution: isGitHubTracker(trackerId) ? "user" : "workspace",
    undo: outcome.undo,
    undoState: "available",
    createdAt: new Date().toISOString(),
  };
  surfaceTranscriptRow(
    deps, sessionId, { type: "issue_write_card", sessionId, card }, { role: "assistant", text: "", issueWrite: card },
  );
}

function surfaceTranscriptRow(
  deps: IssueLifecycleDeps,
  sessionId: string,
  ws: WsServerMessage,
  persisted: PersistedMessage,
): void {
  const runner = deps.runnerRegistry.get(sessionId);
  if (runner) {
    emitChatCard(runner, ws, persisted, { chatHistoryManager: deps.chatHistoryManager, sessionId });
  } else {
    deps.chatHistoryManager.append(sessionId, persisted);
  }
}

function githubContext(deps: IssueLifecycleDeps, sessionId: string): GitHubTrackerContext {
  return resolveGitHubTrackerContext(deps.githubAuthManager, deps.sessionManager, sessionId);
}

function destinationsFor(deps: IssueLifecycleDeps, sessionId: string): TrackerDestination[] {
  return buildTrackerRegistry(
    deps.credentialStore,
    deps.trackerFetchImpl,
    githubContext(deps, sessionId),
  ).destinations();
}

function nameForTracker(destinations: TrackerDestination[], trackerId: TrackerId): string | undefined {
  return destinations.find((d) => d.id === trackerId)?.name;
}

// An archive or a merge that arrives during these writes must see their result.
const pendingStarts = new Map<string, Promise<void>>();

export function markIssueStartedFromSeed(
  deps: IssueLifecycleDeps,
  sessionId: string,
  issueRef: IssueRef,
  opts: { onlyUnstarted?: boolean } = {},
): Promise<void> {
  const run = takeIssue(deps, sessionId, issueRef, opts).finally(() => {
    if (pendingStarts.get(sessionId) === run) pendingStarts.delete(sessionId);
  });
  pendingStarts.set(sessionId, run);
  return run;
}

function isArchived(deps: IssueLifecycleDeps, sessionId: string): boolean {
  return deps.sessionManager.get(sessionId)?.userArchived === true;
}

async function startSettled(sessionId: string): Promise<void> {
  await pendingStarts.get(sessionId)?.catch(() => {});
}

/** The browser waits 8 s for an answer about an archive. */
const START_SETTLE_MS = 3_000;
const CLAIM_READ_MS = 4_000;

function within<T>(ms: number, work: Promise<T>, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(onTimeout());
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

async function takeIssue(
  deps: IssueLifecycleDeps,
  sessionId: string,
  issueRef: IssueRef,
  opts: { onlyUnstarted?: boolean },
): Promise<void> {
  const parsed = parseIssueRef(issueRef.url ?? issueRef.identifier);
  if (!parsed.issueId) return;
  const { trackerId, github } = seedDestination(deps, sessionId, issueRef, parsed);
  let trackerName: string | undefined;
  try {
    trackerName = nameForTracker(destinationsFor(deps, sessionId), trackerId);
  } catch {
    /* Use the destination id if name lookup fails. */
  }
  const issueId = parsed.issueId;
  const surface = (outcome: IssueWriteOutcome) =>
    surfaceWriteCard(deps, sessionId, trackerId, trackerName, issueId, outcome);
  const claiming = deps.credentialStore.getAssignIssueOnStart();
  const archived = () => isArchived(deps, sessionId);
  const problems: string[] = [];

  let claim: SessionIssueClaim | undefined;
  if (claiming) {
    try {
      const { assigneeId, outcome } = await assignIssueIfFree(
        deps.credentialStore,
        trackerId,
        issueId,
        deps.trackerFetchImpl,
        github,
        () => !archived(),
      );
      if (outcome) surface(outcome);
      if (assigneeId) {
        claim = {
          tracker: absoluteTrackerId(github, trackerId),
          issueId,
          identifier: issueRef.identifier,
          title: issueRef.title,
          assigneeId,
        };
        // Another live session on this issue already moved the status; only its claim knows from where.
        const earlier = deps.sessionManager.listIssueClaims()
          .find((c) => !c.userArchived && isSameIssue(c.claim, claim!));
        if (earlier?.claim.status) claim.status = earlier.claim.status;
        deps.sessionManager.setIssueClaim(sessionId, claim);
      }
    } catch (err) {
      problems.push(`it could not assign the issue to you (${getErrorMessage(err)})`);
    }
    if (archived()) return;
  }

  try {
    const outcome = await setIssueStatusForTracker(
      deps.credentialStore,
      trackerId,
      issueId,
      "started",
      deps.trackerFetchImpl,
      github,
      opts,
    );
    const status = outcome.content?.status;
    if (!status || status.from !== status.to) {
      surface(outcome);
      // An Undo of the assignment during this write already dropped the claim.
      if (claim && status && deps.sessionManager.getIssueClaim(sessionId)) {
        const restoreAs = outcome.undo.kind === "status" ? outcome.undo.restoreAs : undefined;
        deps.sessionManager.setIssueClaim(sessionId, { ...claim, status: { ...status, ...(restoreAs ? { restoreAs } : {}) } });
      }
    }
  } catch (err) {
    console.warn(`[issue-lifecycle] seed 'started' for ${issueRef.identifier} failed:`, err);
  }

  if (claiming && !archived()) {
    try {
      surface(await commentOnIssueForTracker(
        deps.credentialStore,
        trackerId,
        issueId,
        `Started a ShipIt session${describeSessionPlace(deps, sessionId)}.`,
        deps.trackerFetchImpl,
        github,
      ));
    } catch (err) {
      problems.push(`it could not comment on the issue (${getErrorMessage(err)})`);
    }
  }
  if (problems.length > 0) {
    surfaceNotice(deps, sessionId, `ShipIt could not fully take ${issueRef.identifier}: ${problems.join("; ")}.`, "warn");
  }
}

/** Bare "github" means the session's own repository, so two sessions can name one issue differently. */
function absoluteTrackerId(github: GitHubTrackerContext, trackerId: TrackerId): TrackerId {
  return trackerId === "github" && github.repo ? githubTrackerId(github.repo) : trackerId;
}

/**
 * The issue can belong to another repository than the session's: bare "github" then names the wrong
 * one, and this repository may not declare the tracker. The issue's own address decides.
 */
function seedDestination(
  deps: IssueLifecycleDeps,
  sessionId: string,
  issueRef: IssueRef,
  parsed: ParsedIssueRef,
): { trackerId: TrackerId; github: GitHubTrackerContext } {
  const github = githubContext(deps, sessionId);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const trackerId =
    parsed.tracker === "unknown" || same(parsed.tracker, absoluteTrackerId(github, issueRef.tracker))
      ? issueRef.tracker
      : parsed.tracker;
  if (trackerId === "github" || github.declared?.some((d) => declaredTrackerId(d) === trackerId)) {
    return { trackerId, github };
  }
  const repo = parseGitHubTrackerId(trackerId);
  const team = parseLinearTrackerId(trackerId);
  const name = parseIssueRef(issueRef.identifier).trackerName;
  const source: DeclaredTracker | null = repo
    ? { kind: "github", name: name ?? `${repo.owner}/${repo.repo}`, ...repo }
    : team
      ? { kind: "linear", name: name ?? team, team }
      : null;
  return { trackerId, github: source ? { ...github, declared: [...(github.declared ?? []), source] } : github };
}

type IssueKey = Pick<SessionIssueClaim, "tracker" | "issueId">;

function isSameIssue(a: IssueKey, b: IssueKey): boolean {
  return a.tracker.toLowerCase() === b.tracker.toLowerCase() && a.issueId === b.issueId;
}

function describeSessionPlace(deps: IssueLifecycleDeps, sessionId: string): string {
  const session = deps.sessionManager.get(sessionId);
  // The last two parts of the address, so a credential in a remote URL never reaches the tracker.
  const repo = /[/:]([^/:@]+\/[^/:@]+?)(?:\.git)?\/*$/.exec(session?.remoteUrl ?? "")?.[1];
  return `${session?.branch ? ` on branch \`${session.branch}\`` : ""}${repo ? ` in ${repo}` : ""}`;
}

function surfaceNotice(deps: IssueLifecycleDeps, sessionId: string, message: string, level: "info" | "warn"): void {
  const { ws, persisted } = buildSystemNotice(sessionId, message, level);
  surfaceTranscriptRow(deps, sessionId, ws, persisted);
}

export interface OpenIssueClaim {
  sessionId: string;
  identifier: string;
  title: string;
}

/** docs/349-start-session-assigns-issue req 4 — what archiving this session would leave taken. */
export async function listOpenIssueClaims(
  deps: IssueLifecycleDeps,
  sessionId: string,
): Promise<OpenIssueClaim[]> {
  if (!deps.credentialStore.getAssignIssueOnStart()) return [];
  const archiving = new Set(sessionsArchivedWith(deps.sessionManager, sessionId).map((s) => s.id));
  await within(START_SETTLE_MS, Promise.all([...archiving].map(startSettled)), () => {
    throw new ServiceError(504, "The session is still taking its issue");
  });
  const all = deps.sessionManager.listIssueClaims();
  const stillWorking = all.filter((c) => !archiving.has(c.sessionId) && !c.userArchived);
  const claims = all
    .filter((c) => archiving.has(c.sessionId))
    .filter((c, i, own) => own.findIndex((o) => isSameIssue(o.claim, c.claim)) === i)
    .filter((c) => !stillWorking.some((o) => isSameIssue(o.claim, c.claim)));
  const open = await Promise.all(
    claims.map(({ sessionId: id, claim }) =>
      // Offer an issue that cannot be read: giving it back then says why.
      within(
        CLAIM_READ_MS,
        isIssueClaimOpen(deps.credentialStore, claim, deps.trackerFetchImpl, githubContext(deps, id)).catch(() => true),
        () => true,
      )),
  );
  return claims
    .filter((_, i) => open[i])
    .map(({ sessionId: id, claim }) => ({ sessionId: id, identifier: claim.identifier, title: claim.title }));
}

/** The user no longer has this issue, so no session's record of taking it holds. */
export function dropIssueClaims(
  sessionManager: SessionManager,
  github: GitHubTrackerContext,
  trackerId: TrackerId,
  issueId: string,
): void {
  const issue = { tracker: absoluteTrackerId(github, trackerId), issueId };
  for (const { sessionId, claim } of sessionManager.listIssueClaims()) {
    if (isSameIssue(claim, issue)) sessionManager.setIssueClaim(sessionId, null);
  }
}

const pendingGiveBacks = new Map<string, Promise<{ message: string }>>();

/** docs/349-start-session-assigns-issue req 5. A repeated request joins the one that still runs. */
export function giveBackSessionIssue(deps: IssueLifecycleDeps, sessionId: string): Promise<{ message: string }> {
  const running = pendingGiveBacks.get(sessionId);
  if (running) return running;
  const run = giveBack(deps, sessionId).finally(() => pendingGiveBacks.delete(sessionId));
  pendingGiveBacks.set(sessionId, run);
  return run;
}

async function giveBack(deps: IssueLifecycleDeps, sessionId: string): Promise<{ message: string }> {
  await startSettled(sessionId);
  const claim = deps.sessionManager.getIssueClaim(sessionId);
  if (!claim) throw new ServiceError(404, "This session has no issue to give back");
  // Older sessions' claims end too; one that a session makes while this runs is new and stays.
  const ending = deps.sessionManager.listIssueClaims().filter((c) => isSameIssue(c.claim, claim));
  const github = githubContext(deps, sessionId);
  const message = await giveBackIssue(
    deps.credentialStore,
    claim,
    `The ShipIt session${describeSessionPlace(deps, sessionId)} stopped before the work was done.`,
    (written) => noteAgentWrite(deps.issueTriggers, claim.tracker, written, github),
    deps.trackerFetchImpl,
    github,
    () => !isArchived(deps, sessionId),
  );
  for (const c of ending) deps.sessionManager.setIssueClaim(c.sessionId, null);
  surfaceNotice(deps, sessionId, message, "info");
  return { message };
}

// Persist successful effects because reconnects can repeat merge notifications.
async function runMergeEffect(
  deps: IssueLifecycleDeps,
  sessionId: string,
  key: string,
  issue: string,
  effect: () => Promise<void>,
): Promise<void> {
  if (deps.sessionManager.hasAppliedMergeIssueEffect(sessionId, key)) return;
  try {
    await effect();
    deps.sessionManager.markAppliedMergeIssueEffect(sessionId, key);
  } catch (err) {
    console.warn(`[issue-lifecycle] merge effect ${key} failed:`, err);
    // Deduplicate the report separately so the failed effect can retry.
    surfaceLifecycleFailure(
      deps,
      sessionId,
      `${key}:reported`,
      `Could not apply a merge update to \`${issue}\`: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

// History only: an attached viewer sees the failure on its next history reload.
function surfaceLifecycleFailure(
  deps: IssueLifecycleDeps,
  sessionId: string,
  key: string,
  text: string,
): void {
  const session = deps.sessionManager.get(sessionId);
  if (!session || session.archived || session.userArchived) return;
  if (deps.sessionManager.hasAppliedMergeIssueEffect(sessionId, key)) return;
  deps.sessionManager.markAppliedMergeIssueEffect(sessionId, key);
  deps.chatHistoryManager.append(sessionId, { role: "assistant", text });
}

function effectKey(prNumber: number, tracker: TrackerId, issueId: string, verb: string): string {
  return `${prNumber}:${tracker}:${issueId}:${verb}`;
}

function mergeCardId(
  sessionId: string,
  prNumber: number,
  tracker: TrackerId,
  issueId: string,
  verb: string,
): string {
  return `issue-write-${sessionId}-${prNumber}-${tracker}-${issueId}-${verb}`;
}

export async function applyMergedPrIssueRefs(
  deps: IssueLifecycleDeps,
  info: MergedPrInfo,
): Promise<void> {
  // docs/349-start-session-assigns-issue req 4: a merge ends the offer to give the issue back.
  await startSettled(info.sessionId);
  deps.sessionManager.setIssueClaim(info.sessionId, null);
  const { closes, refs } = parsePrBodyIssueRefs(info.body);
  if (closes.length === 0 && refs.length === 0) return;

  const destinations = destinationsFor(deps, info.sessionId);
  const resolveRef = (ref: (typeof closes)[number]) => {
    const resolution = resolveParsedIssueRef(ref, destinations);
    if (!resolution.ok) {
      console.warn(
        `[issue-lifecycle] PR #${info.prNumber} names \`${ref.identifier}\`, which does not resolve: ${resolution.message}`,
      );
      surfaceLifecycleFailure(
        deps,
        info.sessionId,
        `${info.prNumber}:${ref.identifier}:unresolved`,
        `PR #${info.prNumber} names \`${ref.identifier}\`, but ShipIt could not act on it: ${resolution.message}`,
      );
      return null;
    }
    return resolution.ref;
  };

  const resolvedBy = `Resolved by ShipIt on merge of PR #${info.prNumber}: ${info.prTitle}\n\n${info.prUrl}`;
  const referencedBy = `Referenced by merged PR #${info.prNumber}: ${info.prTitle}\n\n${info.prUrl}`;

  for (const parsedRef of closes) {
    const ref = resolveRef(parsedRef);
    if (!ref) continue;
    // A project merge cannot close plugin feedback; resolve the pointer's named alias.
    const destination = destinations.find((d) => d.id === ref.tracker);
    if (addressedAsPluginRepo(destination, ref.trackerName)) {
      surfaceLifecycleFailure(
        deps,
        info.sessionId,
        `${info.prNumber}:${ref.identifier}:plugin-closes`,
        `PR #${info.prNumber} says it closes \`${ref.identifier}\`, but \`${ref.trackerName ?? ref.tracker}\` is a declared plugin repository, not one of this project's trackers. ` +
          "A project session never changes a plugin, so ShipIt left that issue open — fix it in the plugin's own repository, and use `Refs` here to leave a reference.",
      );
      continue;
    }
    const issueId = ref.issueId;
    await runMergeEffect(deps, info.sessionId, effectKey(info.prNumber, ref.tracker, issueId, "completed"), ref.identifier, async () => {
      const outcome = await setIssueStatusForTracker(
        deps.credentialStore,
        ref.tracker,
        issueId,
        "completed",
        deps.trackerFetchImpl,
        githubContext(deps, info.sessionId),
      );
      surfaceWriteCard(
        deps,
        info.sessionId,
        ref.tracker,
        ref.trackerName,
        issueId,
        outcome,
        mergeCardId(info.sessionId, info.prNumber, ref.tracker, issueId, "completed"),
      );
    });
    // Post the comment independently, even if the status change failed.
    await runMergeEffect(deps, info.sessionId, effectKey(info.prNumber, ref.tracker, issueId, "resolved-comment"), ref.identifier, async () => {
      const github = githubContext(deps, info.sessionId);
      const outcome = await commentOnIssueForTracker(
        deps.credentialStore,
        ref.tracker,
        issueId,
        resolvedBy,
        deps.trackerFetchImpl,
        github,
      );
      noteAgentWrite(deps.issueTriggers, ref.tracker, outcome, github);
    });
  }

  for (const parsedRef of refs) {
    const ref = resolveRef(parsedRef);
    if (!ref) continue;
    const issueId = ref.issueId;
    await runMergeEffect(deps, info.sessionId, effectKey(info.prNumber, ref.tracker, issueId, "referenced-comment"), ref.identifier, async () => {
      const outcome = await commentOnIssueForTracker(
        deps.credentialStore,
        ref.tracker,
        issueId,
        referencedBy,
        deps.trackerFetchImpl,
        githubContext(deps, info.sessionId),
      );
      surfaceWriteCard(
        deps,
        info.sessionId,
        ref.tracker,
        ref.trackerName,
        issueId,
        outcome,
        mergeCardId(info.sessionId, info.prNumber, ref.tracker, issueId, "refs"),
      );
    });
  }
}
