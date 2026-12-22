import { randomUUID } from "node:crypto";
import type {
  IssueRule,
  IssueRuleProposalCard,
  IssueRuleTracker,
  IssueRuleView,
  ScheduleProposalValue,
  TrackerId,
} from "../../shared/types.js";
import { isPluginFeedbackDestination, type TrackerDestination } from "../../shared/declared-tracker.js";
import { resolveDestinationByName } from "../../shared/issue-ref-resolution.js";
import { githubTrackerId, parseOwnerRepo, trackerKeyOf } from "../../shared/tracker-id.js";
import type { PersistedMessage } from "../chat-history.js";
import { emitChatCard } from "../chat-card-persistence.js";
import type { IssueRuleProposal, IssueRuleProposalRecord, IssueRuleProposalStore } from "../issue-rule-proposal-store.js";
import type { IssueRuleStore } from "../issue-rule-store.js";
import type { SessionManager } from "../sessions.js";
import type { SessionRunnerInterface, SessionRunnerRegistry } from "../session-runner.js";
import { TrackerResolutionError, type Tracker } from "../trackers/index.js";
import {
  claimDecisionCard,
  claimDecisionCardWith,
  currentDecisionCard,
  loadDecisionCard,
  type CardClaimDeps,
  type DecisionCardKind,
  type DecisionCardPersister,
} from "./card-claim.js";
import { ServiceError } from "./types.js";

/** docs/350-issue-event-triggers → The rule: the agent proposes it, and it exists once the user confirms. */
export interface IssueRuleDeps {
  rules: IssueRuleStore;
  proposals: IssueRuleProposalStore;
  chatHistoryManager: DecisionCardPersister;
  sessionManager: Pick<SessionManager, "get">;
  getRunnerRegistry: () => SessionRunnerRegistry | undefined;
  /** The runner a card is posted on, found again after a restart; none when the session does not run. */
  runnerFor: (sessionId: string) => Promise<SessionRunnerInterface | null | undefined>;
  hasRepo: (repoUrl: string) => boolean;
  destinationsFor: (sessionId: string) => TrackerDestination[];
  trackerFor: (id: TrackerId) => Tracker | undefined;
}

const RECENT_SHOWN = 5;

export const ISSUE_RULE_PROPOSAL_CARD: DecisionCardKind<"issueRuleProposal"> = {
  field: "issueRuleProposal",
  noun: "issue rule proposal",
  updated: (sessionId, cardId, card) => ({ type: "issue_rule_proposal_update", sessionId, cardId, card }),
};

function claimDeps(deps: IssueRuleDeps): CardClaimDeps<"issueRuleProposal", IssueRuleProposalRecord> {
  return { chatHistoryManager: deps.chatHistoryManager, records: deps.proposals, getRunnerRegistry: deps.getRunnerRegistry };
}

function refuse(message: string): never {
  throw new ServiceError(400, message);
}

const KIND_LABEL = { github: "GitHub", linear: "Linear" } as const;
type ProposedTracker = IssueRuleProposal["trackers"][number];
type ProposedAccount = IssueRuleProposal["accounts"][number];

const kindOf = (tracker: Pick<IssueRuleTracker, "id">): "github" | "linear" =>
  tracker.id.startsWith("linear") ? "linear" : "github";
const trackerText = (t: ProposedTracker): string => (t.name ? `${t.name} (${t.key})` : t.key);
const trackersText = (list: readonly ProposedTracker[]): string => list.map(trackerText).join(", ");
const accountsText = (list: readonly ProposedAccount[], alsoShown: readonly ProposedAccount[] = []): string =>
  list.map((a) => {
    // Two people can share a display name; without the id, the card would show one for the other.
    const shared = [...list, ...alsoShown].some((b) => b.kind === a.kind && b.name === a.name && b.id !== a.id);
    return `${a.name} (${KIND_LABEL[a.kind]}${shared ? `, id ${a.id}` : ""})`;
  }).join(", ");
const stateText = (enabled: boolean): string => (enabled ? "Active" : "Paused");

function neededBy(deps: Pick<IssueRuleDeps, "rules" | "hasRepo">, rule: IssueRule): string | undefined {
  if (!rule.enabled) return undefined;
  if (!deps.hasRepo(rule.repoUrl)) return "The repository is no longer added to ShipIt, so its issues are not checked.";
  for (const tracker of rule.trackers) {
    const error = deps.rules.check(trackerKeyOf(tracker.id) ?? "")?.error;
    if (error) return `Could not read ${trackerText(tracker)}: ${error}`;
  }
  return undefined;
}

