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
import { githubHeaders, parseGitHubError } from "../../github-api.js";
import { parseOwnerRepo } from "../../../shared/tracker-id.js";
import { formatIssueReference } from "../../../shared/issue-ref.js";
import { parseRetryAfterSeconds, secondsUntilEpoch, waitPhrase } from "../throttle.js";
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
  type TrackerRelation,
  type TrackerAccount,
} from "../tracker.js";

const GITHUB_PAGE_SIZE = 100;

const GITHUB_AVAILABLE_STATUSES: { name: string; type?: string; color?: string }[] = [
  { name: "Open", type: "started", color: "#3fb950" },
  { name: "Closed", type: "completed", color: "#8957e5" },
];

export type FetchImpl = typeof fetch;

export interface GitHubRepoRef {
  owner: string;
  repo: string;
}

export interface GitHubTrackerConfig {
  token: string | null;
  repo: GitHubRepoRef | null;
  fetchImpl?: FetchImpl;
  id?: TrackerId;
  name?: string;
  label?: string;
}

const PRIORITY_BY_LEVEL: Record<
  Exclude<IssuePriorityLevel, "none">,
  { sortOrder: number; label: string }
> = {
  urgent: { sortOrder: 0, label: "Urgent" },
  high: { sortOrder: 1, label: "High" },
  medium: { sortOrder: 2, label: "Medium" },
  low: { sortOrder: 3, label: "Low" },
};

const NO_PRIORITY: IssuePriority = { level: "none", sortOrder: 4, label: "No priority" };

export function mapGitHubPriority(labelNames: string[]): IssuePriority {
  let best: IssuePriorityLevel = "none";
  let bestSort = NO_PRIORITY.sortOrder;
  for (const raw of labelNames) {
    const level = labelToPriorityLevel(raw);
    if (!level) continue;
    const sort = PRIORITY_BY_LEVEL[level].sortOrder;
    if (sort < bestSort) {
      best = level;
      bestSort = sort;
    }
  }
  if (best === "none") return NO_PRIORITY;
  return { level: best, sortOrder: PRIORITY_BY_LEVEL[best].sortOrder, label: PRIORITY_BY_LEVEL[best].label };
}

function labelToPriorityLevel(label: string): Exclude<IssuePriorityLevel, "none"> | null {
  const v = label
    .toLowerCase()
    .replace(/^priority\s*[:/-]\s*/, "")
    .trim();
  if (/^(p0|urgent|critical|sev0|sev1)$/.test(v) || v === "urgent" || v === "critical") return "urgent";
  if (/^(p1|high)$/.test(v)) return "high";
  if (/^(p2|medium|med)$/.test(v)) return "medium";
  if (/^(p3|p4|low|minor)$/.test(v)) return "low";
  return null;
}

interface GitHubIssueNode {
  id: number;
  number: number;
  title: string;
  html_url: string;
  body?: string | null;
  state: string;
  labels?: (string | { name?: string | null; color?: string | null })[];
  assignee?: { login?: string | null; avatar_url?: string | null } | null;
  assignees?: { login?: string | null }[] | null;
  created_at?: string | null;
  pull_request?: unknown;
  repository_url?: string | null;
}

interface GitHubCommentNode {
  id: number;
  body?: string | null;
  html_url?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  user?: { id?: number | null; login?: string | null; avatar_url?: string | null } | null;
  issue_url?: string | null;
}

interface GitHubIssueEventNode {
  id: number;
  event: string;
  created_at: string;
  actor?: { id?: number | null; login?: string | null } | null;
  label?: { name?: string | null } | null;
  issue?: { number: number; pull_request?: unknown } | null;
}

interface GitHubNewIssueNode {
  number: number;
  created_at: string;
  user?: { id?: number | null; login?: string | null } | null;
  pull_request?: unknown;
}

const toActor = (user?: { id?: number | null; login?: string | null } | null): TrackerAccount | null =>
  user?.id ? { id: String(user.id), name: user.login ?? String(user.id) } : null;

function toRecentEvent(node: GitHubIssueEventNode): RecentChange["event"] | null {
  switch (node.event) {
    case "labeled":
      return node.label?.name ? { kind: "label", label: node.label.name, change: "added" } : null;
    case "unlabeled":
      return node.label?.name ? { kind: "label", label: node.label.name, change: "removed" } : null;
    case "closed":
      return { kind: "status", status: "Closed" };
    case "reopened":
      return { kind: "status", status: "Open" };
    default:
      return null;
  }
}

function issueNumberFromUrl(issueUrl?: string | null): string | null {
  const match = /\/issues\/(\d+)$/.exec(issueUrl ?? "");
  return match ? match[1] : null;
}

