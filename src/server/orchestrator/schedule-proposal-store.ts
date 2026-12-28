import type { DatabaseManager } from "../shared/database.js";
import { DecisionRecordTable } from "./decision-record-table.js";
import type { ScheduleProposalPhase, ScheduleTiming, SessionStartSpec } from "../shared/types.js";

/**
 * The private half of a schedule proposal card (docs/324-scheduled-sessions req 9). Confirm
 * writes what this record holds, so a decision names only a card and never a value.
 */

/** A new schedule, with no zone when Confirm is to use the browser's. */
export interface ScheduleCreateProposal {
  kind: "create";
  name: string;
  timing: ScheduleTiming;
  timeZone: string | null;
  spec: SessionStartSpec;
  enabled: boolean;
}

/** Only what changes, each with its whole new value. */
export interface ScheduleUpdateProposal {
  kind: "update";
  changes: {
    name?: string;
    timing?: ScheduleTiming;
    timeZone?: string;
    spec?: SessionStartSpec;
    enabled?: boolean;
  };
}

export type ScheduleProposal = ScheduleCreateProposal | ScheduleUpdateProposal;

export interface ScheduleProposalRecord {
  cardId: string;
  sessionId: string;
  /** The schedule a change is about, or the one Confirm created. */
  scheduleId?: string;
  /** A change card's `updated_at` of its schedule: Confirm refuses when the schedule has moved since. */
  baseUpdatedAt?: string;
  proposal: ScheduleProposal;
  phase: ScheduleProposalPhase;
  createdAt: string;
  resolvedAt?: string;
  agentNotified: boolean;
}

interface Row {
  card_id: string;
  session_id: string;
  schedule_id: string | null;
  base_updated_at: string | null;
  proposal: string;
  phase: string;
  created_at: string;
  resolved_at: string | null;
  agent_notified: number;
}

function fromRow(row: Row): ScheduleProposalRecord {
  return {
    cardId: row.card_id,
    sessionId: row.session_id,
    ...(row.schedule_id ? { scheduleId: row.schedule_id } : {}),
    ...(row.base_updated_at ? { baseUpdatedAt: row.base_updated_at } : {}),
    proposal: JSON.parse(row.proposal) as ScheduleProposal,
    phase: row.phase as ScheduleProposalPhase,
    createdAt: row.created_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    agentNotified: row.agent_notified === 1,
  };
}

export class ScheduleProposalStore extends DecisionRecordTable<ScheduleProposalPhase, Row, ScheduleProposalRecord> {
  constructor(dbManager: DatabaseManager) {
    super(dbManager, "schedule_proposals", fromRow, ["pending"]);
  }

  create(record: Omit<ScheduleProposalRecord, "resolvedAt" | "agentNotified">): void {
    this.db.prepare(
      `INSERT INTO schedule_proposals
         (card_id, session_id, schedule_id, base_updated_at, proposal, phase, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.cardId,
      record.sessionId,
      record.scheduleId ?? null,
      record.baseUpdatedAt ?? null,
      JSON.stringify(record.proposal),
      record.phase,
      record.createdAt,
    );
  }

  /** Records the schedule Confirm created. */
  setScheduleId(sessionId: string, cardId: string, scheduleId: string): void {
    this.db.prepare("UPDATE schedule_proposals SET schedule_id = ? WHERE card_id = ? AND session_id = ?")
      .run(scheduleId, cardId, sessionId);
  }
}
