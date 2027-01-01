import type { FastifyInstance } from "fastify";
import { sendServiceError } from "./api-route-errors.js";
import type { ApiDeps } from "./api-routes.js";

import {
  getSessionStatus,
  listAllSessions,
  unarchiveSession,
  renameSession,
  renameSessionByAgent,
  setSessionPinned,
  setKeepPreviewRunning,
  setSessionMuted,
  reorderSessionPins,
  archiveSession,
  applyTemplate,
  createSandboxSession,
  readSandboxCapabilities,
  updateSandboxCapabilities,
  createHeadlessSession,
  headlessSessionDeps,
  ServiceError,
} from "./services/index.js";
import type { AgentId, IssueRef, PermissionMode, SessionCapabilities } from "../shared/types.js";
import { readPermissionMode } from "../shared/session-start-spec.js";
import type { BillingMode } from "../shared/catalogue/index.js";
import { isAgentWorking } from "./session-runner.js";
import { getErrorMessage } from "./validation.js";
import { markIssueStartedFromSeed } from "./issue-lifecycle.js";
import { attachSeededIssue } from "./services/issue-sessions.js";
import { setSessionAgentCards } from "./services/agent-cards.js";
import { setSessionAgentMerge } from "./services/session-agent-merge.js";
import { setSessionChildLimit } from "./services/session-child-limit.js";
import { setDoneMark } from "./services/session-done-mark.js";
import { setSessionInstructions } from "./services/session-instructions.js";
import { setSessionParent } from "./services/session-parent.js";
import { dismissNonTurnFailure } from "./services/non-turn-work.js";

/** `POST /api/sessions/headless`, as a JSON body or as multipart field names. */
export interface HeadlessSessionBody {
  repoUrl?: string;
  initialPrompt?: string;
  agent?: AgentId;
  model?: string;
  reasoning?: string;
  issueRef?: IssueRef;
  armAutoMerge?: boolean;
  serviceId?: string;
  billingMode?: BillingMode;
  role?: string;
  dictated?: boolean;
  /** true: contained; false: open; null or absent: inherit. */
  networkMode?: boolean | null;
  permissionMode?: PermissionMode;
}

export interface SandboxSessionBody {
  capabilities?: Partial<SessionCapabilities>;
}

export interface SessionCapabilitiesBody {
  capabilities?: unknown;
}

