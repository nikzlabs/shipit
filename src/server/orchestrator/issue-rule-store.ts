import { randomUUID } from "node:crypto";
import type { DatabaseManager } from "../shared/database.js";
import type {
  IssueRule,
  IssueRuleAccount,
  IssueRuleActivity,
  IssueRuleEvent,
  IssueRuleFilters,
  IssueRuleStart,
  IssueRuleTracker,
  SessionStartParams,
} from "../shared/types.js";

export type RuleEventState = "ignored" | "pending" | IssueRuleActivity["outcome"];

export interface RuleEvent {
  ruleId: string;
  repoUrl: string;
  trackerKey: string;
  eventId: string;
  issueId: string;
  identifier: string;
  event: IssueRuleEvent;
  author: string;
  authorId: string;
  /** A comment's text. Null once handled: it has no use after it is handed over. */
  body: string | null;
  createdAt: string;
  seenAt: string;
}

export interface TrackerCheck {
  /** The tracker's own clock: the newest comment read so far. */
  cursor: string | null;
  /** The same for label and status changes, which are read apart from comments. */
  changeCursor: string | null;
  checkedAt: string;
  failures: number;
  /** Set once the failure is worth the user's attention. */
  error: string | null;
}

/** A session a rule started whose agent does not have its first prompt yet. */
export interface RuleSessionStart {
  sessionId: string;
  ruleId: string;
  deliveryId: string;
  prompt: string;
  params: SessionStartParams;
}

export type SavedIssueRule = Pick<IssueRule, "repoUrl" | "name" | "event" | "filters" | "start" | "trackers" | "accounts" | "enabled">;

/** How far the tracker's time of an agent's change can be from the time ShipIt noted it. */
const AGENT_CHANGE_WINDOW_MS = 60_000;

interface RuleRow {
  id: string;
  repo_url: string;
  name: string;
  event: string;
  filters: string;
  start: string | null;
  trackers: string;
  accounts: string;
  enabled: number;
  problem: string | null;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  rule_id: string;
  repo_url: string;
  tracker_key: string;
  event_id: string;
  issue_id: string;
  identifier: string;
  event: string;
  author: string;
  author_id: string;
  body: string | null;
  created_at: string;
  seen_at: string;
}

