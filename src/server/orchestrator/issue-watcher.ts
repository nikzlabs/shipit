import type { IssueRule, IssueRuleEvent, IssueRuleTracker, SessionInfo, TrackerId, TrackerIssue } from "../shared/types.js";
import { hasAgentCommentPrefix } from "../shared/agent-comment-prefix.js";
import { hasIssueName, sameIssueEvent } from "../shared/issue-rule-describe.js";
import { issueIdForKey, trackerKeyOf } from "../shared/tracker-id.js";
import type { IssueRuleStarter } from "./issue-rule-starter.js";
import type { IssueRuleStore, RuleEvent, TrackerCheck } from "./issue-rule-store.js";
import type { IssueSessionStore } from "./issue-session-store.js";
import { buildEventMessage, issueAddress } from "./services/issue-event-message.js";
import type { SessionInbox } from "./services/session-inbox.js";
import type { RecentChange, RecentComment, Tracker } from "./trackers/index.js";
import { getErrorMessage } from "./validation.js";

export const ISSUE_WATCH_TICK_MS = 30_000;
/** Req 8 — an issue with nothing newer for this long is acted on. */
export const QUIET_MS = 60_000;
/** Read again from before the cursor: a tracker can list a change later than its time says. */
const CURSOR_OVERLAP_MS = 60_000;
const FIRST_RETRY_MS = 60_000;
const MAX_ISSUE_RETRY_MS = 60 * 60_000;
/** Earlier than this, a failed read is more likely a moment's trouble than something the user must fix. */
const FAILURES_BEFORE_REASON = 3;

export interface IssueWatcherDeps {
  rules: IssueRuleStore;
  links: Pick<IssueSessionStore, "get">;
  inbox: Pick<SessionInbox, "add" | "tell">;
  starter: Pick<IssueRuleStarter, "hasPlace" | "start" | "resend">;
  getSession: (sessionId: string) => SessionInfo | undefined;
  /** False for a repository that is no longer added to ShipIt; its rules read nothing. */
  hasRepo: (repoUrl: string) => boolean;
  trackerFor: (id: TrackerId) => Tracker | undefined;
  /** `integrations.issueCheckMinutes` (req 28). */
  checkMinutes: () => number;
  /** docs/346-agent-comment-prefix, the only sign of an agent's comment from another ShipIt (req 7). */
  agentPrefix: () => string;
  now?: () => number;
}

interface RuleOnTracker {
  rule: IssueRule;
  tracker: IssueRuleTracker;
}

type SeenEvent = Pick<RuleEvent, "eventId" | "issueId" | "identifier" | "event" | "author" | "authorId" | "createdAt"> & { body: string };

/** An event's own time, or when ShipIt first saw it if the tracker's clock runs ahead. */
function arrivedAt(event: Pick<RuleEvent, "createdAt" | "seenAt">): number {
  return Math.min(Date.parse(event.createdAt), Date.parse(event.seenAt));
}

/** All that rules of one repository caught on one issue: one session gets it (req 46). */
function byIssue(events: readonly RuleEvent[]): RuleEvent[][] {
  const groups = new Map<string, RuleEvent[]>();
  for (const event of events) {
    const key = `${event.repoUrl}\n${event.trackerKey}\n${event.issueId}`;
    groups.set(key, [...(groups.get(key) ?? []), event]);
  }
  return [...groups.values()];
}

const quietAt = (group: readonly RuleEvent[]): number => Math.max(...group.map(arrivedAt)) + QUIET_MS;

function seenComment({ issueId, identifier, comment }: RecentComment): SeenEvent[] {
  return comment.createdAt
    ? [{
        eventId: comment.id, issueId, identifier, event: { kind: "comment" }, author: comment.author?.name ?? "",
        authorId: comment.author?.id ?? "", createdAt: comment.createdAt, body: comment.body,
      }]
    : [];
}

