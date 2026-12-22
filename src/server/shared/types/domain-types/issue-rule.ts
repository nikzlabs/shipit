import type { TrackerId } from "./issue.js";
import type { ScheduleProposalPhase, ScheduleProposalValue } from "./schedule.js";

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
  /** Comments from before this time do not trigger the rule (req 16). */
  since: string;
}

export interface IssueRuleAccount {
  kind: "github" | "linear";
  /** The GitHub or Linear user id: a name can be changed and taken by somebody else. */
  id: string;
  name: string;
  /** Comments the account wrote before this do not trigger the rule (req 16). */
  since: string;
}

export interface IssueRule {
  repoUrl: string;
  trackers: IssueRuleTracker[];
  accounts: IssueRuleAccount[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** What a rule did with the comments of one issue that it handled together. */
export interface IssueRuleActivity {
  identifier: string;
  authors: string[];
  comments: number;
  outcome: "delivered" | "no_session";
  sessionId?: string;
  sessionTitle?: string;
  at: string;
}

export interface IssueRuleView extends IssueRule {
  needsUserReason?: string;
  lastCheckedAt?: string;
  /** Newest first. */
  recent: IssueRuleActivity[];
}

export interface IssueRuleProposalCard {
  cardId: string;
  kind: "create" | "update";
  repoUrl: string;
  values: ScheduleProposalValue[];
  phase: ScheduleProposalPhase;
  createdAt: string;
  resolvedAt?: string;
  /** ShipIt's own account of an ending that is not `confirmed` or `cancelled`. */
  outcome?: string;
}
