import type {
  TrackerId,
  TrackerInfo,
  TrackerIssue,
  TrackerComment,
  IssueLabel,
  IssueEndpoint,
  IssueRelationType,
  IssuePriority,
  IssuePriorityLevel,
} from "../../../shared/types.js";
import { formatIssueReference } from "../../../shared/issue-ref.js";
import { linearTrackerId } from "../../../shared/tracker-id.js";
import { parseRetryAfterSeconds, waitPhrase } from "../throttle.js";
import {
  LIST_ISSUES_CEILING,
  LIST_READ_DEADLINE_MS,
  PAGED_READ_CEILING,
  TrackerPermissionError,
  TrackerResolutionError,
  requireWholeRead,
  type IssueListing,
  type ListIssuesOptions,
  type RecentChange,
  type RecentChanges,
  type RecentComments,
  type SetAssigneeOptions,
  type Tracker,
  type TrackerIssueView,
  type TrackerLink,
  type TrackerLinks,
  type TrackerRelation,
  type TrackerAccount,
} from "../tracker.js";

const LINEAR_STATE_TYPES = new Set([
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
]);

export const LINEAR_GRAPHQL_ENDPOINT = "https://api.linear.app/graphql";

export type FetchImpl = typeof fetch;

// Avoid exposing issue titles in URLs copied to committed artifacts.
export function stripLinearUrlSlug(url: string): string {
  const match = /^(https?:\/\/linear\.app\/[^/]+\/issue\/[A-Za-z]+-\d+)(?:\/.*)?$/i.exec(url);
  return match ? match[1] : url;
}

export interface LinearTrackerConfig {
  token: string | null;
  teamKey: string | null;
  name?: string;
  label?: string;
  fetchImpl?: FetchImpl;
}

function mapLinearPriority(priority: number, label?: string): IssuePriority {
  const byNumber: Record<number, { level: IssuePriorityLevel; sortOrder: number; label: string }> = {
    1: { level: "urgent", sortOrder: 0, label: "Urgent" },
    2: { level: "high", sortOrder: 1, label: "High" },
    3: { level: "medium", sortOrder: 2, label: "Medium" },
    4: { level: "low", sortOrder: 3, label: "Low" },
    0: { level: "none", sortOrder: 4, label: "No priority" },
  };
  const mapped = byNumber[priority] ?? byNumber[0];
  return { ...mapped, label: label?.trim() || mapped.label };
}

interface LinearStateNode {
  id: string;
  name: string;
  type?: string | null;
  color?: string | null;
  position?: number | null;
}

const LINEAR_PRIORITY_BY_LEVEL: Record<IssuePriorityLevel, number> = {
  urgent: 1,
  high: 2,
  medium: 3,
  low: 4,
  none: 0,
};

interface LinearIssueNode {
  id: string;
  identifier: string;
  title: string;
  url: string;
  description?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
  priority: number;
  priorityLabel?: string | null;
  parent?: { id: string; identifier: string } | null;
  labels?: { nodes: { name: string; color?: string | null }[] } | null;
  state?: { name: string; type?: string; color?: string } | null;
  assignee?: { id?: string | null; name?: string | null; displayName?: string | null; avatarUrl?: string | null } | null;
  team?: { key?: string | null; states?: { nodes: LinearStateNode[] } | null } | null;
}

function toTrackerIssue(node: LinearIssueNode, formatRef: (key: string) => string): TrackerIssue {
  const assigneeName = node.assignee?.displayName ?? node.assignee?.name ?? undefined;
  const labels: IssueLabel[] = (node.labels?.nodes ?? [])
    .filter((l) => Boolean(l.name))
    .map((l) => ({ name: l.name, ...(l.color ? { color: l.color } : {}) }));
  const states = node.team?.states?.nodes
    ?.slice()
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((s) => ({ name: s.name, ...(s.type ? { type: s.type } : {}), ...(s.color ? { color: s.color } : {}) }));
  return {
    id: node.id,
    identifier: formatRef(node.identifier),
    title: node.title,
    url: stripLinearUrlSlug(node.url),
    ...(node.description ? { description: node.description } : {}),
    ...(node.parent ? { parentId: node.parent.id, parentIdentifier: formatRef(node.parent.identifier) } : {}),
    ...(node.updatedAt ? { updatedAt: node.updatedAt } : {}),
    ...(node.createdAt ? { createdAt: node.createdAt } : {}),
    priority: mapLinearPriority(node.priority, node.priorityLabel ?? undefined),
    ...(labels.length > 0 ? { labels } : {}),
    ...(node.state
      ? {
          status: {
            name: node.state.name,
            ...(node.state.type ? { type: node.state.type } : {}),
            ...(node.state.color ? { color: node.state.color } : {}),
          },
        }
      : {}),
    ...(assigneeName
      ? { assignee: { name: assigneeName, ...(node.assignee?.avatarUrl ? { avatarUrl: node.assignee.avatarUrl } : {}) } }
      : {}),
    ...(node.assignee?.id ? { assigneeId: node.assignee.id } : {}),
    ...(states && states.length > 0 ? { availableStatuses: states } : {}),
  };
}

interface LinearRelatedIssueNode {
  id: string;
  identifier: string;
  title: string;
  url: string;
  state?: { name: string; type?: string | null } | null;
  team?: { key?: string | null } | null;
}

interface LinearRelationNode {
  id: string;
  type: string;
  other: LinearRelatedIssueNode;
}

const RELATED_ISSUE_FIELDS = "id identifier title url state { name type } team { key }";

const relationFields = (other: "relatedIssue" | "issue"): string =>
  `id type other: ${other} { ${RELATED_ISSUE_FIELDS} }`;

const LINK_FIELDS = "id url title";

// Linear stores "A blocks B" once, on A; B reads it back as an inverse relation.
function toTrackerRelation(node: LinearRelationNode, inverse: boolean): TrackerRelation {
  const { other } = node;
  const type =
    node.type === "blocks"
      ? inverse
        ? "blocked_by"
        : "blocks"
      : node.type === "related" || node.type === "duplicate"
        ? node.type
        : "similar";
  return {
    type,
    relationId: node.id,
    issue: {
      key: other.team?.key ?? other.identifier.replace(/-\d+$/, ""),
      issueId: other.identifier,
      nativeId: other.id,
      identifier: other.identifier,
    },
    title: other.title,
    url: stripLinearUrlSlug(other.url),
    ...(other.state
      ? { status: { name: other.state.name, ...(other.state.type ? { type: other.state.type } : {}) } }
      : {}),
  };
}

