import { randomUUID } from "node:crypto";
import type { IssueRef, IssueRuleEvent, IssueSessionLink, IssueWriteCard, TrackerId } from "../../shared/types.js";
import { issueIdForKey, isGitHubTracker, parseGitHubTrackerId, trackerKeyOf } from "../../shared/tracker-id.js";
import { parseIssueRef } from "../../shared/issue-ref.js";
import type { FetchImpl, GitHubTrackerContext } from "../trackers/index.js";
import type { CredentialStore } from "../credential-store.js";
import type { IssueRuleProposalStore } from "../issue-rule-proposal-store.js";
import type { AgentChange, IssueRuleStore } from "../issue-rule-store.js";
import type { IssueSessionStore } from "../issue-session-store.js";
import type { SessionManager } from "../sessions.js";
import { getIssueForTracker, listTrackerDestinations, type IssueWriteOutcome } from "./issues.js";
import { ServiceError } from "./types.js";

/** docs/350-issue-event-triggers → The session attached to an issue. */
export interface IssueTriggers {
  links: IssueSessionStore;
  rules: IssueRuleStore;
  proposals: IssueRuleProposalStore;
}

/** The labels and the status that this write set or removed, as the tracker will report them. */
function changesOf({ issue, undo }: Pick<IssueWriteOutcome, "issue" | "undo">): IssueRuleEvent[] {
  const labels = (issue.labels ?? []).map((l) => l.name);
  const status: IssueRuleEvent[] = issue.status ? [{ kind: "status", status: issue.status.name }] : [];
  const label = (change: "added" | "removed") => (name: string): IssueRuleEvent => ({ kind: "label", label: name, change });
  switch (undo.kind) {
    case "create":
      return [...status, ...labels.map(label("added"))];
    case "status":
      return status;
    case "edit": {
      const before = undo.previousLabels ?? labels;
      return [
        ...labels.filter((l) => !before.includes(l)).map(label("added")),
        ...before.filter((l) => !labels.includes(l)).map(label("removed")),
      ];
    }
    default:
      return [];
  }
}

/** Reqs 7, 36 — ShipIt's own record of what agents, and ShipIt itself, wrote to an issue. */
export function noteAgentWrite(
  triggers: Pick<IssueTriggers, "rules"> | undefined,
  trackerId: string,
  outcome: Pick<IssueWriteOutcome, "issue" | "undo">,
  github: Pick<GitHubTrackerContext, "repo">,
): void {
  const trackerKey = trackerKeyOf(trackerId, ownRepoSlug(github));
  if (!triggers || !trackerKey) return;
  const { undo } = outcome;
  // An edit too: the text is the agent's, also on a comment the user had written.
  if (undo.kind === "comment" || undo.kind === "comment-edit") triggers.rules.addAgentComment(trackerKey, undo.commentId);
  const changes = changesOf(outcome);
  if (changes.length > 0) triggers.rules.addAgentChanges(trackerKey, issueIdForKey(trackerKey, outcome.issue), changes);
}

/** The user presses Undo, but what it reverses is the agent's. */
export function noteUndoneWrite(
  triggers: Pick<IssueTriggers, "rules"> | undefined,
  card: Pick<IssueWriteCard, "tracker" | "issueId" | "identifier" | "undo">,
  github: Pick<GitHubTrackerContext, "repo">,
): void {
  const { undo } = card;
  const changes: AgentChange[] = undo.kind === "status"
    ? [{ kind: "status", status: undo.previousStatus }]
    : undo.kind === "create" ? [{ kind: "status" }]
    : undo.kind === "edit" && undo.previousLabels ? [{ kind: "label" }] : [];
  const trackerKey = trackerKeyOf(card.tracker, ownRepoSlug(github));
  if (trackerKey && changes.length > 0) {
    triggers?.rules.addAgentChanges(trackerKey, issueIdForKey(trackerKey, { id: card.issueId, identifier: card.identifier }), changes);
  }
}

/** The same for `gh pr comment`: GitHub also accepts an issue's number there. */
export function noteAgentCommentUrl(triggers: Pick<IssueTriggers, "rules"> | undefined, url: string): void {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/\d+#issuecomment-(\d+)$/.exec(url);
  if (match) triggers?.rules.addAgentComment(`github:${match[1]}`.toLowerCase(), match[2]);
}