function seenChange({ id, issueId, identifier, event, actor, createdAt }: RecentChange): SeenEvent {
  return { eventId: id, issueId, identifier, event, author: actor?.name ?? "", authorId: actor?.id ?? "", createdAt, body: "" };
}

/** Req 40 — whether the issue still is as the event left it. */
function stillHolds({ event }: RuleEvent, issue: TrackerIssue): boolean {
  if (event.kind === "label") return hasIssueName((issue.labels ?? []).map((l) => l.name), event.label) === (event.change === "added");
  if (event.kind === "status") return hasIssueName([issue.status?.name ?? ""], event.status);
  return true;
}

function passesFilters({ filters }: IssueRule, issue: TrackerIssue): boolean {
  const labels = (issue.labels ?? []).map((l) => l.name);
  return (filters.labels.length === 0 || filters.labels.some((wanted) => hasIssueName(labels, wanted)))
    && (filters.statuses.length === 0 || hasIssueName(filters.statuses, issue.status?.name ?? ""));
}

/** Whether `next` is about the same label, or is a status too: it replaces what `event` did. */
function replaces(next: IssueRuleEvent, event: IssueRuleEvent): boolean {
  if (event.kind === "label") return next.kind === "label" && hasIssueName([next.label], event.label);
  return event.kind === "status" && next.kind === "status";
}

const CANNOT_READ = "Could not read ";