function toTrackerComment(node: GitHubCommentNode): TrackerComment {
  const login = node.user?.login ?? undefined;
  return {
    id: String(node.id),
    body: node.body ?? "",
    ...(node.html_url ? { url: node.html_url } : {}),
    ...(node.created_at ? { createdAt: node.created_at } : {}),
    ...(login
      ? { author: { name: login, ...(node.user?.id ? { id: String(node.user.id) } : {}), ...(node.user?.avatar_url ? { avatarUrl: node.user.avatar_url } : {}) } }
      : {}),
  };
}

function normalizeGitHubColor(color?: string | null): string | undefined {
  const v = (color ?? "").trim();
  if (!v) return undefined;
  return v.startsWith("#") ? v : `#${v}`;
}

function issueLabels(node: GitHubIssueNode): IssueLabel[] {
  return (node.labels ?? [])
    .map((l): IssueLabel | null => {
      if (typeof l === "string") return l ? { name: l } : null;
      const name = l?.name ?? "";
      if (!name) return null;
      const color = normalizeGitHubColor(l?.color);
      return { name, ...(color ? { color } : {}) };
    })
    .filter((l): l is IssueLabel => l !== null);
}

function toTrackerIssue(
  node: GitHubIssueNode,
  ref: GitHubRepoRef,
  formatRef: (issueNumber: string) => string,
): TrackerIssue {
  const assigneeName = node.assignee?.login ?? undefined;
  const logins = (node.assignees ?? []).flatMap((a) => (a.login ? [a.login] : []));
  const isClosed = node.state === "closed";
  const labels = issueLabels(node);
  return {
    id: String(node.number),
    identifier: formatRef(String(node.number)),
    title: node.title,
    url: node.html_url,
    ...(node.body ? { description: node.body } : {}),
    ...(node.created_at ? { createdAt: node.created_at } : {}),
    priority: mapGitHubPriority(labels.map((l) => l.name)),
    ...(labels.length > 0 ? { labels } : {}),
    status: {
      name: isClosed ? "Closed" : "Open",
      type: isClosed ? "completed" : "started",
      color: isClosed ? "#8957e5" : "#3fb950",
    },
    ...(assigneeName
      ? { assignee: { name: assigneeName, ...(node.assignee?.avatar_url ? { avatarUrl: node.assignee.avatar_url } : {}) } }
      : {}),
    ...(assigneeName ? { assigneeId: assigneeName } : {}),
    ...(logins.length > 1 ? { assignees: logins.map((login) => ({ id: login, name: login })) } : {}),
  };
}

// Never guessed: a wrong repository would show an undeclared issue's title, or misdirect a write.
function repoKeyOf(node: GitHubIssueNode): string {
  const key =
    /\/repos\/([^/]+\/[^/]+)$/.exec(node.repository_url ?? "")?.[1] ??
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/\d+$/.exec(node.html_url)?.[1];
  if (!key) throw new Error(`GitHub did not say which repository issue #${node.number} belongs to.`);
  return key;
}

function toTrackerRelation(node: GitHubIssueNode, type: IssueRelationType): TrackerRelation {
  const key = repoKeyOf(node);
  const isClosed = node.state === "closed";
  return {
    type,
    issue: {
      key,
      issueId: String(node.number),
      nativeId: String(node.id),
      identifier: `${key}#${node.number}`,
    },
    title: node.title,
    url: node.html_url,
    status: isClosed ? { name: "Closed", type: "completed" } : { name: "Open", type: "started" },
  };
}

// GitHub writes a dependency only from the blocked side, so "blocks" is stored on the target.
function relationAddress(
  type: TrackerRelation["type"],
  source: IssueEndpoint,
  target: IssueEndpoint,
): { at: IssueEndpoint; path: string; other: IssueEndpoint } {
  const [at, other] = type === "blocks" ? [target, source] : [source, target];
  const list = type === "related" ? "relates_to" : "dependencies/blocked_by";
  return { at, path: `issues/${at.issueId}/${list}`, other };
}

export function resolveGitHubState(status: string): { state: "open" | "closed"; state_reason?: "completed" | "not_planned" } {
  const wanted = status.trim().toLowerCase();
  switch (wanted) {
    case "open":
    case "unstarted":
    case "started":
    case "backlog":
    case "triage":
      return { state: "open" };
    case "closed":
    case "completed":
      return { state: "closed", state_reason: "completed" };
    case "canceled":
    case "cancelled":
    case "not_planned":
      return { state: "closed", state_reason: "not_planned" };
    default:
      throw new TrackerResolutionError(
        `Unknown status "${status}" for GitHub (binary open/closed).`,
        "status",
        ["open", "closed", "completed", "canceled"],
      );
  }
}

export interface GitHubThrottle {
  kind: "secondary" | "primary";
  retryAfterSeconds?: number;
}

function parseErrorBody(body: string): { message: string; documentationUrl: string } {
  try {
    const parsed = JSON.parse(body) as { message?: unknown; documentation_url?: unknown };
    return {
      message: typeof parsed.message === "string" ? parsed.message : "",
      documentationUrl: typeof parsed.documentation_url === "string" ? parsed.documentation_url : "",
    };
  } catch {
    return { message: body, documentationUrl: "" };
  }
}