interface LinearUserNode {
  id: string;
  name: string;
  displayName: string;
  email?: string | null;
}

interface LinearCommentNode {
  id: string;
  body: string;
  url?: string | null;
  createdAt?: string | null;
  user?: { id?: string | null; name?: string | null; displayName?: string | null; avatarUrl?: string | null } | null;
}

const COMMENT_FIELDS = `
  id
  body
  url
  createdAt
  user { id name displayName avatarUrl }
`;

function toTrackerComment(node: LinearCommentNode): TrackerComment {
  const authorName = node.user?.displayName ?? node.user?.name ?? undefined;
  return {
    id: node.id,
    body: node.body,
    ...(node.url ? { url: node.url } : {}),
    ...(node.createdAt ? { createdAt: node.createdAt } : {}),
    ...(authorName
      ? {
          author: {
            name: authorName,
            ...(node.user?.id ? { id: node.user.id } : {}),
            ...(node.user?.avatarUrl ? { avatarUrl: node.user.avatarUrl } : {}),
          },
        }
      : {}),
  };
}

const ISSUE_FIELDS = `
  id
  identifier
  title
  url
  description
  updatedAt
  createdAt
  priority
  priorityLabel
  parent { id identifier }
  labels { nodes { name color } }
  state { name type color }
  assignee { id name displayName avatarUrl }
`;

const ISSUE_FIELDS_WITH_STATES = `
  ${ISSUE_FIELDS}
  team { key states(first: 100) { nodes { id name type position color } } }
`;

interface LinearGraphqlError {
  message: string;
  extensions?: { code?: string | null } | null;
}

function isRateLimitedError(err: LinearGraphqlError): boolean {
  return (err.extensions?.code ?? "").toUpperCase() === "RATELIMITED";
}

function isLinearRateLimited(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { errors?: LinearGraphqlError[] };
    return (parsed.errors ?? []).some(isRateLimitedError);
  } catch {
    return false;
  }
}

/** Linear answered, but refused the query itself; a smaller query can still work. */
class LinearQueryError extends Error {}

// Linear refills the limit at a constant rate, so a request works again long before the hour in Retry-After.
const MAX_RATE_LIMIT_WAIT_SECONDS = 120;

function rateLimitMessage(status: number, retryAfterSeconds: number | null): string {
  return (
    `Linear is rate-limiting requests (${status}) — not an auth or access failure, so re-connecting the ` +
    `API key or checking the declared team will not help. The limit refills all the time: wait ` +
    `${waitPhrase(Math.min(retryAfterSeconds || MAX_RATE_LIMIT_WAIT_SECONDS, MAX_RATE_LIMIT_WAIT_SECONDS))} and retry.`
  );
}