/** docs/350-issue-event-triggers → The check. */
export class IssueWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private pass: Promise<void> | null = null;
  private stopped = false;
  /** Start of each tracker's last good read. An issue is quiet only as of a read after its quiet minute. */
  private readonly readAt = new Map<string, number>();
  private readonly readInPass = new Set<string>();
  /** Trackers to read before the interval is over, because an issue on them can start now. */
  private readonly outdated = new Set<string>();
  /** Issues ShipIt has to act on and cannot read, by tracker and issue. */
  private readonly unreadable = new Map<string, { failures: number; at: number; problem: string }>();

  constructor(private readonly deps: IssueWatcherDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), ISSUE_WATCH_TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    if (this.pass || this.stopped) return;
    void this.runPass().catch((err: unknown) => {
      console.error("[issue-rules] pass failed:", err);
    });
  }

  async runPass(): Promise<void> {
    while (this.pass) await this.pass;
    const pass = this.passOnce();
    this.pass = pass;
    try {
      await pass;
    } finally {
      if (this.pass === pass) this.pass = null;
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Read again after every wait: a rule can change or go while a tracker answers. */
  private rulesOn(trackerKey: string): RuleOnTracker[] {
    return this.deps.rules.list().flatMap((rule) => {
      if (!rule.enabled || !this.deps.hasRepo(rule.repoUrl)) return [];
      const tracker = rule.trackers.find((t) => trackerKeyOf(t.id) === trackerKey);
      return tracker ? [{ rule, tracker }] : [];
    });
  }

  private async passOnce(): Promise<void> {
    this.readInPass.clear();
    const keys = new Set(
      this.deps.rules.list().flatMap((rule) => rule.trackers.map((t) => trackerKeyOf(t.id)).filter((k) => k !== null)),
    );
    for (const key of keys) {
      if (this.stopped) return;
      try {
        const rules = this.rulesOn(key);
        if (rules.length > 0 && this.isDue(key)) await this.checkTracker(key, rules);
      } catch (err) {
        console.error(`[issue-rules] checking ${key} failed:`, err);
      }
    }
    await this.act();
    if (!this.stopped) await this.deps.starter.resend();
  }

  private isQuiet(group: readonly RuleEvent[]): boolean {
    return (this.readAt.get(group[0].trackerKey) ?? 0) >= quietAt(group);
  }

  private isDue(key: string): boolean {
    const check = this.deps.rules.check(key);
    if (!check) return true;
    const interval = this.deps.checkMinutes() * 60_000;
    const elapsed = this.now() - Date.parse(check.checkedAt);
    if (check.failures > 0) return elapsed >= Math.min(interval, FIRST_RETRY_MS * 2 ** (check.failures - 1));
    if (elapsed >= interval || this.outdated.has(key)) return true;
    return byIssue(this.deps.rules.pending(key)).some((group) => this.now() >= quietAt(group) && !this.isQuiet(group));
  }

  private async checkTracker(key: string, rules: RuleOnTracker[]): Promise<void> {
    const before = this.deps.rules.check(key);
    const started = this.now();
    const checkedAt = new Date(started).toISOString();
    const tracker = this.deps.trackerFor(rules[0].tracker.id);
    if (!tracker?.isConfigured()) {
      const kind = key.startsWith("linear:") ? "Linear" : "GitHub";
      this.noteFailure(key, before, checkedAt, `${kind} is not connected. Connect it in Settings → Integrations.`, true);
      return;
    }

    const readFrom = (cursor: string | null | undefined, readers: RuleOnTracker[]): string => {
      const earliest = Math.min(...readers.map((r) => Date.parse(r.tracker.since)));
      return new Date(cursor ? Math.max(Date.parse(cursor) - CURSOR_OVERLAP_MS, earliest) : earliest).toISOString();
    };
    const of = (kind: IssueRule["event"]["kind"]) => rules.filter((r) => r.rule.event.kind === kind);
    const [onComments, onLabels, onStatuses] = [of("comment"), of("label"), of("status")];
    const onChanges = [...onLabels, ...onStatuses];
    const found: SeenEvent[] = [];
    let cursor = before?.cursor ?? null;
    let changeCursor = before?.changeCursor ?? null;
    try {
      if (onComments.length > 0) {
        const read = await tracker.listCommentsSince(readFrom(cursor, onComments));
        found.push(...read.comments.flatMap(seenComment));
        cursor = read.readThrough ?? cursor;
      }
      if (onChanges.length > 0) {
        const read = await tracker.listChangesSince(
          readFrom(changeCursor, onChanges),
          { labels: onLabels.length > 0, statuses: onStatuses.length > 0 },
        );
        found.push(...read.changes.map(seenChange));
        changeCursor = read.readThrough ?? changeCursor;
      }
    } catch (err) {
      this.noteFailure(key, before, checkedAt, getErrorMessage(err), false);
      return;
    }

    // Not the read's start: that can be before the event happened, and ends its quiet minute early.
    const seenAt = new Date(this.now()).toISOString();
    const { rules: store } = this.deps;
    const current = this.rulesOn(key);
    store.transaction(() => {
      // Oldest first, so that a later change of the same label or status replaces an earlier one.
      found.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      for (const item of found) for (const on of current) this.ingest(key, on, item, seenAt);
      store.saveCheck(key, { cursor, changeCursor, checkedAt, failures: 0, error: null });
    });
    this.readAt.set(key, started);
    this.readInPass.add(key);
    this.outdated.delete(key);
    store.announce();
  }

  private noteFailure(key: string, before: TrackerCheck | null, checkedAt: string, message: string, certain: boolean): void {
    const failures = (before?.failures ?? 0) + 1;
    const error = certain || failures >= FAILURES_BEFORE_REASON ? message : (before?.error ?? null);
    console.warn(`[issue-rules] could not read ${key} (${failures} in a row): ${message}`);
    this.deps.rules.saveCheck(key, {
      cursor: before?.cursor ?? null, changeCursor: before?.changeCursor ?? null, checkedAt, failures, error,
    });
    if (error !== (before?.error ?? null)) this.deps.rules.announce();
  }

  private ingest(key: string, { rule, tracker }: RuleOnTracker, item: SeenEvent, seenAt: string): void {
    // By whomever: a listed person's label that somebody else put back is not theirs any more.
    if (replaces(item.event, rule.event)) this.deps.rules.supersede(rule.id, key, item.issueId, item.createdAt);
    if (!sameIssueEvent(rule.event, item.event) || Date.parse(item.createdAt) < Date.parse(tracker.since)) return;
    const wanted = this.isListed(rule, key, item) && !this.isAgents(key, item);
    this.deps.rules.addEvent(
      {
        ...item,
        ruleId: rule.id,
        trackerKey: key,
        // The rule's name for the tracker: another rule can read the same one under another name.
        identifier: tracker.name ? `${tracker.name}#${item.issueId}` : item.identifier,
        seenAt,
      },
      wanted ? "pending" : "ignored",
    );
  }

  private isListed(rule: IssueRule, key: string, event: Pick<RuleEvent, "authorId" | "createdAt">): boolean {
    const kind = key.startsWith("linear:") ? "linear" : "github";
    return event.authorId !== "" && rule.accounts.some(
      (a) => a.kind === kind && a.id === event.authorId && Date.parse(event.createdAt) >= Date.parse(a.since),
    );
  }

  private isAgents(key: string, e: Pick<RuleEvent, "eventId" | "issueId" | "event" | "createdAt" | "body">): boolean {
    const { rules, agentPrefix } = this.deps;
    if (e.event.kind !== "comment") return rules.isAgentChange(key, e.issueId, e.event, e.createdAt);
    return rules.isAgentComment(key, e.eventId) || hasAgentCommentPrefix(agentPrefix(), e.body ?? "");
  }

  private async act(): Promise<void> {
    let changed = false;
    for (const group of byIssue(this.deps.rules.pending())) {
      if (this.stopped) return;
      if (!this.isQuiet(group)) continue;
      try {
        changed = (await this.actOnIssue(group)) || changed;
      } catch (err) {
        // Still pending, so the next tick tries again; the other issues do not wait for it.
        console.error(`[issue-rules] acting on ${group[0].identifier} failed:`, err);
      }
    }
    if (this.showUnreadable() || changed) this.deps.rules.announce();
  }

  /** The pending events whose rule still wants them; the others are settled. */
  private wanted(group: readonly RuleEvent[]): { event: RuleEvent; rule: IssueRule }[] {
    const { rules, hasRepo } = this.deps;
    // An edit or a pause drops what waited, also what this pass already holds.
    const pending = new Set(rules.pending(group[0].trackerKey).map((e) => `${e.ruleId} ${e.eventId}`));
    const open = group.filter((e) => pending.has(`${e.ruleId} ${e.eventId}`));
    const kept = open.flatMap((event) => {
      const rule = rules.get(event.ruleId);
      if (!rule?.enabled || !hasRepo(rule.repoUrl)) return [];
      // Checked again: the read can overtake ShipIt's own note of what it just wrote.
      return this.isListed(rule, event.trackerKey, event) && !this.isAgents(event.trackerKey, event) ? [{ event, rule }] : [];
    });
    rules.settle(open.filter((e) => !kept.some((k) => k.event === e)), "ignored");
    return kept;
  }

  /** Null for an issue that is gone. A failure is tried again ever later, and shown once it repeats (req 19). */
  private async readIssue(tracker: IssueRuleTracker, { trackerKey, issueId, identifier }: RuleEvent): Promise<TrackerIssue | null | "failed"> {
    const key = `${trackerKey} ${issueId}`;
    const before = this.unreadable.get(key);
    if (before && this.now() < before.at) return "failed";
    try {
      const issue = (await this.deps.trackerFor(tracker.id)?.getIssue(issueId)) ?? null;
      this.unreadable.delete(key);
      // GitHub answers for a transferred issue with the one it became, elsewhere and under another number.
      return issue && issueIdForKey(trackerKey, issue) === issueId ? issue : null;
    } catch (err) {
      const failures = (before?.failures ?? 0) + 1;
      this.unreadable.set(key, {
        failures,
        at: this.now() + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_ISSUE_RETRY_MS),
        problem: `${CANNOT_READ}${identifier}: ${getErrorMessage(err)}`,
      });
      console.warn(`[issue-rules] could not read ${identifier} (${failures} in a row):`, err);
      return "failed";
    }
  }

  /** Each rule shows an issue it cannot read for as long as one waits for it. True when a rule's problem changed. */
  private showUnreadable(): boolean {
    const { rules } = this.deps;
    const pending = rules.pending();
    let changed = false;
    for (const key of this.unreadable.keys()) {
      if (!pending.some((e) => `${e.trackerKey} ${e.issueId}` === key)) this.unreadable.delete(key);
    }
    for (const rule of rules.list()) {
      const problem = pending.filter((e) => e.ruleId === rule.id)
        .map((e) => this.unreadable.get(`${e.trackerKey} ${e.issueId}`))
        .find((u) => u && u.failures >= FAILURES_BEFORE_REASON)?.problem ?? null;
      if (problem === null && !rule.problem?.startsWith(CANNOT_READ)) continue;
      changed = rules.setProblem(rule.id, problem) || changed;
    }
    return changed;
  }

  /** False when nothing changed: the issue waits for a place, or cannot be read. */
  private async actOnIssue(group: readonly RuleEvent[]): Promise<boolean> {
    const { rules, links, inbox, getSession, starter, trackerFor } = this.deps;
    const [{ trackerKey, issueId, repoUrl }] = group;
    const holder = (): SessionInfo | undefined => {
      const link = links.get(trackerKey, issueId);
      return link ? getSession(link.sessionId) : undefined;
    };
    const starters = (list: readonly { rule: IssueRule }[]): IssueRule[] =>
      [...new Map(list.filter(({ rule }) => rule.start).map(({ rule }) => [rule.id, rule])).values()]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const events = (list: readonly { event: RuleEvent }[]): RuleEvent[] => list.map(({ event }) => event);

    let kept = this.wanted(group);
    if (kept.length === 0) return true;
    const tracker = kept[0].rule.trackers.find((t) => trackerKeyOf(t.id) === trackerKey)!;

    let issue: TrackerIssue | null = null;
    const needsIssue = kept.some(({ event, rule }) =>
      event.event.kind !== "comment" || rule.start || rule.filters.labels.length > 0 || rule.filters.statuses.length > 0);
    if (needsIssue) {
      // Asked first, so an issue that waits for a place costs no request each tick.
      const possible = starters(kept);
      if (!holder() && possible.length > 0) {
        const places = await Promise.all(possible.map((rule) => starter.hasPlace(rule)));
        if (!places.includes(true)) return false;
        // It can have waited long for the place, and since the last read somebody else can have set the label again.
        if (!this.readInPass.has(trackerKey)) {
          this.outdated.add(trackerKey);
          return false;
        }
      }
      const read = await this.readIssue(tracker, group[0]);
      if (read === "failed") return false;
      issue = read;
      // A rule can have changed while the tracker answered.
      kept = this.wanted(events(kept));
      const now = issue;
      const passing = now ? kept.filter(({ event, rule }) => stillHolds(event, now) && passesFilters(rule, now)) : [];
      rules.settle(events(kept.filter((k) => !passing.includes(k))), "ignored");
      kept = passing;
      if (kept.length === 0) return true;
    }

    const session = holder();
    if (session && session.remoteUrl !== repoUrl) {
      rules.settle(events(kept), "other_session");
      return true;
    }
    if (session) {
      const told = events(kept);
      inbox.add(session.id, { body: buildEventMessage(told, issueAddress(tracker, issueId)) }, () => rules.settle(told, "delivered", session.id));
      // Not awaited: it can wait for a container. The inbox's sweep retries one that fails (req 19).
      void inbox.tell(session.id);
      return true;
    }

    // Only a rule that starts sessions gets here with the issue read.
    const [rule] = starters(kept);
    if (!rule || !issue) {
      rules.settle(events(kept), "no_session");
      return true;
    }
    if (!(await starter.hasPlace(rule))) return false;
    await starter.start({ rule, caught: kept, issue, readIssue: async () => trackerFor(tracker.id)?.getIssue(issueId) });
    return true;
  }
}
