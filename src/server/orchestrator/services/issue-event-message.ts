import type { IssueRule, IssueRuleTracker } from "../../shared/types.js";
import { describeIssueEvent } from "../../shared/issue-rule-describe.js";
import { wrapUntrustedContent } from "../../shared/untrusted-input.js";
import type { RuleEvent } from "../issue-rule-store.js";
import { fillPromptTokens, loadPrompt } from "../load-prompt.js";

const EVENT_MESSAGE = loadPrompt(import.meta.url, "./issue-event-message.md").trim();
const START_MESSAGE = loadPrompt(import.meta.url, "./issue-start-message.md").trim();

const MAX_COMMENT_CHARS = 10_000;
/** A first prompt has a limit of its own, which the rule's prompt shares. */
const MAX_START_COMMENTS_CHARS = 25_000;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Several rules can match one event; the agent reads it once. */
function distinct(events: readonly RuleEvent[]): RuleEvent[] {
  return events.filter((e, i) => events.findIndex((other) => other.eventId === e.eventId) === i);
}

function eventBlocks(events: readonly RuleEvent[], maxCommentChars: number): string {
  return events.map((e) => {
    if (e.event.kind !== "comment") {
      return `- ${oneLine(describeIssueEvent(e.event))} by ${oneLine(e.author)} at ${e.createdAt}`;
    }
    const body = e.body ?? "";
    const truncated = body.length > maxCommentChars;
    return wrapUntrustedContent({
      source: "issue",
      provenance: `${e.identifier}, comment by ${e.author} at ${e.createdAt}`,
      content: truncated ? body.slice(0, maxCommentChars) : body,
      truncated,
    });
  }).join("\n\n");
}

function countText(events: readonly RuleEvent[]): string {
  const comments = events.filter((e) => e.event.kind === "comment").length;
  const changes = events.length - comments;
  return [
    ...(comments > 0 ? [comments === 1 ? "1 new comment" : `${comments} new comments`] : []),
    ...(changes > 0 ? [changes === 1 ? "1 change" : `${changes} changes`] : []),
  ].join(" and ");
}

/** The tracker's own address: the rule's name for a tracker can name another one by now. */
export function issueAddress(tracker: Pick<IssueRuleTracker, "id" | "key">, issueId: string): string {
  return tracker.id.startsWith("linear") ? issueId : `${tracker.key}#${issueId}`;
}

export function buildEventMessage(group: readonly RuleEvent[], address: string): string {
  const events = distinct(group);
  return fillPromptTokens(EVENT_MESSAGE, {
    COUNT: countText(events),
    ISSUE: events[0].identifier,
    ADDRESS: address,
    EVENTS: eventBlocks(events, MAX_COMMENT_CHARS),
  });
}

/** The first prompt of a session that `rule` starts (req 41). */
export function buildStartPrompt(rule: IssueRule, prompt: string, group: readonly RuleEvent[], address: string): string {
  const events = distinct(group);
  return fillPromptTokens(START_MESSAGE, {
    PROMPT: prompt,
    RULE: JSON.stringify(rule.name),
    ISSUE: events[0].identifier,
    ADDRESS: address,
    EVENTS: eventBlocks(events, Math.min(MAX_COMMENT_CHARS, Math.floor(MAX_START_COMMENTS_CHARS / events.length))),
  });
}