export function viewIssueRule(deps: Pick<IssueRuleDeps, "rules" | "hasRepo">, rule: IssueRule): IssueRuleView {
  const needsUserReason = neededBy(deps, rule);
  const lastCheckedAt = rule.trackers
    .flatMap((t) => deps.rules.check(trackerKeyOf(t.id) ?? "")?.checkedAt ?? [])
    .sort()
    .at(-1);
  return {
    ...rule,
    ...(needsUserReason ? { needsUserReason } : {}),
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    recent: deps.rules.recent(rule.repoUrl, RECENT_SHOWN),
  };
}

export function listIssueRules(deps: Pick<IssueRuleDeps, "rules" | "hasRepo">): IssueRuleView[] {
  return deps.rules.list().map((rule) => viewIssueRule(deps, rule));
}

/** What a rule may read: declared trackers and the repository's own issues, once each, by name where there is one. */
function readableTrackers(destinations: readonly TrackerDestination[]): ProposedTracker[] {
  const byKey = new Map<string, ProposedTracker>();
  for (const d of destinations) {
    if (isPluginFeedbackDestination(d) || !d.key) continue;
    const key = trackerKeyOf(d.id, d.key);
    if (!key || (byKey.has(key) && !d.name)) continue;
    const own = d.id === "github" ? parseOwnerRepo(d.key) : null;
    byKey.set(key, { id: own ? githubTrackerId(own) : d.id, key: d.key, ...(d.name ? { name: d.name } : {}) });
  }
  return [...byKey.values()];
}

function pickTrackers(destinations: TrackerDestination[], names: readonly string[] | undefined): ProposedTracker[] {
  const all = readableTrackers(destinations);
  if (all.length === 0) refuse("This repository has no tracker a rule could read.");
  if (!names) return all;
  const picked = names.map((name) => {
    const found = resolveDestinationByName(destinations, name);
    const tracker = found.ok
      ? all.find((t) => trackerKeyOf(t.id) === trackerKeyOf(found.destination.id))
      : all.find((t) => t.key.toLowerCase() === name.toLowerCase());
    if (!tracker) refuse(`"${name}" is not a tracker a rule can read here. It can read: ${trackersText(all)}.`);
    return tracker;
  });
  return [...new Set(picked)];
}

async function pickAccounts(
  deps: IssueRuleDeps,
  trackers: readonly ProposedTracker[],
  handles: readonly string[],
): Promise<ProposedAccount[]> {
  const kinds = [...new Set(trackers.map(kindOf))];
  const resolve = async (kind: "github" | "linear", handle: string): Promise<ProposedAccount> => {
    const tracker = deps.trackerFor(trackers.find((t) => kindOf(t) === kind)!.id);
    if (!tracker?.isConfigured()) {
      throw new ServiceError(409, `${KIND_LABEL[kind]} is not connected. Connect it in Settings → Integrations.`);
    }
    try {
      return { kind, ...(await tracker.resolveAccount(handle)) };
    } catch (err) {
      if (err instanceof TrackerResolutionError) {
        refuse(err.options.length > 0 ? `${err.message} Accounts there: ${err.options.join(", ")}.` : err.message);
      }
      throw new ServiceError(502, err instanceof Error ? err.message : String(err));
    }
  };

  const accounts: ProposedAccount[] = [];
  for (const given of handles) {
    const prefixed = /^(github|linear):(.+)$/i.exec(given.trim());
    const handle = (prefixed ? prefixed[2] : given).trim();
    if (!handle) refuse("An account is empty.");
    const named = prefixed?.[1].toLowerCase() as "github" | "linear" | undefined;
    if (named && !kinds.includes(named)) refuse(`"${given}": this rule reads no ${KIND_LABEL[named]} tracker.`);
    if (!named && kinds.length > 1 && handle.toLowerCase() !== "me") {
      refuse(`This rule reads GitHub and Linear, so say where "${given}" is: github:${handle} or linear:${handle}.`);
    }
    for (const kind of named ? [named] : kinds) accounts.push(await resolve(kind, handle));
  }
  return accounts.filter((a, i) => accounts.findIndex((b) => b.kind === a.kind && b.id === a.id) === i);
}

