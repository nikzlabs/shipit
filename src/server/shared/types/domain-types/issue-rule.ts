import type { TrackerId } from "./issue.js";
import type { ScheduleProposalPhase, ScheduleProposalValue } from "./schedule.js";
import type { SessionStartSpec } from "./session-start.js";

/** docs/350-issue-event-triggers — the one session attached to an issue (req 11). */
export interface IssueSessionLink {
  /** `trackerKeyOf`: one key per destination, whatever id names it. */
  trackerKey: string;
  issueId: string;
  identifier: string;
  title: string;
  sessionId: string;
  sessionTitle: string;
  attachedAt: string;
}

export interface IssueRuleTracker {
  id: TrackerId;
  key: string;
  /** The declared name, for references such as `planning#42`; absent for the repository's own issues. */
  name?: string;
  /** Events from before this time do not trigger the rule (req 16). */
  since: string;
}

export interface IssueRuleAccount {
  kind: "github" | "linear";
  /** The GitHub or Linear user id: a name can be changed and taken by somebody else. */
  id: string;
  name: string;
  /** What the account did before this does not trigger the rule (req 16). */
  since: string;
}

/** What a rule waits for, and what happened on an issue: one of each kind (req 37). */
export type IssueRuleEvent =
  | { kind: "comment" }
  | { kind: "label"; label: string; change: "added" | "removed" }
  | { kind: "status"; status: string };

/** Req 39 — an empty list does not filter. */
export interface IssueRuleFilters {
  labels: string[];
  statuses: string[];
}

export interface IssueRuleStart {
  spec: SessionStartSpec;
  /** Req 34. */
  maxWorking: number;
}

export interface IssueRule {
  id: string;
  repoUrl: string;
  name: string;
  event: IssueRuleEvent;
  filters: IssueRuleFilters;
  /** Absent on a rule that only wakes the attached session. */
  start?: IssueRuleStart;
  trackers: IssueRuleTracker[];
  accounts: IssueRuleAccount[];
  enabled: boolean;
  /** Why it could not start a session, or read an issue it has to act on (reqs 19, 44). */
  problem?: string;
  createdAt: string;
  updatedAt: string;
}

/** What a rule did with the events of one issue that it handled together. */
export interface IssueRuleActivity {
  identifier: string;
  authors: string[];
  comments: number;
  /** The label and status changes among them. */
  changes: IssueRuleEvent[];
  outcome: "delivered" | "started" | "no_session" | "other_session";
  sessionId?: string;
  sessionTitle?: string;
  at: string;
}

export interface IssueRuleView extends IssueRule {
  needsUserReason?: string;
  lastCheckedAt?: string;
  /** Issues whose events wait for a session to start. */
  waiting: number;
  /** Newest first. */
  recent: IssueRuleActivity[];
}

export interface IssueRuleProposalCard {
  cardId: string;
  kind: "create" | "update";
  repoUrl: string;
  /** Absent on a card from before rules had names. */
  name?: string;
  /** Whether the rule, once confirmed, starts sessions. */
  starts?: boolean;
  values: ScheduleProposalValue[];
  /** The prompt of a new session; `after` alone when it is new. */
  prompt?: { before?: string; after: string };
  phase: ScheduleProposalPhase;
  createdAt: string;
  resolvedAt?: string;
  /** ShipIt's own account of an ending that is not `confirmed` or `cancelled`. */
  outcome?: string;
}
