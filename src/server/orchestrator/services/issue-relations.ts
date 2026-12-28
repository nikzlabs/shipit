import type {
  IssueEndpoint,
  IssueLinkChange,
  IssueRelation,
  IssueRelationType,
  IssueWebLink,
  TrackerId,
  TrackerInfo,
} from "../../shared/types.js";
import { isPluginFeedbackDestination, type TrackerDestination } from "../../shared/declared-tracker.js";
import { describeDeclaredNames } from "../../shared/issue-ref-resolution.js";
import { formatIssueReference } from "../../shared/issue-ref.js";
import type { Tracker, TrackerLink, TrackerRelation, TrackerRegistry } from "../trackers/index.js";
import { getErrorMessage } from "../validation.js";
import { ServiceError } from "./types.js";

export interface RelationRequest {
  op: "add" | "remove";
  type: IssueRelationType;
  tracker: string;
  id: string;
}

export type LinkRequest = { op: "add"; url: string; title: string } | { op: "remove"; url: string };

export interface LinkRequests {
  relations?: RelationRequest[];
  links?: LinkRequest[];
}

type PlannedChange =
  | { kind: "relation"; op: "add"; type: IssueRelationType; target: IssueEndpoint }
  | { kind: "relation"; op: "remove"; relation: TrackerRelation & { type: IssueRelationType }; target: IssueEndpoint }
  | { kind: "link"; op: "add"; url: string; title: string }
  | { kind: "link"; op: "remove"; link: TrackerLink };

export interface LinkPlan {
  changes: PlannedChange[];
  /** Requests the issue already satisfies. */
  unchanged: string[];
}

export function hasLinkRequests(requests: LinkRequests | undefined): boolean {
  return Boolean(requests?.relations?.length || requests?.links?.length);
}

const HELD: Record<TrackerRelation["type"], string> = {
  blocks: "blocks",
  blocked_by: "is blocked by",
  related: "is related to",
  duplicate: "is a duplicate of, or duplicated by,",
  similar: "is similar to",
};

const ADDED: Record<IssueRelationType, string> = {
  blocks: "blocks",
  blocked_by: "blocked by",
  related: "related to",
};

function isWritable(type: TrackerRelation["type"]): type is IssueRelationType {
  return type === "blocks" || type === "blocked_by" || type === "related";
}

// Linear can store an address in its normalized form, such as a trailing slash after the host.
function sameUrl(a: string, b: string): boolean {
  const normalize = (url: string): string => (URL.canParse(url) ? new URL(url).href : url);
  return normalize(a) === normalize(b);
}

function flagFor(type: IssueRelationType): string {
  return `--remove-${type.replace("_", "-")}`;
}

export async function fromTracker<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    throw new ServiceError(502, getErrorMessage(err));
  }
}

async function requireEndpoint(tracker: Tracker, id: string): Promise<IssueEndpoint> {
  const endpoint = await fromTracker(() => tracker.getEndpoint(id));
  if (!endpoint) {
    throw new ServiceError(404, `${id} on ${tracker.label} does not exist, or the connected credential cannot read it.`);
  }
  return endpoint;
}

/** A plugin repository is only a feedback channel, not one of the project's trackers. */
function requireProjectTracker(registry: TrackerRegistry, trackerId: string): Tracker {
  const destination = registry.destinationFor(trackerId as TrackerId);
  const tracker = registry.get(trackerId as TrackerId);
  if (tracker && destination && !isPluginFeedbackDestination(destination)) return tracker;
  throw new ServiceError(
    404,
    `\`${trackerId}\` is not a tracker this repository declares, so its issues cannot have relations here. ` +
      `Add an \`issues.trackers\` entry for it to shipit.yaml first. ${describeDeclaredNames(registry.destinations())}`,
  );
}

