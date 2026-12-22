import type { IssueRule, IssueRuleTracker, SessionInfo, TrackerId } from "../shared/types.js";
import { hasAgentCommentPrefix } from "../shared/agent-comment-prefix.js";
import { trackerKeyOf } from "../shared/tracker-id.js";
import { wrapUntrustedContent } from "../shared/untrusted-input.js";
import type { IssueRuleStore, RuleComment, TrackerCheck } from "./issue-rule-store.js";
import type { IssueSessionStore } from "./issue-session-store.js";
import { fillPromptTokens, loadPrompt } from "./load-prompt.js";
import type { SessionInbox } from "./services/session-inbox.js";
import type { RecentComment, RecentComments, Tracker } from "./trackers/index.js";
import { getErrorMessage } from "./validation.js";

const COMMENT_MESSAGE = loadPrompt(import.meta.url, "./services/issue-comment-message.md").trim();

export const ISSUE_WATCH_TICK_MS = 30_000;
/** Req 8 — an issue with no newer comment for this long is handed over. */
export const QUIET_MS = 60_000;
/** Read again from before the cursor: a tracker can list a comment later than its time says. */
const CURSOR_OVERLAP_MS = 60_000;
const FIRST_RETRY_MS = 60_000;
/** Earlier than this, a failed read is more likely a moment's trouble than something the user must fix. */
const FAILURES_BEFORE_REASON = 3;
const MAX_COMMENT_CHARS = 10_000;

