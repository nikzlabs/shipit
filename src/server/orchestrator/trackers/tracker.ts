import type {
  TrackerId,
  TrackerInfo,
  TrackerIssue,
  TrackerComment,
  IssueLabel,
  IssueEndpoint,
  IssueRelationType,
} from "../../shared/types.js";

export interface ListIssuesOptions {
  // Canceled issues remain excluded.
  includeDone?: boolean;
  /** Defaults to LIST_ISSUES_CEILING. */
  maxItems?: number;
}

// A list reads at most this many tracker items (GitHub counts pull requests too).
export const LIST_ISSUES_CEILING = 2000;

// A search prints few rows, so it reads further back.
export const SEARCH_READ_CEILING = 10_000;

// The agent's HTTP call times out at 300 s, so a slow tracker ends the list early instead.
export const LIST_READ_DEADLINE_MS = 120_000;

// Comment, label and user reads fail past this rather than act on part of the set.
export const PAGED_READ_CEILING = 10_000;

export function requireWholeRead<T>(read: { items: T[]; complete: boolean }, what: string): T[] {
  if (!read.complete) {
    throw new Error(
      `${what} has more than ${PAGED_READ_CEILING} entries, so ShipIt stopped rather than use part of it.`,
    );
  }
  return read.items;
}

export interface IssueListing {
  issues: TrackerIssue[];
  // False when the item ceiling or LIST_READ_DEADLINE_MS stopped the read before the tracker ran out.
  complete: boolean;
}

export interface SetAssigneeOptions {
  // Undo restores the saved internal id without resolving its name again.
  raw?: boolean;
}

export class TrackerResolutionError extends Error {
  constructor(
    message: string,
    readonly kind: "status" | "assignee" | "label" | "priority" | "parent",
    readonly options: string[],
  ) {
    super(message);
    this.name = "TrackerResolutionError";
  }
}

export class TrackerPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrackerPermissionError";
  }
}

export interface TrackerRelation {
  /** Linear also reports `duplicate` and `similar`, which ShipIt reads but never writes. */
  type: IssueRelationType | "duplicate" | "similar";
  /** Linear's relation UUID; GitHub addresses a relation by its two issues. */
  relationId?: string;
  issue: IssueEndpoint;
  title: string;
  url: string;
  status?: { name: string; type?: string };
}

export interface TrackerLink {
  id: string;
  url: string;
  title: string;
}

export interface TrackerLinks {
  list(issueId: string): Promise<TrackerLink[]>;
  add(issueId: string, link: { url: string; title: string }): Promise<TrackerLink>;
  remove(linkId: string): Promise<void>;
}

export interface Tracker {
  readonly id: TrackerId;
  readonly label: string;

  // True when a pair of issues holds one relation at most, so adding a second replaces the first.
  readonly oneRelationPerPair: boolean;

  // Absent on a tracker that has no web links on an issue.
  readonly links?: TrackerLinks;

  getEndpoint(id: string): Promise<IssueEndpoint | null>;

  listRelations(issue: IssueEndpoint): Promise<TrackerRelation[]>;

  // Callers check what the pair already holds; adapters write unconditionally.
  // Resolves to the relation's own id where the tracker has one.
  addRelation(type: IssueRelationType, source: IssueEndpoint, target: IssueEndpoint): Promise<string | undefined>;

  removeRelation(relation: TrackerRelation, source: IssueEndpoint): Promise<void>;

  isConfigured(): boolean;

  info(): TrackerInfo;

  listIssues(options?: ListIssuesOptions): Promise<IssueListing>;

  getIssue(id: string): Promise<TrackerIssue | null>;

  listStatuses(): Promise<{ name: string; type?: string; color?: string }[]>;

  listLabels(): Promise<IssueLabel[]>;

  listComments(id: string): Promise<TrackerComment[]>;

  createIssue(input: {
    title: string;
    body: string;
    labels?: string[];
    priority?: string;
    parent?: string;
  }): Promise<TrackerIssue>;

  // Callers check for name collisions; adapters do not deduplicate.
  createLabel(input: { name: string; color?: string; description?: string }): Promise<IssueLabel & { id: string }>;

  findLabel(name: string): Promise<(IssueLabel & { id: string; description?: string }) | null>;

  // Rename in place so existing issue assignments survive; callers check collisions.
  updateLabel(
    id: string,
    patch: { name?: string; color?: string; description?: string },
  ): Promise<IssueLabel & { id: string; description?: string }>;

  deleteUnusedLabel(id: string, name: string): Promise<void>;

  addComment(id: string, body: string): Promise<TrackerComment>;

  deleteComment(commentId: string): Promise<void>;

  // Enforce issue scope and author identity; return the guarded read's body for undo.
  updateComment(
    issueId: string,
    commentId: string,
    body: string,
  ): Promise<{ comment: TrackerComment; previousBody: string }>;

  // Labels replace the full set. A null parent detaches the issue.
  updateIssue(
    id: string,
    patch: { title?: string; description?: string; labels?: string[]; priority?: string; parent?: string | null },
  ): Promise<TrackerIssue>;

  setStatus(id: string, status: string): Promise<TrackerIssue>;

  setAssignee(id: string, assignee: string | null, opts?: SetAssigneeOptions): Promise<TrackerIssue>;
}