function parsePositiveInt(raw: string | null): number | null {
  const v = raw?.trim() ?? "";
  return /^\d+$/.test(v) ? Number(v) : null;
}

// GitHub uses 403 for both throttling and denied access; status alone cannot distinguish them.
export function classifyGitHubThrottle(res: Response, body: string): GitHubThrottle | null {
  if (res.status !== 403 && res.status !== 429) return null;
  const { message, documentationUrl } = parseErrorBody(body);
  const retryAfter = parseRetryAfterSeconds(res);
  const secondaryText = /secondary rate limit/i.test(message);
  const primaryText = !secondaryText && /rate limit exceeded/i.test(message);
  const quotaSpent = res.headers.get("x-ratelimit-remaining")?.trim() === "0";

  // Reset applies only to exhausted quotas; use the longer wait when both limits apply.
  const reset =
    quotaSpent || primaryText
      ? secondsUntilEpoch(parsePositiveInt(res.headers.get("x-ratelimit-reset")))
      : null;
  const wait = longestWait(retryAfter, reset);

  if (secondaryText) return { kind: "secondary", ...wait };
  if (quotaSpent || primaryText) return { kind: "primary", ...wait };
  if (retryAfter !== null || /rate.?limit/i.test(documentationUrl) || res.status === 429) {
    return { kind: "secondary", ...wait };
  }
  return null;
}

function longestWait(a: number | null, b: number | null): { retryAfterSeconds?: number } {
  const known = [a, b].filter((v): v is number => v !== null);
  return known.length > 0 ? { retryAfterSeconds: Math.max(...known) } : {};
}

export class GitHubTracker implements Tracker {
  readonly id: TrackerId;
  readonly label: string;
  readonly oneRelationPerPair = false;

  private token: string | null;
  private repo: GitHubRepoRef | null;
  private refName: string | undefined;
  private fetchImpl: FetchImpl;

  constructor(config: GitHubTrackerConfig) {
    this.token = config.token;
    this.repo = config.repo;
    this.refName = config.name;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.id = config.id ?? "github";
    this.label = config.label ?? config.name ?? "GitHub";
  }

  isConfigured(): boolean {
    return Boolean(this.token && this.repo);
  }

  info(): TrackerInfo {
    const slug = this.repo ? `${this.repo.owner}/${this.repo.repo}` : null;
    return {
      id: this.id,
      label: this.label,
      configured: this.isConfigured(),
      kind: "github",
      ...(this.refName ? { name: this.refName } : {}),
      ...(slug ? { binding: { key: slug, name: slug } } : {}),
    };
  }

  private formatRef = (issueNumber: string): string =>
    formatIssueReference({
      trackerName: this.refName,
      kind: "github",
      ...(this.repo ? { key: `${this.repo.owner}/${this.repo.repo}` } : {}),
      issueId: issueNumber,
    });

  async listIssues(options?: ListIssuesOptions): Promise<IssueListing> {
    const ref = this.requireRepo();
    const state = options?.includeDone ? "all" : "open";
    const { items, complete } = await this.fetchPages(
      `issues?state=${state}&sort=created&direction=desc`,
      options?.maxItems ?? LIST_ISSUES_CEILING,
      Date.now() + LIST_READ_DEADLINE_MS,
    );
    const issues = (items as GitHubIssueNode[])
      .filter((n) => !n.pull_request)
      .map((n) => toTrackerIssue(n, ref, this.formatRef))
      // Stable sort: newest first within a priority, so a limit keeps the recent issues.
      .sort((a, b) => a.priority.sortOrder - b.priority.sortOrder);
    return { issues, complete };
  }

  async getIssue(id: string): Promise<TrackerIssue | null> {
    if (!this.token || !this.repo) {
      throw new Error("GitHub is not configured (missing token or repo binding)");
    }
    const node = await this.fetchIssueNode(id);
    if (!node) return null;
    return { ...toTrackerIssue(node, this.repo, this.formatRef), availableStatuses: GITHUB_AVAILABLE_STATUSES };
  }

