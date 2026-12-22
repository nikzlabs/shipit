import type { FastifyInstance, FastifyReply } from "fastify";
import type { GitHubTrackerContext } from "./trackers/index.js";
import { emitChatCard } from "./chat-card-persistence.js";
import {
  cancelIssueRuleProposal,
  confirmIssueRuleProposal,
  deleteIssueRule,
  listIssueRules,
  proposeIssueRule,
  setIssueRulePaused,
  type IssueRuleDeps,
} from "./services/issue-rules.js";
import {
  attachIssueToSession,
  detachIssueFromSession,
  releaseIssueLink,
  type IssueSessionChange,
  type IssueSessionDeps,
} from "./services/issue-sessions.js";
import { ServiceError } from "./services/types.js";
import { getErrorMessage } from "./validation.js";

export interface IssueRuleRouteDeps extends IssueRuleDeps, Omit<IssueSessionDeps, "rules" | "sessionManager"> {
  githubContext: (sessionId: string) => GitHubTrackerContext;
}

/**
 * docs/350-issue-event-triggers. An agent attaches and detaches its own session, reads the rules and
 * posts a proposal. Every other route has no `containerAccessible`, so no agent can confirm its own
 * proposal, or pause, resume or delete a rule.
 */
export function registerIssueRuleRoutes(app: FastifyInstance, deps: IssueRuleRouteDeps): void {
  const answer = async (reply: FastifyReply, what: string, fn: () => unknown): Promise<unknown> => {
    try {
      return await fn();
    } catch (err) {
      reply.code(err instanceof ServiceError ? err.statusCode : 500);
      return { error: err instanceof ServiceError ? err.message : `Failed to ${what}: ${getErrorMessage(err)}` };
    }
  };

  const changeLink = async (
    sessionId: string,
    change: (github: GitHubTrackerContext) => IssueSessionChange | Promise<IssueSessionChange>,
  ) => {
    const runner = await deps.runnerFor(sessionId);
    if (!runner) throw new ServiceError(409, "Session is not active — open it to record the change.");
    const { card, ...result } = await change(deps.githubContext(sessionId));
    if (card) {
      emitChatCard(
        runner,
        { type: "issue_write_card", sessionId, card },
        { role: "assistant", text: "", issueWrite: card },
        { chatHistoryManager: deps.chatHistoryManager, sessionId },
      );
    }
    return { ok: true, ...result, ...(card ? { cardId: card.cardId } : {}) };
  };

  const readTarget = (body: unknown): { tracker: string; id: string; takeOver: boolean } => {
    const { tracker, id, takeOver } = (body ?? {}) as Record<string, unknown>;
    if (typeof tracker !== "string" || !tracker || typeof id !== "string" || !id.trim()) {
      throw new ServiceError(400, "tracker and id are required");
    }
    return { tracker, id: id.trim(), takeOver: takeOver === true };
  };

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/api/sessions/:id/issue/attach",
    { config: { containerAccessible: true } },
    (request, reply) => answer(reply, "attach the issue", () => {
      const target = readTarget(request.body);
      return changeLink(request.params.id, (github) => attachIssueToSession(deps, request.params.id, target, github));
    }),
  );

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/api/sessions/:id/issue/detach",
    { config: { containerAccessible: true } },
    (request, reply) => answer(reply, "detach the issue", () => {
      const target = readTarget(request.body);
      return changeLink(request.params.id, (github) => detachIssueFromSession(deps, request.params.id, target, github));
    }),
  );

  app.get<{ Params: { id: string } }>(
    "/api/sessions/:id/issue/rule",
    { config: { containerAccessible: true } },
    (request, reply) => answer(reply, "read the issue rule", () => {
      const session = deps.sessionManager.get(request.params.id);
      if (!session) throw new ServiceError(404, "Session not found");
      return {
        rules: session.remoteUrl ? listIssueRules(deps, session.remoteUrl) : [],
        attached: deps.links.listForSession(session.id),
      };
    }),
  );

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/api/sessions/:id/issue/rule/propose",
    { config: { containerAccessible: true } },
    (request, reply) => answer(reply, "propose the issue rule", async () => {
      const { id, text } = (request.body ?? {}) as Record<string, unknown>;
      if (typeof text !== "string") {
        throw new ServiceError(400, "The rule comes as YAML now, and this container is older than that. Run `shipit session restart`, then propose it again.");
      }
      return { card: await proposeIssueRule(deps, request.params.id, { text, ...(typeof id === "string" ? { id } : {}) }) };
    }),
  );

  app.post<{ Params: { id: string; cardId: string } }>(
    "/api/sessions/:id/issue-rule-proposals/:cardId/confirm",
    (request, reply) => answer(reply, "confirm the issue rule", () =>
      confirmIssueRuleProposal(deps, request.params.id, request.params.cardId)),
  );

  app.post<{ Params: { id: string; cardId: string } }>(
    "/api/sessions/:id/issue-rule-proposals/:cardId/cancel",
    (request, reply) => answer(reply, "cancel the issue rule proposal", () =>
      cancelIssueRuleProposal(deps, request.params.id, request.params.cardId)),
  );

  app.get("/api/issue-rules", async () => ({ rules: listIssueRules(deps) }));
  app.post<{ Body: unknown }>("/api/issue-rules/pause", (request, reply) =>
    answer(reply, "pause the rule", () => ({ rules: setIssueRulePaused(deps, request.body, true) })));
  app.post<{ Body: unknown }>("/api/issue-rules/resume", (request, reply) =>
    answer(reply, "resume the rule", () => ({ rules: setIssueRulePaused(deps, request.body, false) })));
  app.post<{ Body: unknown }>("/api/issue-rules/delete", (request, reply) =>
    answer(reply, "delete the rule", () => ({ rules: deleteIssueRule(deps, request.body) })));

  app.get("/api/issue-sessions", async () => ({ links: deps.links.list() }));
  app.post<{ Body: unknown }>("/api/issue-sessions/release", (request, reply) =>
    answer(reply, "detach the session", () => releaseIssueLink(deps.links, request.body)));
}