function ruleFromRow(row: RuleRow): IssueRule {
  return {
    id: row.id,
    repoUrl: row.repo_url,
    name: row.name,
    event: JSON.parse(row.event) as IssueRuleEvent,
    filters: JSON.parse(row.filters) as IssueRuleFilters,
    ...(row.start ? { start: JSON.parse(row.start) as IssueRuleStart } : {}),
    trackers: JSON.parse(row.trackers) as IssueRuleTracker[],
    accounts: JSON.parse(row.accounts) as IssueRuleAccount[],
    enabled: row.enabled === 1,
    ...(row.problem ? { problem: row.problem } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function eventFromRow(row: EventRow): RuleEvent {
  return {
    ruleId: row.rule_id,
    repoUrl: row.repo_url,
    trackerKey: row.tracker_key,
    eventId: row.event_id,
    issueId: row.issue_id,
    identifier: row.identifier,
    event: JSON.parse(row.event) as IssueRuleEvent,
    author: row.author,
    authorId: row.author_id,
    body: row.body,
    createdAt: row.created_at,
    seenAt: row.seen_at,
  };
}

/** A change whose label or status is not known, such as an Undo's. */
export type AgentChange = IssueRuleEvent | { kind: "label" | "status" };

function agentChangeKey(change: AgentChange): string {
  return "label" in change || "status" in change ? changeKey(change) : `${change.kind}:*`;
}

function changeKey(event: IssueRuleEvent): string {
  return (event.kind === "label" ? `label:${event.change}:${event.label}` : event.kind === "status" ? `status:${event.status}` : "comment")
    .toLowerCase();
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

  /** Oldest first within a repository: the oldest rule is the one that starts a session (req 46). */
  list(repoUrl?: string): IssueRule[] {
    const rows = repoUrl === undefined
      ? this.db.prepare("SELECT * FROM issue_rules ORDER BY repo_url, created_at, rowid").all()
      : this.db.prepare("SELECT * FROM issue_rules WHERE repo_url = ? ORDER BY created_at, rowid").all(repoUrl);
    return (rows as RuleRow[]).map(ruleFromRow);
  }

  get(id: string): IssueRule | null {
    const row = this.db.prepare("SELECT * FROM issue_rules WHERE id = ?").get(id) as RuleRow | undefined;
    return row ? ruleFromRow(row) : null;
  }

  /** Not an INSERT OR REPLACE: that deletes the row first, and its events with it. */
  save(rule: SavedIssueRule, id: string = randomUUID()): string {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO issue_rules (id, repo_url, name, event, filters, start, trackers, accounts, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, event = excluded.event, filters = excluded.filters,
         start = excluded.start, trackers = excluded.trackers, accounts = excluded.accounts, enabled = excluded.enabled,
         problem = NULL, updated_at = excluded.updated_at`,
    ).run(
      id, rule.repoUrl, rule.name, JSON.stringify(rule.event), JSON.stringify(rule.filters),
      rule.start ? JSON.stringify(rule.start) : null, JSON.stringify(rule.trackers), JSON.stringify(rule.accounts),
      rule.enabled ? 1 : 0, now, now,
    );
    return id;
  }

  /** True when it changed. Not an edit, so `updated_at` stays and an open card does not go stale. */
  setProblem(id: string, problem: string | null): boolean {
    return this.db.prepare("UPDATE issue_rules SET problem = ? WHERE id = ? AND problem IS NOT ?")
      .run(problem, id, problem).changes > 0;
  }

  delete(id: string): boolean {
    return this.db.prepare("DELETE FROM issue_rules WHERE id = ?").run(id).changes > 0;
  }

  // -- events

  /** Keeps the first sight of an event: a comment's id already there is an edit (req 16). */
  addEvent(event: Omit<RuleEvent, "repoUrl">, state: "ignored" | "pending"): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO issue_rule_events
         (rule_id, tracker_key, event_id, issue_id, identifier, event, author, author_id, body, created_at, seen_at, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.ruleId, event.trackerKey, event.eventId, event.issueId, event.identifier, JSON.stringify(event.event),
      event.author, event.authorId, state === "pending" ? event.body : null, event.createdAt, event.seenAt, state,
    );
  }

  /** Oldest first. */
  pending(trackerKey?: string): RuleEvent[] {
    const rows = this.db.prepare(
      `SELECT e.*, r.repo_url FROM issue_rule_events e JOIN issue_rules r ON r.id = e.rule_id
       WHERE e.state = 'pending' AND (? IS NULL OR e.tracker_key = ?)
       ORDER BY e.created_at, e.event_id, r.created_at, r.rowid`,
    ).all(trackerKey ?? null, trackerKey ?? null);
    return (rows as EventRow[]).map(eventFromRow);
  }

  settle(events: readonly RuleEvent[], state: Exclude<RuleEventState, "pending">, sessionId?: string): void {
    const at = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE issue_rule_events SET state = ?, session_id = ?, handled_at = ?, body = NULL
       WHERE rule_id = ? AND tracker_key = ? AND event_id = ?`,
    );
    for (const e of events) stmt.run(state, sessionId ?? null, at, e.ruleId, e.trackerKey, e.eventId);
  }

  /** Drops what an older change of the same label or status left waiting: only the last one counts (req 40). */
  supersede(ruleId: string, trackerKey: string, issueId: string, before: string): void {
    const older = this.pending(trackerKey).filter((e) =>
      e.ruleId === ruleId && e.issueId === issueId && Date.parse(e.createdAt) < Date.parse(before));
    this.settle(older, "ignored");
  }

  /** For a rule that was paused, or that stopped reading a tracker: what waited is not acted on later. */
  dropPending(ruleId: string, exceptTrackerKeys: readonly string[] = []): void {
    const kept = exceptTrackerKeys.map(() => "?").join(", ");
    this.db.prepare(
      `UPDATE issue_rule_events SET state = 'ignored', body = NULL
       WHERE rule_id = ? AND state = 'pending' AND tracker_key NOT IN (${kept})`,
    ).run(ruleId, ...exceptTrackerKeys);
  }

  waitingIssues(ruleId: string): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM (SELECT DISTINCT tracker_key, issue_id FROM issue_rule_events
       WHERE rule_id = ? AND state = 'pending')`,
    ).get(ruleId) as { n: number };
    return row.n;
  }

  /** What was handled together shares its `handled_at` and its issue. Newest first. */
  recent(ruleId: string, limit: number): IssueRuleActivity[] {
    const rows = this.db.prepare(
      `SELECT e.identifier, e.state, e.session_id, e.handled_at, s.title AS session_title,
              json_group_array(DISTINCT e.author) AS authors, json_group_array(json(e.event)) AS events
       FROM issue_rule_events e LEFT JOIN sessions s ON s.id = e.session_id
       WHERE e.rule_id = ? AND e.state NOT IN ('pending', 'ignored')
       GROUP BY e.tracker_key, e.issue_id, e.handled_at
       ORDER BY e.handled_at DESC LIMIT ?`,
    ).all(ruleId, limit) as {
      identifier: string; state: IssueRuleActivity["outcome"]; session_id: string | null; handled_at: string;
      session_title: string | null; authors: string; events: string;
    }[];
    return rows.map((row) => {
      const events = JSON.parse(row.events) as IssueRuleEvent[];
      return {
        identifier: row.identifier,
        authors: JSON.parse(row.authors) as string[],
        comments: events.filter((e) => e.kind === "comment").length,
        changes: events.filter((e, i) =>
          e.kind !== "comment" && events.findIndex((other) => changeKey(other) === changeKey(e)) === i),
        outcome: row.state,
        ...(row.session_id && row.session_title !== null
          ? { sessionId: row.session_id, sessionTitle: row.session_title }
          : {}),
        at: row.handled_at,
      };
    });
  }

  // -- sessions whose first prompt is on its way (req 44)

  addStart(start: RuleSessionStart): void {
    this.db.prepare(
      "INSERT INTO issue_rule_starts (session_id, rule_id, delivery_id, prompt, params) VALUES (?, ?, ?, ?, ?)",
    ).run(start.sessionId, start.ruleId, start.deliveryId, start.prompt, JSON.stringify(start.params));
  }

  starts(): RuleSessionStart[] {
    return (this.db.prepare("SELECT * FROM issue_rule_starts ORDER BY rowid").all() as {
      session_id: string; rule_id: string; delivery_id: string; prompt: string; params: string;
    }[]).map((row) => ({
      sessionId: row.session_id,
      ruleId: row.rule_id,
      deliveryId: row.delivery_id,
      prompt: row.prompt,
      params: JSON.parse(row.params) as SessionStartParams,
    }));
  }

  removeStart(sessionId: string): void {
    this.db.prepare("DELETE FROM issue_rule_starts WHERE session_id = ?").run(sessionId);
  }

  // -- reading a tracker

  check(trackerKey: string): TrackerCheck | null {
    const row = this.db.prepare("SELECT * FROM issue_tracker_checks WHERE tracker_key = ?").get(trackerKey) as
      | { cursor: string | null; change_cursor: string | null; checked_at: string; failures: number; error: string | null }
      | undefined;
    return row
      ? { cursor: row.cursor, changeCursor: row.change_cursor, checkedAt: row.checked_at, failures: row.failures, error: row.error }
      : null;
  }

  saveCheck(trackerKey: string, check: TrackerCheck): void {
    this.db.prepare(
      `INSERT INTO issue_tracker_checks (tracker_key, cursor, change_cursor, checked_at, failures, error) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tracker_key) DO UPDATE SET cursor = excluded.cursor, change_cursor = excluded.change_cursor,
         checked_at = excluded.checked_at, failures = excluded.failures, error = excluded.error`,
    ).run(trackerKey, check.cursor, check.changeCursor, check.checkedAt, check.failures, check.error);
  }

  // -- what ShipIt wrote for an agent, or by itself (reqs 7, 36)

  addAgentComment(trackerKey: string, commentId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO agent_issue_comments (tracker_key, comment_id) VALUES (?, ?)")
      .run(trackerKey, commentId);
  }

  isAgentComment(trackerKey: string, commentId: string): boolean {
    return this.db.prepare("SELECT 1 FROM agent_issue_comments WHERE tracker_key = ? AND comment_id = ?")
      .get(trackerKey, commentId) !== undefined;
  }

  addAgentChanges(trackerKey: string, issueId: string, changes: readonly AgentChange[], at = new Date()): void {
    const stmt = this.db.prepare("INSERT INTO agent_issue_changes (tracker_key, issue_id, change, at) VALUES (?, ?, ?, ?)");
    for (const change of changes.map(agentChangeKey)) {
      stmt.run(trackerKey, issueId, change, at.toISOString());
    }
  }

  isAgentChange(trackerKey: string, issueId: string, event: IssueRuleEvent, at: string): boolean {
    const rows = this.db.prepare(
      "SELECT at FROM agent_issue_changes WHERE tracker_key = ? AND issue_id = ? AND change IN (?, ?)",
    ).all(trackerKey, issueId, changeKey(event), `${event.kind}:*`) as { at: string }[];
    return rows.some((row) => Math.abs(Date.parse(row.at) - Date.parse(at)) <= AGENT_CHANGE_WINDOW_MS);
  }
}