  private async fetchIssueNode(id: string): Promise<GitHubIssueNode | null> {
    const ref = this.requireRepo();
    let res: Response;
    try {
      res = await this.fetchImpl(
        `https://api.github.com/repos/${ref.owner}/${ref.repo}/issues/${encodeURIComponent(id)}`,
        { headers: githubHeaders(this.token!) },
      );
    } catch (err) {
      throw new Error(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (res.status === 404) return null;
    await this.assertOk(res);
    const node = (await res.json()) as GitHubIssueNode;
    return node.pull_request ? null : node;
  }

  async getEndpoint(id: string): Promise<IssueEndpoint | null> {
    const ref = this.requireRepo();
    const node = await this.fetchIssueNode(id);
    if (!node) return null;
    const key = `${ref.owner}/${ref.repo}`;
    // GitHub redirects a transferred issue, whose ids then belong to a repository nobody named.
    const actual = repoKeyOf(node);
    if (actual.toLowerCase() !== key.toLowerCase()) {
      throw new Error(
        `${key}#${id} is now ${actual}#${node.number}. ShipIt does not act on a destination other than the one named.`,
      );
    }
    return {
      key,
      issueId: String(node.number),
      nativeId: String(node.id),
      identifier: this.formatRef(String(node.number)),
    };
  }

  async listRelations(issue: IssueEndpoint): Promise<TrackerRelation[]> {
    const tracker = this.forKey(issue.key);
    const read = async (path: string, type: IssueRelationType): Promise<TrackerRelation[]> => {
      const pages = await tracker.fetchPages(`issues/${issue.issueId}/${path}`, PAGED_READ_CEILING);
      const nodes = requireWholeRead(pages, `The relation list of ${issue.identifier}`) as GitHubIssueNode[];
      return nodes.map((node) => toTrackerRelation(node, type));
    };
    return (
      await Promise.all([
        read("dependencies/blocked_by", "blocked_by"),
        read("dependencies/blocking", "blocks"),
        read("relates_to", "related"),
      ])
    ).flat();
  }

  async addRelation(type: IssueRelationType, source: IssueEndpoint, target: IssueEndpoint): Promise<void> {
    const { at, path, other } = relationAddress(type, source, target);
    await this.requireSameIssue(at);
    await this.forKey(at.key).api<unknown>("POST", path, { issue_id: Number(other.nativeId) });
  }

  async removeRelation(relation: TrackerRelation, source: IssueEndpoint): Promise<void> {
    const { at, path, other } = relationAddress(relation.type, source, relation.issue);
    await this.requireSameIssue(at);
    await this.forKey(at.key).api<unknown>("DELETE", `${path}/${other.nativeId}`);
  }

  // Undo can run much later, when another repository may hold this name and number.
  private async requireSameIssue(issue: IssueEndpoint): Promise<void> {
    const now = await this.forKey(issue.key).getEndpoint(issue.issueId);
    if (now?.nativeId !== issue.nativeId) {
      throw new Error(`${issue.key}#${issue.issueId} is no longer the issue this relation was made for.`);
    }
  }

  // A relation can live in the other issue's repository, and errors must name that one.
  private forKey(key: string): GitHubTracker {
    return new GitHubTracker({ token: this.token, repo: parseOwnerRepo(key), fetchImpl: this.fetchImpl });
  }

  async listStatuses(): Promise<{ name: string; type?: string; color?: string }[]> {
    this.requireRepo();
    return GITHUB_AVAILABLE_STATUSES.map((s) => ({ ...s }));
  }

  async listComments(id: string): Promise<TrackerComment[]> {
    const read = await this.fetchPages(`issues/${encodeURIComponent(id)}/comments`, PAGED_READ_CEILING);
    return (requireWholeRead(read, `The comment thread of #${id}`) as GitHubCommentNode[]).map(toTrackerComment);
  }

  async listCommentsSince(since: string): Promise<RecentComments> {
    // Oldest change first, each page from where the last one ended. Page numbers would skip a comment
    // when an edit moves an earlier one to the end between two pages.
    const found = new Map<number, GitHubCommentNode>();
    let from = new Date(since).toISOString().replace(/\.\d+Z$/, "Z");
    let readThrough: string | null = null;
    while (found.size < PAGED_READ_CEILING) {
      const page = await this.fetchPages(
        `issues/comments?since=${encodeURIComponent(from)}&sort=updated&direction=asc`,
        GITHUB_PAGE_SIZE,
      );
      const nodes = page.items as GitHubCommentNode[];
      for (const node of nodes) found.set(node.id, node);
      const last = nodes.at(-1)?.updated_at;
      if (last) readThrough = last;
      if (page.complete || !last) break;
      // A whole page changed within one second: step past it, or this never ends.
      from = last === from ? new Date(Date.parse(last) + 1000).toISOString().replace(/\.\d+Z$/, "Z") : last;
    }
    const comments = [...found.values()].flatMap((node) => {
      const issueId = issueNumberFromUrl(node.issue_url);
      // GitHub lists pull request comments here too; only the page address tells them apart.
      if (!issueId || !node.created_at || !/\/issues\/\d+/.test(node.html_url ?? "")) return [];
      return [{ issueId, identifier: this.formatRef(issueId), comment: toTrackerComment(node) }];
    });
    return { comments, readThrough };
  }

  async listChangesSince(since: string, want: { labels: boolean; statuses: boolean }): Promise<RecentChanges> {
    const events = (await this.fetchBackTo<GitHubIssueEventNode>("issues/events", since))
      .flatMap((node) => {
        const event = toRecentEvent(node);
        const wanted = event && (event.kind === "label" ? want.labels : want.statuses);
        return wanted && node.issue && !node.issue.pull_request ? [{ node, event, issue: node.issue.number }] : [];
      });
    // GitHub reports the labels of a new issue as events, but not that it is open.
    const created = want.statuses
      ? (await this.fetchBackTo<GitHubNewIssueNode>("issues?state=all&sort=created&direction=desc", since))
          .filter((node) => !node.pull_request)
      : [];
    const closed = events.filter(({ node }) => node.event === "closed");
    const byMerge = closed.length > 0 ? await this.closedByMerge([...new Set(closed.map((e) => e.issue))]) : new Set<string>();

    const changes = [
      ...events.map(({ node, event, issue }): RecentChange => ({
        id: `event:${node.id}`,
        issueId: String(issue),
        identifier: this.formatRef(String(issue)),
        event,
        actor: node.event === "closed" && byMerge.has(`${issue} ${node.created_at}`) ? null : toActor(node.actor),
        createdAt: node.created_at,
      })),
      ...created.map((node): RecentChange => ({
        id: `created:${node.number}`,
        issueId: String(node.number),
        identifier: this.formatRef(String(node.number)),
        event: { kind: "status", status: "Open" },
        actor: toActor(node.user),
        createdAt: node.created_at,
      })),
    ];
    return { changes, readThrough: changes.map((c) => c.createdAt).sort().at(-1) ?? null };
  }

  /** A list that GitHub gives newest first and cannot filter by time. */
  private async fetchBackTo<T extends { created_at: string }>(path: string, since: string): Promise<T[]> {
    const from = Date.parse(since);
    const { items } = await this.fetchPages(path, Infinity, Infinity, (nodes) =>
      Date.parse((nodes.at(-1) as T).created_at) < from);
    return (items as T[]).filter((node) => Date.parse(node.created_at) >= from);
  }

  /** Which closings a pull request or a commit made, as "number time". Only GraphQL tells. */
  private async closedByMerge(issues: readonly number[]): Promise<Set<string>> {
    const ref = this.requireRepo();
    const found = new Set<string>();
    for (let i = 0; i < issues.length; i += 50) {
      const fields = issues.slice(i, i + 50).map((n) =>
        `i${n}: issue(number: ${n}) { timelineItems(last: 20, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { createdAt closer { __typename } } } } }`);
      const data = await this.graphql<Record<string, { timelineItems: { nodes: { createdAt: string; closer: { __typename: string } | null }[] } } | null>>(
        `query ClosedBy($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`,
        { owner: ref.owner, name: ref.repo },
      );
      for (const [alias, issue] of Object.entries(data)) {
        for (const { createdAt, closer } of issue?.timelineItems.nodes ?? []) {
          if (closer?.__typename === "PullRequest" || closer?.__typename === "Commit") found.add(`${alias.slice(1)} ${createdAt}`);
        }
      }
    }
    return found;
  }

  /** The `repository` field of the answer. An issue that is gone is an error beside the others' data. */
  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl("https://api.github.com/graphql", {
        method: "POST",
        headers: { ...githubHeaders(this.token!), "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }),
      });
    } catch (err) {
      throw new Error(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    await this.assertOk(res);
    const answer = (await res.json()) as { data?: { repository?: T | null } | null; errors?: { message?: string }[] };
    if (!answer.data?.repository) throw new Error(`GitHub: ${answer.errors?.[0]?.message ?? "the query returned nothing"}`);
    return answer.data.repository;
  }

  async resolveAccount(handle: string): Promise<TrackerAccount> {
    const wanted = handle.trim().replace(/^@/, "");
    const { id, login } = wanted.toLowerCase() === "me" ? await this.fetchViewer() : await this.fetchUser(wanted);
    // Not the login: GitHub gives a renamed account's old login to whoever asks for it.
    return { id: String(id), name: login };
  }

  private async fetchUser(login: string): Promise<{ id: number; login: string }> {
    if (!this.token) throw new Error("GitHub is not configured (missing token)");
    let res: Response;
    try {
      res = await this.fetchImpl(`https://api.github.com/users/${encodeURIComponent(login)}`, {
        headers: githubHeaders(this.token),
      });
    } catch (err) {
      throw new Error(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (res.status === 404) throw new TrackerResolutionError(`GitHub has no account "${login}".`, "account", []);
    await this.assertOk(res);
    return (await res.json()) as { id: number; login: string };
  }

  async createIssue(input: {
    title: string;
    body: string;
    labels?: string[];
    priority?: string;
    parent?: string;
  }): Promise<TrackerIssue> {
    const ref = this.requireRepo();
    this.rejectPriority(input.priority);
    this.rejectParent(input.parent);
    const body: Record<string, unknown> = { title: input.title, body: input.body };
    if (input.labels && input.labels.length > 0) {
      body.labels = await this.resolveLabels(input.labels);
    }
    const node = await this.api<GitHubIssueNode>("POST", "issues", body);
    return toTrackerIssue(node, ref, this.formatRef);
  }

  async createLabel(input: { name: string; color?: string; description?: string }): Promise<IssueLabel & { id: string }> {
    const body: Record<string, unknown> = { name: input.name };
    if (input.color) body.color = input.color.replace(/^#/, "");
    if (input.description) body.description = input.description;
    const node = await this.api<{ name: string; color?: string | null }>("POST", "labels", body);
    const color = normalizeGitHubColor(node.color);
    return { id: node.name, name: node.name, ...(color ? { color } : {}) };
  }

  async findLabel(name: string): Promise<(IssueLabel & { id: string; description?: string }) | null> {
    const needle = name.trim().toLowerCase();
    const found = (await this.fetchRepoLabelNodes()).find((l) => l.name.toLowerCase() === needle);
    return found ? { id: found.name, ...found } : null;
  }

  async updateLabel(
    id: string,
    patch: { name?: string; color?: string; description?: string },
  ): Promise<IssueLabel & { id: string; description?: string }> {
    const body: Record<string, unknown> = {};
    if (patch.name !== undefined) body.new_name = patch.name;
    if (patch.color !== undefined) body.color = patch.color.replace(/^#/, "");
    if (patch.description !== undefined) body.description = patch.description;
    const node = await this.api<{ name: string; color?: string | null; description?: string | null }>(
      "PATCH",
      `labels/${encodeURIComponent(id)}`,
      body,
    );
    const color = normalizeGitHubColor(node.color);
    return {
      id: node.name,
      name: node.name,
      ...(color ? { color } : {}),
      ...(node.description ? { description: node.description } : {}),
    };
  }

  async deleteUnusedLabel(id: string, name: string): Promise<void> {
    const ref = this.requireRepo();
    // PRs also carry labels and must prevent deletion.
    let res: Response;
    try {
      res = await this.fetchImpl(
        `https://api.github.com/repos/${ref.owner}/${ref.repo}/issues?labels=${encodeURIComponent(id)}&state=all&per_page=1`,
        { headers: githubHeaders(this.token!) },
      );
    } catch (err) {
      throw new Error(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    await this.assertOk(res);
    const carriers = (await res.json()) as { number: number }[];
    if (carriers.length > 0) {
      throw new Error(
        `Label "${name}" is now in use (e.g. on #${carriers[0].number}) — remove it from those issues before deleting it.`,
      );
    }
    await this.api<unknown>("DELETE", `labels/${encodeURIComponent(id)}`);
  }

  async addComment(id: string, body: string): Promise<TrackerComment> {
    const data = await this.api<GitHubCommentNode>(
      "POST",
      `issues/${encodeURIComponent(id)}/comments`,
      { body },
    );
    return toTrackerComment(data);
  }

  async deleteComment(commentId: string): Promise<void> {
    await this.api<unknown>("DELETE", `issues/comments/${encodeURIComponent(commentId)}`);
  }

  async updateComment(
    issueId: string,
    commentId: string,
    body: string,
  ): Promise<{ comment: TrackerComment; previousBody: string }> {
    const existing = await this.fetchComment(commentId);
    const onIssue = issueNumberFromUrl(existing.issue_url);
    if (onIssue !== issueId) {
      const where = onIssue ? ` — it is on #${onIssue}.` : ".";
      throw new Error(
        `Comment ${commentId} is not on issue #${issueId}${where} A comment id is repository-global, ` +
          `so the issue it belongs to is checked against the one named.`,
      );
    }
    const author = existing.user?.login ?? "";
    const viewer = await this.resolveViewerLogin();
    if (author.toLowerCase() !== viewer.toLowerCase()) {
      throw new TrackerPermissionError(
        `Comment ${commentId} on #${issueId} was written by @${author || "someone else"}, not by ` +
          `@${viewer} (the identity ShipIt writes as). ShipIt only edits its own comments — post a ` +
          `new comment instead of rewriting someone else's.`,
      );
    }
    const updated = await this.api<GitHubCommentNode>(
      "PATCH",
      `issues/comments/${encodeURIComponent(commentId)}`,
      { body },
    );
    return { comment: toTrackerComment(updated), previousBody: existing.body ?? "" };
  }

  private async fetchComment(commentId: string): Promise<GitHubCommentNode> {
    const ref = this.requireRepo();
    let res: Response;
    try {
      res = await this.fetchImpl(
        `https://api.github.com/repos/${ref.owner}/${ref.repo}/issues/comments/${encodeURIComponent(commentId)}`,
        { headers: githubHeaders(this.token!) },
      );
    } catch (err) {
      throw new Error(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (res.status === 404) {
      throw new Error(`Comment ${commentId} not found in ${ref.owner}/${ref.repo}.`);
    }
    await this.assertOk(res);
    return (await res.json()) as GitHubCommentNode;
  }

  async updateIssue(
    id: string,
    patch: { title?: string; description?: string; labels?: string[]; priority?: string; parent?: string | null },
  ): Promise<TrackerIssue> {
    this.rejectPriority(patch.priority);
    this.rejectParent(patch.parent);
    const body: Record<string, unknown> = {};
    if (patch.title !== undefined) body.title = patch.title;
    if (patch.description !== undefined) body.body = patch.description;
    if (patch.labels !== undefined) body.labels = await this.resolveLabels(patch.labels);
    return this.patchIssue(id, body);
  }

  async setStatus(id: string, status: string): Promise<TrackerIssue> {
    return this.patchIssue(id, resolveGitHubState(status));
  }

  async setAssignee(id: string, assignee: string | null, opts?: SetAssigneeOptions): Promise<TrackerIssue> {
    let assignees: string[];
    if (assignee === null) {
      assignees = [];
    } else if (!opts?.raw && assignee.trim().toLowerCase() === "me") {
      assignees = [await this.resolveViewerLogin()];
    } else {
      assignees = [assignee];
    }
    return this.patchIssue(id, { assignees });
  }

  viewerId(): Promise<string> {
    return this.resolveViewerLogin();
  }

  addAssignee(id: string, assigneeId: string): Promise<TrackerIssue> {
    return this.changeAssignees("POST", id, assigneeId);
  }

  removeAssignee(id: string, assigneeId: string): Promise<TrackerIssue> {
    return this.changeAssignees("DELETE", id, assigneeId);
  }

  private async changeAssignees(method: "POST" | "DELETE", id: string, assigneeId: string): Promise<TrackerIssue> {
    const node = await this.api<GitHubIssueNode>(method, `issues/${encodeURIComponent(id)}/assignees`, {
      assignees: [assigneeId],
    });
    return toTrackerIssue(node, this.requireRepo(), this.formatRef);
  }

  private async patchIssue(id: string, body: Record<string, unknown>): Promise<TrackerIssue> {
    const ref = this.requireRepo();
    const node = await this.api<GitHubIssueNode>("PATCH", `issues/${encodeURIComponent(id)}`, body);
    return toTrackerIssue(node, ref, this.formatRef);
  }

  // Reject unknown labels so typos cannot create labels through the write API.
  private async resolveLabels(names: string[]): Promise<string[]> {
    const existing = await this.fetchRepoLabels();
    const existingNames = existing.map((l) => l.name);
    const resolved: string[] = [];
    for (const raw of names) {
      const needle = raw.trim().toLowerCase();
      const match = existingNames.find((l) => l.toLowerCase() === needle);
      if (!match) {
        throw new TrackerResolutionError(
          `No label "${raw}" exists in this repo.`,
          "label",
          existingNames.slice(0, 50),
        );
      }
      if (!resolved.includes(match)) resolved.push(match);
    }
    return resolved;
  }

  async listLabels(): Promise<IssueLabel[]> {
    return this.fetchRepoLabels();
  }

  private async fetchRepoLabels(): Promise<IssueLabel[]> {
    return (await this.fetchRepoLabelNodes()).map(({ name, color }) => ({ name, ...(color ? { color } : {}) }));
  }

  private async fetchRepoLabelNodes(): Promise<{ name: string; color?: string; description?: string }[]> {
    const read = await this.fetchPages("labels", PAGED_READ_CEILING);
    const nodes = requireWholeRead(read, "The repository's label list") as {
      name?: string | null;
      color?: string | null;
      description?: string | null;
    }[];
    return nodes
      .filter((n) => Boolean(n?.name))
      .map((n) => {
        const color = normalizeGitHubColor(n.color);
        return {
          name: n.name!,
          ...(color ? { color } : {}),
          ...(n.description ? { description: n.description } : {}),
        };
      });
  }

  private rejectPriority(priority: string | undefined): void {
    if (priority !== undefined) {
      throw new TrackerResolutionError(
        "GitHub Issues has no priority field. Use a label (e.g. --label 'priority: high') or file on Linear instead.",
        "priority",
        [],
      );
    }
  }

  private rejectParent(parent: string | null | undefined): void {
    if (parent !== undefined) {
      throw new TrackerResolutionError(
        "GitHub Issues are flat — no sub-issue nesting. Sub-issue parents are Linear-only.",
        "parent",
        [],
      );
    }
  }

  private async resolveViewerLogin(): Promise<string> {
    return (await this.fetchViewer()).login;
  }

  private async fetchViewer(): Promise<{ id: number; login: string }> {
    if (!this.token) throw new Error("GitHub is not configured (missing token)");
    let res: Response;
    try {
      res = await this.fetchImpl("https://api.github.com/user", { headers: githubHeaders(this.token) });
    } catch (err) {
      throw new Error(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    await this.assertOk(res);
    return (await res.json()) as { id: number; login: string };
  }

  private requireRepo(): GitHubRepoRef {
    if (!this.token || !this.repo) {
      throw new Error("GitHub is not configured (missing token or repo binding)");
    }
    return this.repo;
  }

  private async api<T>(method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
    const ref = this.requireRepo();
    const init: RequestInit = {
      method,
      headers: { ...githubHeaders(this.token!), "Content-Type": "application/json" },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    let res: Response;
    try {
      res = await this.fetchImpl(`https://api.github.com/repos/${ref.owner}/${ref.repo}/${path}`, init);
    } catch (err) {
      throw new Error(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    const throttled = await this.throttleError(res);
    if (throttled) throw new Error(throttled);
    if (res.status === 401 || res.status === 403) {
      throw new Error(this.accessError(res.status));
    }
    if (!res.ok) {
      const message = await parseGitHubError(res);
      // GitHub can save a new comment or issue and still answer 5xx, so a blind retry posts it twice.
      throw new Error(
        method === "POST" && res.status >= 500
          ? `${message} — GitHub sometimes saves the write before it fails, so check whether it was created before you retry.`
          : message,
      );
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  // A short page ends the read. A full page ends it only when a Link header lacks rel="next",
  // because GitHub omits the header entirely when the whole set fits on one page.
  private async fetchPages(
    path: string,
    maxItems: number,
    deadline = Infinity,
    enough: (nodes: unknown[]) => boolean = () => false,
  ): Promise<{ items: unknown[]; complete: boolean }> {
    const ref = this.requireRepo();
    const sep = path.includes("?") ? "&" : "?";
    const items: unknown[] = [];
    for (let page = 1; ; page++) {
      const url =
        `https://api.github.com/repos/${ref.owner}/${ref.repo}/${path}${sep}` +
        `per_page=${GITHUB_PAGE_SIZE}&page=${page}`;
      let res: Response;
      try {
        res = await this.fetchImpl(url, { headers: githubHeaders(this.token!) });
      } catch (err) {
        throw new Error(`GitHub request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
      await this.assertOk(res);
      const nodes = (await res.json()) as unknown[];
      items.push(...nodes);
      const link = res.headers.get("link");
      const lastPage = nodes.length < GITHUB_PAGE_SIZE || (link !== null && !link.includes('rel="next"'));
      if (lastPage || enough(nodes)) return { items, complete: true };
      if (items.length >= maxItems || Date.now() >= deadline) return { items, complete: false };
    }
  }

  private async assertOk(res: Response): Promise<void> {
    const throttled = await this.throttleError(res);
    if (throttled) throw new Error(throttled);
    if (res.status === 401 || res.status === 403) {
      throw new Error(this.accessError(res.status));
    }
    if (res.status === 404) {
      throw new Error(this.accessError(404));
    }
    if (!res.ok) {
      throw new Error(await parseGitHubError(res));
    }
  }

  private async throttleError(res: Response): Promise<string | null> {
    if (res.status !== 403 && res.status !== 429) return null;
    let body = "";
    try {
      body = await res.clone().text();
    } catch {
      // Headers can still identify the throttle.
    }
    const throttle = classifyGitHubThrottle(res, body);
    if (!throttle) return null;
    const slug = this.repo ? `${this.repo.owner}/${this.repo.repo}` : null;
    const wait = waitPhrase(throttle.retryAfterSeconds);
    if (throttle.kind === "secondary") {
      return (
        `GitHub is throttling requests${slug ? ` to \`${slug}\`` : ""} — a secondary rate limit ` +
        `(${res.status}), not an access failure, so checking the repository slug or the credential's grant ` +
        `will not help. Wait ${wait} and retry. If this is a batch of writes, slow the rate — GitHub's ` +
        `content-creation limits are per-minute and per-hour.`
      );
    }
    return (
      `GitHub's request quota for the connected credential is exhausted (${res.status}) — ` +
      `\`x-ratelimit-remaining\` is 0, so this is a rate limit rather than the usual meaning of a ${res.status}. ` +
      `The quota resets in ${wait}; retry after that${slug ? `, and only if it still fails check that the ` +
      `credential can access \`${slug}\`` : ""}.`
    );
  }

  private accessError(status: number): string {
    if (!this.repo) {
      return "GitHub rejected the token (401/403). Re-connect GitHub with a valid token.";
    }
    const slug = `${this.repo.owner}/${this.repo.repo}`;
    if (status === 401) {
      return `GitHub rejected the token (401). Re-connect GitHub with a valid token.`;
    }
    return (
      `GitHub returned ${status} for \`${slug}\` — the repository either does not exist or ` +
      `the connected GitHub credential cannot access it. GitHub returns the same response for both, ` +
      `so check the slug and that the credential is granted Issues access there.`
    );
  }
}
