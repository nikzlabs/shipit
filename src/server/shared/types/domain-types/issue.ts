import type { DocEntry } from "./misc.js";

// Use tracker-id.ts helpers to preserve destinations. Bare linear is legacy and fails closed.
export type TrackerId = "linear" | "github" | `github:${string}` | `linear:${string}`;

export type IssuePriorityLevel = "urgent" | "high" | "medium" | "low" | "none";

export interface IssuePriority {
  level: IssuePriorityLevel;
  /** Ascending: urgent=0, none=4. */
  sortOrder: number;
  label: string;
}

export interface IssueLabel {
  name: string;
  /** CSS-ready hex, including #. */
  color?: string;
}

export interface TrackerIssue {
  /** Tracker-internal ID, distinct from the display identifier. */
  id: string;
  identifier: string;
  title: string;
  url: string;
  description?: string;
  parentId?: string;
  parentIdentifier?: string;
  updatedAt?: string;
  createdAt?: string;
  priority: IssuePriority;
  labels?: IssueLabel[];
  /** `restoreAs`: what a status write needs to set this status again, when its name says too little. */
  status?: { name: string; type?: string; color?: string; restoreAs?: string };
  assignee?: { name: string; avatarUrl?: string };
  /** Native ID for exact undo, without ambiguous name resolution. */
  assigneeId?: string;
  /** Everybody on an issue that has several assignees (GitHub); `assignee` is the first. */
  assignees?: IssueAssignee[];
  /** Populated by getIssue, not listIssues. */
  availableStatuses?: { name: string; type?: string; color?: string }[];
  /** Populated only for `shipit issue view`; an absent `links` means the tracker has none. */
  relations?: IssueRelation[];
  links?: IssueWebLink[];
  relationsError?: string;
}

export type IssueRelationType = "blocks" | "blocked_by" | "related";

/** A relation as the viewed issue sees it: this issue `type` the named one. */
export interface IssueRelation {
  type: IssueRelationType;
  identifier: string;
  status?: { name: string; type?: string };
  /** False when the repository does not declare the other issue's tracker; title and url are then absent. */
  declared: boolean;
  title?: string;
  url?: string;
}

export interface IssueWebLink {
  url: string;
  title: string;
}

/** Everything needed to address an issue without its declaration, so undo keeps working. */
export interface IssueEndpoint {
  /** GitHub owner/repo or Linear team key. */
  key: string;
  issueId: string;
  /** GitHub's database id or Linear's UUID. */
  nativeId: string;
  identifier: string;
}

/** One applied change, in the order it was made. */
export type IssueLinkChange =
  | { kind: "relation"; op: "add" | "remove"; type: IssueRelationType; source: IssueEndpoint; target: IssueEndpoint }
  | { kind: "link"; op: "add" | "remove"; linkId: string; url: string; title: string };

export interface IssueAssignee {
  id: string;
  name: string;
}

/** docs/349-start-session-assigns-issue — the issue a session took when it started. */
export interface SessionIssueClaim {
  tracker: TrackerId;
  issueId: string;
  identifier: string;
  title: string;
  assigneeId: string;
  /** Set when the start moved the status, so giving the issue back can move it back. */
  status?: { from: string; to: string; restoreAs?: string };
}

export interface TrackerComment {
  id: string;
  url?: string;
  body: string;
  /** `id` identifies the account: the GitHub or Linear user id, which survives a rename. */
  author?: { name: string; id?: string; avatarUrl?: string };
  createdAt?: string;
}

export type IssueWriteVerb =
  | "comment"
  | "comment-edit"
  | "edit"
  | "status"
  | "assignee"
  | "create"
  | "label"
  | "label-edit"
  | "attach"
  | "detach";

/** Display-only changes; undo uses its own pre-write snapshot. */
export interface IssueWriteContent {
  comment?: string;
  title?: { before: string; after: string };
  descriptionChanged?: boolean;
  attrs?: string;
  label?: { before: string; after: string };
  status?: { from: string; to: string };
  assignee?: string | null;
}

/** Capture before mutation, using exact native IDs. */
export type IssueWriteUndo =
  | { kind: "comment"; commentId: string }
  | { kind: "comment-edit"; commentId: string; previousBody: string }
  | {
      kind: "edit";
      previousTitle?: string;
      previousDescription?: string;
      previousLabels?: string[];
      previousPriority?: string;
      previousParentId?: string | null;
      linkChanges?: IssueLinkChange[];
    }
  | { kind: "status"; previousStatus: string; restoreAs?: string }
  /** With `assignedId`, undo removes only that assignee, so people who joined later stay. */
  | { kind: "assignee"; previousAssigneeId: string | null; assignedId?: string }
  // Creation undo cancels the issue rather than deleting it.
  | { kind: "create"; linkChanges?: IssueLinkChange[] }
  // Delete only while unused.
  | { kind: "label"; labelId: string; labelName: string }
  | {
      kind: "label-edit";
      /** Post-edit ID: GitHub label names are IDs, so renaming changes this. */
      labelId: string;
      previousName?: string;
      previousColor?: string;
      previousDescription?: string;
    }
  // docs/350-issue-event-triggers — not a tracker write: which session the issue had before.
  | { kind: "session-link"; previousSessionId: string | null; attachedAt: string | null };

export type IssueWriteUndoState = "available" | "undoing" | "undone" | "failed";

export interface IssueWriteCard {
  cardId: string;
  /** Original undo destination, retained even if its declaration is removed. */
  tracker: TrackerId;
  /** Detect repointing and refuse undo; never redirect the snapshot to a different destination. */
  trackerName?: string;
  issueId: string;
  identifier: string;
  title: string;
  url?: string;
  verb: IssueWriteVerb;
  summary: string;
  content?: IssueWriteContent;
  attribution: "user" | "workspace";
  undo: IssueWriteUndo;
  undoState: IssueWriteUndoState;
  createdAt: string;
  errorMessage?: string;
}

export interface IssueRefCard {
  cardId: string;
  tracker: TrackerId;
  /** Navigation follows the name's current binding; tracker is the unnamed fallback. */
  trackerName?: string;
  identifier: string;
  title: string;
  url?: string;
  status?: string;
  statusType?: string;
  createdAt: string;
}

export interface TrackerInfo {
  id: TrackerId;
  label: string;
  configured: boolean;
  name?: string;
  binding?: { key: string; name: string };
  kind: "github" | "linear";
}

export interface ListIssuesResult {
  tracker: TrackerInfo;
  issues: TrackerIssue[];
  /** Matches before a limit cut `issues` short. */
  total?: number;
  /** The tracker held more than one list reads, so the oldest issues are absent. */
  incomplete?: boolean;
  availableStatuses?: { name: string; type?: string; color?: string }[];
}

export interface ListLabelsResult {
  labels: IssueLabel[];
}

export interface GetIssueResult {
  tracker: TrackerInfo;
  issue: TrackerIssue;
  /** The session's docs that point to this issue; absent when they could not be read. */
  docs?: DocEntry[];
}

export interface ListIssueCommentsResult {
  comments: TrackerComment[];
}

export interface PostIssueCommentResult {
  comment: TrackerComment;
}

export interface MutateIssueResult {
  issue: TrackerIssue;
}

export interface IssueRef {
  tracker: TrackerId;
  identifier: string;
  title: string;
  url?: string;
  description?: string;
}
