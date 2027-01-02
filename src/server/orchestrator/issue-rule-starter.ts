import { randomUUID } from "node:crypto";
import type { IssueRef, IssueRule, TrackerIssue } from "../shared/types.js";
import { trackerKeyOf } from "../shared/tracker-id.js";
import type { ChatHistoryManager } from "./chat-history.js";
import type { IssueRuleStore, RuleEvent, RuleSessionStart } from "./issue-rule-store.js";
import type { IssueSessionStore } from "./issue-session-store.js";
import { firstTurnFailure } from "./schedule-runner.js";
import type { CreateHeadlessSessionOptions, RedispatchOptions } from "./services/headless-sessions.js";
import { buildStartPrompt, issueAddress } from "./services/issue-event-message.js";
import { scheduleSpecProblem, type ScheduleSpecDeps } from "./services/schedules.js";
import { DISPATCH_SETUP_FAILURE, type SessionRunnerRegistry } from "./session-runner.js";
import type { SessionManager } from "./sessions.js";
import type { TurnEnd, TurnHandle } from "./turn-settlement.js";
import { getErrorMessage } from "./validation.js";

const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;
const DONE_STATUS_TYPES = new Set(["completed", "canceled"]);

export interface IssueRuleStarterDeps extends ScheduleSpecDeps {
  rules: IssueRuleStore;
  links: Pick<IssueSessionStore, "get" | "attach">;
  sessionManager: Pick<SessionManager, "get" | "setIssueRule" | "sessionIdsOfIssueRule" | "isAwaitingAnswer">;
  runnerRegistry: Pick<SessionRunnerRegistry, "get">;
  chatHistoryManager: Pick<ChatHistoryManager, "load">;
  /** The headless start that schedules use too. */
  startSession: (opts: CreateHeadlessSessionOptions) => Promise<unknown>;
  redispatch: (sessionId: string, opts: RedispatchOptions) => Promise<TurnHandle>;
  isBusy: (sessionId: string) => Promise<boolean>;
  markIssueStarted: (sessionId: string, issue: IssueRef) => Promise<void>;
  now?: () => number;
}

/** The start is no longer wanted: nothing the user has to know. */
class StartCancelled extends Error {}

/**
 * docs/350-issue-event-triggers → Starting a session. A row in `issue_rule_starts` holds the first
 * prompt until the agent's first turn ends, so one path repeats it after a failure and a restart.
 */
export class IssueRuleStarter {
  private readonly backoff = new Map<string, { failures: number; at: number }>();
  /** Sessions whose first prompt this process sent and has not seen end. */
  private readonly underway = new Set<string>();
  /** Rows from before a restart, whose prompt can have arrived. */
  private readonly inherited: Set<string>;

