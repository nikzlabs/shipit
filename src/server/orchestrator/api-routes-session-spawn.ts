import { randomUUID } from "node:crypto";
import { sendServiceError } from "./api-route-errors.js";
import { etagFor, matchesIfNoneMatch } from "./http-etag.js";
import { varyOnEncoding } from "./json-compression.js";
import type { FastifyInstance } from "fastify";
import type { ApiDeps } from "./api-routes.js";
import { emitChatCard } from "./chat-card-persistence.js";
import { prepareShipitFixSpawn } from "./api-routes-shipit-fix.js";
import { SpawnClaims } from "./services/spawn-idempotency.js";
import { recordRestartRequest } from "./services/agent-restart-request.js";
import { assertChildOfParent } from "./services/child-sessions.js";
import { setDoneMark } from "./services/session-done-mark.js";
import { recordCompactionRequest } from "./services/agent-compaction-request.js";

import {
  getGitLog,
  getUsageStats,
  getChatHistory,
  spawnChildSession,
  ChildLimitError,
  SpawnRepositoryUntrustedError,
  resolveNamedSpawnRepo,
  listSpawnRepos,
  discardSpawnedChild,
  parseSpawnTarget,
  listSpawnedChildren,
  getSpawnedChild,
  sendChildMessage,
  postSessionMessage,
  waitForChildIdle,
  registerMergeWatch,
  armFollowupNote,
  armSelfMergeWatch,
  deliverSessionReport,
  resolveSessionCohort,
  DEFAULT_WAIT_FOR_CHILD_IDLE_MS,
  MAX_WAIT_FOR_CHILD_IDLE_MS,
  ServiceError,
  recordSpawnInvocation,
  classifySpawnFailure,
  DEFAULT_MAX_SHIPIT_FIX_SESSIONS_PER_TURN,
} from "./services/index.js";
import type { AgentId } from "../shared/types.js";
import { getErrorMessage } from "./validation.js";
import { openCodeAccountContextWindow } from "../shared/opencode-spawn-shaping.js";
import { AgentTurnAdmissionError } from "./session-runner.js";
import type { SessionInbox } from "./services/session-inbox.js";

// Bump when row decoding, selection, wire projection, or payload assembly changes
// without a data write; transcriptRevision cannot invalidate those cached responses.
const HISTORY_VALIDATOR_VERSION = 1;

type SpawnResult = Awaited<ReturnType<typeof spawnChildSession>>;

interface SpawnOutcome {
  sessionId: SpawnResult["sessionId"];
  branch: SpawnResult["branch"];
  status: "running";
  session: SpawnResult["session"];
}