export interface IssueRuleInput {
  trackers?: string[];
  accounts?: string[];
  enabled?: boolean;
}

export function readIssueRuleInput(body: unknown): IssueRuleInput {
  const { trackers, accounts, enabled } = (body ?? {}) as Record<string, unknown>;
  const list = (value: unknown, what: string): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === "string" && v.trim())) {
      refuse(`${what} must be a list of names.`);
    }
    return (value as string[]).map((v) => v.trim());
  };
  if (enabled !== undefined && typeof enabled !== "boolean") refuse("enabled must be true or false.");
  const input: IssueRuleInput = {};
  const [t, a] = [list(trackers, "trackers"), list(accounts, "accounts")];
  if (t) input.trackers = t;
  if (a) input.accounts = a;
  if (typeof enabled === "boolean") input.enabled = enabled;
  return input;
}

function changedValues(before: IssueRule | null, after: IssueRuleProposal): ScheduleProposalValue[] {
  const rows: [string, string | undefined, string][] = [
    ["Trackers", before ? trackersText(before.trackers) : undefined, trackersText(after.trackers)],
    ["Comments by", before ? accountsText(before.accounts, after.accounts) : undefined, accountsText(after.accounts, before?.accounts)],
    ["State", before ? stateText(before.enabled) : undefined, stateText(after.enabled)],
  ];
  return rows
    .filter(([, was, is]) => was !== is)
    .map(([label, was, is]) => ({ label, ...(was !== undefined ? { before: was } : {}), after: is }));
}

/** A repository has one rule, so a proposal for one that exists changes it and keeps what it does not name. */
export async function proposeIssueRule(
  deps: IssueRuleDeps,
  sessionId: string,
  input: IssueRuleInput,
): Promise<IssueRuleProposalCard> {
  const repoUrl = deps.sessionManager.get(sessionId)?.remoteUrl;
  if (!repoUrl || !deps.hasRepo(repoUrl)) {
    refuse("A rule belongs to a repository, and this session is not in one that is added to ShipIt.");
  }
  const current = deps.rules.get(repoUrl);
  const trackers = current && !input.trackers
    ? current.trackers.map(({ since: _since, ...t }) => t)
    : pickTrackers(deps.destinationsFor(sessionId), input.trackers);
  const kinds = new Set(trackers.map(kindOf));
  const accounts = current && !input.accounts
    ? current.accounts.filter((a) => kinds.has(a.kind)).map(({ since: _since, ...a }) => a)
    : await pickAccounts(deps, trackers, input.accounts ?? ["me"]);
  for (const kind of kinds) {
    if (accounts.some((a) => a.kind === kind)) continue;
    refuse(
      `This rule would read ${KIND_LABEL[kind]} and list no ${KIND_LABEL[kind]} account, so nothing there could trigger it. `
        + `Name every account the rule should have with --account, ${kind}:me among them.`,
    );
  }
  const proposal: IssueRuleProposal = { trackers, accounts, enabled: input.enabled ?? current?.enabled ?? true };
  const values = changedValues(current, proposal);
  if (values.length === 0) refuse("This proposal changes nothing: the repository's rule already has these values.");

  const runner = await deps.runnerFor(sessionId);
  if (!runner) throw new ServiceError(409, "This session is not running, so a card cannot be posted to it.");
  const card: IssueRuleProposalCard = {
    cardId: `irp-${randomUUID()}`,
    kind: current ? "update" : "create",
    repoUrl,
    values,
    phase: "pending",
    createdAt: new Date().toISOString(),
  };
  deps.proposals.create({
    cardId: card.cardId,
    sessionId,
    repoUrl,
    ...(current ? { baseUpdatedAt: current.updatedAt } : {}),
    proposal,
    phase: "pending",
    createdAt: card.createdAt,
  });
  const persisted: PersistedMessage = { role: "assistant", text: "", issueRuleProposal: card };
  emitChatCard(
    runner,
    { type: "issue_rule_proposal_card", sessionId, card },
    persisted,
    { chatHistoryManager: deps.chatHistoryManager, sessionId },
  );
  return card;
}

