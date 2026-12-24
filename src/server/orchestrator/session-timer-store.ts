import { randomBytes } from "node:crypto";
import type { DatabaseManager } from "../shared/database.js";

export interface SessionTimer {
  id: string;
  sessionId: string;
  dueAt: string;
  note: string;
  createdAt: string;
  /** No turn is started for this timer before this time. */
  retryAt?: string;
  /** How many turns were started for it. */
  toldCount: number;
  /** When its agent was last told, by a turn or by a line in one. */
  toldAt?: string;
}

interface TimerRow {
  id: string;
  session_id: string;
  due_at: string;
  note: string;
  created_at: string;
  retry_at: string | null;
  told_count: number;
  told_at: string | null;
  read_at: string | null;
}

function fromRow(row: TimerRow): SessionTimer {
  return {
    id: row.id,
    sessionId: row.session_id,
    dueAt: row.due_at,
    note: row.note,
    createdAt: row.created_at,
    ...(row.retry_at ? { retryAt: row.retry_at } : {}),
    toldCount: row.told_count,
    ...(row.told_at ? { toldAt: row.told_at } : {}),
  };
}

/**
 * docs/354-session-timers — a timer is armed until its agent reads the note, or somebody
 * disarms it. Every time is an ISO string in UTC, so SQLite compares them as text.
 */
export class SessionTimerStore {
  private changeListener: (sessionId: string, nextDueChanged: boolean) => void = () => {};

  constructor(private readonly dbm: Pick<DatabaseManager, "db">) {}

  private get db() {
    return this.dbm.db;
  }

  /** Runs when the session's armed timers changed, and says whether `timerDueAt` of its row did. */
  setChangeListener(listener: (sessionId: string, nextDueChanged: boolean) => void): void {
    this.changeListener = listener;
  }

  add(sessionId: string, timer: { dueAt: Date; note: string }): SessionTimer {
    const id = randomBytes(4).toString("hex");
    this.write(sessionId, () => {
      this.db
        .prepare("INSERT INTO session_timers (id, session_id, due_at, note, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(id, sessionId, timer.dueAt.toISOString(), timer.note, new Date().toISOString());
      return true;
    });
    return this.armed(sessionId).find((t) => t.id === id)!;
  }

  /** The next due one first. */
  armed(sessionId: string): SessionTimer[] {
    const rows = this.db
      .prepare("SELECT * FROM session_timers WHERE session_id = ? AND read_at IS NULL ORDER BY due_at, rowid")
      .all(sessionId) as TimerRow[];
    return rows.map(fromRow);
  }

  due(sessionId: string, now: Date): SessionTimer[] {
    const at = now.toISOString();
    return this.armed(sessionId).filter((timer) => timer.dueAt <= at);
  }

  /** The first due time after `now`, in any session. */
  nextDueAfter(now: Date): string | null {
    const row = this.db
      .prepare("SELECT MIN(due_at) AS due_at FROM session_timers WHERE read_at IS NULL AND due_at > ?")
      .get(now.toISOString()) as { due_at: string | null };
    return row.due_at;
  }

  sessionsDue(now: Date): string[] {
    const rows = this.db
      .prepare(
        "SELECT session_id, MIN(due_at) FROM session_timers WHERE read_at IS NULL AND due_at <= ? "
        + "GROUP BY session_id ORDER BY MIN(due_at)",
      )
      .all(now.toISOString()) as { session_id: string }[];
    return rows.map((row) => row.session_id);
  }

  /** The due notes, marked as read in the transaction that returns them. */
  takeDue(sessionId: string, now: Date): SessionTimer[] {
    let taken: SessionTimer[] = [];
    this.write(sessionId, () => {
      taken = this.due(sessionId, now);
      const mark = this.db.prepare("UPDATE session_timers SET read_at = ? WHERE id = ?");
      for (const timer of taken) mark.run(now.toISOString(), timer.id);
      return taken.length > 0;
    });
    return taken;
  }

  /** The timers whose note was read already, for a reader that lost the reply. */
  read(sessionId: string): (SessionTimer & { readAt: string })[] {
    const rows = this.db
      .prepare("SELECT * FROM session_timers WHERE session_id = ? AND read_at IS NOT NULL ORDER BY read_at, due_at, rowid")
      .all(sessionId) as TimerRow[];
    return rows.map((row) => ({ ...fromRow(row), readAt: row.read_at! }));
  }

  /** Ends an armed timer. `alongside` is the caller's own write, in the same transaction. */
  remove(sessionId: string, id: string, alongside?: (timer: SessionTimer) => void): SessionTimer | null {
    let removed: SessionTimer | null = null;
    this.write(sessionId, () => {
      const timer = this.armed(sessionId).find((t) => t.id === id);
      if (!timer) return false;
      this.db.prepare("DELETE FROM session_timers WHERE id = ?").run(id);
      alongside?.(timer);
      removed = timer;
      return true;
    });
    return removed;
  }

  /** Before each start, so that a crash or a second trigger does not start another one at once. */
  setRetry(id: string, retryAt: string | null, toldCount: number): void {
    this.db.prepare("UPDATE session_timers SET retry_at = ?, told_count = ? WHERE id = ?").run(retryAt, toldCount, id);
  }

  noteTold(ids: readonly string[], at: Date): void {
    const mark = this.db.prepare("UPDATE session_timers SET told_at = ? WHERE id = ?");
    for (const id of ids) mark.run(at.toISOString(), id);
  }

  /** The zone of the browser that connected last, or undefined before the first one. */
  getUserTimeZone(): string | undefined {
    const row = this.db.prepare("SELECT time_zone FROM user_time_zone WHERE id = 1").get() as
      { time_zone: string } | undefined;
    return row?.time_zone;
  }

  setUserTimeZone(timeZone: string): void {
    this.db
      .prepare(
        "INSERT INTO user_time_zone (id, time_zone) VALUES (1, ?) "
        + "ON CONFLICT(id) DO UPDATE SET time_zone = excluded.time_zone",
      )
      .run(timeZone);
  }

  /** The session's row carries the next due time, for the lists that decide "done" from it (req 19). */
  private write(sessionId: string, change: () => boolean): void {
    let changed = false;
    let nextDueChanged = false;
    const nextDue = (): string | undefined => this.armed(sessionId)[0]?.dueAt;
    this.db.transaction(() => {
      const before = nextDue();
      changed = change();
      if (!changed) return;
      nextDueChanged = nextDue() !== before;
      this.db
        .prepare(
          "UPDATE sessions SET timer_due_at = "
          + "(SELECT MIN(due_at) FROM session_timers WHERE session_id = sessions.id AND read_at IS NULL) WHERE id = ?",
        )
        .run(sessionId);
    })();
    if (!changed) return;
    try {
      this.changeListener(sessionId, nextDueChanged);
    } catch (err) {
      // The write stands: a caller that sees it fail would make it again.
      console.error(`[timers] telling of the changed timers of ${sessionId} failed:`, err);
    }
  }
}
