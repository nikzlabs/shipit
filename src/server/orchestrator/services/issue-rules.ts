import { randomUUID } from "node:crypto";
import type {
  IssueRule,
  IssueRuleEvent,
  IssueRuleFilters,
  IssueRuleProposalCard,
  IssueRuleStart,
  IssueRuleTracker,
  IssueRuleView,
  ScheduleProposalValue,
  SessionInfo,
  TrackerId,
} from "../../shared/types.js";
import { describeIssueEvent, describeIssueFilters, sameIssueEvent } from "../../shared/issue-rule-describe.js";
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
import { parseIssueRuleProposal, type ProposedIssueRule } from "./issue-rule-yaml.js";
import { inheritedSelection, paramNames, paramValues, withParams } from "./schedule-proposal.js";
import { readScheduleSpec, type ScheduleSpecDeps } from "./schedules.js";
import { ServiceError } from "./types.js";

/** docs/350-issue-event-triggers → The rule: the agent proposes it, and it exists once the user confirms. */
export interface IssueRuleDeps extends ScheduleSpecDeps {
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
const MAX_NAME_CHARS = 120;
/** Less than a first prompt may have: ShipIt adds what happened, comments included. */
const MAX_RULE_PROMPT_CHARS = 20_000;
/** Req 34. */
const DEFAULT_MAX_WORKING = 3;
const MAX_WORKING_LIMIT = 50;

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
  return rule.problem;
}

function viewIssueRule(deps: Pick<IssueRuleDeps, "rules" | "hasRepo">, rule: IssueRule): IssueRuleView {
  const needsUserReason = neededBy(deps, rule);
  const lastCheckedAt = rule.trackers
    .flatMap((t) => deps.rules.check(trackerKeyOf(t.id) ?? "")?.checkedAt ?? [])
    .sort()
    .at(-1);
  return {
    ...rule,
    ...(needsUserReason ? { needsUserReason } : {}),
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    waiting: rule.start ? deps.rules.waitingIssues(rule.id) : 0,
    recent: deps.rules.recent(rule.id, RECENT_SHOWN),
  };
}