export async function registerSessionCrudRoutes(
  app: FastifyInstance,
  deps: ApiDeps,
): Promise<void> {
  const { sessionManager, createGitManager, createRepoGit } = deps;

  app.get<{ Params: { id: string } }>("/api/sessions/:id/status", async (request, reply) => {
    const session = sessionManager.get(request.params.id);
    if (!session) {
      reply.code(404).send({ error: "Session not found" });
      return;
    }
    return {
      sessionId: request.params.id,
      ...getSessionStatus(deps.runnerRegistry, request.params.id),
    };
  });

  app.get("/api/sessions/all", async () => {
    return { sessions: listAllSessions(sessionManager) };
  });

  app.post<{ Params: { id: string } }>(
    "/api/sessions/:id/unarchive",
    async (request, reply) => {
      try {
        const result = await unarchiveSession(
          sessionManager,
          createRepoGit,
          deps.getSharedRepoDir,
          deps.githubAuthManager,
          deps.repoStore,
          request.params.id,
          deps.prStatusPoller,
          createGitManager,
        );
        deps.releaseStatusPoller?.notifySessionRestored();
        deps.sseBroadcast("session_list", { sessions: result.sessions });
        return result;
      } catch (err) {
        sendServiceError(reply, err, "Failed to unarchive session");
      }
    },
  );

  app.post<{ Params: { id: string; cardId: string } }>(
    "/api/sessions/:id/non-turn-failure/:cardId/dismiss",
    async (request, reply) => {
      if (!deps.chatHistoryManager) {
        reply.code(503).send({ error: "Chat history is unavailable" });
        return;
      }
      const dismissed = dismissNonTurnFailure(
        {
          getRunnerRegistry: () => deps.runnerRegistry,
          chatHistoryManager: deps.chatHistoryManager,
        },
        request.params.id,
        request.params.cardId,
      );
      if (!dismissed) {
        reply.code(404).send({ error: "No such notice in this session" });
        return;
      }
      return { dismissed: true };
    },
  );

  app.patch<{ Params: { id: string }; Body: { title: string } }>(
    "/api/sessions/:id",
    async (request, reply) => {
      try {
        const session = renameSession(sessionManager, request.params.id, request.body.title);
        deps.sseBroadcast("session_renamed", { session: sessionManager.listRow(session) });
        return { session };
      } catch (err) {
        sendServiceError(reply, err, "Failed to rename session");
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { title?: string } }>(
    "/api/sessions/:id/rename",
    { config: { containerAccessible: true } },
    async (request, reply) => {
      try {
        return renameSessionByAgent(
          {
            sessionManager,
            runnerRegistry: deps.runnerRegistry,
            chatHistoryManager: deps.chatHistoryManager,
            sseBroadcast: deps.sseBroadcast,
          },
          request.params.id,
          request.body?.title,
        );
      } catch (err) {
        sendServiceError(reply, err, "Failed to rename session");
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/sessions/:id/pin",
    async (request, reply) => {
      try {
        const { session, sessions } = setSessionPinned(sessionManager, request.params.id, true);
        deps.sseBroadcast("session_list", { sessions });
        return { session };
      } catch (err) {
        sendServiceError(reply, err, "Failed to pin session");
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/sessions/:id/pin",
    async (request, reply) => {
      try {
        const { session, sessions } = setSessionPinned(sessionManager, request.params.id, false);
        deps.sseBroadcast("session_list", { sessions });
        return { session };
      } catch (err) {
        sendServiceError(reply, err, "Failed to unpin session");
      }
    },
  );

  app.put<{ Params: { id: string }; Body: { enabled?: unknown } }>(
    "/api/sessions/:id/keep-preview-running",
    async (request, reply) => {
      try {
        if (typeof request.body?.enabled !== "boolean") {
          throw new ServiceError(400, "enabled must be a boolean");
        }
        const result = setKeepPreviewRunning(
          sessionManager,
          request.params.id,
          request.body.enabled,
          (session) => {
            if (!session.workspaceDir) throw new ServiceError(409, "Session has no workspace to preview");
            if (session.diskTier === "light") sessionManager.setDiskTier(session.id, "hot");
            deps.runnerRegistry.getOrCreate(
              session.id,
              session.workspaceDir,
              session.agentId ?? deps.defaultAgentId,
            );
          },
        );
        deps.sseBroadcast("session_list", { sessions: result.sessions });
        return { session: result.session };
      } catch (err) {
        sendServiceError(reply, err, "Failed to update preview reservation");
      }
    },
  );

  app.put<{ Params: { id: string }; Body: { muted?: unknown } }>(
    "/api/sessions/:id/muted",
    async (request, reply) => {
      try {
        if (typeof request.body?.muted !== "boolean") {
          throw new ServiceError(400, "muted must be a boolean");
        }
        const runner = deps.runnerRegistry.get(request.params.id);
        const agentWorking = isAgentWorking(runner) || (runner?.awaitingPermissionIds.size ?? 0) > 0;
        const result = setSessionMuted(
          sessionManager,
          request.params.id,
          request.body.muted,
          agentWorking,
        );
        deps.sseBroadcast("session_list", { sessions: result.sessions });
        return { session: result.session };
      } catch (err) {
        sendServiceError(reply, err, "Failed to update session mute");
      }
    },
  );

  // docs/359-agent-cards-per-session — browser side only, so not `containerAccessible`.
  app.put<{ Params: { id: string }; Body: { enabled?: unknown } }>(
    "/api/sessions/:id/agent-cards",
    async (request, reply) => {
      try {
        if (typeof request.body?.enabled !== "boolean") {
          throw new ServiceError(400, "enabled must be a boolean");
        }
        return setSessionAgentCards(deps, request.params.id, request.body.enabled);
      } catch (err) {
        sendServiceError(reply, err, "Failed to update the agent cards");
      }
    },
  );

  // docs/362-agent-merge-per-session req 5 — not `containerAccessible`, so no agent can set it.
  app.put<{ Params: { id: string }; Body: { mode?: unknown } | null }>(
    "/api/sessions/:id/agent-merge",
    async (request, reply) => {
      try {
        return setSessionAgentMerge(deps, request.params.id, request.body?.mode);
      } catch (err) {
        sendServiceError(reply, err, "Failed to update whether agents may merge");
      }
    },
  );

  // docs/363-child-session-limit req 5 — not `containerAccessible`, so no agent can set it.
  app.put<{ Params: { id: string }; Body: { limit?: unknown } | null }>(
    "/api/sessions/:id/child-limit",
    async (request, reply) => {
      try {
        return setSessionChildLimit(deps, request.params.id, request.body?.limit);
      } catch (err) {
        sendServiceError(reply, err, "Failed to update the limit of child sessions");
      }
    },
  );

  // docs/316-done-sessions-return-memory req 15. Agents use the two routes in api-routes-session-spawn.ts.
  app.put<{ Params: { id: string }; Body: { done?: unknown } | null }>(
    "/api/sessions/:id/done",
    async (request, reply) => {
      try {
        return await setDoneMark(deps.doneMarks, request.params.id, request.body?.done);
      } catch (err) {
        sendServiceError(reply, err, "Failed to change whether the session is done");
      }
    },
  );

  // docs/360-session-instructions req 4 — not `containerAccessible`, so no agent can set it.
  app.put<{ Params: { id: string }; Body: { text?: unknown } | null }>(
    "/api/sessions/:id/instructions",
    async (request, reply) => {
      try {
        return setSessionInstructions(deps, request.params.id, request.body?.text);
      } catch (err) {
        sendServiceError(reply, err, "Failed to update the session's instructions");
      }
    },
  );

  // docs/361-session-parent req 7 — not `containerAccessible`, so no agent can call it.
  app.put<{ Params: { id: string }; Body: { parentSessionId?: unknown } | null }>(
    "/api/sessions/:id/parent",
    async (request, reply) => {
      try {
        return setSessionParent(deps, request.params.id, request.body?.parentSessionId);
      } catch (err) {
        sendServiceError(reply, err, "Failed to set the session's parent");
      }
    },
  );

  app.post<{ Body: { remoteUrl: string; ids: string[] } }>(
    "/api/sessions/pin-order",
    async (request, reply) => {
      try {
        const { remoteUrl, ids } = request.body;
        const { sessions } = reorderSessionPins(sessionManager, remoteUrl, ids);
        deps.sseBroadcast("session_list", { sessions });
        return { sessions };
      } catch (err) {
        sendServiceError(reply, err, "Failed to reorder pins");
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/sessions/:id",
    async (request, reply) => {
      try {
        const result = await archiveSession(
          sessionManager,
          deps.runnerRegistry,
          deps.getSharedRepoDir,
          request.params.id,
          deps.pruneSessionVolumes,
          deps.containerManager,
          deps.removeSessionLogs,
          createGitManager,
          deps.stopRetainedStack,
        );
        deps.kickDiskEscalation?.();
        return result;
      } catch (err) {
        sendServiceError(reply, err, "Failed to archive session");
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { templateId: string; targetSessionId?: string } }>(
    "/api/sessions/:id/template",
    async (request, reply) => {
      try {
        const result = await applyTemplate(
          sessionManager, createGitManager, deps.createSessionDir,
          request.body.templateId, request.params.id === "new" ? undefined : request.params.id,
          request.body.targetSessionId,
        );
        return { templateId: result.templateId, name: result.name, session: result.session, seedPrompt: result.seedPrompt };
      } catch (err) {
        sendServiceError(reply, err, "Failed to apply template");
      }
    },
  );

  app.post<{ Body: SandboxSessionBody }>(
    "/api/sessions/sandbox",
    async (request, reply) => {
      try {
        const result = await createSandboxSession(
          sessionManager,
          deps.createSessionDir,
          request.body?.capabilities,
        );
        deps.sseBroadcast("session_list", { sessions: sessionManager.list() });
        return { session: result.session, capabilities: result.capabilities };
      } catch (err) {
        sendServiceError(reply, err, "Failed to create sandbox session");
      }
    },
  );

  // Keep capability updates browser-only so containers cannot grant themselves access.
  const sessionSettingsDeps = () => ({
    sessionManager,
    runnerRegistry: deps.runnerRegistry,
    chatHistoryManager: deps.chatHistoryManager,
    ...(deps.containerManager ? { containerManager: deps.containerManager } : {}),
    sseBroadcast: deps.sseBroadcast,
  });

  app.get<{ Params: { id: string } }>(
    "/api/sessions/:id/capabilities",
    async (request, reply) => {
      try {
        return readSandboxCapabilities(sessionSettingsDeps(), request.params.id);
      } catch (err) {
        sendServiceError(reply, err, "Failed to read capabilities");
      }
    },
  );

  app.put<{ Params: { id: string }; Body: SessionCapabilitiesBody }>(
    "/api/sessions/:id/capabilities",
    async (request, reply) => {
      try {
        return updateSandboxCapabilities(
          sessionSettingsDeps(),
          request.params.id,
          request.body?.capabilities,
        );
      } catch (err) {
        sendServiceError(reply, err, "Failed to update capabilities");
      }
    },
  );

  app.post<{ Body: HeadlessSessionBody }>(
    "/api/sessions/headless",
    async (request, reply) => {
      let repoUrl = "";
      let initialPrompt = "";
      let agent: AgentId | undefined;
      let model: string | undefined;
      let serviceId: string | undefined;
      let billingMode: BillingMode | undefined;
      let reasoning: string | undefined;
      let role: string | undefined;
      let issueRef: IssueRef | undefined;
      let armAutoMerge = false;
      let dictated = false;
      let networkMode: boolean | null | undefined;
      let requestedMode: unknown;
      const uploadInputs: { filename: string; data: Buffer }[] = [];

      if (request.isMultipart()) {
        try {
          for await (const part of request.parts()) {
            if (part.type === "file") {
              const buf = await part.toBuffer();
              uploadInputs.push({ filename: part.filename, data: buf });
              continue;
            }
            const value = typeof part.value === "string" ? part.value : "";
            // Typed so that a field read here is a field of the body type, which the session-start guard maps.
            switch (part.fieldname as keyof HeadlessSessionBody) {
              case "repoUrl":
                repoUrl = value;
                break;
              case "initialPrompt":
                initialPrompt = value;
                break;
              case "agent":
                agent = value as AgentId;
                break;
              case "model":
                model = value;
                break;
              case "serviceId":
                serviceId = value;
                break;
              case "billingMode":
                if (value === "sub" || value === "key") billingMode = value;
                break;
              case "reasoning":
                reasoning = value;
                break;
              case "role":
                role = value;
                break;
              case "armAutoMerge":
                armAutoMerge = value === "true";
                break;
              case "dictated":
                dictated = value === "true";
                break;
              case "networkMode":
                if (value === "true") networkMode = true;
                else if (value === "false") networkMode = false;
                break;
              case "permissionMode":
                requestedMode = value;
                break;
              default:
                break;
            }
          }
        } catch (err) {
          reply.code(400).send({ error: `Invalid multipart body: ${getErrorMessage(err)}` });
          return;
        }
      } else {
        const body = request.body ?? {};
        repoUrl = body.repoUrl ?? "";
        initialPrompt = body.initialPrompt ?? "";
        agent = body.agent;
        model = body.model;
        serviceId = body.serviceId;
        billingMode = body.billingMode;
        reasoning = body.reasoning;
        role = body.role;
        issueRef = body.issueRef;
        if (body.armAutoMerge !== undefined && typeof body.armAutoMerge !== "boolean") {
          reply.code(400).send({ error: "armAutoMerge must be a boolean" });
          return;
        }
        armAutoMerge = body.armAutoMerge === true;
        if (body.dictated !== undefined && typeof body.dictated !== "boolean") {
          reply.code(400).send({ error: "dictated must be a boolean" });
          return;
        }
        dictated = body.dictated === true;
        if (
          body.networkMode !== undefined
          && body.networkMode !== null
          && typeof body.networkMode !== "boolean"
        ) {
          reply.code(400).send({ error: "networkMode must be true, false, or null" });
          return;
        }
        networkMode = body.networkMode;
        requestedMode = body.permissionMode;
      }
      const permissionMode = readPermissionMode(requestedMode);
      if (requestedMode !== undefined && permissionMode === undefined) {
        reply.code(400).send({ error: "permissionMode must be plan, guarded or auto" });
        return;
      }

      try {
        const result = await createHeadlessSession(
          headlessSessionDeps({ ...deps, claimService: deps.claimSessionService, graduationDeps: deps }),
          {
            target: { kind: "repo", repoUrl },
            params: {
              ...(agent !== undefined ? { agent } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(serviceId !== undefined ? { serviceId } : {}),
              ...(billingMode !== undefined ? { billingMode } : {}),
              ...(reasoning !== undefined ? { reasoning } : {}),
              ...(role !== undefined && role !== "" ? { role } : {}),
              armAutoMerge,
              ...(networkMode !== undefined ? { networkMode } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
            },
            prompt: initialPrompt,
            ...(issueRef !== undefined ? { issueRef } : {}),
            ...(uploadInputs.length > 0 ? { uploads: uploadInputs } : {}),
            ...(dictated ? { dictated: true } : {}),
          },
        );
        if (issueRef && deps.credentialStore && deps.chatHistoryManager) {
          const lifecycleDeps = {
            credentialStore: deps.credentialStore,
            ...(deps.trackerFetchImpl ? { trackerFetchImpl: deps.trackerFetchImpl } : {}),
            githubAuthManager: deps.githubAuthManager,
            sessionManager,
            chatHistoryManager: deps.chatHistoryManager,
            runnerRegistry: deps.runnerRegistry,
            issueTriggers: deps.issueTriggers,
          };
          if (deps.issueTriggers) attachSeededIssue(deps.issueTriggers.links, result.sessionId, issueRef);
          void markIssueStartedFromSeed(lifecycleDeps, result.sessionId, issueRef).catch(
            (err: unknown) => {
              console.warn("[api-routes-session] seed 'started' failed:", err);
            },
          );
        }

        return {
          sessionId: result.sessionId,
          branch: result.branch,
          status: "running" as const,
          session: result.session,
        };
      } catch (err) {
        sendServiceError(reply, err, "Couldn't start a session — try again");
      }
    },
  );
}
