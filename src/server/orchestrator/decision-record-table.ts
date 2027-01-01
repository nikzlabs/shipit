import type { DatabaseManager } from "../shared/database.js";

/** What the private records of decision cards share (`DecisionRecordStore` in services/card-claim.ts). */
export class DecisionRecordTable<Phase extends string, Row, RecordType> {
  protected readonly db: DatabaseManager["db"];
  private readonly table: string;
  private readonly toRecord: (row: Row) => RecordType;
  private readonly unresolvedPhases: readonly Phase[];

  protected constructor(
    dbManager: Pick<DatabaseManager, "db">,
    table: string,
    toRecord: (row: Row) => RecordType,
    unresolvedPhases: readonly Phase[],
  ) {
    this.db = dbManager.db;
    this.table = table;
    this.toRecord = toRecord;
    this.unresolvedPhases = unresolvedPhases;
  }

  get(cardId: string): RecordType | null {
    const row = this.db.prepare(`SELECT * FROM ${this.table} WHERE card_id = ?`).get(cardId) as Row | undefined;
    return row ? this.toRecord(row) : null;
  }

  /**
   * Commits the record and the transcript row together. Otherwise a record left `pending` under a card
   * that has moved on could be claimed a second time.
   */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /** Whether a card of this session still waits for the user. */
  hasUnresolved(sessionId: string): boolean {
    const placeholders = this.unresolvedPhases.map(() => "?").join(", ");
    return this.db.prepare(
      `SELECT 1 FROM ${this.table} WHERE session_id = ? AND phase IN (${placeholders}) LIMIT 1`,
    ).get(sessionId, ...this.unresolvedPhases) !== undefined;
  }

  /** Scoped by session, because the card id comes from the client. */
  setPhase(sessionId: string, cardId: string, phase: Phase, resolvedAt?: string): boolean {
    return this.db.prepare(
      `UPDATE ${this.table} SET phase = ?, resolved_at = COALESCE(?, resolved_at) WHERE card_id = ? AND session_id = ?`,
    ).run(phase, resolvedAt ?? null, cardId, sessionId).changes > 0;
  }

  /** The update is the test, so of two racing clicks only one moves the record. */
  claimPhase(sessionId: string, cardId: string, from: Phase, to: Phase, resolvedAt?: string): boolean {
    return this.db.prepare(
      `UPDATE ${this.table} SET phase = ?, resolved_at = COALESCE(?, resolved_at)
       WHERE card_id = ? AND session_id = ? AND phase = ?`,
    ).run(to, resolvedAt ?? null, cardId, sessionId, from).changes > 0;
  }

  /**
   * One session's resolved cards the agent has not been told about, oldest first. A read, not a consume:
   * marking here would lose the outcome if the turn then failed to reach the agent.
   */
  listUnnotifiedResolved(sessionId: string): RecordType[] {
    const placeholders = this.unresolvedPhases.map(() => "?").join(", ");
    const rows = this.db.prepare(
      `SELECT * FROM ${this.table}
       WHERE session_id = ? AND agent_notified = 0 AND phase NOT IN (${placeholders})
       ORDER BY created_at, rowid`,
    ).all(sessionId, ...this.unresolvedPhases) as Row[];
    return rows.map((row) => this.toRecord(row));
  }

  markAgentNotified(sessionId: string, cardIds: readonly string[]): void {
    if (cardIds.length === 0) return;
    const stmt = this.db.prepare(`UPDATE ${this.table} SET agent_notified = 1 WHERE card_id = ? AND session_id = ?`);
    this.db.transaction(() => {
      for (const cardId of cardIds) stmt.run(cardId, sessionId);
    })();
  }
}
