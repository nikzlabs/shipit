import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ApiDeps } from "./api-routes.js";
import {
  listTrackers,
  listIssuesForTracker,
  listLabelsForTracker,
  listStatusesForTracker,
  getIssueForTracker,
  listIssueCommentsForTracker,
  addIssueCommentForTracker,
  userSetIssueStatus,
  userSetIssuePriority,
  userSetIssueLabels,
  createIssueForTracker,
  createLabelForTracker,
  updateLabelForTracker,
  commentOnIssueForTracker,
  editCommentForTracker,
  updateIssueForTracker,
  setIssueStatusForTracker,
  setIssueAssigneeForTracker,
  connectLinear,
  getLinearTeams,
  disconnectLinear,
  listTrackerDestinations,
  findDocsForIssue,
  otherIssueAssignees,
  ServiceError,
  type IssueWriteOutcome,
  type LabelWrite,
  type LinkRequest,
  type LinkRequests,
  type RelationRequest,
} from "./services/index.js";
import { noteAgentWrite } from "./services/issue-sessions.js";
import type { GitHubTrackerContext } from "./trackers/index.js";
import type { GitHubAuthManager } from "./github-auth.js";
import type { SessionManager } from "./sessions.js";
import type { DocEntry, TrackerId, TrackerIssue, IssueWriteCard, IssueRefCard } from "../shared/types.js";
import { parseGitHubRemote } from "./git-utils.js";
import { resolveShipitConfig, type DeclaredTracker } from "../shared/shipit-config.js";
import { pluginFeedbackRepos, type PluginFeedbackRepo } from "../shared/plugin-feedback.js";
import { readActiveGeneration } from "./plugin-generations.js";
import { destinationKey } from "../shared/plugin-repos.js";
import { sessionStateDirForWorkspace } from "./session-state-dir.js";
import { isGitHubTracker } from "../shared/tracker-id.js";
import { resolveDestinationByName } from "../shared/issue-ref-resolution.js";
import { getErrorMessage } from "./validation.js";
import { emitChatCard } from "./chat-card-persistence.js";
import { runnerForContainerCall } from "./restart-turn-reattach.js";
import { dropIssueClaims, giveBackSessionIssue, listOpenIssueClaims } from "./issue-lifecycle.js";

export function resolveGitHubTrackerContext(
  githubAuthManager: GitHubAuthManager,
  sessionManager: SessionManager,
  sessionId?: string,
): GitHubTrackerContext {
  const token = githubAuthManager.getToken();
  const session = sessionId ? sessionManager.get(sessionId) : undefined;
  const parsed = session?.remoteUrl ? parseGitHubRemote(session.remoteUrl) : null;
  const { trackers, plugins, warnings } = readDeclaredTrackers(session?.workspaceDir);
  return {
    token,
    repo: parsed ? { owner: parsed.owner, repo: parsed.repo } : null,
    declared: trackers,
    pluginRepos: plugins,
    warnings,
  };
}

function readDeclaredTrackers(
  workspaceDir: string | undefined,
): { trackers: DeclaredTracker[]; plugins: PluginFeedbackRepo[]; warnings: string[] } {
  if (!workspaceDir) return { trackers: [], plugins: [], warnings: [] };
  try {
    const config = resolveShipitConfig(workspaceDir);
    return {
      trackers: config.issues.trackers,
      plugins: withRunningCommits(workspaceDir, pluginFeedbackRepos(config.plugins)),
      warnings: config.warnings.filter(
        (w) => w.includes("issues.") || w.includes("plugins.repos"),
      ),
    };
  } catch (err) {
    return {
      trackers: [],
      plugins: [],
      warnings: [`shipit.yaml could not be parsed, so no tracker declarations were read: ${getErrorMessage(err)}`],
    };
  }
}

function withRunningCommits(
  workspaceDir: string,
  repos: PluginFeedbackRepo[],
): PluginFeedbackRepo[] {
  if (repos.length === 0) return repos;
  let stateDir: string;
  try {
    stateDir = sessionStateDirForWorkspace(workspaceDir);
  } catch {
    return repos;
  }
  return repos.map((repo) => {
    // Names can be repointed; match the destination before using its commit.
    const generation = readActiveGeneration(
      stateDir,
      repo.name,
      destinationKey({ kind: "github", owner: repo.owner, repo: repo.repo }),
    );
    if (!generation) return repo;
    return { ...repo, ref: generation.ref, commit: generation.commit };
  });
}

