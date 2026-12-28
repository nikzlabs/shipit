import type { DatabaseManager } from "../shared/database.js";
import { DecisionRecordTable } from "./decision-record-table.js";
import type { IssueRule, IssueRuleAccount, IssueRuleTracker, ScheduleProposalPhase } from "../shared/types.js";

/** What Confirm saves: the whole rule, with every name already resolved. */
export interface IssueRuleProposal extends Pick<IssueRule, "name" | "event" | "filters" | "start" | "enabled"> {
  trackers: Omit<IssueRuleTracker, "since">[];
  accounts: Omit<IssueRuleAccount, "since">[];
}

/** The private half of a rule proposal card, so a decision names only a card and never a value. */
export interface IssueRuleProposalRecord {
  cardId: string;
  sessionId: string;
  repoUrl: string;
  /** The rule a change is about; absent for a new one. */
  ruleId?: string;
  baseUpdatedAt?: string;
  proposal: IssueRuleProposal;
  phase: ScheduleProposalPhase;
  createdAt: string;
}

interface Row {
  card_id: string;
  session_id: string;
  repo_url: string;
  rule_id: string | null;
  base_updated_at: string | null;
  proposal: string;
  phase: string;
  created_at: string;
}

function fromRow(row: Row): IssueRuleProposalRecord {
  return {
    cardId: row.card_id,
    sessionId: row.session_id,
    repoUrl: row.repo_url,
    ...(row.rule_id ? { ruleId: row.rule_id } : {}),
    ...(row.base_updated_at ? { baseUpdatedAt: row.base_updated_at } : {}),
    proposal: JSON.parse(row.proposal) as IssueRuleProposal,
    phase: row.phase as ScheduleProposalPhase,
    createdAt: row.created_at,
  };
}

export class IssueRuleProposalStore extends DecisionRecordTable<ScheduleProposalPhase, Row, IssueRuleProposalRecord> {
  constructor(dbm: Pick<DatabaseManager, "db">) {
    super(dbm, "issue_rule_proposals", fromRow, ["pending"]);
  }

  create(record: IssueRuleProposalRecord): void {
    this.db.prepare(
      `INSERT INTO issue_rule_proposals (card_id, session_id, repo_url, rule_id, base_updated_at, proposal, phase, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.cardId, record.sessionId, record.repoUrl, record.ruleId ?? null, record.baseUpdatedAt ?? null,
      JSON.stringify(record.proposal), record.phase, record.createdAt,
    );
  }
}
