import type { IssueRuleEvent, IssueRuleFilters } from "./types.js";

/** docs/350-issue-event-triggers — the words the card, Settings and the agent's commands share. */
export function describeIssueEvent(event: IssueRuleEvent): string {
  switch (event.kind) {
    case "comment":
      return "A new comment";
    case "label":
      return `Label “${event.label}” ${event.change}`;
    case "status":
      return `Status set to “${event.status}”`;
  }
}

const quoted = (names: readonly string[]): string => names.map((n) => `“${n}”`).join(" or ");

/** Null when the rule has no filter. */
export function describeIssueFilters({ labels, statuses }: IssueRuleFilters): string | null {
  const parts = [
    ...(labels.length > 0 ? [`label ${quoted(labels)}`] : []),
    ...(statuses.length > 0 ? [`status ${quoted(statuses)}`] : []),
  ];
  return parts.length > 0 ? parts.join(" and ") : null;
}

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export function hasIssueName(names: readonly string[], wanted: string): boolean {
  return names.some((n) => sameName(n, wanted));
}

export function sameIssueEvent(a: IssueRuleEvent, b: IssueRuleEvent): boolean {
  if (a.kind === "label") return b.kind === "label" && a.change === b.change && sameName(a.label, b.label);
  if (a.kind === "status") return b.kind === "status" && sameName(a.status, b.status);
  return b.kind === "comment";
}
