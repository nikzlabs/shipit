import type { DatabaseManager } from "../shared/database.js";
import { DecisionRecordTable } from "./decision-record-table.js";
import type { ScheduleNotesAccessPhase } from "../shared/types.js";

/**
 * The private half of a notes access card (docs/324-scheduled-sessions reqs 28, 30): which
 * schedule Allow grants. A decision names only the card, never a schedule.
 */

export interface ScheduleNotesRequest {
  cardId: string;
  sessionId: string;
  scheduleId: string;
  phase: ScheduleNotesAccessPhase;
  createdAt: string;
  resolvedAt?: string;
  agentNotified: boolean;
}

interface Row {
  card_id: string;
  session_id: string;
  schedule_id: string;
  phase: string;
  created_at: string;
  resolved_at: string | null;
  agent_notified: number;
}

function fromRow(row: Row): ScheduleNotesRequest {
  return {
    cardId: row.card_id,
    sessionId: row.session_id,
    scheduleId: row.schedule_id,
    phase: row.phase as ScheduleNotesAccessPhase,
    createdAt: row.created_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    agentNotified: row.agent_notified === 1,
  };
}

export class ScheduleNotesRequestStore extends DecisionRecordTable<ScheduleNotesAccessPhase, Row, ScheduleNotesRequest> {
  constructor(dbManager: DatabaseManager) {
    super(dbManager, "schedule_notes_requests", fromRow, ["pending"]);
  }

  create(record: Omit<ScheduleNotesRequest, "resolvedAt" | "agentNotified">): void {
    this.db.prepare(
      `INSERT INTO schedule_notes_requests (card_id, session_id, schedule_id, phase, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(record.cardId, record.sessionId, record.scheduleId, record.phase, record.createdAt);
  }

  /** The card still waiting for the user, so a second ask does not post a second card. */
  pending(sessionId: string, scheduleId: string): ScheduleNotesRequest | null {
    const row = this.db.prepare(
      `SELECT * FROM schedule_notes_requests
       WHERE session_id = ? AND schedule_id = ? AND phase = 'pending'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(sessionId, scheduleId) as Row | undefined;
    return row ? fromRow(row) : null;
  }

  /** A pending request whose card left the transcript, as a rewind past it does. */
  delete(cardId: string): void {
    this.db.prepare("DELETE FROM schedule_notes_requests WHERE card_id = ?").run(cardId);
  }
}
