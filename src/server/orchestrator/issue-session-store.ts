import type { DatabaseManager } from "../shared/database.js";
import type { IssueSessionLink } from "../shared/types.js";

interface LinkRow {
  tracker_key: string;
  issue_id: string;
  session_id: string;
  identifier: string;
  title: string;
  attached_at: string;
  session_title: string;
}

function fromRow(row: LinkRow): IssueSessionLink {
  return {
    trackerKey: row.tracker_key,
    issueId: row.issue_id,
    identifier: row.identifier,
    title: row.title,
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    attachedAt: row.attached_at,
  };
}

/** An archived session holds nothing, also when the release at its archive did not run. */
const SELECT_LINKS = `
  SELECT l.*, s.title AS session_title FROM issue_sessions l
  JOIN sessions s ON s.id = l.session_id AND s.user_archived = 0`;

/** docs/350-issue-event-triggers reqs 10-12 — at most one session per issue, kept by the primary key. */
export class IssueSessionStore {
  private onChange: () => void = () => {};

  constructor(private readonly dbm: Pick<DatabaseManager, "db">) {}

  setChangeListener(listener: () => void): void {
    this.onChange = listener;
  }

  get(trackerKey: string, issueId: string): IssueSessionLink | null {
    const row = this.dbm.db.prepare(`${SELECT_LINKS} WHERE l.tracker_key = ? AND l.issue_id = ?`)
      .get(trackerKey, issueId) as LinkRow | undefined;
    return row ? fromRow(row) : null;
  }

  list(): IssueSessionLink[] {
    return (this.dbm.db.prepare(`${SELECT_LINKS} ORDER BY l.attached_at DESC`).all() as LinkRow[]).map(fromRow);
  }

  listForSession(sessionId: string): IssueSessionLink[] {
    return (this.dbm.db.prepare(`${SELECT_LINKS} WHERE l.session_id = ? ORDER BY l.attached_at`)
      .all(sessionId) as LinkRow[]).map(fromRow);
  }

  /** Replaces whichever session had the issue; the caller decides whether it may. */
  attach(link: Omit<IssueSessionLink, "sessionTitle" | "attachedAt">): string {
    const attachedAt = this.nextAttachedAt(link.trackerKey, link.issueId);
    this.dbm.db.prepare(
      `INSERT INTO issue_sessions (tracker_key, issue_id, session_id, identifier, title, attached_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tracker_key, issue_id) DO UPDATE SET session_id = excluded.session_id,
         identifier = excluded.identifier, title = excluded.title, attached_at = excluded.attached_at`,
    ).run(link.trackerKey, link.issueId, link.sessionId, link.identifier, link.title, attachedAt);
    this.onChange();
    return attachedAt;
  }

  /** Undo tells one attachment from a later one by this time, so two may not share it. */
  private nextAttachedAt(trackerKey: string, issueId: string): string {
    const previous = this.get(trackerKey, issueId)?.attachedAt;
    const now = Date.now();
    return new Date(previous ? Math.max(now, Date.parse(previous) + 1) : now).toISOString();
  }

  /** Only while `sessionId` still has the issue. */
  detach(trackerKey: string, issueId: string, sessionId: string): boolean {
    const changed = this.dbm.db.prepare(
      "DELETE FROM issue_sessions WHERE tracker_key = ? AND issue_id = ? AND session_id = ?",
    ).run(trackerKey, issueId, sessionId).changes > 0;
    if (changed) this.onChange();
    return changed;
  }

  releaseSession(sessionId: string): void {
    const { changes } = this.dbm.db.prepare("DELETE FROM issue_sessions WHERE session_id = ?").run(sessionId);
    if (changes > 0) this.onChange();
  }
}