/** Returns a message instead of the requests when the body is malformed. */
function parseLinkRequests(relations: unknown, links: unknown): LinkRequests | string {
  if ((relations !== undefined && !Array.isArray(relations)) || (links !== undefined && !Array.isArray(links))) {
    return "relations and links must be arrays";
  }
  const isOp = (op: unknown): op is "add" | "remove" => op === "add" || op === "remove";
  const parsedRelations: RelationRequest[] = [];
  const parsedLinks: LinkRequest[] = [];
  for (const raw of (relations ?? []) as Partial<RelationRequest>[]) {
    const { op, type, tracker, id } = raw ?? {};
    if (!isOp(op) || typeof tracker !== "string" || !tracker || typeof id !== "string" || !id || (type !== "blocks" && type !== "blocked_by" && type !== "related")) {
      return "each relation needs op, type, tracker and id";
    }
    parsedRelations.push({ op, type, tracker, id });
  }
  for (const raw of (links ?? []) as { op?: unknown; url?: unknown; title?: unknown }[]) {
    const { op, url, title } = raw ?? {};
    if (!isOp(op) || typeof url !== "string") return "each web link needs op and url";
    if (op === "remove") {
      parsedLinks.push({ op, url });
      continue;
    }
    if (typeof title !== "string" || !title.trim()) return "a web link needs a title";
    if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
      return `\`${url}\` is not an http or https address`;
    }
    parsedLinks.push({ op, url, title: title.trim() });
  }
  return { relations: parsedRelations, links: parsedLinks };
}

// A clone creates its directory before checkout finishes; diskTier tracks readiness.
function areDeclarationsPending(
  sessionManager: SessionManager,
  sessionId: string | undefined,
): boolean {
  const session = sessionId ? sessionManager.get(sessionId) : undefined;
  if (!session?.workspaceDir) return false;
  return session.diskTier === "evicted" || !fs.existsSync(session.workspaceDir);
}

// The agent's list keeps the size it had when one page was all it read.
const DEFAULT_AGENT_LIST_LIMIT = 100;

