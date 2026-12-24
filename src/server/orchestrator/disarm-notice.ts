import type { DatabaseManager } from "../shared/database.js";
import type { NoticeDelivery } from "./turn-settlement.js";

export interface DisarmNotice extends NoticeDelivery {
  readonly notice: string;
}

/**
 * docs/354-session-timers req 20 — what the user disarmed and the agent does not know yet. It
 * rides the next prompt, and stays until a turn has answered one that carried it.
 */
export class DisarmNoticeStore {
  constructor(private readonly dbm: Pick<DatabaseManager, "db">) {}

  /** `what` names the thing in one line. Synchronous, so it can join the disarm's transaction. */
  add(sessionId: string, what: string): void {
    this.dbm.db
      .prepare("INSERT INTO session_disarm_notices (session_id, what, created_at) VALUES (?, ?, ?)")
      .run(sessionId, what, new Date().toISOString());
  }

  prepare(sessionId: string): DisarmNotice | null {
    try {
      const rows = this.dbm.db
        .prepare("SELECT id, what FROM session_disarm_notices WHERE session_id = ? ORDER BY id")
        .all(sessionId) as { id: number; what: string }[];
      const last = rows.at(-1);
      if (!last) return null;
      return {
        notice: ["[ShipIt] The user disarmed what you had armed:", ...rows.map((row) => `- ${row.what}`),
          "None of this happens now, so do not wait for it."].join("\n"),
        delivered: () => this.forget(sessionId, last.id),
      };
    } catch (err) {
      // A turn must never fail to start over a notice; the next turn tries again.
      console.error(`[armed] reading what the user disarmed in ${sessionId} failed:`, err);
      return null;
    }
  }

  private forget(sessionId: string, through: number): void {
    try {
      this.dbm.db.prepare("DELETE FROM session_disarm_notices WHERE session_id = ? AND id <= ?").run(sessionId, through);
    } catch (err) {
      console.error(`[armed] marking the disarm notice of ${sessionId} as told failed:`, err);
    }
  }
}