export async function registerSessionSpawnRoutes(
  app: FastifyInstance,
  deps: ApiDeps,
): Promise<void> {
  const { sessionManager, createGitManager } = deps;

  const discardChild = (childId: string): Promise<void> => discardSpawnedChild(deps, childId);

  // Collapses a retry of a spawn whose response was lost. docs/306-spawn-retry-safety.
  const spawnClaims = new SpawnClaims<SpawnOutcome>();

  app.get<{ Params: { id: string } }>("/api/sessions/:id/history", async (request, reply) => {
    const session = sessionManager.get(request.params.id);
    if (!session) {
      reply.code(404).send({ error: "Session not found" });
      return;
    }
    let commits: Awaited<ReturnType<typeof getGitLog>> = [];
    if (session.workspaceDir) {
      try {
        const git = createGitManager(session.workspaceDir);
        commits = await getGitLog(git);
      } catch {
        // No git repo — empty log
      }
    }

    const runner = deps.runnerRegistry.get(request.params.id);
    const agentRunning = runner?.running ?? false;
    const backgroundTasks = runner?.backgroundWorkDescriptions ?? [];
    const rewindSnapshot = deps.chatHistoryManager.latestRewindSnapshot(request.params.id);

    const turnUsage = deps.usageManager.getPerTurnUsage(request.params.id);
    const lastModel = [...turnUsage].reverse().find((t) => t.model)?.model;
    const contextWindowTokens = openCodeAccountContextWindow(session.agentId, session.serviceId, session.billingMode, lastModel);
    const sessionUsage = deps.usageManager.getSessionUsage(request.params.id) ?? null;
    const tokenTotals = deps.usageManager.getSessionTokenTotals(request.params.id);

    const presentations = deps.presentStore?.listForClient(request.params.id) ?? [];
    const armedItems = deps.armedItems?.list(request.params.id) ?? [];

    const rest = {
      commits,
      agentRunning,
      backgroundTasks,
      rewindSnapshot,
      turnUsage,
      ...(contextWindowTokens ? { contextWindowTokens } : {}),
      sessionUsage,
      cumulativeInputTokens: tokenTotals?.cumulativeInputTokens,
      cumulativeOutputTokens: tokenTotals?.cumulativeOutputTokens,
      presentations,
      armedItems,
    };

    // Include every response source in the validator without loading the transcript.
    const transcriptRevision = deps.chatHistoryManager.transcriptRevision(request.params.id);
    const etag = etagFor(JSON.stringify([
      HISTORY_VALIDATOR_VERSION,
      request.params.id,
      transcriptRevision,
      rest,
    ]));
    varyOnEncoding(reply);
    if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
      reply.header("etag", etag).code(304).send();
      return;
    }
    // Use persisted rows only; adding runner.chatMessageGroups would duplicate live WS content.
    const messages = getChatHistory(deps.chatHistoryManager, request.params.id) as unknown as Record<string, unknown>[];
    const body = JSON.stringify({ messages, ...rest });
    reply.header("etag", etag).header("cache-control", "no-cache").type("application/json");
    return reply.send(body);
  });

  app.get<{ Params: { id: string } }>("/api/sessions/:id/usage", async (request, reply) => {
    const session = sessionManager.get(request.params.id);
    if (!session) {
      reply.code(404).send({ error: "Session not found" });
      return;
    }
    return { stats: getUsageStats(deps.usageManager) };
  });

  app.post<{
    Params: { id: string };
    Body: { file?: string };
  }>("/api/sessions/:id/present", async (request, reply) => {
    const file = request.body?.file;
    if (typeof file !== "string" || file.length === 0) {
      reply.code(400).send({ error: "file is required" });
      return;
    }
    if (!sessionManager.get(request.params.id)) {
      reply.code(404).send({ error: "Session not found" });
      return;
    }
    const runner = deps.runnerRegistry.get(request.params.id);
    if (!runner) {
      reply.code(404).send({ error: "Session is not active" });
      return;
    }
    const presenter = runner as { presentFile?: (file: string) => Promise<unknown> };
    if (typeof presenter.presentFile !== "function") {
      reply.code(501).send({ error: "The Present tab is not supported on this runner" });
      return;
    }
    try {
      return await presenter.presentFile(file);
    } catch (err) {
      const message = getErrorMessage(err);
      reply.code(message.startsWith("Could not read file") ? 404 : 500).send({ error: message });
    }
  });

  app.delete<{
    Params: { id: string; presentId: string };
  }>("/api/sessions/:id/present/:presentId", async (request, reply) => {
    if (!sessionManager.get(request.params.id)) {
      reply.code(404).send({ error: "Session not found" });
      return;
    }
    const runner = deps.runnerRegistry.get(request.params.id);
    if (!runner) {
      reply.code(404).send({ error: "Session is not active" });
      return;
    }
    const presenter = runner as { removePresentation?: (presentId: string) => Promise<void> };
    if (typeof presenter.removePresentation !== "function") {
      reply.code(501).send({ error: "The Present tab is not supported on this runner" });
      return;
    }
    try {
      await presenter.removePresentation(request.params.presentId);
      return { ok: true };
    } catch (err) {
      reply.code(500).send({ error: getErrorMessage(err) });
    }
  });

  app.get<{
    Params: { id: string; presentId: string };
  }>("/api/sessions/:id/present/:presentId/content", async (request, reply) => {
    const session = sessionManager.get(request.params.id);
    if (!session) {
      reply.code(404).send({ error: "Session not found" });
      return;
    }
    const runner = deps.runnerRegistry.get(request.params.id);
    if (!runner) {
      reply.code(404).send({ error: "Session is not active" });
      return;
    }
    const proxy = runner as { proxyPresentRaw?: (id: string) => Promise<unknown> };
    if (typeof proxy.proxyPresentRaw !== "function") {
      reply.code(501).send({ error: "Present content is not supported on this runner" });
      return;
    }
    try {
      const result = await proxy.proxyPresentRaw(request.params.presentId) as {
        content: string;
        mimeType: string;
      };
      reply.header("Cache-Control", "no-store");
      return result;
    } catch (err) {
      const message = getErrorMessage(err);
      if (/not found|no longer on disk/i.test(message)) {
        const gone = /no longer on disk|Presentation not found/.test(message);
        reply.code(404).send({ error: message, ...(gone ? { code: "artifact_gone" } : {}) });
        return;
      }
      reply.code(500).send({ error: `Failed to fetch presentation: ${message}` });
    }
  });

  app.post<{
    Params: { parentId: string };
    Body: {
      prompt?: string;
      title?: string;
      agent?: AgentId;
      model?: string;
      role?: string;
      noRole?: boolean;
      agentId?: string;
      serviceId?: string;
      billingMode?: string;
      modelId?: string;
      reasoningEffort?: string;
      spawnedByTurn?: string;
      detached?: boolean;
      shipitSource?: boolean;
      approximateSource?: boolean;
      idempotencyKey?: string;
      /** docs/359 — required for a sandbox with the `sessions` grant; the sessions below one may name it too. */
      repoUrl?: unknown;
    };
  }>(
    "/api/sessions/:parentId/spawn",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const body = request.body ?? {};
      const parentAgentId = sessionManager.get(request.params.parentId)?.agentId;
      const effectiveAgentId =
        ((body.agentId ?? body.agent) as AgentId | undefined) ?? parentAgentId ?? deps.defaultAgentId;
      // Scoped by parent: one agent's key must never collapse onto another's spawn.
      const claimKey = body.idempotencyKey
        ? `${request.params.parentId}:${body.idempotencyKey}`
        : null;
      const runSpawn = async (namedRepoUrl: string | undefined): Promise<SpawnOutcome> => {
        const { effectivePrompt, sourceBase, repoUrlOverride = namedRepoUrl, shipitFixMeta } =
          await prepareShipitFixSpawn(deps, request.params.parentId, body);

        // Preserve empty overrides so the shared parser rejects them instead of inheriting defaults.
        const aliasedAgentId = body.agentId ?? body.agent;
        const aliasedModelId = body.modelId ?? body.model;
        const target = parseSpawnTarget(
          {
            ...(body.role !== undefined ? { role: body.role } : {}),
            ...(body.noRole !== undefined ? { noRole: body.noRole } : {}),
            ...(aliasedAgentId !== undefined ? { agentId: aliasedAgentId } : {}),
            ...(body.serviceId !== undefined ? { serviceId: body.serviceId } : {}),
            ...(body.billingMode !== undefined ? { billingMode: body.billingMode } : {}),
            ...(aliasedModelId !== undefined ? { modelId: aliasedModelId } : {}),
            ...(body.reasoningEffort !== undefined ? { reasoningEffort: body.reasoningEffort } : {}),
          },
          { parentBase: true },
        );

        const result = await spawnChildSession(
          sessionManager,
          deps.runnerRegistry,
          deps.claimSessionService,
          request.params.parentId,
          {
            prompt: effectivePrompt,
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(sourceBase !== undefined ? { base: sourceBase } : {}),
            workspaceNotices: deps.chatHistoryManager,
            target,
            ...(body.spawnedByTurn !== undefined ? { spawnedByTurn: body.spawnedByTurn } : {}),
            ...(body.detached ? { detached: true } : {}),
            ...(repoUrlOverride !== undefined ? { repoUrlOverride } : {}),
            // The claim can take minutes: a grant that the user took away meanwhile ends the spawn.
            ...(namedRepoUrl !== undefined
              ? { recheckAdmission: () => {
                  resolveNamedSpawnRepo(sessionManager, deps.repoStore, request.params.parentId, body.repoUrl);
                } }
              : {}),
            ...(body.shipitSource
              ? { maxSpawnedSessionsPerTurn: DEFAULT_MAX_SHIPIT_FIX_SESSIONS_PER_TURN }
              : {}),
          },
          deps.defaultAgentId,
          deps.credentialsDir,
          deps.credentialStore,
          deps.providerAccountManager,
          deps,
          discardChild,
        );
        const parentRunner = body.detached ? undefined : deps.runnerRegistry.get(request.params.parentId);
        if (parentRunner) {
          const spawnedSession = {
            childSessionId: result.sessionId,
            title: result.session.title,
            ...(result.branch ? { branch: result.branch } : {}),
            spawnedAt: result.session.createdAt,
            ...(shipitFixMeta ? { shipitFix: shipitFixMeta } : {}),
          };
          // The child exists and has its prompt. A card that cannot be recorded must not turn
          // that into "failed": the caller's retry would then create a second child.
          try {
            emitChatCard(
              parentRunner,
              { type: "session_spawned", sessionId: request.params.parentId, ...spawnedSession },
              { role: "assistant", text: "", spawnedSession },
              { chatHistoryManager: deps.chatHistoryManager, sessionId: request.params.parentId },
            );
          } catch (err) {
            console.error(`[spawn] Could not record the spawned card for ${result.sessionId}:`, err);
          }
        }

        recordSpawnInvocation({
          parentSessionId: request.params.parentId,
          ...(body.spawnedByTurn ? { spawnedByTurn: body.spawnedByTurn } : {}),
          agentId: result.agentId,
          outcome: "success",
          statusCode: 200,
          childSessionId: result.sessionId,
        });

        return {
          sessionId: result.sessionId,
          branch: result.branch,
          status: "running" as const,
          session: result.session,
        };
      };

      try {
        // Before the idempotency claim: a revoked grant is refused also on a repeated key.
        const namedRepoUrl = resolveNamedSpawnRepo(
          sessionManager, deps.repoStore, request.params.parentId, body.repoUrl,
        );
        if (!claimKey) return await runSpawn(namedRepoUrl);
        const { result, deduplicated } = await spawnClaims.run(claimKey, () => runSpawn(namedRepoUrl));
        // The caller is retrying a spawn whose response it never saw; tell it so, so it
        // can report the session as created rather than as newly created.
        return deduplicated ? { ...result, deduplicated: true } : result;
      } catch (err) {
        // The check before the claim makes the dispatch refusal unreachable unless trust changed
        // in between; it keeps its status and code instead of reading as a server fault.
        const refused = err instanceof ServiceError || err instanceof AgentTurnAdmissionError;
        const statusCode = refused ? err.statusCode : 500;
        const errorMessage = refused
          ? err.message
          : `Failed to spawn child session: ${getErrorMessage(err)}`;
        const code = err instanceof SpawnRepositoryUntrustedError || err instanceof AgentTurnAdmissionError
          || err instanceof ChildLimitError
          ? err.code
          : undefined;

        const parentRunner = body.detached ? undefined : deps.runnerRegistry.get(request.params.parentId);
        if (parentRunner) {
          const promptPreview = (body.prompt ?? "")
            .trim()
            .split(/\r?\n/)[0]
            .slice(0, 200);
          const spawnFailed = {
            id: `spawn-failed-${randomUUID()}`,
            message: errorMessage,
            statusCode,
            reason: classifySpawnFailure(statusCode, errorMessage),
            ...(body.title ? { title: body.title } : {}),
            ...(promptPreview ? { promptPreview } : {}),
            ...(body.shipitSource ? { shipitSource: true } : {}),
            failedAt: new Date().toISOString(),
          };
          try {
            emitChatCard(
              parentRunner,
              { type: "session_spawn_failed", sessionId: request.params.parentId, ...spawnFailed },
              { role: "assistant", text: "", spawnFailed },
              { chatHistoryManager: deps.chatHistoryManager, sessionId: request.params.parentId },
            );
          } catch (cardErr) {
            console.error(`[spawn] Could not record the failure card for ${request.params.parentId}:`, cardErr);
          }
        }

        recordSpawnInvocation({
          parentSessionId: request.params.parentId,
          ...(body.spawnedByTurn ? { spawnedByTurn: body.spawnedByTurn } : {}),
          agentId: effectiveAgentId,
          outcome: classifySpawnFailure(statusCode, errorMessage),
          statusCode,
          errorMessage,
        });

        reply.code(statusCode).send({
          error: errorMessage,
          ...(code ? { code } : {}),
          ...(err instanceof ChildLimitError ? { limit: err.limit } : {}),
        });
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId/spawn-repos",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        return { repos: listSpawnRepos(sessionManager, deps.repoStore, request.params.sessionId) };
      } catch (err) {
        sendServiceError(reply, err, "Failed to list the repositories");
      }
    },
  );

  const childProjections = {
    chatHistoryManager: deps.chatHistoryManager,
    prStatusPoller: deps.prStatusPoller,
  };

  app.get<{
    Params: { parentId: string };
    Querystring: { turn?: string };
  }>(
    "/api/sessions/:parentId/children",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const parent = sessionManager.get(request.params.parentId);
      if (!parent) {
        reply.code(404).send({ error: "Parent session not found" });
        return;
      }
      const children = listSpawnedChildren(
        sessionManager,
        deps.runnerRegistry,
        request.params.parentId,
        request.query.turn,
        childProjections,
      );
      return { children };
    },
  );

  app.get<{
    Params: { parentId: string; childId: string };
    Querystring: { wait?: string; timeout?: string; segment?: string };
  }>(
    "/api/sessions/:parentId/children/:childId",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        if (request.query.wait === "true") {
          const requestedTimeoutSecs = Number(request.query.timeout);
          const timeoutMs = Number.isFinite(requestedTimeoutSecs) && requestedTimeoutSecs > 0
            ? Math.min(Math.floor(requestedTimeoutSecs * 1000), MAX_WAIT_FOR_CHILD_IDLE_MS)
            : DEFAULT_WAIT_FOR_CHILD_IDLE_MS;
          const requestedSegmentSecs = Number(request.query.segment);
          const segmentMs = Number.isFinite(requestedSegmentSecs) && requestedSegmentSecs > 0
            ? Math.min(Math.floor(requestedSegmentSecs * 1000), MAX_WAIT_FOR_CHILD_IDLE_MS)
            : undefined;
          const result = await waitForChildIdle(
            sessionManager,
            deps.runnerRegistry,
            request.params.parentId,
            request.params.childId,
            { timeoutMs, ...(segmentMs !== undefined ? { segmentMs } : {}), projections: childProjections },
          );
          return {
            child: result.child,
            idle: result.idle,
            timedOut: result.timedOut,
            pending: result.pending,
            outcome: result.outcome,
          };
        }
        const child = getSpawnedChild(
          sessionManager,
          deps.runnerRegistry,
          request.params.parentId,
          request.params.childId,
          childProjections,
        );
        return { child };
      } catch (err) {
        sendServiceError(reply, err, "Failed to read child session");
      }
    },
  );

  app.post<{
    Params: { parentId: string; childId: string };
    Body: { text?: string };
  }>(
    "/api/sessions/:parentId/children/:childId/message",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        const result = await sendChildMessage(
          {
            sessionManager,
            runnerRegistry: deps.runnerRegistry,
            chatHistoryManager: deps.chatHistoryManager,
            sessionInbox: requireSessionInbox(deps),
          },
          request.params.parentId,
          request.params.childId,
          request.body?.text ?? "",
        );
        return result;
      } catch (err) {
        sendServiceError(reply, err, "Failed to send child message");
      }
    },
  );

  // docs/316-done-sessions-return-memory req 14.
  app.post<{ Params: { parentId: string; childId: string }; Body: { done?: unknown } | null }>(
    "/api/sessions/:parentId/children/:childId/done",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const { parentId, childId } = request.params;
      try {
        assertChildOfParent(sessionManager, parentId, childId);
        return await setDoneMark(deps.doneMarks, childId, request.body?.done, { parentId });
      } catch (err) {
        sendServiceError(reply, err, "Failed to change whether the spawned session is done");
      }
    },
  );

  // docs/316-done-sessions-return-memory req 13.
  app.post<{ Params: { sessionId: string }; Body: { done?: unknown } | null }>(
    "/api/sessions/:sessionId/done",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        return await setDoneMark(deps.doneMarks, request.params.sessionId, request.body?.done, { self: true });
      } catch (err) {
        sendServiceError(reply, err, "Failed to change whether this session is done");
      }
    },
  );

  app.post<{
    Params: { parentId: string; childId: string };
  }>(
    "/api/sessions/:parentId/children/:childId/notify-on-merge",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        const result = registerMergeWatch(
          sessionManager,
          deps.runnerRegistry,
          request.params.parentId,
          request.params.childId,
        );
        // A PR resolved before registration will not trigger a new poller transition.
        if (deps.mergeWatchManager) {
          void deps.mergeWatchManager.checkAndFireNow(request.params.childId).catch((err: unknown) => {
            console.error(`[merge-watch] register-time check failed for ${request.params.childId}:`, err);
          });
        }
        return {
          armed: true,
          state: result.state,
          alreadyArmed: result.alreadyArmed,
          ...(result.skipsPr !== undefined ? { skipsPr: result.skipsPr } : {}),
          noOpenPr: result.noOpenPr,
          childIdle: result.childIdle,
        };
      } catch (err) {
        const { parentId, childId } = request.params;
        if (err instanceof ServiceError) {
          console.warn(
            `[merge-watch] refused parent ${parentId}'s watch on ${childId}: ${err.statusCode} ${err.message}`,
          );
        } else {
          console.error(`[merge-watch] arming parent ${parentId}'s watch on ${childId} failed:`, err);
        }
        sendServiceError(reply, err, "Failed to register merge watch");
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId/notify-on-merge-self",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        const result = await armSelfMergeWatch(
          {
            sessionManager,
            githubAuthManager: deps.githubAuthManager,
            createGitManager,
            runnerRegistry: deps.runnerRegistry,
            chatHistoryManager: deps.chatHistoryManager,
            ...(deps.mergeWatchManager ? { mergeWatchManager: deps.mergeWatchManager } : {}),
          },
          request.params.sessionId,
        );
        return { armed: true, ...result };
      } catch (err) {
        const { sessionId } = request.params;
        if (err instanceof ServiceError) {
          console.warn(`[merge-watch] refused the self-watch of ${sessionId}: ${err.statusCode} ${err.message}`);
        } else {
          console.error(`[merge-watch] arming the self-watch of ${sessionId} failed:`, err);
        }
        sendServiceError(reply, err, "Failed to arm self merge-watch");
      }
    },
  );

  app.post<{ Params: { sessionId: string }; Body: { note?: string } }>(
    "/api/sessions/:sessionId/continue-after-rebase",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        const result = armFollowupNote(request.params.sessionId, request.body?.note);
        return { armed: true, ...result };
      } catch (err) {
        sendServiceError(reply, err, "Failed to arm the post-rebase follow-up");
      }
    },
  );

  // docs/321 — records the request only; the restart runs after the agent's turn ends.
  app.post<{ Params: { sessionId: string }; Body: { note?: string } }>(
    "/api/sessions/:sessionId/restart-after-turn",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        return recordRestartRequest(
          { sessionManager, containerManager: deps.containerManager ?? null },
          request.params.sessionId,
          request.body?.note,
        );
      } catch (err) {
        sendServiceError(reply, err, "Failed to record the restart request");
      }
    },
  );

  // docs/324-agent-requested-compaction — records the request only; it runs after the turn.
  app.post<{ Params: { sessionId: string }; Body: { instructions?: string; note?: string; userAsked?: boolean } }>(
    "/api/sessions/:sessionId/compact-after-turn",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        return recordCompactionRequest(
          {
            sessionManager,
            defaultAgentId: deps.defaultAgentId,
            isEnabled: () => deps.credentialStore.getAgentCompaction(),
            getCompactionMinimum: () => deps.credentialStore.getCompactionMinContextTokens(),
          },
          request.params.sessionId,
          request.body ?? {},
        );
      } catch (err) {
        sendServiceError(reply, err, "Failed to record the compaction request");
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId/cohort",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        return resolveSessionCohort(
          sessionManager,
          deps.runnerRegistry,
          request.params.sessionId,
          childProjections,
        );
      } catch (err) {
        sendServiceError(reply, err, "Failed to resolve session cohort");
      }
    },
  );

  app.post<{
    Params: { sessionId: string };
    Body: { body?: string; subject?: string; severity?: string; to?: string };
  }>(
    "/api/sessions/:sessionId/report",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      const payload = request.body ?? {};
      try {
        const result = await deliverSessionReport(
          {
            sessionManager,
            runnerRegistry: deps.runnerRegistry,
            chatHistoryManager: deps.chatHistoryManager,
            sessionInbox: requireSessionInbox(deps),
          },
          request.params.sessionId,
          {
            body: payload.body ?? "",
            ...(payload.subject !== undefined ? { subject: payload.subject } : {}),
            ...(payload.severity !== undefined ? { severity: payload.severity } : {}),
            ...(payload.to !== undefined ? { to: payload.to } : {}),
          },
        );
        return result;
      } catch (err) {
        sendServiceError(reply, err, "Failed to deliver session report");
      }
    },
  );

  // docs/328-session-message-inbox req 8 — not `containerAccessible`, so no agent can call it.
  app.post<{ Params: { id: string }; Body: { from?: unknown; text?: unknown } | null }>(
    "/api/sessions/:id/inbox",
    async (request, reply) => {
      try {
        return await postSessionMessage(
          {
            sessionManager,
            runnerRegistry: deps.runnerRegistry,
            chatHistoryManager: deps.chatHistoryManager,
            sessionInbox: requireSessionInbox(deps),
          },
          request.params.id,
          request.body?.from,
          request.body?.text,
        );
      } catch (err) {
        sendServiceError(reply, err, "Failed to deliver the message");
      }
    },
  );

  // docs/328-session-message-inbox — the calling session's own inbox, never another's.
  app.post<{ Params: { sessionId: string }; Body: { all?: boolean } }>(
    "/api/sessions/:sessionId/inbox/read",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        if (!sessionManager.get(request.params.sessionId)) throw new ServiceError(404, "Session not found");
        const all = request.body?.all === true;
        return {
          all,
          messages: requireSessionInbox(deps).read(request.params.sessionId, { all }),
        };
      } catch (err) {
        sendServiceError(reply, err, "Failed to read the inbox");
      }
    },
  );
}

function requireSessionInbox(deps: ApiDeps): SessionInbox {
  if (!deps.sessionInbox) throw new ServiceError(503, "Session messages are not available on this ShipIt instance.");
  return deps.sessionInbox;
}
