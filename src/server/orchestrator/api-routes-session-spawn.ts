import { randomUUID } from "node:crypto";
import { etagFor, matchesIfNoneMatch } from "./http-etag.js";
import type { FastifyInstance } from "fastify";
import type { ApiDeps } from "./api-routes.js";
import { emitChatCard } from "./chat-card-persistence.js";
import { prepareShipitFixSpawn } from "./api-routes-shipit-fix.js";
import { SpawnClaims } from "./services/spawn-idempotency.js";
import { recordRestartRequest } from "./services/agent-restart-request.js";
import { recordCompactionRequest } from "./services/agent-compaction-request.js";

import {
  getGitLog,
  getUsageStats,
  listWorktrees,
  getChatHistory,
  spawnChildSession,
  SpawnRepositoryUntrustedError,
  discardSpawnedChild,
  parseSpawnTarget,
  listSpawnedChildren,
  getSpawnedChild,
  sendChildMessage,
  ResolvedChildMessageError,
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

  const graduationDeps = {
    sessionManager,
    runnerRegistry: deps.runnerRegistry,
    repoStore: deps.repoStore,
    createGitManager,
    ...(deps.prStatusPoller ? { prStatusPoller: deps.prStatusPoller } : {}),
    sseBroadcast: deps.sseBroadcast,
    ...(deps.ensureAgentTokenFresh ? { ensureAgentTokenFresh: deps.ensureAgentTokenFresh } : {}),
    providerAccountManager: deps.providerAccountManager,
    ...(deps.credentialsDir ? { credentialsDir: deps.credentialsDir } : {}),
    credentialStore: deps.credentialStore,
    chatHistoryManager: deps.chatHistoryManager,
    usageManager: deps.usageManager,
  };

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

  app.get<{ Params: { id: string } }>("/api/sessions/:id/worktrees", async (request, reply) => {
    const session = sessionManager.get(request.params.id);
    if (!session) {
      reply.code(404).send({ error: "Session not found" });
      return;
    }
    return { worktrees: listWorktrees(sessionManager, request.params.id) };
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
        reply.code(404).send({ error: message });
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
      const runSpawn = async (): Promise<SpawnOutcome> => {
        const { effectivePrompt, sourceBase, repoUrlOverride, shipitFixMeta } =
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
            ...(body.shipitSource
              ? { maxSpawnedSessionsPerTurn: DEFAULT_MAX_SHIPIT_FIX_SESSIONS_PER_TURN }
              : {}),
          },
          deps.defaultAgentId,
          deps.credentialsDir,
          deps.credentialStore,
          deps.providerAccountManager,
          graduationDeps,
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
        if (!claimKey) return await runSpawn();
        const { result, deduplicated } = await spawnClaims.run(claimKey, runSpawn);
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
          emitChatCard(
            parentRunner,
            { type: "session_spawn_failed", sessionId: request.params.parentId, ...spawnFailed },
            { role: "assistant", text: "", spawnFailed },
            { chatHistoryManager: deps.chatHistoryManager, sessionId: request.params.parentId },
          );
        }

        recordSpawnInvocation({
          parentSessionId: request.params.parentId,
          ...(body.spawnedByTurn ? { spawnedByTurn: body.spawnedByTurn } : {}),
          agentId: effectiveAgentId,
          outcome: classifySpawnFailure(statusCode, errorMessage),
          statusCode,
          errorMessage,
        });

        reply.code(statusCode).send({ error: errorMessage, ...(code ? { code } : {}) });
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
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to read child session: ${getErrorMessage(err)}` });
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
        if (err instanceof ResolvedChildMessageError) {
          reply.code(409).send({
            error: err.message,
            sessionId: err.child.id,
            title: err.child.title,
            reason: "resolved",
            delivered: false,
          });
          return;
        }
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to send child message: ${getErrorMessage(err)}` });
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
        };
      } catch (err) {
        const { parentId, childId } = request.params;
        if (err instanceof ServiceError) {
          console.warn(
            `[merge-watch] refused parent ${parentId}'s watch on ${childId}: ${err.statusCode} ${err.message}`,
          );
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        console.error(`[merge-watch] arming parent ${parentId}'s watch on ${childId} failed:`, err);
        reply.code(500).send({ error: `Failed to register merge watch: ${getErrorMessage(err)}` });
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
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        console.error(`[merge-watch] arming the self-watch of ${sessionId} failed:`, err);
        reply.code(500).send({ error: `Failed to arm self merge-watch: ${getErrorMessage(err)}` });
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
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to arm the post-rebase follow-up: ${getErrorMessage(err)}` });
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
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to record the restart request: ${getErrorMessage(err)}` });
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
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to record the compaction request: ${getErrorMessage(err)}` });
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
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to resolve session cohort: ${getErrorMessage(err)}` });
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
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to deliver session report: ${getErrorMessage(err)}` });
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
        if (err instanceof ServiceError) {
          reply.code(err.statusCode).send({ error: err.message });
          return;
        }
        reply.code(500).send({ error: `Failed to read the inbox: ${getErrorMessage(err)}` });
      }
    },
  );
}

function requireSessionInbox(deps: ApiDeps): SessionInbox {
  if (!deps.sessionInbox) throw new ServiceError(503, "Session messages are not available on this ShipIt instance.");
  return deps.sessionInbox;
}