async function linearGraphql<T>(
  token: string,
  query: string,
  variables: Record<string, unknown>,
  fetchImpl: FetchImpl,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(LINEAR_GRAPHQL_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Personal API keys use the raw key; Bearer is for OAuth tokens.
        Authorization: token,
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch (err) {
    throw new Error(`Linear request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (res.status === 429) {
    throw new Error(rateLimitMessage(res.status, parseRetryAfterSeconds(res)));
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error("Linear rejected the API token (401/403). Re-connect Linear with a valid API key.");
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (isLinearRateLimited(text)) {
      throw new Error(rateLimitMessage(res.status, parseRetryAfterSeconds(res)));
    }
    const message = `Linear API returned ${res.status}`;
    throw res.status === 400 ? new LinearQueryError(message) : new Error(message);
  }
  const body = (await res.json()) as { data?: T; errors?: LinearGraphqlError[] };
  if (body.errors && body.errors.length > 0) {
    if (body.errors.some(isRateLimitedError)) {
      throw new Error(rateLimitMessage(res.status, parseRetryAfterSeconds(res)));
    }
    throw new LinearQueryError(`Linear GraphQL error: ${body.errors.map((e) => e.message).join("; ")}`);
  }
  if (!body.data) {
    throw new Error("Linear GraphQL response had no data");
  }
  return body.data;
}

interface LinearConnection<T> {
  nodes: T[];
  pageInfo?: { hasNextPage?: boolean | null; endCursor?: string | null } | null;
}

const PAGE_INFO = "pageInfo { hasNextPage endCursor }";

interface LinearActorNode {
  id: string;
  name?: string | null;
  displayName?: string | null;
}

interface LinearHistoryNode {
  id: string;
  createdAt: string;
  updatedAt: string;
  actor?: LinearActorNode | null;
  /** Set when an integration or an automation made the change. */
  botActor?: { type: string } | null;
  fromState?: { name: string } | null;
  toState?: { name: string } | null;
  addedLabels?: { name: string }[] | null;
  removedLabels?: { name: string }[] | null;
}

interface LinearChangedIssueNode {
  id: string;
  identifier: string;
  createdAt: string;
  updatedAt: string;
  creator?: LinearActorNode | null;
  state?: { name: string } | null;
  labels?: { nodes: { name: string }[] } | null;
  history: LinearConnection<LinearHistoryNode>;
}

const HISTORY_FIELDS = `
  id createdAt updatedAt
  actor { id name displayName }
  botActor { type }
  fromState { name }
  toState { name }
  addedLabels { name }
  removedLabels { name }
`;

async function collectLinearPages<T>(
  fetchPage: (after: string | null) => Promise<LinearConnection<T> | null>,
  maxItems: number,
  deadline = Infinity,
): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await fetchPage(after);
    if (!page) return { items, complete: true };
    items.push(...page.nodes);
    const next = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
    if (!next) return { items, complete: true };
    if (items.length >= maxItems || Date.now() >= deadline) return { items, complete: false };
    after = next;
  }
}

export async function listLinearTeams(
  token: string,
  fetchImpl: FetchImpl = fetch,
): Promise<{ id: string; key: string; name: string }[]> {
  const data = await linearGraphql<{ teams: { nodes: { id: string; key: string; name: string }[] } }>(
    token,
    `query Teams { teams(first: 100) { nodes { id key name } } }`,
    {},
    fetchImpl,
  );
  return data.teams.nodes;
}

export class LinearTracker implements Tracker {
  readonly id: TrackerId;
  readonly label: string;
  readonly oneRelationPerPair = true;
  readonly links: TrackerLinks = {
    list: (issueId) => this.listLinks(issueId),
    add: (issueId, link) => this.addLink(issueId, link),
    remove: (linkId) => this.removeLink(linkId),
  };

  private token: string | null;
  private teamKey: string | null;
  private refName: string | undefined;
  private fetchImpl: FetchImpl;
  private teamId: string | null = null;
  /** Issues this instance has read and found in its own team, so one command does not look an id up twice. */
  private ownIssues = new Map<string, { id: string; identifier: string; states?: LinearStateNode[] }>();

  constructor(config: LinearTrackerConfig) {
    this.token = config.token;
    this.teamKey = config.teamKey ? config.teamKey.toUpperCase() : null;
    this.refName = config.name;
    this.id = this.teamKey ? linearTrackerId(this.teamKey) : "linear";
    this.label = config.label ?? config.name ?? "Linear";
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  isConfigured(): boolean {
    return Boolean(this.token && this.teamKey);
  }

  info(): TrackerInfo {
    return {
      id: this.id,
      label: this.label,
      configured: this.isConfigured(),
      kind: "linear",
      ...(this.refName ? { name: this.refName } : {}),
      ...(this.teamKey ? { binding: { key: this.teamKey, name: this.teamKey } } : {}),
    };
  }

  private formatRef = (key: string): string =>
    formatIssueReference({
      trackerName: this.refName,
      kind: "linear",
      ...(this.teamKey ? { key: this.teamKey } : {}),
      issueId: key,
    });

  private async resolveTeamId(): Promise<string> {
    if (this.teamId) return this.teamId;
    if (!this.token || !this.teamKey) {
      throw new Error("Linear is not configured (missing token or declared team)");
    }
    const data = await this.gql<{ teams: { nodes: { id: string; key: string }[] } }>(
      `query TeamByKey($key: String!) { teams(filter: { key: { eq: $key } }, first: 2) { nodes { id key } } }`,
      { key: this.teamKey },
    );
    const match = data.teams.nodes.find((t) => t.key.toUpperCase() === this.teamKey);
    if (!match) {
      throw new Error(
        `Linear has no team \`${this.teamKey}\` reachable with the connected credential — the team ` +
          `either does not exist or is outside the token's workspace. Check the \`team:\` in this ` +
          `repository's shipit.yaml and the Linear token in ShipIt settings.`,
      );
    }
    this.teamId = match.id;
    return match.id;
  }

  async listIssues(options?: ListIssuesOptions): Promise<IssueListing> {
    if (!this.token || !this.teamKey) {
      throw new Error("Linear is not configured (missing token or declared team)");
    }
    const teamId = await this.resolveTeamId();
    const excludedTypes = options?.includeDone ? ["canceled"] : ["completed", "canceled"];
    const { items, complete } = await collectLinearPages<LinearIssueNode>(async (after) => {
      const data = await this.gql<{ team: { issues: LinearConnection<LinearIssueNode> } | null }>(
        `query TeamIssues($teamId: String!, $excludedTypes: [String!]!, $after: String) {
          team(id: $teamId) {
            issues(
              first: 100
              after: $after
              orderBy: updatedAt
              filter: { state: { type: { nin: $excludedTypes } } }
            ) {
              nodes { ${ISSUE_FIELDS} }
              ${PAGE_INFO}
            }
          }
        }`,
        { teamId, excludedTypes, after },
      );
      return data.team?.issues ?? null;
    }, options?.maxItems ?? LIST_ISSUES_CEILING, Date.now() + LIST_READ_DEADLINE_MS);
    const issues = items
      .map((n) => toTrackerIssue(n, this.formatRef))
      // Stable sort: most recently updated first within a priority, so a limit keeps the active issues.
      .sort((a, b) => a.priority.sortOrder - b.priority.sortOrder);
    return { issues, complete };
  }

  async getIssue(id: string): Promise<TrackerIssue | null> {
    if (!this.token) {
      throw new Error("Linear is not configured (missing token)");
    }
    const data = await linearGraphql<{ issue: LinearIssueNode | null }>(
      this.token,
      `query Issue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS_WITH_STATES} } }`,
      { id },
      this.fetchImpl,
    );
    if (!data.issue) return null;
    this.assertOwnTeam(id, data.issue.team?.key ?? null);
    this.ownIssues.set(id, {
      id: data.issue.id,
      identifier: data.issue.identifier,
      ...(data.issue.team?.states ? { states: data.issue.team.states.nodes } : {}),
    });
    return toTrackerIssue(data.issue, this.formatRef);
  }

  async viewIssue(id: string, want: { comments: boolean }): Promise<TrackerIssueView | null> {
    type ViewNode = LinearIssueNode & {
      relations: LinearConnection<LinearRelationNode>;
      inverseRelations: LinearConnection<LinearRelationNode>;
      attachments: LinearConnection<TrackerLink>;
      comments?: LinearConnection<LinearCommentNode>;
    };
    let node: ViewNode | null;
    try {
      const data = await this.gql<{ issue: ViewNode | null }>(
        // Pages of 50: Linear rejects a query above 10,000 points, and each page multiplies its fields.
        `query IssueView($id: String!) {
          issue(id: $id) {
            ${ISSUE_FIELDS_WITH_STATES}
            relations(first: 50) { nodes { ${relationFields("relatedIssue")} } ${PAGE_INFO} }
            inverseRelations(first: 50) { nodes { ${relationFields("issue")} } ${PAGE_INFO} }
            attachments(first: 50) { nodes { ${LINK_FIELDS} } ${PAGE_INFO} }
            ${want.comments ? `comments(first: 50) { nodes { ${COMMENT_FIELDS} } ${PAGE_INFO} }` : ""}
          }
        }`,
        { id },
      );
      node = data.issue;
    } catch (err) {
      if (!(err instanceof LinearQueryError)) throw err;
      // The issue must stay readable when only its relations or links are refused.
      const issue = await this.getIssue(id);
      return issue && { issue, relations: [], links: [], linksError: err.message };
    }
    if (!node) return null;
    this.assertOwnTeam(id, node.team?.key ?? null);
    const { relations: own, inverseRelations, attachments, comments: thread } = node;
    const issue = toTrackerIssue(node, this.formatRef);
    const comments = thread ? { comments: await this.listComments(id, thread) } : {};
    try {
      const [relations, links] = await Promise.all([
        this.readRelations(node.id, issue.identifier, { own, inverse: inverseRelations }),
        this.listLinks(id, attachments),
      ]);
      return { issue, relations, links, ...comments };
    } catch (err) {
      return { issue, relations: [], links: [], ...comments, linksError: err instanceof Error ? err.message : String(err) };
    }
  }

  async listStatuses(): Promise<{ name: string; type?: string; color?: string }[]> {
    if (!this.token || !this.teamKey) {
      throw new Error("Linear is not configured (missing token or declared team)");
    }
    const teamId = await this.resolveTeamId();
    const data = await this.gql<{ team: { states: { nodes: LinearStateNode[] } } | null }>(
      `query TeamStates($teamId: String!) {
        team(id: $teamId) { states(first: 100) { nodes { id name type position color } } }
      }`,
      { teamId },
    );
    return (data.team?.states.nodes ?? [])
      .slice()
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map((s) => ({ name: s.name, ...(s.type ? { type: s.type } : {}), ...(s.color ? { color: s.color } : {}) }));
  }

  async listLabels(): Promise<IssueLabel[]> {
    if (!this.token) {
      throw new Error("Linear is not configured (missing token)");
    }
    const nodes = await this.pagedLabels<{ name: string; color?: string | null }>("IssueLabels", "name color");
    return nodes
      .filter((l) => Boolean(l.name))
      .map((l) => ({ name: l.name, ...(l.color ? { color: l.color } : {}) }));
  }

  async listComments(id: string, first?: LinearConnection<LinearCommentNode>): Promise<TrackerComment[]> {
    if (!this.token) {
      throw new Error("Linear is not configured (missing token)");
    }
    const read = await collectLinearPages<LinearCommentNode>(async (after) => {
      if (first && after === null) return first;
      const data = await this.gql<{
        issue: { team?: { key?: string | null } | null; comments: LinearConnection<LinearCommentNode> } | null;
      }>(
        `query IssueComments($id: String!, $after: String) {
          issue(id: $id) {
            team { key }
            comments(first: 100, after: $after) { nodes { ${COMMENT_FIELDS} } ${PAGE_INFO} }
          }
        }`,
        { id, after },
      );
      if (!data.issue) return null;
      this.assertOwnTeam(id, data.issue.team?.key ?? null);
      return data.issue.comments;
    }, PAGED_READ_CEILING);
    return requireWholeRead(read, `The comment thread of ${id}`).map(toTrackerComment);
  }

  async getEndpoint(id: string): Promise<IssueEndpoint | null> {
    const known = this.ownIssues.get(id);
    if (known && this.teamKey) return this.endpointOf(known, this.teamKey);
    const data = await this.gql<{
      issue: { id: string; identifier: string; team?: { key?: string | null } | null } | null;
    }>(`query IssueEndpoint($id: String!) { issue(id: $id) { id identifier team { key } } }`, { id });
    if (!data.issue) return null;
    const key = data.issue.team?.key ?? null;
    this.assertOwnTeam(id, key);
    this.ownIssues.set(id, { id: data.issue.id, identifier: data.issue.identifier });
    return this.endpointOf(data.issue, key ?? "");
  }

  private endpointOf(issue: { id: string; identifier: string }, key: string): IssueEndpoint {
    return { key, issueId: issue.identifier, nativeId: issue.id, identifier: this.formatRef(issue.identifier) };
  }

  listRelations(issue: IssueEndpoint): Promise<TrackerRelation[]> {
    return this.readRelations(issue.nativeId, issue.identifier);
  }

  private async readRelations(
    nativeId: string,
    identifier: string,
    first?: { own: LinearConnection<LinearRelationNode>; inverse: LinearConnection<LinearRelationNode> },
  ): Promise<TrackerRelation[]> {
    const read = async (
      field: "relations" | "inverseRelations",
      other: "relatedIssue" | "issue",
      firstPage?: LinearConnection<LinearRelationNode>,
    ) => {
      const pages = await collectLinearPages<LinearRelationNode>(async (after) => {
        if (firstPage && after === null) return firstPage;
        const data = await this.gql<{ issue: { connection: LinearConnection<LinearRelationNode> } | null }>(
          `query Issue_${field}($id: String!, $after: String) {
            issue(id: $id) {
              connection: ${field}(first: 100, after: $after) {
                nodes { ${relationFields(other)} }
                ${PAGE_INFO}
              }
            }
          }`,
          { id: nativeId, after },
        );
        return data.issue?.connection ?? null;
      }, PAGED_READ_CEILING);
      return requireWholeRead(pages, `The relation list of ${identifier}`);
    };
    const [own, inverse] = await Promise.all([
      read("relations", "relatedIssue", first?.own),
      read("inverseRelations", "issue", first?.inverse),
    ]);
    return [
      ...own.map((node) => toTrackerRelation(node, false)),
      ...inverse.map((node) => toTrackerRelation(node, true)),
    ];
  }

  async addRelation(type: IssueRelationType, source: IssueEndpoint, target: IssueEndpoint): Promise<void> {
    const [from, to] = type === "blocked_by" ? [target, source] : [source, target];
    const data = await this.gql<{ issueRelationCreate: { success: boolean } }>(
      `mutation RelationCreate($input: IssueRelationCreateInput!) {
        issueRelationCreate(input: $input) { success }
      }`,
      {
        input: {
          issueId: from.nativeId,
          relatedIssueId: to.nativeId,
          type: type === "related" ? "related" : "blocks",
        },
      },
    );
    if (!data.issueRelationCreate.success) throw new Error("Linear rejected the relation");
  }

  async removeRelation(relation: TrackerRelation): Promise<void> {
    if (!relation.relationId) throw new Error("This Linear relation has no id");
    const data = await this.gql<{ issueRelationDelete: { success: boolean } }>(
      `mutation RelationDelete($id: String!) { issueRelationDelete(id: $id) { success } }`,
      { id: relation.relationId },
    );
    if (!data.issueRelationDelete.success) throw new Error("Linear rejected the relation delete");
  }

  private async listLinks(id: string, first?: LinearConnection<TrackerLink>): Promise<TrackerLink[]> {
    const read = await collectLinearPages<TrackerLink>(async (after) => {
      if (first && after === null) return first;
      const data = await this.gql<{
        issue: { team?: { key?: string | null } | null; attachments: LinearConnection<TrackerLink> } | null;
      }>(
        `query IssueLinks($id: String!, $after: String) {
          issue(id: $id) {
            team { key }
            attachments(first: 100, after: $after) { nodes { ${LINK_FIELDS} } ${PAGE_INFO} }
          }
        }`,
        { id, after },
      );
      if (!data.issue) return null;
      this.assertOwnTeam(id, data.issue.team?.key ?? null);
      return data.issue.attachments;
    }, PAGED_READ_CEILING);
    return requireWholeRead(read, `The link list of ${id}`);
  }

  // attachmentLinkURL, not attachmentCreate: the user chose to let Linear's integrations enrich a link.
  private async addLink(id: string, link: { url: string; title: string }): Promise<TrackerLink> {
    const issueId = await this.resolveUuid(id);
    const data = await this.gql<{ attachmentLinkURL: { success: boolean; attachment: TrackerLink | null } }>(
      `mutation LinkUrl($issueId: String!, $url: String!, $title: String!) {
        attachmentLinkURL(issueId: $issueId, url: $url, title: $title) {
          success
          attachment { id url title }
        }
      }`,
      { issueId, url: link.url, title: link.title },
    );
    const attachment = data.attachmentLinkURL.attachment;
    if (!data.attachmentLinkURL.success || !attachment) throw new Error("Linear rejected the web link");
    return attachment;
  }

  private async removeLink(linkId: string): Promise<void> {
    const data = await this.gql<{ attachmentDelete: { success: boolean } }>(
      `mutation LinkDelete($id: String!) { attachmentDelete(id: $id) { success } }`,
      { id: linkId },
    );
    if (!data.attachmentDelete.success) throw new Error("Linear rejected the web link delete");
  }

  async listCommentsSince(since: string): Promise<RecentComments> {
    if (!this.token || !this.teamKey) {
      throw new Error("Linear is not configured (missing token or declared team)");
    }
    // Linear answers an unknown team with an empty list; this names the problem instead.
    await this.resolveTeamId();
    type Node = LinearCommentNode & { issue?: { identifier: string } | null };
    const readUntil = (until: string | null) => collectLinearPages<Node>(async (after) => {
      const data = await this.gql<{ comments: LinearConnection<Node> }>(
        `query RecentComments($filter: CommentFilter!, $after: String) {
          comments(first: 100, after: $after, filter: $filter) {
            nodes { ${COMMENT_FIELDS} issue { identifier } } ${PAGE_INFO}
          }
        }`,
        {
          filter: {
            createdAt: { gte: since, ...(until ? { lte: until } : {}) },
            issue: { team: { key: { eq: this.teamKey } } },
          },
          after,
        },
      );
      return data.comments;
    }, PAGED_READ_CEILING);
    // Newest first, so past the ceiling it goes on from the oldest one read. The caller drops repeats by id.
    const nodes: Node[] = [];
    let until: string | null = null;
    for (;;) {
      const read = await readUntil(until);
      nodes.push(...read.items);
      if (read.complete) break;
      const oldest = read.items.at(-1)?.createdAt ?? null;
      if (!oldest || oldest === until) throw new Error("Linear's comment list did not end, so ShipIt used none of it.");
      until = oldest;
    }
    return {
      comments: nodes.flatMap((node) =>
        node.issue
          ? [{
              issueId: node.issue.identifier.toUpperCase(),
              identifier: this.formatRef(node.issue.identifier),
              comment: toTrackerComment(node),
            }]
          : [],
      ),
      readThrough: nodes.map((node) => node.createdAt ?? "").sort().at(-1) || null,
    };
  }

  async listChangesSince(since: string, want: { labels: boolean; statuses: boolean }): Promise<RecentChanges> {
    if (!this.token || !this.teamKey) {
      throw new Error("Linear is not configured (missing token or declared team)");
    }
    await this.resolveTeamId();
    const from = Date.parse(since);
    const { items: issues } = await collectLinearPages<LinearChangedIssueNode>(async (after) => {
      const data = await this.gql<{ issues: LinearConnection<LinearChangedIssueNode> }>(
        `query RecentChanges($filter: IssueFilter!, $after: String) {
          issues(first: 25, after: $after, filter: $filter) {
            nodes {
              id identifier createdAt updatedAt
              creator { id name displayName }
              state { name }
              labels { nodes { name } }
              history(first: 20) { nodes { ${HISTORY_FIELDS} } ${PAGE_INFO} }
            }
            ${PAGE_INFO}
          }
        }`,
        { filter: { updatedAt: { gte: since }, team: { key: { eq: this.teamKey } } }, after },
      );
      return data.issues;
    }, Infinity);

    const changes: RecentChange[] = [];
    for (const issue of issues) {
      const history = await this.historyBackTo(issue, from);
      const add = (id: string, event: RecentChange["event"], user: LinearActorNode | null | undefined, createdAt: string): void => {
        if (!(event.kind === "label" ? want.labels : want.statuses)) return;
        changes.push({
          id,
          issueId: issue.identifier.toUpperCase(),
          identifier: this.formatRef(issue.identifier),
          event,
          actor: user ? { id: user.id, name: user.displayName ?? user.name ?? user.id } : null,
          createdAt,
        });
      };
      for (const entry of history) {
        const actor = entry.botActor ? null : entry.actor;
        for (const [change, labels] of [["added", entry.addedLabels], ["removed", entry.removedLabels]] as const) {
          // Linear adds what follows shortly to the entry it already has, so the id names the change too.
          for (const { name } of labels ?? []) {
            add(`${entry.id}:${change}:${name}`, { kind: "label", label: name, change }, actor, entry.createdAt);
          }
        }
        if (entry.toState) add(`${entry.id}:${entry.toState.name}`, { kind: "status", status: entry.toState.name }, actor, entry.createdAt);
      }
      if (Date.parse(issue.createdAt) < from) continue;
      // The label and status it was created with: those it has now, less what its history changed since.
      const added = new Set(history.flatMap((entry) => (entry.addedLabels ?? []).map((l) => l.name)));
      const original = new Set([
        ...(issue.labels?.nodes ?? []).map((l) => l.name),
        ...history.flatMap((entry) => (entry.removedLabels ?? []).map((l) => l.name)),
      ].filter((name) => !added.has(name)));
      for (const name of original) {
        add(`created:${issue.id}:${name}`, { kind: "label", label: name, change: "added" }, issue.creator, issue.createdAt);
      }
      const oldestMove = history.filter((entry) => entry.fromState).at(-1);
      const status = oldestMove?.fromState?.name ?? issue.state?.name;
      if (status) add(`created:${issue.id}`, { kind: "status", status }, issue.creator, issue.createdAt);
    }
    return { changes, readThrough: issues.map((i) => i.updatedAt).sort().at(-1) ?? null };
  }

  /** Newest first. */
  private async historyBackTo(issue: LinearChangedIssueNode, from: number): Promise<LinearHistoryNode[]> {
    const nodes = [...issue.history.nodes];
    let page: LinearConnection<LinearHistoryNode> = issue.history;
    while (page.pageInfo?.hasNextPage && page.pageInfo.endCursor && Date.parse(page.nodes.at(-1)?.createdAt ?? "") >= from) {
      const data: { issue: { history: LinearConnection<LinearHistoryNode> } | null } = await this.gql(
        `query IssueHistory($id: String!, $after: String) {
          issue(id: $id) { history(first: 100, after: $after) { nodes { ${HISTORY_FIELDS} } ${PAGE_INFO} } }
        }`,
        { id: issue.id, after: page.pageInfo.endCursor },
      );
      if (!data.issue) break;
      page = data.issue.history;
      nodes.push(...page.nodes);
    }
    return nodes.filter((entry) => Date.parse(entry.updatedAt) >= from);
  }

  async resolveAccount(handle: string): Promise<TrackerAccount> {
    if (handle.trim().toLowerCase() === "me") {
      const { viewer } = await this.gql<{ viewer: { id: string; displayName?: string | null; name?: string | null } }>(
        `query ViewerAccount { viewer { id displayName name } }`,
        {},
      );
      return { id: viewer.id, name: viewer.displayName ?? viewer.name ?? viewer.id };
    }
    const user = await this.findUser(handle, "account");
    return { id: user.id, name: user.displayName || user.name };
  }

  // Labels are workspace-wide, so a large workspace holds more than one page.
  private async pagedLabels<T>(queryName: string, fields: string): Promise<T[]> {
    const read = await collectLinearPages<T>(async (after) => {
      const data = await this.gql<{ issueLabels: LinearConnection<T> }>(
        `query ${queryName}($after: String) { issueLabels(first: 250, after: $after) { nodes { ${fields} } ${PAGE_INFO} } }`,
        { after },
      );
      return data.issueLabels;
    }, PAGED_READ_CEILING);
    return requireWholeRead(read, "The workspace's label list");
  }

  // Linear resolves ids across teams; enforce the declared team before mutation.
  private async resolveUuid(id: string): Promise<string> {
    const known = this.ownIssues.get(id);
    if (known) return known.id;
    const data = await this.gql<{ issue: { id: string; identifier: string; team?: { key?: string | null } | null } | null }>(
      `query IssueId($id: String!) { issue(id: $id) { id identifier team { key } } }`,
      { id },
    );
    if (!data.issue) throw new Error(`Linear issue not found: ${id}`);
    this.assertOwnTeam(id, data.issue.team?.key ?? null);
    this.ownIssues.set(id, { id: data.issue.id, identifier: data.issue.identifier });
    return data.issue.id;
  }

  private assertOwnTeam(id: string, teamKey: string | null): void {
    if (!this.teamKey) return;
    if (teamKey?.toUpperCase() === this.teamKey) return;
    throw new Error(
      `Linear issue \`${id}\` belongs to team \`${teamKey ?? "unknown"}\`, not to \`${this.teamKey}\` — the ` +
        `tracker this operation named. ShipIt does not act on a destination other than the one named.`,
    );
  }

  async createIssue(input: {
    title: string;
    body: string;
    labels?: string[];
    priority?: string;
    parent?: string;
  }): Promise<TrackerIssue> {
    if (!this.teamKey) {
      throw new Error("Linear is not configured (missing declared team)");
    }
    const createInput: Record<string, unknown> = {
      teamId: await this.resolveTeamId(),
      title: input.title,
      description: input.body,
    };
    if (input.labels && input.labels.length > 0) {
      createInput.labelIds = await this.resolveLabelIds(input.labels);
    }
    if (input.priority !== undefined) {
      createInput.priority = resolveLinearPriority(input.priority);
    }
    if (input.parent !== undefined) {
      createInput.parentId = await this.resolveUuid(input.parent);
    }
    const data = await this.gql<{ issueCreate: { success: boolean; issue: LinearIssueNode | null } }>(
      `mutation IssueCreate($input: IssueCreateInput!) {
        issueCreate(input: $input) {
          success
          issue { ${ISSUE_FIELDS} }
        }
      }`,
      { input: createInput },
    );
    if (!data.issueCreate.success || !data.issueCreate.issue) {
      throw new Error("Linear rejected the issue create");
    }
    return toTrackerIssue(data.issueCreate.issue, this.formatRef);
  }

  async createLabel(input: { name: string; color?: string; description?: string }): Promise<IssueLabel & { id: string }> {
    if (!this.teamKey) {
      throw new Error("Linear is not configured (missing declared team)");
    }
    const labelInput: Record<string, unknown> = { teamId: await this.resolveTeamId(), name: input.name };
    if (input.color) labelInput.color = input.color.startsWith("#") ? input.color : `#${input.color}`;
    if (input.description) labelInput.description = input.description;
    const data = await this.gql<{ issueLabelCreate: { success: boolean; issueLabel: { id: string; name: string; color?: string | null } | null } }>(
      `mutation LabelCreate($input: IssueLabelCreateInput!) {
        issueLabelCreate(input: $input) {
          success
          issueLabel { id name color }
        }
      }`,
      { input: labelInput },
    );
    const label = data.issueLabelCreate.issueLabel;
    if (!data.issueLabelCreate.success || !label) {
      throw new Error("Linear rejected the label create");
    }
    return { id: label.id, name: label.name, ...(label.color ? { color: label.color } : {}) };
  }

  async findLabel(name: string): Promise<(IssueLabel & { id: string; description?: string }) | null> {
    if (!this.token) {
      throw new Error("Linear is not configured (missing token)");
    }
    const nodes = await this.pagedLabels<{
      id: string;
      name: string;
      color?: string | null;
      description?: string | null;
      team?: { key?: string | null } | null;
    }>("FindIssueLabels", "id name color description team { key }");
    const needle = name.trim().toLowerCase();
    const matches = nodes.filter((l) => l.name?.toLowerCase() === needle);
    if (matches.length === 0) return null;
    const found =
      matches.find((l) => l.team?.key?.toUpperCase() === this.teamKey) ??
      matches.find((l) => !l.team) ??
      matches[0];
    return {
      id: found.id,
      name: found.name,
      ...(found.color ? { color: found.color } : {}),
      ...(found.description ? { description: found.description } : {}),
    };
  }

  async updateLabel(
    id: string,
    patch: { name?: string; color?: string; description?: string },
  ): Promise<IssueLabel & { id: string; description?: string }> {
    // Labels without a team are shared across the workspace.
    const owner = await this.gql<{ issueLabel: { team: { key: string } | null } | null }>(
      `query LabelOwner($id: String!) { issueLabel(id: $id) { team { key } } }`,
      { id },
    );
    if (!owner.issueLabel) throw new Error(`Linear label not found: ${id}`);
    if (owner.issueLabel.team) this.assertOwnTeam(id, owner.issueLabel.team.key);
    const input: Record<string, unknown> = {};
    if (patch.name !== undefined) input.name = patch.name;
    if (patch.color !== undefined) input.color = patch.color.startsWith("#") ? patch.color : `#${patch.color}`;
    if (patch.description !== undefined) input.description = patch.description;
    const data = await this.gql<{
      issueLabelUpdate: {
        success: boolean;
        issueLabel: { id: string; name: string; color?: string | null; description?: string | null } | null;
      };
    }>(
      `mutation LabelUpdate($id: String!, $input: IssueLabelUpdateInput!) {
        issueLabelUpdate(id: $id, input: $input) {
          success
          issueLabel { id name color description }
        }
      }`,
      { id, input },
    );
    const label = data.issueLabelUpdate.issueLabel;
    if (!data.issueLabelUpdate.success || !label) {
      throw new Error("Linear rejected the label update");
    }
    return {
      id: label.id,
      name: label.name,
      ...(label.color ? { color: label.color } : {}),
      ...(label.description ? { description: label.description } : {}),
    };
  }

  async deleteUnusedLabel(id: string, name: string): Promise<void> {
    const data = await this.gql<{
      issueLabel: { team: { key: string } | null; issues: { nodes: { identifier: string }[] } } | null;
    }>(
      `query LabelUsage($id: String!) {
        issueLabel(id: $id) { team { key } issues(first: 1) { nodes { identifier } } }
      }`,
      { id },
    );
    if (!data.issueLabel) return;
    if (data.issueLabel.team) this.assertOwnTeam(id, data.issueLabel.team.key);
    const carrier = data.issueLabel.issues.nodes[0];
    if (carrier) {
      throw new Error(
        `Label "${name}" is now in use (e.g. on ${carrier.identifier}) — remove it from those issues before deleting it.`,
      );
    }
    const del = await this.gql<{ issueLabelDelete: { success: boolean } }>(
      `mutation LabelDelete($id: String!) { issueLabelDelete(id: $id) { success } }`,
      { id },
    );
    if (!del.issueLabelDelete.success) throw new Error("Linear rejected the label delete");
  }

  async addComment(id: string, body: string): Promise<TrackerComment> {
    const issueId = await this.resolveUuid(id);
    const data = await this.gql<{
      commentCreate: { success: boolean; comment: LinearCommentNode | null };
    }>(
      `mutation AddComment($issueId: String!, $body: String!) {
        commentCreate(input: { issueId: $issueId, body: $body }) {
          success
          comment { ${COMMENT_FIELDS} }
        }
      }`,
      { issueId, body },
    );
    const comment = data.commentCreate.comment;
    if (!data.commentCreate.success || !comment) {
      throw new Error("Linear rejected the comment");
    }
    return toTrackerComment(comment);
  }

  async deleteComment(commentId: string): Promise<void> {
    const owner = await this.gql<{ comment: { issue: { team: { key: string } | null } | null } | null }>(
      `query CommentTeam($id: String!) { comment(id: $id) { issue { team { key } } } }`,
      { id: commentId },
    );
    if (!owner.comment) return;
    this.assertOwnTeam(commentId, owner.comment.issue?.team?.key ?? null);
    const data = await this.gql<{ commentDelete: { success: boolean } }>(
      `mutation DeleteComment($id: String!) { commentDelete(id: $id) { success } }`,
      { id: commentId },
    );
    if (!data.commentDelete.success) throw new Error("Linear rejected the comment delete");
  }

  async updateComment(
    issueId: string,
    commentId: string,
    body: string,
  ): Promise<{ comment: TrackerComment; previousBody: string }> {
    const issueUuid = await this.resolveUuid(issueId);
    const data = await this.gql<{
      viewer: { id: string; displayName?: string | null; name?: string | null };
      comment: {
        id: string;
        body: string;
        user: { id: string; displayName?: string | null; name?: string | null } | null;
        issue: { id: string; identifier: string; team: { key: string } | null } | null;
      } | null;
    }>(
      `query CommentOwner($id: String!) {
        viewer { id displayName name }
        comment(id: $id) {
          id
          body
          user { id displayName name }
          issue { id identifier team { key } }
        }
      }`,
      { id: commentId },
    );
    const existing = data.comment;
    if (!existing) throw new Error(`Linear comment not found: ${commentId}`);
    this.assertOwnTeam(commentId, existing.issue?.team?.key ?? null);
    if (existing.issue?.id !== issueUuid) {
      const where = existing.issue ? ` — it is on ${existing.issue.identifier}.` : ".";
      throw new Error(
        `Comment ${commentId} is not on ${issueId}${where} A comment id is workspace-global, ` +
          `so the issue it belongs to is checked against the one named.`,
      );
    }
    if (existing.user?.id !== data.viewer.id) {
      const author = existing.user?.displayName ?? existing.user?.name ?? "someone else";
      const viewer = data.viewer.displayName ?? data.viewer.name ?? "the ShipIt workspace token";
      throw new TrackerPermissionError(
        `Comment ${commentId} on ${issueId} was written by ${author}, not by ${viewer} (the identity ` +
          `ShipIt writes as). ShipIt only edits its own comments — post a new comment instead of ` +
          `rewriting someone else's.`,
      );
    }
    const updated = await this.gql<{
      commentUpdate: { success: boolean; comment: LinearCommentNode | null };
    }>(
      `mutation UpdateComment($id: String!, $input: CommentUpdateInput!) {
        commentUpdate(id: $id, input: $input) {
          success
          comment { ${COMMENT_FIELDS} }
        }
      }`,
      { id: commentId, input: { body } },
    );
    const comment = updated.commentUpdate.comment;
    if (!updated.commentUpdate.success || !comment) {
      throw new Error("Linear rejected the comment update");
    }
    return { comment: toTrackerComment(comment), previousBody: existing.body };
  }

  async updateIssue(
    id: string,
    patch: { title?: string; description?: string; labels?: string[]; priority?: string; parent?: string | null },
  ): Promise<TrackerIssue> {
    const issueId = await this.resolveUuid(id);
    const input: Record<string, unknown> = {};
    if (patch.title !== undefined) input.title = patch.title;
    if (patch.description !== undefined) input.description = patch.description;
    if (patch.labels !== undefined) input.labelIds = await this.resolveLabelIds(patch.labels);
    if (patch.priority !== undefined) input.priority = resolveLinearPriority(patch.priority);
    if (patch.parent !== undefined) {
      input.parentId = patch.parent === null ? null : await this.resolveUuid(patch.parent);
    }
    return this.runIssueUpdate(issueId, input);
  }

  async setStatus(id: string, status: string): Promise<TrackerIssue> {
    const known = this.ownIssues.get(id);
    if (known?.states) return this.updateState(known.id, status, known.states);
    const issue = await this.gql<{ issue: (LinearIssueNode & { team?: { states?: { nodes: LinearStateNode[] } | null } | null }) | null }>(
      `query IssueStates($id: String!) {
        issue(id: $id) { id team { key states(first: 100) { nodes { id name type position } } } }
      }`,
      { id },
    );
    if (!issue.issue) throw new Error(`Linear issue not found: ${id}`);
    this.assertOwnTeam(id, issue.issue.team?.key ?? null);
    return this.updateState(issue.issue.id, status, issue.issue.team?.states?.nodes ?? []);
  }

  private updateState(issueUuid: string, status: string, states: LinearStateNode[]): Promise<TrackerIssue> {
    const ordered = states.slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    return this.runIssueUpdate(issueUuid, { stateId: resolveLinearStateId(status, ordered) });
  }

  async setAssignee(id: string, assignee: string | null, opts?: SetAssigneeOptions): Promise<TrackerIssue> {
    const issueId = await this.resolveUuid(id);
    let assigneeId: string | null;
    if (assignee === null) {
      assigneeId = null;
    } else if (opts?.raw) {
      assigneeId = assignee;
    } else {
      assigneeId = await this.resolveAssigneeId(assignee);
    }
    return this.runIssueUpdate(issueId, { assigneeId });
  }

  async viewerId(): Promise<string> {
    const data = await this.gql<{ viewer: { id: string } }>(`query Viewer { viewer { id } }`, {});
    return data.viewer.id;
  }

  addAssignee(id: string, assigneeId: string): Promise<TrackerIssue> {
    return this.replaceAssignee(id, undefined, assigneeId);
  }

  removeAssignee(id: string, assigneeId: string): Promise<TrackerIssue> {
    return this.replaceAssignee(id, assigneeId, null);
  }

  // Linear has no conditional write, so nothing may come between this read and the update.
  private async replaceAssignee(id: string, from: string | undefined, to: string | null): Promise<TrackerIssue> {
    const issue = await this.getIssue(id);
    if (!issue) throw new Error(`Linear issue not found: ${id}`);
    return issue.assigneeId === from ? this.runIssueUpdate(issue.id, { assigneeId: to }) : issue;
  }

  private async runIssueUpdate(issueId: string, input: Record<string, unknown>): Promise<TrackerIssue> {
    const data = await this.gql<{ issueUpdate: { success: boolean; issue: LinearIssueNode | null } }>(
      `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
          issue { ${ISSUE_FIELDS_WITH_STATES} }
        }
      }`,
      { id: issueId, input },
    );
    if (!data.issueUpdate.success || !data.issueUpdate.issue) {
      throw new Error("Linear rejected the issue update");
    }
    return toTrackerIssue(data.issueUpdate.issue, this.formatRef);
  }

  private async resolveLabelIds(names: string[]): Promise<string[]> {
    const available = await this.pagedLabels<{ id: string; name: string }>("IssueLabels", "id name");
    const ids: string[] = [];
    for (const raw of names) {
      const needle = raw.trim().toLowerCase();
      const matches = available.filter((l) => l.name.toLowerCase() === needle);
      if (matches.length === 1) {
        if (!ids.includes(matches[0].id)) ids.push(matches[0].id);
      } else if (matches.length === 0) {
        throw new TrackerResolutionError(
          `No Linear label matches "${raw}".`,
          "label",
          available.map((l) => l.name).slice(0, 50),
        );
      } else {
        throw new TrackerResolutionError(
          `"${raw}" is ambiguous — it matches multiple Linear labels.`,
          "label",
          matches.map((l) => l.name),
        );
      }
    }
    return ids;
  }

  private async resolveAssigneeId(assignee: string): Promise<string> {
    const handle = assignee.trim();
    if (handle.toLowerCase() === "me") {
      return this.viewerId();
    }
    return (await this.findUser(handle, "assignee")).id;
  }

  private async findUser(handle: string, kind: "assignee" | "account"): Promise<LinearUserNode> {
    const read = await collectLinearPages<LinearUserNode>(async (after) => {
      const data = await this.gql<{ users: LinearConnection<LinearUserNode> }>(
        `query Users($after: String) { users(first: 250, after: $after) { nodes { id name displayName email } ${PAGE_INFO} } }`,
        { after },
      );
      return data.users;
    }, PAGED_READ_CEILING);
    const users = requireWholeRead(read, "The workspace's user list");
    const needle = handle.trim().toLowerCase();
    const matches = users.filter(
      (u) =>
        u.displayName?.toLowerCase() === needle ||
        u.name?.toLowerCase() === needle ||
        u.email?.toLowerCase() === needle,
    );
    if (matches.length === 1) return matches[0];
    if (matches.length === 0) {
      throw new TrackerResolutionError(
        `No Linear user matches "${handle}".`,
        kind,
        users.map((u) => u.displayName || u.name).slice(0, 25),
      );
    }
    throw new TrackerResolutionError(
      `"${handle}" is ambiguous — it matches multiple Linear users.`,
      kind,
      matches.map((u) => `${u.displayName} <${u.email ?? u.name}>`),
    );
  }

  private gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    if (!this.token) throw new Error("Linear is not configured (missing token)");
    return linearGraphql<T>(this.token, query, variables, this.fetchImpl);
  }
}

// Callers sort states by board position; the first matching type wins.
export function resolveLinearStateId(status: string, states: LinearStateNode[]): string {
  const wanted = status.trim().toLowerCase();
  const byName = states.find((s) => s.name.toLowerCase() === wanted);
  if (byName) return byName.id;
  if (LINEAR_STATE_TYPES.has(wanted)) {
    const byType = states.find((s) => (s.type ?? "").toLowerCase() === wanted);
    if (byType) return byType.id;
  }
  throw new TrackerResolutionError(
    `Unknown status "${status}" for this Linear team.`,
    "status",
    states.map((s) => s.name),
  );
}

export function resolveLinearPriority(value: string): number {
  const wanted = value.trim().toLowerCase();
  if (wanted in LINEAR_PRIORITY_BY_LEVEL) {
    return LINEAR_PRIORITY_BY_LEVEL[wanted as IssuePriorityLevel];
  }
  if (wanted === "no priority") return LINEAR_PRIORITY_BY_LEVEL.none;
  throw new TrackerResolutionError(
    `Unknown priority "${value}" for Linear.`,
    "priority",
    ["urgent", "high", "medium", "low", "none"],
  );
}