async function resolveTarget(
  registry: TrackerRegistry,
  source: TrackerInfo,
  request: RelationRequest,
): Promise<IssueEndpoint> {
  const tracker = requireProjectTracker(registry, request.tracker);
  const info = tracker.info();
  if (info.kind !== source.kind) {
    throw new ServiceError(
      422,
      `${tracker.label} is on ${serviceName(info)} and ${source.label} is on ${serviceName(source)}. A relation ` +
        "connects two issues of the same service. Put the other issue's address in the issue text instead.",
    );
  }
  return requireEndpoint(tracker, request.id);
}

function serviceName(info: TrackerInfo): string {
  return info.kind === "github" ? "GitHub" : "Linear";
}

/** Checks every request before anything is written. A null `issueId` means the issue does not exist yet. */
export async function planLinkChanges(
  registry: TrackerRegistry,
  tracker: Tracker,
  issueId: string | null,
  requests: LinkRequests,
): Promise<LinkPlan> {
  const plan: LinkPlan = { changes: [], unchanged: [] };
  // Removals go first, so one command can swap a relation that a pair may hold only once.
  const inOrder = <T extends { op: "add" | "remove" }>(list: T[]): T[] => [
    ...list.filter((r) => r.op === "remove"),
    ...list.filter((r) => r.op === "add"),
  ];
  const relations = inOrder(requests.relations ?? []);
  const links = inOrder(requests.links ?? []);
  if (links.length > 0 && !tracker.links) {
    throw new ServiceError(
      422,
      `${serviceName(tracker.info())} has no web links on an issue. Put the link in the issue text or in a comment instead.`,
    );
  }

  if (relations.length > 0) {
    requireProjectTracker(registry, tracker.id);
    const source = issueId === null ? null : await requireEndpoint(tracker, issueId);
    const name = source?.identifier ?? "The new issue";
    let held = source ? await fromTracker(() => tracker.listRelations(source)) : [];
    for (const request of relations) {
      const target = await resolveTarget(registry, tracker.info(), request);
      if (target.nativeId === source?.nativeId) {
        throw new ServiceError(422, `${name} cannot have a relation to itself.`);
      }
      const pair = held.filter((r) => r.issue.nativeId === target.nativeId);
      const same = pair.find((r) => r.type === request.type);
      if (request.op === "remove") {
        if (!same) {
          const now = pair.length > 0 ? ` It ${pair.map((r) => HELD[r.type]).join(" and ")} that issue.` : "";
          throw new ServiceError(404, `No such relation: ${name} ${ADDED[request.type]} ${target.identifier}.${now}`);
        }
        held = held.filter((r) => r !== same);
        plan.changes.push({ kind: "relation", op: "remove", relation: { ...same, type: request.type }, target });
        continue;
      }
      if (same) {
        plan.unchanged.push(`${name} already ${HELD[request.type]} ${target.identifier}`);
        continue;
      }
      if (tracker.oneRelationPerPair && pair.length > 0) {
        if (plan.changes.some((c) => c.kind === "relation" && c.op === "add" && c.target.nativeId === target.nativeId)) {
          throw new ServiceError(422, `This command asks for two relations to ${target.identifier}, and Linear keeps one for each pair.`);
        }
        throw new ServiceError(409, conflictMessage(name, pair[0].type, target.identifier));
      }
      held = [...held, { type: request.type, issue: target, title: "", url: "" }];
      plan.changes.push({ kind: "relation", op: "add", type: request.type, target });
    }
  }

  if (links.length > 0 && tracker.links) {
    const api = tracker.links;
    let held = issueId === null ? [] : await fromTracker(() => api.list(issueId));
    for (const request of links) {
      const same = held.find((l) => sameUrl(l.url, request.url));
      if (request.op === "remove") {
        if (!same) {
          throw new ServiceError(404, `The issue has no web link ${request.url}. \`shipit issue view\` lists the ones it has.`);
        }
        held = held.filter((l) => l !== same);
        plan.changes.push({ kind: "link", op: "remove", link: same });
        continue;
      }
      if (same?.title === request.title) {
        plan.unchanged.push(`${request.url} is already attached`);
        continue;
      }
      if (same) {
        throw new ServiceError(
          409,
          `${request.url} is already attached with another title. To change the title, remove the link and add it ` +
            `again in one command: --remove-link ${request.url} --link ${request.url} --link-title "${request.title}".`,
        );
      }
      held = [...held, { id: "", url: request.url, title: request.title }];
      plan.changes.push({ kind: "link", op: "add", url: request.url, title: request.title });
    }
  }
  return plan;
}