export interface IssueSessionDeps {
  links: IssueSessionStore;
  rules: Pick<IssueRuleStore, "list">;
  sessionManager: Pick<SessionManager, "get">;
  credentialStore: CredentialStore;
  trackerFetchImpl?: FetchImpl | undefined;
}

export function ownRepoSlug(github: Pick<GitHubTrackerContext, "repo">): string | null {
  return github.repo ? `${github.repo.owner}/${github.repo.repo}` : null;
}

export interface IssueSessionChange {
  /** Absent when nothing changed: the session already had, or did not have, the issue. */
  card?: IssueWriteCard;
  identifier: string;
  summary: string;
  /** Whether a rule of this repository waits for comments on the issue's tracker, so that one can wake the session. */
  watched: boolean;
}

function linkCard(
  link: { identifier: string; title: string; issueId: string },
  verb: "attach" | "detach",
  tracker: string,
  trackerName: string | undefined,
  undo: { previousSessionId: string | null; attachedAt: string | null },
  url: string | undefined,
): IssueWriteCard {
  return {
    cardId: `issue-write-${randomUUID()}`,
    tracker: tracker as TrackerId,
    ...(trackerName ? { trackerName } : {}),
    issueId: link.issueId,
    identifier: link.identifier,
    title: link.title,
    ...(url ? { url } : {}),
    verb,
    summary: verb === "attach" ? `attached this session to ${link.identifier}` : `detached this session from ${link.identifier}`,
    attribution: isGitHubTracker(tracker) ? "user" : "workspace",
    undo: { kind: "session-link", ...undo },
    undoState: "available",
    createdAt: new Date().toISOString(),
  };
}

function isWatched(deps: IssueSessionDeps, sessionId: string, trackerKey: string): boolean {
  const repoUrl = deps.sessionManager.get(sessionId)?.remoteUrl;
  return !!repoUrl && deps.rules.list(repoUrl).some((rule) =>
    rule.enabled && rule.event.kind === "comment" && rule.trackers.some((t) => trackerKeyOf(t.id) === trackerKey));
}

/** Req 24 — an agent moves an issue from another session only with `takeOver`, which the user must have asked for. */
export async function attachIssueToSession(
  deps: IssueSessionDeps,
  sessionId: string,
  input: { tracker: string; id: string; takeOver?: boolean },
  github: GitHubTrackerContext,
): Promise<IssueSessionChange> {
  const trackerKey = trackerKeyOf(input.tracker, ownRepoSlug(github));
  if (!trackerKey) throw new ServiceError(400, "This session has no repository of its own, so name a declared tracker.");
  const { issue } = await getIssueForTracker(deps.credentialStore, input.tracker, input.id, deps.trackerFetchImpl, github);
  const issueId = issueIdForKey(trackerKey, issue);
  const session = deps.sessionManager.get(sessionId);
  if (!session || session.archived || session.userArchived) throw new ServiceError(409, "This session is archived.");

  const watched = isWatched(deps, sessionId, trackerKey);
  const holder = deps.links.get(trackerKey, issueId);
  if (holder?.sessionId === sessionId) {
    return { identifier: issue.identifier, summary: `this session is already attached to ${issue.identifier}`, watched };
  }
  if (holder && !input.takeOver) {
    throw new ServiceError(
      409,
      `${issue.identifier} is attached to another session: "${holder.sessionTitle}" (${holder.sessionId}). An issue has at `
        + "most one session. Only the user decides to move it: if they ask you to, run the command again with --take-over.",
    );
  }
  const attachedAt = deps.links.attach({ trackerKey, issueId, sessionId, identifier: issue.identifier, title: issue.title });
  const { destinations } = listTrackerDestinations(deps.credentialStore, deps.trackerFetchImpl, github);
  const card = linkCard(
    { identifier: issue.identifier, title: issue.title, issueId },
    "attach",
    input.tracker,
    destinations.find((d) => d.id === input.tracker)?.name,
    { previousSessionId: holder?.sessionId ?? null, attachedAt },
    issue.url,
  );
  return { card, identifier: issue.identifier, summary: card.summary, watched };
}