export function listIssueRules(deps: Pick<IssueRuleDeps, "rules" | "hasRepo">, repoUrl?: string): IssueRuleView[] {
  return deps.rules.list(repoUrl).map((rule) => viewIssueRule(deps, rule));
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

const startText = (start: IssueRuleStart | undefined): string =>
  start ? "Wakes the session attached to the issue, or starts one when there is none" : "Wakes the session attached to the issue";

/** The labels and statuses as the trackers write them; one that no tracker has could never match. */
async function resolveNames(
  deps: IssueRuleDeps,
  trackers: readonly ProposedTracker[],
  { event, filters }: { event: IssueRuleEvent; filters: IssueRuleFilters },
): Promise<{ event: IssueRuleEvent; filters: IssueRuleFilters }> {
  const read = async (what: "label" | "status"): Promise<string[]> => {
    const lists = await Promise.all(trackers.map(async (t) => {
      const tracker = deps.trackerFor(t.id);
      if (!tracker?.isConfigured()) {
        throw new ServiceError(409, `${KIND_LABEL[kindOf(t)]} is not connected. Connect it in Settings → Integrations.`);
      }
      try {
        return (await (what === "label" ? tracker.listLabels() : tracker.listStatuses())).map((entry) => entry.name);
      } catch (err) {
        throw new ServiceError(502, `Could not read ${trackerText(t)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }));
    return [...new Set(lists.flat())];
  };
  const pick = (all: string[], wanted: string, what: string): string => {
    const found = all.find((n) => n.toLowerCase() === wanted.toLowerCase());
    if (found) return found;
    const shown = all.slice(0, 40).join(", ");
    return refuse(`${trackersText(trackers)} has no ${what} "${wanted}". There: ${shown || "none"}${all.length > 40 ? ", …" : ""}.`);
  };
  const labels = event.kind === "label" || filters.labels.length > 0 ? await read("label") : [];
  const statuses = event.kind === "status" || filters.statuses.length > 0 ? await read("status") : [];
  const named = (): IssueRuleEvent => {
    if (event.kind === "label") return { ...event, label: pick(labels, event.label, "label") };
    if (event.kind === "status") return { ...event, status: pick(statuses, event.status, "status") };
    return event;
  };
  return {
    event: named(),
    filters: {
      labels: filters.labels.map((l) => pick(labels, l, "label")),
      statuses: filters.statuses.map((s) => pick(statuses, s, "status")),
    },
  };
}

function buildStart(
  deps: IssueRuleDeps,
  session: SessionInfo,
  repoUrl: string,
  before: IssueRuleStart | undefined,
  given: ProposedIssueRule["start"],
): IssueRuleStart | undefined {
  if (given === undefined) return before;
  if (given === null) return undefined;
  const prompt = given.prompt ?? before?.spec.prompt;
  if (!prompt) refuse("A rule that starts sessions needs start.prompt, the task for each of them.");
  if (prompt.length > MAX_RULE_PROMPT_CHARS) {
    refuse(`The prompt is longer than ${MAX_RULE_PROMPT_CHARS.toLocaleString("en-US")} characters.`);
  }
  const maxWorking = given.maxWorking ?? before?.maxWorking ?? DEFAULT_MAX_WORKING;
  if (!Number.isInteger(maxWorking) || maxWorking < 1 || maxWorking > MAX_WORKING_LIMIT) {
    refuse(`start.maxWorking must be a whole number from 1 to ${MAX_WORKING_LIMIT}.`);
  }
  const spec = readScheduleSpec({
    target: { kind: "repo", repoUrl },
    // Req 42 — a new start takes this session's model, as a new schedule does.
    params: withParams(before?.spec.params ?? inheritedSelection(session, given.params), given.params),
    prompt,
  }, deps);
  return { spec, maxWorking };
}

type ValueRow = [label: string, before: string | undefined, after: string | undefined];

function changedRows(rows: readonly ValueRow[]): ScheduleProposalValue[] {
  return rows.flatMap(([label, was, is]) =>
    (is === undefined || was === is ? [] : [{ label, ...(was !== undefined ? { before: was } : {}), after: is }]));
}

function changedValues(deps: IssueRuleDeps, before: IssueRule | null, after: IssueRuleProposal): ScheduleProposalValue[] {
  const filtersText = (filters: IssueRuleFilters): string => describeIssueFilters(filters) ?? "Any";
  const { filters } = after;
  const filtered = before !== null || describeIssueFilters(filters) !== null;
  return [
    ...changedRows([
      ["Name", before?.name, before ? after.name : undefined],
      ["When", before ? describeIssueEvent(before.event) : undefined, describeIssueEvent(after.event)],
      ["Only issues with", before ? filtersText(before.filters) : undefined, filtered ? filtersText(filters) : undefined],
      ["Trackers", before ? trackersText(before.trackers) : undefined, trackersText(after.trackers)],
      ["Accounts", before ? accountsText(before.accounts, after.accounts) : undefined, accountsText(after.accounts, before?.accounts)],
      ["Then", before ? startText(before.start) : undefined, startText(after.start)],
      ["Working at once", before?.start?.maxWorking.toString(), after.start?.maxWorking.toString()],
    ]),
    ...(after.start ? paramValues(before?.start?.spec.params, after.start.spec.params, paramNames(deps)) : []),
    ...changedRows([["State", before ? stateText(before.enabled) : undefined, stateText(after.enabled)]]),
  ];
}

/** Without `id` a new rule; with it a change to that rule, which keeps what the YAML does not name. */
export async function proposeIssueRule(
  deps: IssueRuleDeps,
  sessionId: string,
  input: { id?: string | undefined; text: string },
): Promise<IssueRuleProposalCard> {
  const session = deps.sessionManager.get(sessionId);
  const repoUrl = session?.remoteUrl;
  if (!session || !repoUrl || !deps.hasRepo(repoUrl)) {
    refuse("A rule belongs to a repository, and this session is not in one that is added to ShipIt.");
  }
  const given = parseIssueRuleProposal(input.text);
  const current = input.id ? deps.rules.get(input.id) : null;
  if (input.id && current?.repoUrl !== repoUrl) {
    throw new ServiceError(404, `This repository has no issue rule with the id ${JSON.stringify(input.id)}. \`shipit issue rule\` shows the ids.`);
  }
  const [name, event] = [given.name ?? current?.name, given.event ?? current?.event];
  if (!name || !event) refuse("A new rule needs name and event. To change an existing rule, pass --id.");
  if (name.length > MAX_NAME_CHARS) refuse(`The name must have at most ${MAX_NAME_CHARS} characters.`);
  const trackers = current && !given.trackers
    ? current.trackers.map(({ since: _since, ...t }) => t)
    : pickTrackers(deps.destinationsFor(sessionId), given.trackers);
  const kinds = new Set(trackers.map(kindOf));
  const accounts = current && !given.accounts
    ? current.accounts.filter((a) => kinds.has(a.kind)).map(({ since: _since, ...a }) => a)
    : await pickAccounts(deps, trackers, given.accounts ?? ["me"]);
  for (const kind of kinds) {
    if (accounts.some((a) => a.kind === kind)) continue;
    refuse(
      `This rule would read ${KIND_LABEL[kind]} and list no ${KIND_LABEL[kind]} account, so nothing there could trigger it. `
        + `Name every account the rule should have under accounts, ${kind}:me among them.`,
    );
  }
  const wanted = {
    event,
    filters: {
      labels: given.filters?.labels ?? current?.filters.labels ?? [],
      statuses: given.filters?.statuses ?? current?.filters.statuses ?? [],
    },
  };
  const named = !current || given.event || given.filters || given.trackers ? await resolveNames(deps, trackers, wanted) : wanted;
  const start = buildStart(deps, session, repoUrl, current?.start, given.start);
  const proposal: IssueRuleProposal = {
    name,
    ...named,
    ...(start ? { start } : {}),
    trackers,
    accounts,
    enabled: given.enabled ?? current?.enabled ?? true,
  };
  const values = changedValues(deps, current, proposal);
  const [promptBefore, promptAfter] = [current?.start?.spec.prompt, start?.spec.prompt];
  const prompt = promptAfter && promptAfter !== promptBefore
    ? { ...(promptBefore ? { before: promptBefore } : {}), after: promptAfter }
    : undefined;
  if (values.length === 0 && !prompt) refuse("This proposal changes nothing: the rule already has these values.");

  const runner = await deps.runnerFor(sessionId);
  if (!runner) throw new ServiceError(409, "This session is not running, so a card cannot be posted to it.");
  const card: IssueRuleProposalCard = {
    cardId: `irp-${randomUUID()}`,
    kind: current ? "update" : "create",
    repoUrl,
    name: current?.name ?? name,
    ...(start ? { starts: true } : {}),
    values,
    ...(prompt ? { prompt } : {}),
    phase: "pending",
    createdAt: new Date().toISOString(),
  };
  deps.proposals.create({
    cardId: card.cardId,
    sessionId,
    repoUrl,
    ...(current ? { ruleId: current.id, baseUpdatedAt: current.updatedAt } : {}),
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
function withSince(before: IssueRule | null, proposal: Pick<IssueRuleProposal, "event" | "trackers" | "accounts">): Pick<IssueRule, "trackers" | "accounts"> {
  const now = new Date().toISOString();
  const was = before?.enabled && sameIssueEvent(before.event, proposal.event) ? before : null;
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
  const current = record.ruleId ? deps.rules.get(record.ruleId) : null;
  if (current?.updatedAt !== record.baseUpdatedAt) return end(deps, sessionId, cardId, "stale");
  const card = claimDecisionCardWith(
    ISSUE_RULE_PROPOSAL_CARD,
    claimDeps(deps),
    sessionId,
    cardId,
    "pending",
    { phase: "confirmed", resolvedAt: new Date().toISOString() },
    () => {
      const ruleId = deps.rules.save({ ...proposal, repoUrl, ...withSince(current, proposal) }, current?.id);
      const follows = proposal.enabled && (!current || sameIssueEvent(current.event, proposal.event));
      deps.rules.dropPending(ruleId, follows ? proposal.trackers.flatMap((t) => trackerKeyOf(t.id) ?? []) : []);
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
  const id = (body as { ruleId?: unknown } | null | undefined)?.ruleId;
  if (typeof id !== "string") refuse("ruleId is required");
  const rule = deps.rules.get(id);
  if (!rule) throw new ServiceError(404, "This issue rule no longer exists.");
  return rule;
}

export function setIssueRulePaused(deps: Pick<IssueRuleDeps, "rules" | "hasRepo">, body: unknown, paused: boolean): IssueRuleView[] {
  const rule = requireRule(deps, body);
  if (rule.enabled === paused) {
    deps.rules.save({ ...rule, enabled: !paused, ...withSince(rule, rule) }, rule.id);
    if (paused) deps.rules.dropPending(rule.id);
    deps.rules.announce();
  }
  return listIssueRules(deps);
}

export function deleteIssueRule(deps: Pick<IssueRuleDeps, "rules" | "hasRepo">, body: unknown): IssueRuleView[] {
  deps.rules.delete(requireRule(deps, body).id);
  deps.rules.announce();
  return listIssueRules(deps);
}