function conflictMessage(name: string, held: TrackerRelation["type"], target: string): string {
  const advice = isWritable(held)
    ? `Linear keeps one relation for each pair, so nothing was changed. To replace it, add ${flagFor(held)} ${target} to the same command.`
    : "Linear keeps one relation for each pair, so nothing was changed. ShipIt does not remove this kind of relation; change it in Linear first.";
  return `${name} ${HELD[held]} ${target}. ${advice}`;
}

export interface AppliedLinks {
  changes: IssueLinkChange[];
  /** Set when a write failed after the checks passed; the rest were not tried. */
  incomplete?: string;
}

export async function applyLinkChanges(
  tracker: Tracker,
  issueId: string,
  plan: LinkPlan,
): Promise<AppliedLinks> {
  const changes: IssueLinkChange[] = [];
  let source: IssueEndpoint | null = null;
  for (const [index, change] of plan.changes.entries()) {
    try {
      if (change.kind === "relation") {
        source ??= await requireEndpoint(tracker, issueId);
        const { target } = change;
        if (change.op === "add") {
          await tracker.addRelation(change.type, source, target);
          changes.push({ kind: "relation", op: "add", type: change.type, source, target });
        } else {
          await tracker.removeRelation(change.relation, source);
          changes.push({ kind: "relation", op: "remove", type: change.relation.type, source, target });
        }
      } else if (change.op === "add") {
        const link = await tracker.links!.add(issueId, change);
        changes.push({ kind: "link", op: "add", linkId: link.id, url: link.url, title: change.title });
      } else {
        await tracker.links!.remove(change.link.id);
        changes.push({ kind: "link", op: "remove", linkId: change.link.id, url: change.link.url, title: change.link.title });
      }
    } catch (err) {
      const later = plan.changes.slice(index + 1).map(describePlanned).join("; ");
      const reason = getErrorMessage(err);
      return {
        changes,
        incomplete:
          `Failed: ${describePlanned(change)}. ${reason} ` +
          `A tracker can save a write and still answer with an error, so check with \`shipit issue view\` before you retry.${
            later ? ` Not tried: ${later}.` : ""
          }`,
      };
    }
  }
  return { changes };
}

function describePlanned(change: PlannedChange): string {
  if (change.kind === "link") return change.op === "add" ? `add link ${change.url}` : `remove link ${change.link.url}`;
  const type = change.op === "add" ? change.type : change.relation.type;
  return `${change.op} "${ADDED[type]} ${change.target.identifier}"`;
}

/** The URL, not the stored title: this text reaches the agent as ShipIt's own words. */
export function describeLinkChanges(changes: IssueLinkChange[]): string {
  return changes
    .map((c) => {
      if (c.kind === "link") return c.op === "add" ? `link added: ${c.title} (${c.url})` : `link removed: ${c.url}`;
      const phrase = `${ADDED[c.type]} ${c.target.identifier}`;
      return c.op === "add" ? phrase : `no longer ${phrase}`;
    })
    .join(" · ");
}