export interface IssueCommentWatcherDeps {
  rules: IssueRuleStore;
  links: Pick<IssueSessionStore, "get">;
  inbox: Pick<SessionInbox, "add" | "tell">;
  getSession: (sessionId: string) => SessionInfo | undefined;
  /** False for a repository that is no longer added to ShipIt; its rule reads nothing. */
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

/** A comment's own time, or when ShipIt first saw it if the tracker's clock runs ahead. */
function arrivedAt(comment: Pick<RuleComment, "createdAt" | "seenAt">): number {
  return Math.min(Date.parse(comment.createdAt), Date.parse(comment.seenAt));
}

function byIssue(comments: readonly RuleComment[]): RuleComment[][] {
  const groups = new Map<string, RuleComment[]>();
  for (const comment of comments) {
    const key = `${comment.repoUrl}\n${comment.issueId}`;
    groups.set(key, [...(groups.get(key) ?? []), comment]);
  }
  return [...groups.values()];
}

const quietAt = (group: readonly RuleComment[]): number => Math.max(...group.map(arrivedAt)) + QUIET_MS;

export function buildCommentMessage(comments: readonly RuleComment[]): string {
  const issue = comments[0].identifier;
  const blocks = comments.map((c) => {
    const body = c.body ?? "";
    const truncated = body.length > MAX_COMMENT_CHARS;
    return wrapUntrustedContent({
      source: "issue",
      provenance: `${issue}, comment by ${c.author} at ${c.createdAt}`,
      content: truncated ? body.slice(0, MAX_COMMENT_CHARS) : body,
      truncated,
    });
  });
  return fillPromptTokens(COMMENT_MESSAGE, {
    COUNT: comments.length === 1 ? "1 new comment" : `${comments.length} new comments`,
    ISSUE: issue,
    COMMENTS: blocks.join("\n\n"),
  });
}

/** docs/350-issue-event-triggers → The check. */
export class IssueCommentWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private pass: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly deps: IssueCommentWatcherDeps) {}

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
  }

  private isDue(key: string): boolean {
    const check = this.deps.rules.check(key);
    if (!check) return true;
    const interval = this.deps.checkMinutes() * 60_000;
    const elapsed = this.now() - Date.parse(check.checkedAt);
    if (check.failures > 0) return elapsed >= Math.min(interval, FIRST_RETRY_MS * 2 ** (check.failures - 1));
    if (elapsed >= interval) return true;
    return byIssue(this.deps.rules.pending(key)).some((group) => this.now() >= quietAt(group));
  }

  private async checkTracker(key: string, rules: RuleOnTracker[]): Promise<void> {
    const before = this.deps.rules.check(key);
    const checkedAt = new Date(this.now()).toISOString();
    const tracker = this.deps.trackerFor(rules[0].tracker.id);
    if (!tracker?.isConfigured()) {
      const kind = key.startsWith("linear:") ? "Linear" : "GitHub";
      this.noteFailure(key, before, checkedAt, `${kind} is not connected. Connect it in Settings → Integrations.`, true);
      return;
    }

    const earliest = Math.min(...rules.map((r) => Date.parse(r.tracker.since)));
    const from = before?.cursor ? Math.max(Date.parse(before.cursor) - CURSOR_OVERLAP_MS, earliest) : earliest;
    let found: RecentComments;
    try {
      found = await tracker.listCommentsSince(new Date(from).toISOString());
    } catch (err) {
      this.noteFailure(key, before, checkedAt, getErrorMessage(err), false);
      return;
    }

    // Not the read's start: that can be before the comment was written, and ends its quiet minute early.
    const seenAt = new Date(this.now()).toISOString();
    const { rules: store } = this.deps;
    const current = this.rulesOn(key);
    store.transaction(() => {
      for (const item of found.comments) for (const on of current) this.ingest(key, on, item, seenAt);
      store.saveCheck(key, { cursor: found.readThrough ?? before?.cursor ?? null, checkedAt, failures: 0, error: null });
    });
    // As of the read's start: a comment posted while the tracker answered is not in it (req 8).
    this.handOver(key, current, Date.parse(checkedAt));
    store.announce();
  }

  private noteFailure(key: string, before: TrackerCheck | null, checkedAt: string, message: string, certain: boolean): void {
    const failures = (before?.failures ?? 0) + 1;
    const error = certain || failures >= FAILURES_BEFORE_REASON ? message : (before?.error ?? null);
    console.warn(`[issue-rules] could not read ${key} (${failures} in a row): ${message}`);
    this.deps.rules.saveCheck(key, { cursor: before?.cursor ?? null, checkedAt, failures, error });
    if (error !== (before?.error ?? null)) this.deps.rules.announce();
  }

  private ingest(key: string, { rule, tracker }: RuleOnTracker, item: RecentComment, seenAt: string): void {
    const { rules } = this.deps;
    const { comment } = item;
    if (!comment.createdAt || Date.parse(comment.createdAt) < Date.parse(tracker.since)) return;
    const authorId = comment.author?.id ?? "";
    const wanted = this.isListed(rule, key, authorId, comment.createdAt) && !this.isAgents(key, comment.id, comment.body);
    rules.addComment(
      {
        repoUrl: rule.repoUrl,
        trackerKey: key,
        commentId: comment.id,
        issueId: item.issueId,
        // The rule's name for the tracker: another rule can read the same one under another name.
        identifier: tracker.name ? `${tracker.name}#${item.issueId}` : item.identifier,
        author: comment.author?.name ?? "",
        authorId,
        body: comment.body,
        createdAt: comment.createdAt,
        seenAt,
      },
      wanted ? "pending" : "ignored",
    );
  }

  private isListed(rule: IssueRule, key: string, authorId: string, createdAt: string): boolean {
    const kind = key.startsWith("linear:") ? "linear" : "github";
    return authorId !== "" && rule.accounts.some(
      (a) => a.kind === kind && a.id === authorId && Date.parse(createdAt) >= Date.parse(a.since),
    );
  }

  private isAgents(key: string, commentId: string, body: string): boolean {
    return this.deps.rules.isAgentComment(key, commentId) || hasAgentCommentPrefix(this.deps.agentPrefix(), body);
  }

  private handOver(key: string, current: RuleOnTracker[], readAt: number): void {
    for (const group of byIssue(this.deps.rules.pending(key))) {
      const on = current.find((r) => r.rule.repoUrl === group[0].repoUrl);
      if (!on || readAt < quietAt(group)) continue;
      try {
        this.handOverIssue(key, on.rule, group);
      } catch (err) {
        // Still pending, so the next tick tries again; the other issues do not wait for it.
        console.error(`[issue-rules] handing over ${group[0].identifier} failed:`, err);
      }
    }
  }

  private handOverIssue(key: string, rule: IssueRule, group: RuleComment[]): void {
    const { rules, links, inbox, getSession } = this.deps;
    // Checked again: the read can overtake ShipIt's own note of a comment it just posted.
    const wanted = group.filter((c) => this.isListed(rule, key, c.authorId, c.createdAt) && !this.isAgents(key, c.commentId, c.body ?? ""));
    rules.settle(group.filter((c) => !wanted.includes(c)), "ignored");
    if (wanted.length === 0) return;

    const link = links.get(key, group[0].issueId);
    const session = link ? getSession(link.sessionId) : undefined;
    if (session?.remoteUrl !== rule.repoUrl) {
      rules.settle(wanted, "no_session");
      return;
    }
    inbox.add(session.id, { body: buildCommentMessage(wanted) }, () => rules.settle(wanted, "delivered", session.id));
    // Not awaited: it can wait for a container. The inbox's sweep retries one that fails (req 19).
    void inbox.tell(session.id);
  }
}