  constructor(private readonly deps: IssueRuleStarterDeps) {
    this.inherited = new Set(deps.rules.starts().map((s) => s.sessionId));
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Req 34, and the pause after a failed start (req 44). */
  async hasPlace(rule: IssueRule): Promise<boolean> {
    if (!rule.start) return false;
    // An edit of the rule clears its problem, and the user expects a new try then.
    if (rule.problem && (this.backoff.get(rule.id)?.at ?? 0) > this.now()) return false;
    const { sessionManager, rules, isBusy } = this.deps;
    const starting = new Set(rules.starts().map((s) => s.sessionId));
    let working = 0;
    for (const id of sessionManager.sessionIdsOfIssueRule(rule.id)) {
      if (sessionManager.isAwaitingAnswer(id)) continue;
      if (starting.has(id) || (await isBusy(id))) working += 1;
    }
    return working < rule.start.maxWorking;
  }

  /**
   * `caught` holds each event with its rule as the caller read it. `readIssue` reads the issue again,
   * for what the user did while the session was being made.
   */
  async start({ rule, caught, issue, readIssue }: {
    rule: IssueRule;
    caught: readonly { event: RuleEvent; rule: IssueRule }[];
    issue: TrackerIssue;
    readIssue: () => Promise<TrackerIssue | null | undefined>;
  }): Promise<void> {
    const { rules, links, sessionManager } = this.deps;
    if (!rule.start) return;
    const events = caught.map(({ event }) => event);
    const { spec } = rule.start;
    const problem = scheduleSpecProblem(spec, this.deps, "run");
    if (problem) {
      this.failed(rule.id, problem);
      return;
    }
    const [{ trackerKey, issueId, identifier }] = events;
    const tracker = rule.trackers.find((t) => trackerKeyOf(t.id) === trackerKey);
    if (!tracker) return;
    // The rule names a destination for every session; the session itself knows its own repository's issues as "github".
    const issueRef: IssueRef = { tracker: tracker.name ? tracker.id : "github", identifier, title: issue.title, url: issue.url };
    const prompt = buildStartPrompt(rule, spec.prompt, events, issueAddress(tracker, issueId));
    const deliveryId = `issue-rule:${randomUUID()}`;
    const started: { id?: string } = {};
    try {
      await this.deps.startSession({
        target: spec.target,
        params: spec.params,
        prompt,
        issueRef,
        deliveryId,
        fromShipIt: true,
        fetchBase: true,
        dispatchGate: async (sessionId, dispatch) => {
          // Making the session takes a while: the user can have changed one of the rules, or started a session
          // themselves. What still waits is looked at again, by the rules as they are then.
          const changed = caught.some((c) => rules.get(c.rule.id)?.updatedAt !== c.rule.updatedAt);
          if (changed || links.get(trackerKey, issueId)) throw new StartCancelled();
          rules.transaction(() => {
            links.attach({ trackerKey, issueId, sessionId, identifier, title: issue.title });
            sessionManager.setIssueRule(sessionId, rule.id);
            rules.addStart({ sessionId, ruleId: rule.id, deliveryId, prompt, params: spec.params });
            rules.settle(events.filter((e) => e.ruleId === rule.id), "started", sessionId);
            rules.settle(events.filter((e) => e.ruleId !== rule.id), "delivered", sessionId);
          });
          started.id = sessionId;
          return this.send(rule.id, sessionId, dispatch);
        },
      });
    } catch (err) {
      if (err instanceof StartCancelled) return;
      // Once the prompt is on its way, its own end tells whether the start worked.
      if (!started.id || !this.underway.has(started.id)) this.failed(rule.id, getErrorMessage(err));
      else console.error(`[issue-rules] ${started.id} started, but the start then failed:`, err);
    }
    if (!started.id) return;
    try {
      const now = await readIssue();
      if (now && !DONE_STATUS_TYPES.has(now.status?.type ?? "")) await this.deps.markIssueStarted(started.id, issueRef);
    } catch (err) {
      console.warn(`[issue-rules] could not set ${identifier} to started:`, err);
    }
  }

  private send(ruleId: string, sessionId: string, dispatch: () => TurnHandle): TurnHandle {
    const turn = dispatch();
    this.underway.add(sessionId);
    void (async () => {
      const { status, detail = "" } = await turn.settled;
      // These end with no turn that `noteTurnEnd` could hear of.
      const setupFailed = status === "errored" && detail.startsWith(DISPATCH_SETUP_FAILURE);
      if (setupFailed || status === "dropped" || status === "refused") {
        this.underway.delete(sessionId);
        const reason = setupFailed ? detail.slice(DISPATCH_SETUP_FAILURE.length).replace(/^:\s*/, "") : detail;
        this.failed(ruleId, reason || "The session's first turn could not start.");
      } else if (status === "interrupted") {
        // The user stopped it.
        const start = this.deps.rules.starts().find((s) => s.sessionId === sessionId);
        this.underway.delete(sessionId);
        if (start) this.arrived(start);
      }
    })();
    return turn;
  }

  /** Only the turn this class sent: a message in the inbox can start one that knows nothing of the task. */
  noteTurnEnd(end: TurnEnd): void {
    const sent = this.underway.delete(end.sessionId);
    // One from before a restart can end before the first pass.
    if (!sent && !this.inherited.has(end.sessionId)) return;
    const start = this.deps.rules.starts().find((s) => s.sessionId === end.sessionId);
    if (!start) return;
    const reason = firstTurnFailure(end);
    if (!sent && !reason && !this.reachedAgent(start)) return;
    this.inherited.delete(end.sessionId);
    if (reason) this.failed(start.ruleId, reason);
    else this.arrived(start);
  }

  private arrived(start: RuleSessionStart): void {
    this.deps.rules.removeStart(start.sessionId);
    this.backoff.delete(start.ruleId);
    if (this.deps.rules.setProblem(start.ruleId, null)) this.deps.rules.announce();
  }

  private failed(ruleId: string, reason: string): void {
    const failures = (this.backoff.get(ruleId)?.failures ?? 0) + 1;
    this.backoff.set(ruleId, { failures, at: this.now() + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS) });
    console.warn(`[issue-rules] rule ${ruleId} could not start a session (${failures} in a row): ${reason}`);
    if (this.deps.rules.setProblem(ruleId, `Could not start a session: ${reason}`)) this.deps.rules.announce();
  }

  /** Sends the first prompt again to the sessions that did not get it. */
  async resend(): Promise<void> {
    const { rules, sessionManager, redispatch, isBusy } = this.deps;
    for (const start of rules.starts()) {
      const { sessionId, ruleId } = start;
      if (this.underway.has(sessionId) || (this.backoff.get(ruleId)?.at ?? 0) > this.now()) continue;
      const session = sessionManager.get(sessionId);
      const rule = rules.get(ruleId);
      if (!rule || !session || session.archived || session.userArchived) {
        rules.removeStart(sessionId);
        continue;
      }
      try {
        // A turn that outlived the restart is this prompt's own; its end tells how it went.
        if (this.deps.runnerRegistry.get(sessionId)?.hasDelivery(start.deliveryId)) {
          this.underway.add(sessionId);
          this.inherited.delete(sessionId);
          continue;
        }
        if (this.inherited.has(sessionId) && this.reachedAgent(start)) {
          this.arrived(start);
          continue;
        }
        if (!rule.enabled || (await isBusy(sessionId))) continue;
        this.inherited.delete(sessionId);
        await redispatch(sessionId, {
          params: start.params,
          prompt: start.prompt,
          deliveryId: start.deliveryId,
          fromShipIt: true,
          dispatchGate: async (id, dispatch) => {
            if (!rules.get(ruleId)?.enabled) throw new StartCancelled();
            return this.send(ruleId, id, dispatch);
          },
        });
      } catch (err) {
        if (!(err instanceof StartCancelled) && !this.underway.has(sessionId)) this.failed(ruleId, getErrorMessage(err));
      }
    }
  }

  /** The prompt is saved before the agent gets it, and ShipIt adds cards of its own, so only the agent's words or tools prove that it arrived. */
  private reachedAgent({ sessionId, prompt }: RuleSessionStart): boolean {
    const messages = this.deps.chatHistoryManager.load(sessionId);
    const sent = messages.map((m) => m.role === "user" && m.text.trim() === prompt.trim()).lastIndexOf(true);
    if (sent < 0) return false;
    // Not past the next message to the agent: the inbox can have started a turn of its own since.
    const next = messages.findIndex((m, i) => i > sent && m.role === "user");
    return messages.slice(sent + 1, next < 0 ? undefined : next).some((m) =>
      m.role === "assistant" && !m.notice && !m.isError && (m.text.trim() !== "" || (m.toolUse?.length ?? 0) > 0));
  }
}