export async function registerIssueRoutes(
  app: FastifyInstance,
  deps: ApiDeps,
): Promise<void> {
  const { credentialStore, trackerFetchImpl, sessionManager, githubAuthManager } = deps;

  const resolveGitHubContext = (sessionId?: string): GitHubTrackerContext =>
    resolveGitHubTrackerContext(githubAuthManager, sessionManager, sessionId);

  async function docsForIssue(
    sessionId: string | undefined,
    issue: TrackerIssue,
    github: GitHubTrackerContext,
  ): Promise<{ docs?: DocEntry[] }> {
    const workspaceDir = sessionId ? sessionManager.get(sessionId)?.workspaceDir : undefined;
    if (!workspaceDir || areDeclarationsPending(sessionManager, sessionId)) return {};
    const { destinations } = listTrackerDestinations(credentialStore, trackerFetchImpl, github);
    const docs = await findDocsForIssue(workspaceDir, issue.identifier, destinations);
    return docs ? { docs } : {};
  }

  function emitIssueReadCard(sessionId: string, trackerId: string, issue: TrackerIssue): void {
    const runner = deps.runnerRegistry.get(sessionId);
    if (!runner) return;
    const carded = runner.recordedCards.some(
      (c) =>
        c.message.issueRef?.tracker === trackerId &&
        c.message.issueRef?.identifier === issue.identifier,
    );
    if (carded) return;
    const trackerName = declaredNameFor(sessionId, trackerId);
    const card: IssueRefCard = {
      cardId: `issue-ref-${randomUUID()}`,
      tracker: trackerId as TrackerId,
      ...(trackerName ? { trackerName } : {}),
      identifier: issue.identifier,
      title: issue.title,
      ...(issue.url ? { url: issue.url } : {}),
      ...(issue.status?.name ? { status: issue.status.name } : {}),
      ...(issue.status?.type ? { statusType: issue.status.type } : {}),
      createdAt: new Date().toISOString(),
    };
    emitChatCard(
      runner,
      { type: "issue_ref_card", sessionId, card },
      { role: "assistant", text: "", issueRef: card },
      { chatHistoryManager: deps.chatHistoryManager, sessionId },
    );
  }

  app.get<{ Querystring: { sessionId?: string } }>("/api/trackers", async (request) => {
    // Sample readiness first so a concurrent restore cannot mark an empty read as final.
    const pending = areDeclarationsPending(sessionManager, request.query.sessionId);
    const github = resolveGitHubContext(request.query.sessionId);
    return {
      trackers: listTrackers(credentialStore, trackerFetchImpl, github),
      ...(pending ? { declarationsPending: true } : {}),
    };
  });

  app.get<{ Querystring: { tracker?: string; includeDone?: string; sessionId?: string } }>(
    "/api/issues",
    async (request, reply) => {
      const trackerId = request.query.tracker ?? "github";
      const includeDone = request.query.includeDone === "true";
      const github = resolveGitHubContext(request.query.sessionId);
      try {
        return await listIssuesForTracker(credentialStore, trackerId, trackerFetchImpl, github, {
          includeDone,
        });
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to list issues: ${getErrorMessage(err)}` });
      }
    },
  );

  app.get<{ Querystring: { tracker?: string; sessionId?: string } }>(
    "/api/issue/labels",
    async (request, reply) => {
      const trackerId = request.query.tracker ?? "github";
      const github = resolveGitHubContext(request.query.sessionId);
      try {
        return await listLabelsForTracker(credentialStore, trackerId, trackerFetchImpl, github);
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to list labels: ${getErrorMessage(err)}` });
      }
    },
  );

  app.get<{ Querystring: { tracker?: string; id?: string; sessionId?: string } }>(
    "/api/issue",
    async (request, reply) => {
      const trackerId = request.query.tracker ?? "github";
      const github = resolveGitHubContext(request.query.sessionId);
      try {
        const result = await getIssueForTracker(
          credentialStore,
          trackerId,
          request.query.id ?? "",
          trackerFetchImpl,
          github,
        );
        return { ...result, ...(await docsForIssue(request.query.sessionId, result.issue, github)) };
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to read issue: ${getErrorMessage(err)}` });
      }
    },
  );

  app.get<{ Querystring: { tracker?: string; id?: string; sessionId?: string } }>(
    "/api/issue/other-assignees",
    async (request, reply) => {
      const { tracker, id, sessionId } = request.query;
      if (!tracker || !id) {
        reply.code(400).send({ error: "tracker and id are required" });
        return;
      }
      if (!credentialStore.getAssignIssueOnStart()) return { assignees: [] };
      try {
        return {
          assignees: await otherIssueAssignees(
            credentialStore, tracker, id, trackerFetchImpl, resolveGitHubContext(sessionId),
          ),
        };
      } catch (err) {
        reply.code(err instanceof ServiceError ? err.statusCode : 500).send({ error: getErrorMessage(err) });
      }
    },
  );

  const lifecycleDeps = {
    credentialStore,
    ...(trackerFetchImpl ? { trackerFetchImpl } : {}),
    githubAuthManager,
    sessionManager,
    chatHistoryManager: deps.chatHistoryManager,
    runnerRegistry: deps.runnerRegistry,
    issueTriggers: deps.issueTriggers,
  };

  app.get<{ Params: { id: string } }>("/api/sessions/:id/issue-claims", async (request, reply) => {
    try {
      return { claims: await listOpenIssueClaims(lifecycleDeps, request.params.id) };
    } catch (err) {
      reply.code(err instanceof ServiceError ? err.statusCode : 500).send({ error: getErrorMessage(err) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/give-back-issue", async (request, reply) => {
    try {
      return await giveBackSessionIssue(lifecycleDeps, request.params.id);
    } catch (err) {
      reply.code(err instanceof ServiceError ? err.statusCode : 500).send({ error: getErrorMessage(err) });
    }
  });

  app.get<{ Querystring: { tracker?: string; id?: string; sessionId?: string } }>(
    "/api/issue/comments",
    async (request, reply) => {
      const trackerId = request.query.tracker ?? "github";
      const github = resolveGitHubContext(request.query.sessionId);
      try {
        return await listIssueCommentsForTracker(
          credentialStore,
          trackerId,
          request.query.id ?? "",
          trackerFetchImpl,
          github,
        );
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to read comments: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Body: { tracker?: string; id?: string; body?: string; sessionId?: string } }>(
    "/api/issue/comments",
    async (request, reply) => {
      const { tracker, id, body, sessionId } = request.body ?? {};
      if (!tracker || !id || !body?.trim()) {
        reply.code(400).send({ error: "tracker, id and body are required" });
        return;
      }
      const github = resolveGitHubContext(sessionId);
      try {
        return await addIssueCommentForTracker(credentialStore, tracker, id, body, trackerFetchImpl, github);
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to post comment: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Body: { tracker?: string; id?: string; status?: string; sessionId?: string } }>(
    "/api/issue/status",
    async (request, reply) => {
      const { tracker, id, status, sessionId } = request.body ?? {};
      if (!tracker || !id || !status?.trim()) {
        reply.code(400).send({ error: "tracker, id and status are required" });
        return;
      }
      const github = resolveGitHubContext(sessionId);
      try {
        return await userSetIssueStatus(credentialStore, tracker, id, status, trackerFetchImpl, github);
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to set status: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Body: { tracker?: string; id?: string; priority?: string; sessionId?: string } }>(
    "/api/issue/priority",
    async (request, reply) => {
      const { tracker, id, priority, sessionId } = request.body ?? {};
      if (!tracker || !id || !priority?.trim()) {
        reply.code(400).send({ error: "tracker, id and priority are required" });
        return;
      }
      const github = resolveGitHubContext(sessionId);
      try {
        return await userSetIssuePriority(credentialStore, tracker, id, priority, trackerFetchImpl, github);
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to set priority: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Body: { tracker?: string; id?: string; labels?: string[]; sessionId?: string } }>(
    "/api/issue/labels",
    async (request, reply) => {
      const { tracker, id, labels, sessionId } = request.body ?? {};
      if (!tracker || !id || !Array.isArray(labels)) {
        reply.code(400).send({ error: "tracker, id and a labels array are required" });
        return;
      }
      const github = resolveGitHubContext(sessionId);
      try {
        return await userSetIssueLabels(credentialStore, tracker, id, labels, trackerFetchImpl, github);
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to set labels: ${getErrorMessage(err)}` });
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/sessions/:id/issue/trackers",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      if (!sessionManager.get(request.params.id)) {
        reply.code(404).send({ error: "Session not found" });
        return;
      }
      const github = resolveGitHubContext(request.params.id);
      return listTrackerDestinations(credentialStore, trackerFetchImpl, github);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { tracker?: string; id?: string } }>(
    "/api/sessions/:id/issue/view",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      if (!sessionManager.get(request.params.id)) {
        reply.code(404).send({ error: "Session not found" });
        return;
      }
      const trackerId = request.query.tracker ?? "github";
      const github = resolveGitHubContext(request.params.id);
      try {
        const result = await getIssueForTracker(
          credentialStore,
          trackerId,
          request.query.id ?? "",
          trackerFetchImpl,
          github,
          { withLinks: true },
        );
        emitIssueReadCard(request.params.id, trackerId, result.issue);
        return { ...result, ...(await docsForIssue(request.params.id, result.issue, github)) };
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to read issue: ${getErrorMessage(err)}` });
      }
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { tracker?: string; state?: string; search?: string; label?: string | string[]; limit?: string };
  }>(
    "/api/sessions/:id/issue/list",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      if (!sessionManager.get(request.params.id)) {
        reply.code(404).send({ error: "Session not found" });
        return;
      }
      const { state, search, label, limit: rawLimit } = request.query;
      const trackerId = request.query.tracker ?? "github";
      const limit = rawLimit === undefined ? DEFAULT_AGENT_LIST_LIMIT : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1) {
        reply.code(400).send({ error: `limit must be a positive whole number (got '${rawLimit}')` });
        return;
      }
      const github = resolveGitHubContext(request.params.id);
      try {
        return await listIssuesForTracker(credentialStore, trackerId, trackerFetchImpl, github, {
          includeDone: state === "all" || state === "closed",
          doneOnly: state === "closed",
          ...(search ? { search } : {}),
          ...(label !== undefined ? { labels: Array.isArray(label) ? label : [label] } : {}),
          limit,
        });
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to list issues: ${getErrorMessage(err)}` });
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { tracker?: string } }>(
    "/api/sessions/:id/issue/labels",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      if (!sessionManager.get(request.params.id)) {
        reply.code(404).send({ error: "Session not found" });
        return;
      }
      const trackerId = request.query.tracker ?? "github";
      const github = resolveGitHubContext(request.params.id);
      try {
        return await listLabelsForTracker(credentialStore, trackerId, trackerFetchImpl, github);
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to list labels: ${getErrorMessage(err)}` });
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { tracker?: string } }>(
    "/api/sessions/:id/issue/statuses",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      if (!sessionManager.get(request.params.id)) {
        reply.code(404).send({ error: "Session not found" });
        return;
      }
      const trackerId = request.query.tracker ?? "github";
      const github = resolveGitHubContext(request.params.id);
      try {
        return await listStatusesForTracker(credentialStore, trackerId, trackerFetchImpl, github);
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to list statuses: ${getErrorMessage(err)}` });
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { tracker?: string; id?: string } }>(
    "/api/sessions/:id/issue/comments",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      if (!sessionManager.get(request.params.id)) {
        reply.code(404).send({ error: "Session not found" });
        return;
      }
      const trackerId = request.query.tracker ?? "github";
      const github = resolveGitHubContext(request.params.id);
      try {
        return await listIssueCommentsForTracker(
          credentialStore,
          trackerId,
          request.query.id ?? "",
          trackerFetchImpl,
          github,
        );
      } catch (err) {
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to read comments: ${getErrorMessage(err)}` });
      }
    },
  );

  app.post<{ Body: { token?: string } }>("/api/trackers/linear/token", async (request, reply) => {
    try {
      return await connectLinear(credentialStore, request.body?.token ?? "", trackerFetchImpl);
    } catch (err) {
      if (err instanceof ServiceError) {
        reply.code(err.statusCode).send({ error: err.message });
        return;
      }
      reply.code(500).send({ error: `Failed to connect Linear: ${getErrorMessage(err)}` });
    }
  });

  app.get("/api/trackers/linear/teams", async (_request, reply) => {
    try {
      return { teams: await getLinearTeams(credentialStore, trackerFetchImpl) };
    } catch (err) {
      if (err instanceof ServiceError) {
        reply.code(err.statusCode).send({ error: err.message });
        return;
      }
      reply.code(500).send({ error: `Failed to list Linear teams: ${getErrorMessage(err)}` });
    }
  });

  app.post("/api/trackers/linear/disconnect", async (_request, reply) => {
    try {
      disconnectLinear(credentialStore);
      return { ok: true };
    } catch (err) {
      reply.code(err instanceof ServiceError ? err.statusCode : 500).send({ error: getErrorMessage(err) });
    }
  });

  function rejectUnnamedCreateDestination(trackerId: string): string | null {
    if (trackerId !== "github") return null;
    return (
      "A create must name the tracker it files into: `github` is this session's own repository, " +
      "which it reaches without being named. Pass a declared tracker's name instead — for a public " +
      "code repository the unnamed destination is the public repo. Declare one in shipit.yaml under " +
      "`issues.trackers` if none fits."
    );
  }

  function declaredNameFor(sessionId: string, trackerId: string): string | undefined {
    const github = resolveGitHubContext(sessionId);
    const { destinations } = listTrackerDestinations(credentialStore, trackerFetchImpl, github);
    return destinations.find((d) => d.id === trackerId)?.name;
  }

  // Writes use trackerId; undo resolves trackerName. They must agree at write time.
  function rejectMismatchedTrackerName(
    sessionId: string,
    trackerId: string,
    trackerName: string | undefined,
  ): string | null {
    if (!trackerName) return null;
    const github = resolveGitHubContext(sessionId);
    const { destinations } = listTrackerDestinations(credentialStore, trackerFetchImpl, github);
    const found = resolveDestinationByName(destinations, trackerName);
    if (!found.ok) return found.message;
    if (found.destination.id !== trackerId) {
      return (
        `\`${trackerName}\` is declared as \`${found.destination.id}\`, but this write names ` +
        `\`${trackerId}\`. ShipIt does not record a write against a destination other than the ` +
        `one it was addressed through.`
      );
    }
    return null;
  }

  function sendServiceError(reply: FastifyReply, err: unknown, fallback: string): void {
    if (err instanceof ServiceError) {
      reply.code(err.statusCode).send({ error: err.message });
      return;
    }
    reply.code(500).send({ error: `${fallback}: ${getErrorMessage(err)}` });
  }

  // Deduplicate content across turn retries: resumed CLI calls have no stable tool ID.
  const WRITE_DEDUP_WINDOW_MS = 10 * 60_000;
  interface WriteDedupEntry {
    at: number;
    result: unknown;
  }
  const recentWrites = new Map<string, WriteDedupEntry>();
  const writesInFlight = new Map<string, Promise<{ result: unknown } | { error: unknown }>>();
  type ActiveRunner = NonNullable<ReturnType<typeof deps.runnerRegistry.get>>;

  function isUndone(sessionId: string, result: unknown): boolean {
    const { cardId } = result as { cardId: string };
    return deps.chatHistoryManager.findIssueWriteCard(sessionId, cardId)?.undoState === "undone";
  }

  function pruneWrites(now: number): void {
    for (const [key, entry] of recentWrites) {
      if (now - entry.at > WRITE_DEDUP_WINDOW_MS) recentWrites.delete(key);
    }
  }

  /**
   * Nothing may be awaited before the in-flight check, or an identical write can miss the running one.
   * `record` is synchronous, so writes are stored and outdated in the order they finished.
   */
  async function writeOnce<T>(
    { sessionId, dedupKey, outdates, reuseFinished, reply, fallback }: {
      sessionId: string;
      dedupKey: string;
      /** The starts of the keys of earlier writes whose value this one replaces. */
      outdates?: string[];
      reuseFinished: boolean;
      reply: FastifyReply;
      fallback: string;
    },
    run: (github: GitHubTrackerContext) => Promise<T>,
    record: (runner: ActiveRunner, written: T, github: GitHubTrackerContext) => unknown,
  ): Promise<unknown> {
    const now = Date.now();
    pruneWrites(now);
    const cached = reuseFinished ? recentWrites.get(dedupKey) : undefined;
    if (cached && !isUndone(sessionId, cached.result)) {
      cached.at = now;
      return cached.result;
    }
    let running = writesInFlight.get(dedupKey);
    if (!running) {
      running = (async () => {
        try {
          const runner = await runnerForContainerCall(deps, sessionId);
          if (!runner) {
            return { error: new ServiceError(409, "Session is not active — open it to record the write.") };
          }
          const github = resolveGitHubContext(sessionId);
          let written: T;
          try {
            written = await run(github);
          } catch (error) {
            return { error };
          }
          const result = record(runner, written, github);
          for (const key of recentWrites.keys()) if (outdates?.some((start) => key.startsWith(start))) recentWrites.delete(key);
          if (reuseFinished) recentWrites.set(dedupKey, { at: Date.now(), result });
          return { result };
        } finally {
          writesInFlight.delete(dedupKey);
        }
      })();
      writesInFlight.set(dedupKey, running);
    }
    const settled = await running;
    if ("error" in settled) {
      sendServiceError(reply, settled.error, fallback);
      return;
    }
    return settled.result;
  }

  function emitLabelCard(
    runner: ActiveRunner,
    sessionId: string,
    trackerId: string,
    verb: "label" | "label-edit",
    write: LabelWrite,
    trackerName?: string,
  ): IssueWriteCard {
    const card: IssueWriteCard = {
      cardId: `issue-write-${randomUUID()}`,
      tracker: trackerId as TrackerId,
      ...(trackerName ? { trackerName } : {}),
      issueId: "",
      identifier: write.label.name,
      title: "",
      verb,
      summary: write.summary,
      ...("content" in write && write.content ? { content: write.content } : {}),
      attribution: isGitHubTracker(trackerId) ? "user" : "workspace",
      undo: write.undo,
      undoState: "available",
      createdAt: new Date().toISOString(),
    };
    emitChatCard(
      runner,
      { type: "issue_write_card", sessionId, card },
      { role: "assistant", text: "", issueWrite: card },
      { chatHistoryManager: deps.chatHistoryManager, sessionId },
    );
    return card;
  }

  async function handleLabelWrite(
    sessionId: string,
    trackerId: string,
    trackerName: string | undefined,
    verb: "label" | "label-edit",
    dedup: { verb: string; target: string; newName?: string; content: string },
    reply: FastifyReply,
    fallback: string,
    run: (github: GitHubTrackerContext) => Promise<LabelWrite>,
  ): Promise<unknown> {
    const mismatch = rejectMismatchedTrackerName(sessionId, trackerId, trackerName);
    if (mismatch) {
      reply.code(400).send({ error: mismatch });
      return;
    }
    const unnamed = rejectUnnamedCreateDestination(trackerId);
    if (unnamed) {
      reply.code(400).send({ error: unnamed });
      return;
    }
    // Trackers match label names without case. Quoted, so that `area` is not the start of `area::ui`.
    const sameLabel = (name: string): string =>
      `${sessionId}::${trackerId}::${dedup.verb}::${JSON.stringify(name.toLowerCase())}::`;
    const dedupKey = `${sameLabel(dedup.target)}${createHash("sha256")
      .update(dedup.content)
      .digest("hex")}`;
    // Also the new name's: renaming back outdates the first rename.
    const outdates = verb === "label-edit"
      ? { outdates: [dedup.target, ...(dedup.newName ? [dedup.newName] : [])].map(sameLabel) }
      : {};
    return writeOnce({ sessionId, dedupKey, ...outdates, reuseFinished: true, reply, fallback }, run, (runner, write) => {
      const card = emitLabelCard(runner, sessionId, trackerId, verb, write, trackerName);
      return {
        ok: true,
        cardId: card.cardId,
        summary: write.summary,
        label: write.label,
      };
    });
  }

  async function handleWrite(
    sessionId: string,
    trackerId: string,
    trackerName: string | undefined,
    issueId: string,
    reply: FastifyReply,
    fallback: string,
    // `sets`: the write replaces a value, so an identical one after another value is not a retry.
    // `part`: what it writes to within the issue.
    dedup: { verb: string; part?: string; content: string; sets?: boolean; skip?: boolean },
    run: (github: GitHubTrackerContext) => Promise<IssueWriteOutcome>,
  ): Promise<unknown> {
    const mismatch = rejectMismatchedTrackerName(sessionId, trackerId, trackerName);
    if (mismatch) {
      reply.code(400).send({ error: mismatch });
      return;
    }
    const sameTarget = `${sessionId}::${trackerId}::${dedup.verb}::${issueId}::${dedup.part ?? ""}::`;
    const dedupKey = `${sameTarget}${createHash("sha256")
      .update(dedup.content)
      .digest("hex")}`;
    return writeOnce({ sessionId, dedupKey, ...(dedup.sets ? { outdates: [sameTarget] } : {}), reuseFinished: !dedup.skip, reply, fallback }, run, (runner, outcome, github) => {
      for (const creation of outcome.labelCreations ?? []) {
        emitLabelCard(runner, sessionId, trackerId, "label", creation, trackerName);
      }
      noteAgentWrite(deps.issueTriggers, trackerId, outcome, github);
      const card: IssueWriteCard = {
        cardId: `issue-write-${randomUUID()}`,
        tracker: trackerId as TrackerId,
        ...(trackerName ? { trackerName } : {}),
        issueId: issueId || outcome.issue.id,
        identifier: outcome.issue.identifier,
        title: outcome.issue.title,
        ...(outcome.issue.url ? { url: outcome.issue.url } : {}),
        verb: outcome.verb,
        summary: outcome.summary,
        ...(outcome.content ? { content: outcome.content } : {}),
        attribution: isGitHubTracker(trackerId) ? "user" : "workspace",
        undo: outcome.undo,
        undoState: "available",
        createdAt: new Date().toISOString(),
      };
      emitChatCard(
        runner,
        { type: "issue_write_card", sessionId, card },
        { role: "assistant", text: "", issueWrite: card },
        { chatHistoryManager: deps.chatHistoryManager, sessionId },
      );
      const result = {
        ok: true,
        cardId: card.cardId,
        summary: card.summary,
        identifier: card.identifier,
        ...(card.url ? { url: card.url } : {}),
        labels: (outcome.issue.labels ?? []).map((l) => l.name),
        priority: outcome.issue.priority.label,
        ...(outcome.incomplete ? { incomplete: outcome.incomplete } : {}),
        ...(outcome.issue.parentIdentifier ? { parent: outcome.issue.parentIdentifier } : {}),
        ...(outcome.labelCreations && outcome.labelCreations.length > 0
          ? { createdLabels: outcome.labelCreations.map((c) => c.label.name) }
          : {}),
      };
      return result;
    });
  }

  app.post<{
    Params: { sessionId: string };
    Body: { tracker?: string; trackerName?: string; title?: string; body?: string; labels?: string[]; priority?: string; parent?: string | null; createMissingLabels?: boolean; relations?: unknown; links?: unknown };
  }>(
    "/api/sessions/:sessionId/issue/create",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const { tracker, trackerName, title, body, labels, priority, parent, createMissingLabels } = request.body ?? {};
      if (!tracker || !title?.trim()) {
        reply.code(400).send({ error: "tracker and title are required" });
        return;
      }
      const unnamed = rejectUnnamedCreateDestination(tracker);
      if (unnamed) {
        reply.code(400).send({ error: unnamed });
        return;
      }
      const linkRequests = parseLinkRequests(request.body?.relations, request.body?.links);
      if (typeof linkRequests === "string") {
        reply.code(400).send({ error: linkRequests });
        return;
      }
      const parentToSet = parent ?? undefined;
      const dedup = { verb: "create", content: JSON.stringify({ trackerName: trackerName ?? null, title, body: body ?? "", labels: labels ?? [], priority: priority ?? null, parent: parentToSet ?? null, createMissingLabels: createMissingLabels === true, linkRequests }) };
      return handleWrite(request.params.sessionId, tracker, trackerName, "", reply, "Failed to create issue", dedup, (github) =>
        // The name distinguishes plugin feedback from issues in the same repository.
        createIssueForTracker(credentialStore, tracker, title, body ?? "", { labels, priority, parent: parentToSet, linkRequests, createMissingLabels: createMissingLabels === true, ...(trackerName ? { trackerName } : {}) }, trackerFetchImpl, github),
      );
    },
  );

  app.post<{
    Params: { sessionId: string };
    Body: { tracker?: string; trackerName?: string; name?: string; color?: string; description?: string };
  }>(
    "/api/sessions/:sessionId/issue/label/create",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const { tracker, trackerName, name, color, description } = request.body ?? {};
      if (!tracker || !name?.trim()) {
        reply.code(400).send({ error: "tracker and name are required" });
        return;
      }
      const dedup = {
        verb: "label-create",
        target: "",
        content: JSON.stringify({ name, color: color ?? null, description: description ?? null }),
      };
      return handleLabelWrite(
        request.params.sessionId,
        tracker,
        trackerName,
        "label",
        dedup,
        reply,
        "Failed to create label",
        (github) =>
          createLabelForTracker(
            credentialStore,
            tracker,
            name,
            { ...(color ? { color } : {}), ...(description ? { description } : {}) },
            trackerFetchImpl,
            github,
          ),
      );
    },
  );

  app.post<{
    Params: { sessionId: string };
    Body: { tracker?: string; trackerName?: string; name?: string; newName?: string; color?: string; description?: string };
  }>(
    "/api/sessions/:sessionId/issue/label/edit",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const { tracker, trackerName, name, newName, color, description } = request.body ?? {};
      if (!tracker || !name?.trim()) {
        reply.code(400).send({ error: "tracker and name are required" });
        return;
      }
      if (newName === undefined && color === undefined && description === undefined) {
        reply.code(400).send({ error: "at least one of newName/color/description is required" });
        return;
      }
      const patch = {
        ...(newName !== undefined ? { name: newName } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(description !== undefined ? { description } : {}),
      };
      const dedup = {
        verb: "label-edit",
        target: name.trim(),
        ...(newName !== undefined ? { newName: newName.trim() } : {}),
        content: JSON.stringify(patch),
      };
      return handleLabelWrite(
        request.params.sessionId,
        tracker,
        trackerName,
        "label-edit",
        dedup,
        reply,
        "Failed to edit label",
        (github) => updateLabelForTracker(credentialStore, tracker, name, patch, trackerFetchImpl, github),
      );
    },
  );

  app.post<{ Params: { sessionId: string }; Body: { tracker?: string; trackerName?: string; id?: string; body?: string } }>(
    "/api/sessions/:sessionId/issue/comment",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const { tracker, trackerName, id, body } = request.body ?? {};
      if (!tracker || !id || !body?.trim()) {
        reply.code(400).send({ error: "tracker, id and body are required" });
        return;
      }
      return handleWrite(request.params.sessionId, tracker, trackerName, id, reply, "Failed to comment", { verb: "comment", content: body }, (github) =>
        commentOnIssueForTracker(credentialStore, tracker, id, body, trackerFetchImpl, github),
      );
    },
  );

  app.post<{
    Params: { sessionId: string };
    Body: { tracker?: string; trackerName?: string; id?: string; commentId?: string; body?: string };
  }>(
    "/api/sessions/:sessionId/issue/comment/edit",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const { tracker, trackerName, id, commentId, body } = request.body ?? {};
      if (!tracker || !id || !commentId || !body?.trim()) {
        reply.code(400).send({ error: "tracker, id, commentId and body are required" });
        return;
      }
      const dedup = { verb: "comment-edit", part: commentId, content: body, sets: true };
      return handleWrite(request.params.sessionId, tracker, trackerName, id, reply, "Failed to edit comment", dedup, (github) =>
        editCommentForTracker(credentialStore, tracker, id, commentId, body, trackerFetchImpl, github),
      );
    },
  );

  app.post<{
    Params: { sessionId: string };
    Body: { tracker?: string; trackerName?: string; id?: string; title?: string; body?: string; labels?: string[]; priority?: string; parent?: string | null; createMissingLabels?: boolean; relations?: unknown; links?: unknown };
  }>(
    "/api/sessions/:sessionId/issue/edit",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const { tracker, trackerName, id, title, body, labels, priority, parent, createMissingLabels } = request.body ?? {};
      const hasLabels = labels !== undefined && labels.length > 0;
      const linkRequests = parseLinkRequests(request.body?.relations, request.body?.links);
      if (typeof linkRequests === "string") {
        reply.code(400).send({ error: linkRequests });
        return;
      }
      const hasLinks = Boolean(linkRequests.relations?.length || linkRequests.links?.length);
      if (!tracker || !id || (title === undefined && body === undefined && !hasLabels && priority === undefined && parent === undefined && !hasLinks)) {
        reply.code(400).send({ error: "tracker, id and at least one of title/body/label/priority/parent/relations/links are required" });
        return;
      }
      const patch = {
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { description: body } : {}),
        ...(hasLabels ? { labels } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(parent !== undefined ? { parent } : {}),
      };
      const dedup = {
        verb: "edit",
        content: JSON.stringify({ ...patch, createMissingLabels: createMissingLabels === true, linkRequests }),
        sets: true,
        // A cached answer would hide an add after a remove.
        skip: hasLinks,
      };
      return handleWrite(request.params.sessionId, tracker, trackerName, id, reply, "Failed to edit issue", dedup, (github) =>
        updateIssueForTracker(credentialStore, tracker, id, patch, trackerFetchImpl, github, {
          createMissingLabels: createMissingLabels === true,
          linkRequests,
        }),
      );
    },
  );

  app.post<{ Params: { sessionId: string }; Body: { tracker?: string; trackerName?: string; id?: string; status?: string } }>(
    "/api/sessions/:sessionId/issue/status",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const { tracker, trackerName, id, status } = request.body ?? {};
      if (!tracker || !id || !status?.trim()) {
        reply.code(400).send({ error: "tracker, id and status are required" });
        return;
      }
      return handleWrite(request.params.sessionId, tracker, trackerName, id, reply, "Failed to set status", { verb: "status", content: status, sets: true }, (github) =>
        setIssueStatusForTracker(credentialStore, tracker, id, status, trackerFetchImpl, github),
      );
    },
  );

  app.post<{ Params: { sessionId: string }; Body: { tracker?: string; trackerName?: string; id?: string; assignee?: string | null } }>(
    "/api/sessions/:sessionId/issue/assign",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const { tracker, trackerName, id } = request.body ?? {};
      const assignee = request.body?.assignee ?? null;
      if (!tracker || !id) {
        reply.code(400).send({ error: "tracker and id are required" });
        return;
      }
      return handleWrite(request.params.sessionId, tracker, trackerName, id, reply, "Failed to set assignee", { verb: "assign", content: JSON.stringify(assignee), sets: true }, async (github) => {
        const outcome = await setIssueAssigneeForTracker(credentialStore, tracker, id, assignee, trackerFetchImpl, github);
        if (assignee?.trim().toLowerCase() !== "me") dropIssueClaims(sessionManager, github, tracker as TrackerId, id);
        return outcome;
      });
    },
  );
}
