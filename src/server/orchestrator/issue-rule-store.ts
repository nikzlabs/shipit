import type { DatabaseManager } from "../shared/database.js";
import type { IssueRule, IssueRuleAccount, IssueRuleActivity, IssueRuleTracker } from "../shared/types.js";

export type RuleCommentState = "ignored" | "pending" | "delivered" | "no_session";

export interface RuleComment {
  repoUrl: string;
  trackerKey: string;
  commentId: string;
  issueId: string;
  identifier: string;
  author: string;
  authorId: string;
  /** Null once handled: the text has no use after it is handed over. */
  body: string | null;
  createdAt: string;
  seenAt: string;
}

export interface TrackerCheck {
  /** The tracker's own clock: the newest change read so far. */
  cursor: string | null;
  checkedAt: string;
  failures: number;
  /** Set once the failure is worth the user's attention. */
  error: string | null;
}

interface RuleRow {
  repo_url: string;
  trackers: string;
  accounts: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface CommentRow {
  repo_url: string;
  tracker_key: string;
  comment_id: string;
  issue_id: string;
  identifier: string;
  author: string;
  author_id: string;
  body: string | null;
  created_at: string;
  seen_at: string;
}

function ruleFromRow(row: RuleRow): IssueRule {
  return {
    repoUrl: row.repo_url,
    trackers: JSON.parse(row.trackers) as IssueRuleTracker[],
    accounts: JSON.parse(row.accounts) as IssueRuleAccount[],
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function commentFromRow(row: CommentRow): RuleComment {
  return {
    repoUrl: row.repo_url,
    trackerKey: row.tracker_key,
    commentId: row.comment_id,
    issueId: row.issue_id,
    identifier: row.identifier,
    author: row.author,
    authorId: row.author_id,
    body: row.body,
    createdAt: row.created_at,
    seenAt: row.seen_at,
  };
}

/** docs/350-issue-event-triggers — the rules, what each has seen, and how far each tracker is read. */
export class IssueRuleStore {
  private readonly db;
  private onChange: () => void = () => {};

  constructor(dbm: Pick<DatabaseManager, "db">) {
    this.db = dbm.db;
  }

  setChangeListener(listener: () => void): void {
    this.onChange = listener;
  }

  announce(): void {
    this.onChange();
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  list(): IssueRule[] {
    return (this.db.prepare("SELECT * FROM issue_rules ORDER BY repo_url").all() as RuleRow[]).map(ruleFromRow);
  }

  get(repoUrl: string): IssueRule | null {
    const row = this.db.prepare("SELECT * FROM issue_rules WHERE repo_url = ?").get(repoUrl) as RuleRow | undefined;
    return row ? ruleFromRow(row) : null;
  }

  /** Not an INSERT OR REPLACE: that deletes the row first, and its comments with it. */
  save(rule: Pick<IssueRule, "repoUrl" | "trackers" | "accounts" | "enabled">): void {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO issue_rules (repo_url, trackers, accounts, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_url) DO UPDATE SET trackers = excluded.trackers, accounts = excluded.accounts,
         enabled = excluded.enabled, updated_at = excluded.updated_at`,
    ).run(rule.repoUrl, JSON.stringify(rule.trackers), JSON.stringify(rule.accounts), rule.enabled ? 1 : 0, now, now);
  }

  delete(repoUrl: string): boolean {
    return this.db.prepare("DELETE FROM issue_rules WHERE repo_url = ?").run(repoUrl).changes > 0;
  }

  // -- comments

  /** Keeps the first sight of a comment: an id already there is an edit (req 16). */
  addComment(comment: RuleComment, state: "ignored" | "pending"): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO issue_rule_comments
         (repo_url, tracker_key, comment_id, issue_id, identifier, author, author_id, body, created_at, seen_at, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      comment.repoUrl, comment.trackerKey, comment.commentId, comment.issueId, comment.identifier, comment.author,
      comment.authorId, state === "pending" ? comment.body : null, comment.createdAt, comment.seenAt, state,
    );
  }

  /** Oldest first. */
  pending(trackerKey: string): RuleComment[] {
    return (this.db.prepare(
      "SELECT * FROM issue_rule_comments WHERE state = 'pending' AND tracker_key = ? ORDER BY created_at, comment_id",
    ).all(trackerKey) as CommentRow[]).map(commentFromRow);
  }

  settle(comments: readonly RuleComment[], state: Exclude<RuleCommentState, "pending">, sessionId?: string): void {
    const at = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE issue_rule_comments SET state = ?, session_id = ?, handled_at = ?, body = NULL
       WHERE repo_url = ? AND tracker_key = ? AND comment_id = ?`,
    );
    for (const c of comments) stmt.run(state, sessionId ?? null, at, c.repoUrl, c.trackerKey, c.commentId);
  }

  /** For a rule that was paused, or that stopped reading a tracker: what waited is not sent later. */
  dropPending(repoUrl: string, exceptTrackerKeys: readonly string[] = []): void {
    const kept = exceptTrackerKeys.map(() => "?").join(", ");
    this.db.prepare(
      `UPDATE issue_rule_comments SET state = 'ignored', body = NULL
       WHERE repo_url = ? AND state = 'pending' AND tracker_key NOT IN (${kept})`,
    ).run(repoUrl, ...exceptTrackerKeys);
  }

  /** What was handed over together shares its `handled_at` and its issue. Newest first. */
  recent(repoUrl: string, limit: number): IssueRuleActivity[] {
    const rows = this.db.prepare(
      `SELECT c.identifier, c.state, c.session_id, c.handled_at, s.title AS session_title,
              COUNT(*) AS comments, json_group_array(DISTINCT c.author) AS authors
       FROM issue_rule_comments c LEFT JOIN sessions s ON s.id = c.session_id
       WHERE c.repo_url = ? AND c.state IN ('delivered', 'no_session')
       GROUP BY c.tracker_key, c.issue_id, c.handled_at
       ORDER BY c.handled_at DESC LIMIT ?`,
    ).all(repoUrl, limit) as {
      identifier: string; state: "delivered" | "no_session"; session_id: string | null; handled_at: string;
      session_title: string | null; comments: number; authors: string;
    }[];
    return rows.map((row) => ({
      identifier: row.identifier,
      authors: JSON.parse(row.authors) as string[],
      comments: row.comments,
      outcome: row.state,
      ...(row.session_id && row.session_title !== null
        ? { sessionId: row.session_id, sessionTitle: row.session_title }
        : {}),
      at: row.handled_at,
    }));
  }

  // -- reading a tracker

  check(trackerKey: string): TrackerCheck | null {
    const row = this.db.prepare("SELECT * FROM issue_tracker_checks WHERE tracker_key = ?").get(trackerKey) as
      | { cursor: string | null; checked_at: string; failures: number; error: string | null }
      | undefined;
    return row ? { cursor: row.cursor, checkedAt: row.checked_at, failures: row.failures, error: row.error } : null;
  }

  saveCheck(trackerKey: string, check: TrackerCheck): void {
    this.db.prepare(
      `INSERT INTO issue_tracker_checks (tracker_key, cursor, checked_at, failures, error) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(tracker_key) DO UPDATE SET cursor = excluded.cursor, checked_at = excluded.checked_at,
         failures = excluded.failures, error = excluded.error`,
    ).run(trackerKey, check.cursor, check.checkedAt, check.failures, check.error);
  }

  // -- the comments ShipIt posted for an agent (req 7)

  addAgentComment(trackerKey: string, commentId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO agent_issue_comments (tracker_key, comment_id) VALUES (?, ?)")
      .run(trackerKey, commentId);
  }

  isAgentComment(trackerKey: string, commentId: string): boolean {
    return this.db.prepare("SELECT 1 FROM agent_issue_comments WHERE tracker_key = ? AND comment_id = ?")
      .get(trackerKey, commentId) !== undefined;
  }
}