/** Reads the current state first, so a retried undo repeats nothing and never replaces a newer relation. */
export async function undoLinkChanges(
  registry: TrackerRegistry,
  tracker: Tracker,
  issueId: string,
  changes: IssueLinkChange[] | undefined,
): Promise<void> {
  for (const change of changes ?? []) {
    if (change.kind === "relation") refuseRepointedName(registry, change.target);
  }
  for (const change of [...(changes ?? [])].reverse()) {
    if (change.kind === "relation") {
      const pair = (await tracker.listRelations(change.source)).filter(
        (r) => r.issue.nativeId === change.target.nativeId,
      );
      const same = pair.find((r) => r.type === change.type);
      if (change.op === "add") {
        if (same) await tracker.removeRelation(same, change.source);
      } else if (!same) {
        if (tracker.oneRelationPerPair && pair.length > 0) {
          throw new ServiceError(
            409,
            `${change.source.identifier} now ${HELD[pair[0].type]} ${change.target.identifier}, and Linear keeps one ` +
              "relation for each pair. Remove that relation first, then undo again.",
          );
        }
        await tracker.addRelation(change.type, change.source, change.target);
      }
      continue;
    }
    if (!tracker.links) continue;
    const now = (await tracker.links.list(issueId)).find((l) => l.id === change.linkId || sameUrl(l.url, change.url));
    // Undo of a later removal attaches the link under a new id, so the title counts as well.
    if (now && now.id !== change.linkId && now.title !== change.title) {
      // An earlier try of this undo may already have put the card's own old link back.
      const restored = changes!.some(
        (c) => c.kind === "link" && c.op === "remove" && sameUrl(c.url, now.url) && c.title === now.title,
      );
      if (restored) continue;
      throw new ServiceError(409, `${change.url} was attached again with another title. Remove that link first, then undo again.`);
    }
    if (change.op === "add" && now) await tracker.links.remove(now.id);
    if (change.op === "remove" && !now) await tracker.links.add(issueId, { url: change.url, title: change.title });
  }
}

// docs/248-declared-issue-trackers req 11: a name that moved makes undo fail, for either issue.
function refuseRepointedName(registry: TrackerRegistry, issue: IssueEndpoint): void {
  const name = /^([^/#]+)#/.exec(issue.identifier)?.[1];
  const now = name ? registry.destinationForName(name) : undefined;
  if (now?.key && now.key.toLowerCase() !== issue.key.toLowerCase()) {
    throw new ServiceError(
      409,
      `\`${name}\` now points at \`${now.key}\`, but this write linked an issue of \`${issue.key}\`. ` +
        "Undo it before you re-point the declaration, or reverse the change by hand.",
    );
  }
}

/** A failed read is reported beside the issue, so the issue itself stays readable. */
export async function readLinks(
  registry: TrackerRegistry,
  tracker: Tracker,
  issueId: string,
): Promise<{ relations?: IssueRelation[]; links?: IssueWebLink[]; relationsError?: string }> {
  try {
    const source = await tracker.getEndpoint(issueId);
    if (!source) return { relationsError: "the tracker no longer returns this issue" };
    const [relations, links] = await Promise.all([
      tracker.listRelations(source),
      tracker.links?.list(issueId),
    ]);
    return presentLinks(registry, tracker, relations, links);
  } catch (err) {
    return { relationsError: getErrorMessage(err) };
  }
}

export function presentLinks(
  registry: TrackerRegistry,
  tracker: Tracker,
  relations: TrackerRelation[],
  links: TrackerLink[] | undefined,
): { relations: IssueRelation[]; links?: IssueWebLink[] } {
  const kind = tracker.info().kind;
  return {
    relations: relations.flatMap((r) =>
      isWritable(r.type) ? [present(registry.destinations(), kind, r, r.type)] : [],
    ),
    ...(links ? { links: links.map(({ url, title }) => ({ url, title })) } : {}),
  };
}

function present(
  destinations: TrackerDestination[],
  kind: TrackerInfo["kind"],
  relation: TrackerRelation,
  type: IssueRelationType,
): IssueRelation {
  const matches = destinations.filter(
    (d) => d.kind === kind && !isPluginFeedbackDestination(d) && d.key?.toLowerCase() === relation.issue.key.toLowerCase(),
  );
  const destination = matches.find((d) => d.name) ?? matches[0];
  const status = relation.status ? { status: relation.status } : {};
  if (!destination) return { type, identifier: relation.issue.identifier, ...status, declared: false };
  return {
    type,
    identifier: formatIssueReference({
      trackerName: destination.name,
      kind,
      key: destination.key,
      issueId: relation.issue.issueId,
    }),
    ...status,
    declared: true,
    title: relation.title,
    url: relation.url,
  };
}
