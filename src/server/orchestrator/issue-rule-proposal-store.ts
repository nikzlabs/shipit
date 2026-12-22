import type { DatabaseManager } from "../shared/database.js";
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

export class IssueRuleProposalStore {
  private readonly db;

  constructor(dbm: Pick<DatabaseManager, "db">) {
    this.db = dbm.db;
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

  get(cardId: string): IssueRuleProposalRecord | null {
    const row = this.db.prepare("SELECT * FROM issue_rule_proposals WHERE card_id = ?").get(cardId) as Row | undefined;
    return row ? fromRow(row) : null;
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  setPhase(sessionId: string, cardId: string, phase: ScheduleProposalPhase, resolvedAt?: string): boolean {
    return this.db.prepare(
      "UPDATE issue_rule_proposals SET phase = ?, resolved_at = COALESCE(?, resolved_at) WHERE card_id = ? AND session_id = ?",
    ).run(phase, resolvedAt ?? null, cardId, sessionId).changes > 0;
  }

  claimPhase(
    sessionId: string,
    cardId: string,
    from: ScheduleProposalPhase,
    to: ScheduleProposalPhase,
    resolvedAt?: string,
  ): boolean {
    return this.db.prepare(
      "UPDATE issue_rule_proposals SET phase = ?, resolved_at = COALESCE(?, resolved_at) "
        + "WHERE card_id = ? AND session_id = ? AND phase = ?",
    ).run(to, resolvedAt ?? null, cardId, sessionId, from).changes > 0;
  }

  listUnnotifiedResolved(sessionId: string): IssueRuleProposalRecord[] {
    return (this.db.prepare(
      `SELECT * FROM issue_rule_proposals WHERE session_id = ? AND agent_notified = 0 AND phase != 'pending'
       ORDER BY created_at, rowid`,
    ).all(sessionId) as Row[]).map(fromRow);
  }

  markAgentNotified(sessionId: string, cardIds: readonly string[]): void {
    const stmt = this.db.prepare("UPDATE issue_rule_proposals SET agent_notified = 1 WHERE card_id = ? AND session_id = ?");
    this.db.transaction(() => {
      for (const cardId of cardIds) stmt.run(cardId, sessionId);
    })();
  }
}
