import type { FastifyInstance, FastifyReply } from "fastify";
import type { ArmedItems } from "./services/armed-items.js";
import {
  cancelSessionTimer,
  listSessionTimers,
  readSessionTimers,
  setSessionTimer,
  type SessionTimersDeps,
} from "./services/session-timers.js";
import { ServiceError } from "./services/types.js";
import { getErrorMessage } from "./validation.js";

/** docs/354-session-timers — the agent's own timers, and the user's one way to disarm anything. */
export function registerArmedRoutes(app: FastifyInstance, deps: SessionTimersDeps, armedItems: ArmedItems): void {
  const answer = async (reply: FastifyReply, what: string, act: () => object): Promise<object | undefined> => {
    try {
      return act();
    } catch (err) {
      if (err instanceof ServiceError) reply.code(err.statusCode).send({ error: err.message });
      else reply.code(500).send({ error: `Failed to ${what}: ${getErrorMessage(err)}` });
      return undefined;
    }
  };
  const agentRoute = { config: { containerAccessible: true } };

  app.post<{ Params: { sessionId: string }; Body: { in?: string; at?: string; timeZone?: string; note?: string } }>(
    "/api/sessions/:sessionId/timers",
    agentRoute,
    (request, reply) => answer(reply, "set the timer", () => ({
      timer: setSessionTimer(deps, request.params.sessionId, request.body ?? {}),
    })),
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId/timers",
    agentRoute,
    (request, reply) => answer(reply, "list the timers", () => ({
      timers: listSessionTimers(deps, request.params.sessionId),
    })),
  );

  app.post<{ Params: { sessionId: string }; Body: { all?: boolean } }>(
    "/api/sessions/:sessionId/timers/read",
    agentRoute,
    (request, reply) => answer(reply, "read the timers", () =>
      readSessionTimers(deps, request.params.sessionId, { all: request.body?.all === true })),
  );

  app.post<{ Params: { sessionId: string; timerId: string } }>(
    "/api/sessions/:sessionId/timers/:timerId/cancel",
    agentRoute,
    (request, reply) => answer(reply, "cancel the timer", () => ({
      timer: cancelSessionTimer(deps, request.params.sessionId, request.params.timerId),
    })),
  );

  // Browser only: the agent is told that the user did this.
  app.post<{ Params: { sessionId: string; kind: string; itemId: string } }>(
    "/api/sessions/:sessionId/armed/:kind/:itemId/disarm",
    (request, reply) => answer(reply, "disarm", () =>
      armedItems.disarm(request.params.sessionId, request.params.kind, request.params.itemId)),
  );
}