/** Req 25 — reads no tracker, so an issue that was deleted there can still be released. */
export function detachIssueFromSession(
  deps: IssueSessionDeps,
  sessionId: string,
  input: { tracker: string; id: string },
  github: GitHubTrackerContext,
): IssueSessionChange {
  const trackerKey = trackerKeyOf(input.tracker, ownRepoSlug(github));
  const issueId = isGitHubTracker(input.tracker) ? input.id : input.id.toUpperCase();
  const link = trackerKey ? deps.links.get(trackerKey, issueId) : null;
  if (!trackerKey || link?.sessionId !== sessionId) {
    return { identifier: input.id, summary: "this session is not attached to that issue", watched: false };
  }
  deps.links.detach(trackerKey, issueId, sessionId);
  const { destinations } = listTrackerDestinations(deps.credentialStore, deps.trackerFetchImpl, github);
  const card = linkCard(link, "detach", input.tracker, destinations.find((d) => d.id === input.tracker)?.name, { previousSessionId: sessionId, attachedAt: null }, undefined);
  return { card, identifier: link.identifier, summary: card.summary, watched: isWatched(deps, sessionId, trackerKey) };
}

/** The Undo of an attach or detach card: only while the link is as that write left it. */
export function undoSessionLink(
  deps: { links: IssueSessionStore; sessionManager: Pick<SessionManager, "get"> },
  sessionId: string,
  card: IssueWriteCard,
  github: GitHubTrackerContext,
): void {
  if (card.undo.kind !== "session-link") return;
  const trackerKey = trackerKeyOf(card.tracker, ownRepoSlug(github));
  if (!trackerKey) throw new ServiceError(409, "This session no longer has the repository this issue is in.");
  const issueId = issueIdForKey(trackerKey, { id: card.issueId, identifier: card.identifier });
  const holder = deps.links.get(trackerKey, issueId);
  if ((holder?.attachedAt ?? null) !== card.undo.attachedAt) {
    throw new ServiceError(
      409,
      holder
        ? `${card.identifier} was attached again since then, to "${holder.sessionTitle}", so there is nothing to undo here.`
        : `${card.identifier} is no longer attached to this session.`,
    );
  }
  const previous = card.undo.previousSessionId;
  const session = previous ? deps.sessionManager.get(previous) : undefined;
  if (previous && session && !session.archived && !session.userArchived) {
    deps.links.attach({ trackerKey, issueId, sessionId: previous, identifier: card.identifier, title: card.title });
  } else {
    deps.links.detach(trackerKey, issueId, sessionId);
  }
}

/** Reqs 22, 24 — the user started this session from the issue, which moves it from any other. */
export function attachSeededIssue(
  links: Pick<IssueSessionStore, "attach">,
  sessionId: string,
  issueRef: IssueRef,
): void {
  // From the address: a bare "github" names the repository the user was looking at, not this session's.
  const parsed = parseIssueRef(issueRef.url ?? issueRef.identifier);
  const trackerKey = trackerKeyOf(parsed.tracker === "unknown" ? issueRef.tracker : parsed.tracker);
  if (!trackerKey || !parsed.issueId) {
    console.warn(`[issue-sessions] ${issueRef.identifier} names no issue ShipIt can attach ${sessionId} to`);
    return;
  }
  const onGitHub = parseGitHubTrackerId(trackerKey) !== null;
  links.attach({
    trackerKey,
    issueId: onGitHub ? parsed.issueId : parsed.issueId.toUpperCase(),
    sessionId,
    identifier: issueRef.identifier,
    title: issueRef.title,
  });
}

/** Req 27 — the user's Detach. `sessionId` is what they saw, so a link that moved meanwhile stays. */
export function releaseIssueLink(links: IssueSessionStore, body: unknown): { links: IssueSessionLink[] } {
  const { trackerKey, issueId, sessionId } = (body ?? {}) as Record<string, unknown>;
  if (typeof trackerKey !== "string" || typeof issueId !== "string" || typeof sessionId !== "string") {
    throw new ServiceError(400, "trackerKey, issueId and sessionId are required");
  }
  links.detach(trackerKey, issueId, sessionId);
  return { links: links.list() };
}
