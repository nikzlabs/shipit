import type { CredentialStore } from "../credential-store.js";
import type { IssueAssignee, SessionInfo, SessionIssueClaim, TrackerIssue } from "../../shared/types.js";
import { withAgentCommentPrefix } from "../../shared/agent-comment-prefix.js";
import { buildTrackerRegistry, type FetchImpl, type GitHubTrackerContext, type Tracker } from "../trackers/index.js";
import {
  loadIssueOr404,
  resolveConfiguredTracker,
  type IssueWriteOutcome,
} from "./issues.js";
import { ServiceError } from "./types.js";
import { getErrorMessage } from "../validation.js";

// docs/349-start-session-assigns-issue

function assigneesOf(issue: TrackerIssue): IssueAssignee[] {
  if (issue.assignees) return issue.assignees;
  return issue.assigneeId
    ? [{ id: issue.assigneeId, name: issue.assignee?.name ?? issue.assigneeId }]
    : [];
}

function isDone(issue: TrackerIssue): boolean {
  return issue.status?.type === "completed" || issue.status?.type === "canceled";
}

/** Names of the assignees who are not the token's owner. */
export async function otherIssueAssignees(
  credentialStore: CredentialStore,
  trackerId: string,
  id: string,
  fetchImpl?: FetchImpl,
  github?: GitHubTrackerContext,
): Promise<string[]> {
  const tracker = resolveConfiguredTracker(credentialStore, trackerId, fetchImpl, github);
  const assignees = assigneesOf(await loadIssueOr404(tracker, id));
  if (assignees.length === 0) return [];
  let me: string;
  try {
    me = await tracker.viewerId();
  } catch (err) {
    throw new ServiceError(502, getErrorMessage(err));
  }
  return assignees.filter((a) => a.id !== me).map((a) => a.name);
}

/**
 * Assign an unassigned issue to the token's owner. `assigneeId` is set when the owner has the
 * issue afterwards; `outcome` only when this call assigned it.
 */
export async function assignIssueIfFree(
  credentialStore: CredentialStore,
  trackerId: string,
  id: string,
  fetchImpl?: FetchImpl,
  github?: GitHubTrackerContext,
  stillWanted: () => boolean = () => true,
): Promise<{ assigneeId?: string; outcome?: IssueWriteOutcome }> {
  const tracker = resolveConfiguredTracker(credentialStore, trackerId, fetchImpl, github);
  const me = await tracker.viewerId();
  const before = assigneesOf(await loadIssueOr404(tracker, id));
  if (before.length > 0) return before.some((a) => a.id === me) ? { assigneeId: me } : {};
  if (!stillWanted()) return {};

  const issue = await tracker.addAssignee(id, me);
  const after = assigneesOf(issue);
  if (after.some((a) => a.id !== me)) {
    // Somebody took it between the read and the write.
    if (after.some((a) => a.id === me)) await tracker.removeAssignee(id, me);
    return {};
  }
  // GitHub drops an assignment the account may not make and still answers with success.
  if (after.length === 0) {
    throw new ServiceError(
      403,
      `${tracker.label} did not keep the assignment. Your account may not have permission to assign issues there.`,
    );
  }
  return {
    assigneeId: me,
    outcome: {
      issue,
      verb: "assignee",
      summary: `assigned ${issue.identifier} → ${after[0].name}`,
      undo: { kind: "assignee", previousAssigneeId: null, assignedId: me },
      content: { assignee: after[0].name },
    },
  };
}

function claimTracker(
  credentialStore: CredentialStore,
  claim: SessionIssueClaim,
  fetchImpl?: FetchImpl,
  github?: GitHubTrackerContext,
): Tracker {
  const tracker = buildTrackerRegistry(credentialStore, fetchImpl, github).getRecorded(claim.tracker);
  if (!tracker?.isConfigured()) {
    throw new ServiceError(409, `The tracker of ${claim.identifier} is not connected.`);
  }
  return tracker;
}

function whyNotOurs(issue: TrackerIssue, claim: SessionIssueClaim): string | null {
  if (isDone(issue)) return `it is already ${issue.status?.name ?? "done"}`;
  if (!assigneesOf(issue).some((a) => a.id === claim.assigneeId)) return "it is no longer assigned to you";
  return null;
}

export async function isIssueClaimOpen(
  credentialStore: CredentialStore,
  claim: SessionIssueClaim,
  fetchImpl?: FetchImpl,
  github?: GitHubTrackerContext,
): Promise<boolean> {
  const tracker = claimTracker(credentialStore, claim, fetchImpl, github);
  return whyNotOurs(await loadIssueOr404(tracker, claim.issueId), claim) === null;
}

/** Returns what the user is told. Throws only while nothing was changed, so the caller can try again. */
export async function giveBackIssue(
  credentialStore: CredentialStore,
  claim: SessionIssueClaim,
  comment: string,
  onWrote: (written: Pick<IssueWriteOutcome, "issue" | "undo">) => void,
  fetchImpl?: FetchImpl,
  github?: GitHubTrackerContext,
  stillWanted: () => boolean = () => true,
): Promise<string> {
  const tracker = claimTracker(credentialStore, claim, fetchImpl, github);
  const skipped = whyNotOurs(await loadIssueOr404(tracker, claim.issueId), claim);
  if (skipped) return `Left ${claim.identifier} as it is: ${skipped}.`;
  // The user chose "Archive and keep it" while the tracker was slow.
  if (!stillWanted()) return `Left ${claim.identifier} as it is: the session is archived.`;

  let issue: TrackerIssue;
  try {
    issue = await tracker.removeAssignee(claim.issueId, claim.assigneeId);
  } catch (err) {
    throw new ServiceError(502, getErrorMessage(err));
  }
  const parts = [`Gave ${claim.identifier} back: you are no longer assigned.`];
  // Somebody who is still assigned works on it, so the status is theirs.
  if (claim.status && issue.status?.name === claim.status.to && assigneesOf(issue).length === 0) {
    try {
      const restored = await tracker.setStatus(claim.issueId, claim.status.restoreAs ?? claim.status.from);
      onWrote({ issue: restored, undo: { kind: "status", previousStatus: claim.status.to } });
      parts.push(`Its status is ${claim.status.from} again.`);
    } catch (err) {
      parts.push(`Its status could not be set back to ${claim.status.from}: ${getErrorMessage(err)}`);
    }
  }
  try {
    const { id } = await tracker.addComment(
      claim.issueId,
      withAgentCommentPrefix(credentialStore.getAgentCommentPrefix(), comment),
    );
    onWrote({ issue, undo: { kind: "comment", commentId: id } });
  } catch (err) {
    parts.push(`The comment on it failed: ${getErrorMessage(err)}`);
  }
  return parts.join(" ");
}

/** The sessions that archiving this one archives, in the shape `archiveSession` walks them. */
export function sessionsArchivedWith(
  sessionManager: { get(id: string): SessionInfo | undefined; findChildren(id: string): SessionInfo[] },
  sessionId: string,
): SessionInfo[] {
  const found = new Map<string, SessionInfo>();
  const visit = (session: SessionInfo | undefined): void => {
    if (!session || found.has(session.id)) return;
    found.set(session.id, session);
    if (session.kind === "ops") return;
    for (const child of sessionManager.findChildren(session.id)) visit(child);
  };
  visit(sessionManager.get(sessionId));
  return [...found.values()];
}
