// Recovery must remain available when the session WebSocket or worker fails.

import type { FastifyInstance } from "fastify";
import { sendServiceError } from "./api-route-errors.js";
import type { ApiDeps } from "./api-routes.js";
import type { ServiceManager } from "./service-manager.js";

import {
  getContainerHealth,
  getSessionDiagnostics,
  killAgent,
  restartAgent,
  restartContainer,
} from "./services/index.js";
import { postInterruptCommitDepsFrom } from "./services/post-interrupt-commit.js";
import { cancelUserRestart, deferRestartToTurnEnd } from "./services/agent-restart-request.js";
import { accountServiceForHarness } from "./provider-account-manager.js";

export async function registerContainerRoutes(
  app: FastifyInstance,
  deps: ApiDeps,
): Promise<void> {
  const { sessionManager } = deps;

  app.get<{ Params: { id: string } }>(
    "/api/sessions/:id/container/health",
    async (request, reply) => {
      const session = sessionManager.get(request.params.id);
      if (!session) {
        reply.code(404).send({ error: "Session not found" });
        return;
      }
      try {
        return await getContainerHealth(
          {
            containerManager: deps.containerManager ?? null,
            runnerRegistry: deps.runnerRegistry,
          },
          request.params.id,
        );
      } catch (err) {
        sendServiceError(reply, err, "Failed to read container health");
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/sessions/:id/diagnostics",
    async (request, reply) => {
      const session = sessionManager.get(request.params.id);
      if (!session) {
        reply.code(404).send({ error: "Session not found" });
        return;
      }
      try {
        return await getSessionDiagnostics(
          {
            containerManager: deps.containerManager ?? null,
            runnerRegistry: deps.runnerRegistry,
            serviceManagers: deps.serviceManagers ?? new Map<string, ServiceManager>(),
            getLogBuffer: deps.getLogBuffer ?? (() => []),
            getWorkspaceDir: (id) => sessionManager.get(id)?.workspaceDir ?? null,
            getSessionRoute: (id) => sessionManager.get(id),
            // The id names the account's own service, which can differ from the harness's (docs/340).
            getAccountLabel: (provider, accountId) =>
              (deps.providerAccountManager.getByRouteId(accountId)
                ?? deps.providerAccountManager.get(accountServiceForHarness(provider), accountId))?.label,
            ...(deps.oomBreaker ? { oomBreaker: deps.oomBreaker } : {}),
          },
          request.params.id,
        );
      } catch (err) {
        sendServiceError(reply, err, "Failed to read diagnostics");
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/sessions/:id/agent/kill",
    async (request, reply) => {
      try {
        const result = await killAgent(
          {
            sessionManager: deps.sessionManager,
            containerManager: deps.containerManager ?? null,
            runnerRegistry: deps.runnerRegistry,
            defaultAgentId: deps.defaultAgentId,
            ...postInterruptCommitDepsFrom(deps),
          },
          request.params.id,
          { stoppedByUser: true },
        );
        return result;
      } catch (err) {
        sendServiceError(reply, err, "Failed to kill agent");
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/sessions/:id/container/restart",
    async (request, reply) => {
      try {
        const result = await restartContainer(
          {
            sessionManager: deps.sessionManager,
            containerManager: deps.containerManager ?? null,
            runnerRegistry: deps.runnerRegistry,
            defaultAgentId: deps.defaultAgentId,
            ...(deps.oomBreaker ? { oomBreaker: deps.oomBreaker } : {}),
            ...(deps.loopDetector ? { loopDetector: deps.loopDetector } : {}),
            sseBroadcast: deps.sseBroadcast,
            ...postInterruptCommitDepsFrom(deps),
          },
          request.params.id,
        );
        return result;
      } catch (err) {
        sendServiceError(reply, err, "Failed to restart container");
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { afterTurn?: boolean } | undefined }>(
    "/api/sessions/:id/agent/container/restart",
    async (request, reply) => {
      try {
        const { id } = request.params;
        const deferDeps = {
          sessionManager,
          containerManager: deps.containerManager ?? null,
          runnerRegistry: deps.runnerRegistry,
        };
        if (request.body?.afterTurn === true && deferRestartToTurnEnd(deferDeps, id)) {
          return { ok: true, scheduled: true };
        }
        const result = await restartAgent(
          {
            sessionManager: deps.sessionManager,
            containerManager: deps.containerManager ?? null,
            runnerRegistry: deps.runnerRegistry,
            defaultAgentId: deps.defaultAgentId,
            ...(deps.oomBreaker ? { oomBreaker: deps.oomBreaker } : {}),
            ...(deps.loopDetector ? { loopDetector: deps.loopDetector } : {}),
            ...postInterruptCommitDepsFrom(deps),
          },
          id,
        );
        return result;
      } catch (err) {
        sendServiceError(reply, err, "Failed to restart agent");
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/sessions/:id/agent/container/restart",
    async (request, reply) => {
      try {
        return cancelUserRestart({ sessionManager }, request.params.id);
      } catch (err) {
        sendServiceError(reply, err, "Failed to cancel the scheduled restart");
      }
    },
  );
}