/** Req 16 — what the rule did not have before, or did not follow while paused, counts from now. */
function withSince(before: IssueRule | null, proposal: IssueRuleProposal): Pick<IssueRule, "trackers" | "accounts"> {
  const now = new Date().toISOString();
  const was = before?.enabled ? before : null;
  return {
    trackers: proposal.trackers.map((t) => ({
      ...t,
      since: was?.trackers.find((b) => trackerKeyOf(b.id) === trackerKeyOf(t.id))?.since ?? now,
    })),
    accounts: proposal.accounts.map((a) => ({
      ...a,
      since: was?.accounts.find((b) => b.kind === a.kind && b.id === a.id)?.since ?? now,
    })),
  };
}

export interface IssueRuleDecision {
  card: IssueRuleProposalCard;
  /** False when the click found nothing to do: the card was already decided. */
  acted: boolean;
}

function unchanged(deps: IssueRuleDeps, sessionId: string, cardId: string): IssueRuleDecision {
  return { card: currentDecisionCard(ISSUE_RULE_PROPOSAL_CARD, deps, sessionId, cardId), acted: false };
}

function end(deps: IssueRuleDeps, sessionId: string, cardId: string, phase: "stale" | "refused" | "cancelled", outcome?: string): IssueRuleDecision {
  const card = claimDecisionCard(ISSUE_RULE_PROPOSAL_CARD, claimDeps(deps), sessionId, cardId, "pending", {
    phase,
    resolvedAt: new Date().toISOString(),
    ...(outcome ? { outcome } : {}),
  });
  return card ? { card, acted: true } : unchanged(deps, sessionId, cardId);
}

export function confirmIssueRuleProposal(deps: IssueRuleDeps, sessionId: string, cardId: string): IssueRuleDecision {
  const { record } = loadDecisionCard(ISSUE_RULE_PROPOSAL_CARD, claimDeps(deps), sessionId, cardId);
  if (record.phase !== "pending") return unchanged(deps, sessionId, cardId);
  const { repoUrl, proposal } = record;
  if (!deps.hasRepo(repoUrl)) return end(deps, sessionId, cardId, "refused", "The repository is no longer added to ShipIt.");
  const current = deps.rules.get(repoUrl);
  if (current?.updatedAt !== record.baseUpdatedAt) return end(deps, sessionId, cardId, "stale");
  const card = claimDecisionCardWith(
    ISSUE_RULE_PROPOSAL_CARD,
    claimDeps(deps),
    sessionId,
    cardId,
    "pending",
    { phase: "confirmed", resolvedAt: new Date().toISOString() },
    () => {
      deps.rules.save({ repoUrl, enabled: proposal.enabled, ...withSince(current, proposal) });
      deps.rules.dropPending(
        repoUrl,
        proposal.enabled ? proposal.trackers.flatMap((t) => trackerKeyOf(t.id) ?? []) : [],
      );
      return {};
    },
  );
  if (!card) return unchanged(deps, sessionId, cardId);
  deps.rules.announce();
  return { card, acted: true };
}

export function cancelIssueRuleProposal(deps: IssueRuleDeps, sessionId: string, cardId: string): IssueRuleDecision {
  loadDecisionCard(ISSUE_RULE_PROPOSAL_CARD, claimDeps(deps), sessionId, cardId);
  return end(deps, sessionId, cardId, "cancelled");
}

function requireRule(deps: Pick<IssueRuleDeps, "rules">, body: unknown): IssueRule {
  const repoUrl = (body as { repoUrl?: unknown } | null | undefined)?.repoUrl;
  if (typeof repoUrl !== "string") refuse("repoUrl is required");
  const rule = deps.rules.get(repoUrl);
  if (!rule) throw new ServiceError(404, "This repository has no issue rule.");
  return rule;
}

export function setIssueRulePaused(deps: Pick<IssueRuleDeps, "rules" | "hasRepo">, body: unknown, paused: boolean): IssueRuleView[] {
  const rule = requireRule(deps, body);
  if (rule.enabled === paused) {
    const enabled = !paused;
    deps.rules.save({ repoUrl: rule.repoUrl, enabled, ...withSince(rule, { ...rule, enabled }) });
    if (paused) deps.rules.dropPending(rule.repoUrl);
    deps.rules.announce();
  }
  return listIssueRules(deps);
}

export function deleteIssueRule(deps: Pick<IssueRuleDeps, "rules" | "hasRepo">, body: unknown): IssueRuleView[] {
  deps.rules.delete(requireRule(deps, body).repoUrl);
  deps.rules.announce();
  return listIssueRules(deps);
}
