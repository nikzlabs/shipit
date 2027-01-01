// The client injects session identity; the orchestrator owns authorization and validation.

import type { FastifyInstance, FastifyReply } from "fastify";
import { OrchestratorClient } from "./orchestrator-client.js";
import { getErrorMessage } from "../shared/utils.js";
import { WORKER_AUTH_HEADER } from "../shared/worker-auth.js";

export interface AgentOpsDeps {
  createOrchestratorClient?: () => OrchestratorClient;
  /** Proves to the orchestrator that a call comes from this session's worker. */
  workerToken?: string;
}

/** Skips an empty value. */
function queryString(values: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function prTargetQs(
  target: { cwd?: string; repo?: string },
  extra: Record<string, string | undefined> = {},
): string {
  return queryString({ ...extra, cwd: target.cwd, repo: target.repo });
}

// Defer missing-environment errors until a shim call, rather than failing worker startup.
function lazyClient(deps: AgentOpsDeps): () => OrchestratorClient | { error: string } {
  let cached: OrchestratorClient | { error: string } | null = null;
  return () => {
    if (cached) return cached;
    try {
      cached = deps.createOrchestratorClient
        ? deps.createOrchestratorClient()
        : new OrchestratorClient();
      return cached;
    } catch (err) {
      cached = { error: getErrorMessage(err) };
      return cached;
    }
  };
}

export function registerAgentOpsRoutes(
  app: FastifyInstance,
  deps: AgentOpsDeps = {},
): void {
  const getClient = lazyClient(deps);

  async function relay(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    suffix: string,
    body: unknown,
    reply: FastifyReply,
    opts?: { timeoutMs?: number; signal?: AbortSignal; headers?: Record<string, string> },
  ): Promise<unknown> {
    const client = getClient();
    if ("error" in client) {
      reply.code(500).send({ error: `agent-ops misconfigured: ${client.error}` });
      return;
    }
    const res = await client.request(method, suffix, body, opts);
    reply.code(res.status || (res.ok ? 200 : 502));
    return res.body ?? {};
  }

  app.post(
    "/agent-ops/voice/note",
    async (request, reply) => relay("POST", "/voice-note", request.body ?? {}, reply),
  );

  // docs/344-mcp-server-sign-in — asked by `mcp-oauth-bridge.ts` for each request it sends.
  app.post(
    "/agent-ops/mcp/access-token",
    async (request, reply) => relay("POST", "/mcp/access-token", request.body ?? {}, reply, {
      timeoutMs: 45_000,
      ...(deps.workerToken !== undefined ? { headers: { [WORKER_AUTH_HEADER]: deps.workerToken } } : {}),
    }),
  );

  // docs/358-private-mcp-servers — asked by `mcp-service-proxy.ts`. The body goes on unread, and the
  // answer as it arrives: a tool call can take minutes and report on the way.
  void app.register((scope, _opts, done) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, parsed) => { parsed(null, body); });
    scope.post<{ Params: { server: string }; Body: Buffer | undefined }>(
      "/agent-ops/mcp/relay/:server",
      async (request, reply) => {
        const client = getClient();
        if ("error" in client) return reply.code(500).send({ error: `agent-ops misconfigured: ${client.error}` });
        const headers: Record<string, string> = {};
        for (const name of ["content-type", "accept", "mcp-protocol-version"]) {
          const value = request.headers[name];
          if (typeof value === "string") headers[name] = value;
        }
        if (deps.workerToken !== undefined) headers[WORKER_AUTH_HEADER] = deps.workerToken;
        const left = new AbortController();
        reply.raw.once("close", () => left.abort());
        try {
          const response = await client.forward(
            `/mcp/relay/${encodeURIComponent(request.params.server)}`,
            request.body ?? Buffer.alloc(0),
            headers,
            left.signal,
          );
          reply.code(response.statusCode ?? 502);
          const contentType = response.headers["content-type"];
          if (contentType !== undefined) reply.header("content-type", contentType);
          return await reply.send(response);
        } catch (err) {
          return reply.code(502).send({ error: getErrorMessage(err) });
        }
      },
    );
    // The client asks for a stream of its own; 405 says that there is none.
    scope.get("/agent-ops/mcp/relay/:server", async (_request, reply) => reply.code(405).send());
    done();
  });

  app.post(
    "/agent-ops/bug/report",
    async (request, reply) => relay("POST", "/bug-report", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/propose-actions",
    async (request, reply) => relay("POST", "/propose-actions", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/session-status",
    async (request, reply) => relay("POST", "/session-status", request.body ?? {}, reply),
  );

  // docs/303 req 48 — the read behind `shipit session status`: the stored card in full.
  app.get(
    "/agent-ops/session/status",
    async (_request, reply) => relay("GET", "/session-status", undefined, reply),
  );

  app.post(
    "/agent-ops/propose-repo-session",
    async (request, reply) => relay("POST", "/propose-repo-session", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/propose-session-message",
    async (request, reply) => relay("POST", "/propose-session-message", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/pr/create",
    async (request, reply) => relay("POST", "/pr/agent-create", request.body ?? {}, reply),
  );

  app.get<{ Querystring: { cwd?: string; repo?: string } }>(
    "/agent-ops/pr/status",
    async (request, reply) => relay("GET", `/pr/status${prTargetQs(request.query)}`, undefined, reply),
  );

  app.get<{ Querystring: { number?: string; cwd?: string; repo?: string; comments?: string } }>(
    "/agent-ops/pr/view",
    async (request, reply) => {
      const { number, comments } = request.query;
      const qs = prTargetQs(request.query, { number, comments: comments === "true" ? "true" : undefined });
      return relay("GET", `/pr/view${qs}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { state?: string; limit?: string; cwd?: string; repo?: string } }>(
    "/agent-ops/pr/list",
    async (request, reply) => {
      const { state, limit } = request.query;
      return relay("GET", `/pr/list${prTargetQs(request.query, { state, limit })}`, undefined, reply);
    },
  );

  app.patch<{ Params: { number: string } }>(
    "/agent-ops/pr/:number",
    async (request, reply) =>
      relay("PATCH", `/pr/${encodeURIComponent(request.params.number)}`, request.body ?? {}, reply),
  );

  app.post<{ Params: { number: string } }>(
    "/agent-ops/pr/:number/comment",
    async (request, reply) =>
      relay("POST", `/pr/${encodeURIComponent(request.params.number)}/comment`, request.body ?? {}, reply),
  );

  app.post<{ Params: { number: string } }>(
    "/agent-ops/pr/:number/ready",
    async (request, reply) =>
      relay("POST", `/pr/${encodeURIComponent(request.params.number)}/ready`, request.body ?? {}, reply),
  );

  app.post<{ Params: { number: string } }>(
    "/agent-ops/pr/:number/close",
    async (request, reply) =>
      relay("POST", `/pr/${encodeURIComponent(request.params.number)}/close`, request.body ?? {}, reply),
  );

  app.post<{ Params: { number: string } }>(
    "/agent-ops/pr/:number/reopen",
    async (request, reply) =>
      relay("POST", `/pr/${encodeURIComponent(request.params.number)}/reopen`, request.body ?? {}, reply),
  );

  app.post<{ Params: { number: string } }>(
    "/agent-ops/pr/:number/merge",
    async (request, reply) =>
      relay("POST", `/pr/${encodeURIComponent(request.params.number)}/merge`, request.body ?? {}, reply),
  );

  app.get<{ Querystring: { workflow?: string; branch?: string; status?: string; limit?: string; cwd?: string; repo?: string } }>(
    "/agent-ops/run/list",
    async (request, reply) => {
      const { workflow, branch, status, limit } = request.query;
      return relay("GET", `/actions/runs${prTargetQs(request.query, { workflow, branch, status, limit })}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { id?: string; attempt?: string; log?: string; logFailed?: string; cwd?: string; repo?: string } }>(
    "/agent-ops/run/view",
    async (request, reply) => {
      const { id, attempt, log, logFailed } = request.query;
      return relay("GET", `/actions/runs/view${prTargetQs(request.query, { id, attempt, log, logFailed })}`, undefined, reply);
    },
  );

  app.post(
    "/agent-ops/run/rerun",
    async (request, reply) => relay("POST", "/actions/runs/rerun", request.body ?? {}, reply),
  );

  app.get<{ Querystring: { cwd?: string; repo?: string } }>(
    "/agent-ops/workflow/list",
    async (request, reply) =>
      relay("GET", `/actions/workflows${prTargetQs(request.query)}`, undefined, reply),
  );

  app.get<{ Querystring: { workflow?: string; cwd?: string; repo?: string } }>(
    "/agent-ops/workflow/view",
    async (request, reply) => {
      const { workflow } = request.query;
      return relay("GET", `/actions/workflows/view${prTargetQs(request.query, { workflow })}`, undefined, reply);
    },
  );

  app.post(
    "/agent-ops/release/plan",
    async (request, reply) => relay("POST", "/release/plan", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/release/prepare",
    async (request, reply) => relay("POST", "/release/prepare", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/git/credential",
    async (request, reply) => relay("POST", "/git/credential", request.body ?? {}, reply),
  );

  // docs/305 — the same relay the worker's agent socket uses, for anything that
  // speaks the agent protocol from outside this process.
  app.get("/agent-ops/ssh/identities", async (_request, reply) =>
    relay("GET", "/ssh/identities", undefined, reply));

  app.post(
    "/agent-ops/ssh/sign",
    async (request, reply) => relay("POST", "/ssh/sign", request.body ?? {}, reply),
  );

  // Plugin installs can take minutes; keep the relay unbounded.
  app.post<{ Body: { repo?: string; force?: boolean } }>(
    "/agent-ops/plugin/refresh",
    async (request, reply) =>
      relay("POST", "/plugin/refresh", {
        repo: request.body?.repo,
        force: request.body?.force === true,
      }, reply, { timeoutMs: 0 }));

  app.get<{ Querystring: { repo?: string } }>(
    "/agent-ops/plugin/status",
    async (request, reply) => {
      const repo = request.query?.repo?.trim();
      return relay("GET", `/plugin/status${queryString({ repo })}`, undefined, reply);
    });

  app.post<{
    Body: { alias?: string; command?: string; args?: string[]; cwd?: string; stdin?: string; stdinId?: string };
  }>("/agent-ops/plugin/exec", async (request, reply) => {
    // A caller that goes away must reach the orchestrator, which then stops the command
    // (docs/262-plugins req 32). Not `request.raw`: its `close` comes when the body was read.
    const callerGone = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) callerGone.abort();
    });
    return relay("POST", "/plugin/exec", {
      alias: request.body?.alias,
      command: request.body?.command,
      args: request.body?.args,
      cwd: request.body?.cwd,
      stdin: request.body?.stdin,
      stdinId: request.body?.stdinId,
    }, reply, { timeoutMs: 0, signal: callerGone.signal });
  });

  // Unbounded: a part is answered when the command takes it, and a command reads when it wants to.
  app.post<{ Body: { id?: string; seq?: number; data?: string; end?: boolean } }>(
    "/agent-ops/plugin/exec/stdin",
    async (request, reply) =>
      relay("POST", "/plugin/exec/stdin", {
        id: request.body?.id,
        seq: request.body?.seq,
        data: request.body?.data,
        end: request.body?.end === true,
      }, reply, { timeoutMs: 0 }));

  app.get("/agent-ops/issue/trackers", async (_request, reply) => relay("GET", "/issue/trackers", undefined, reply));

  app.get<{ Querystring: { tracker?: string; id?: string; comments?: string } }>(
    "/agent-ops/issue/view",
    async (request, reply) => {
      const { tracker, id, comments } = request.query;
      return relay("GET", `/issue/view${queryString({ tracker, id, comments })}`, undefined, reply);
    },
  );

  app.get<{
    Querystring: { tracker?: string; state?: string; search?: string; label?: string | string[]; limit?: string };
  }>(
    "/agent-ops/issue/list",
    async (request, reply) => {
      const { tracker, state, search, label, limit } = request.query;
      const params = new URLSearchParams();
      if (tracker) params.set("tracker", tracker);
      if (state) params.set("state", state);
      if (search) params.set("search", search);
      for (const name of label === undefined ? [] : Array.isArray(label) ? label : [label]) {
        params.append("label", name);
      }
      if (limit) params.set("limit", limit);
      const qs = params.toString() ? `?${params.toString()}` : "";
      return relay("GET", `/issue/list${qs}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { tracker?: string } }>(
    "/agent-ops/issue/labels",
    async (request, reply) => {
      const { tracker } = request.query;
      return relay("GET", `/issue/labels${queryString({ tracker })}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { tracker?: string } }>(
    "/agent-ops/issue/statuses",
    async (request, reply) => {
      const { tracker } = request.query;
      return relay("GET", `/issue/statuses${queryString({ tracker })}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { tracker?: string; id?: string } }>(
    "/agent-ops/issue/comments",
    async (request, reply) => {
      const { tracker, id } = request.query;
      return relay("GET", `/issue/comments${queryString({ tracker, id })}`, undefined, reply);
    },
  );

  app.post(
    "/agent-ops/issue/create",
    async (request, reply) => relay("POST", "/issue/create", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/issue/label/create",
    async (request, reply) => relay("POST", "/issue/label/create", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/issue/label/edit",
    async (request, reply) => relay("POST", "/issue/label/edit", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/issue/comment",
    async (request, reply) => relay("POST", "/issue/comment", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/issue/comment/edit",
    async (request, reply) => relay("POST", "/issue/comment/edit", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/issue/edit",
    async (request, reply) => relay("POST", "/issue/edit", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/issue/status",
    async (request, reply) => relay("POST", "/issue/status", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/issue/assign",
    async (request, reply) => relay("POST", "/issue/assign", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/issue/attach",
    async (request, reply) => relay("POST", "/issue/attach", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/issue/detach",
    async (request, reply) => relay("POST", "/issue/detach", request.body ?? {}, reply),
  );

  app.get("/agent-ops/issue/rule", async (_request, reply) => relay("GET", "/issue/rule", undefined, reply));

  app.post(
    "/agent-ops/issue/rule/propose",
    async (request, reply) => relay("POST", "/issue/rule/propose", request.body ?? {}, reply),
  );

  app.get(
    "/agent-ops/source/status",
    async (_request, reply) => relay("GET", "/source/status", undefined, reply),
  );

  app.get<{ Querystring: { path?: string } }>(
    "/agent-ops/source/tree",
    async (request, reply) => {
      const { path } = request.query;
      return relay("GET", `/source/tree${queryString({ path })}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { q?: string; path?: string } }>(
    "/agent-ops/source/search",
    async (request, reply) => {
      const { q, path } = request.query;
      return relay("GET", `/source/search${queryString({ q, path })}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { path?: string } }>(
    "/agent-ops/source/cat",
    async (request, reply) => {
      const { path } = request.query;
      return relay("GET", `/source/cat${queryString({ path })}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { path?: string; limit?: string } }>(
    "/agent-ops/source/log",
    async (request, reply) => {
      const { path, limit } = request.query;
      return relay("GET", `/source/log${queryString({ path, limit })}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { path?: string } }>(
    "/agent-ops/source/blame",
    async (request, reply) => {
      const { path } = request.query;
      return relay("GET", `/source/blame${queryString({ path })}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { commit?: string; path?: string } }>(
    "/agent-ops/source/show",
    async (request, reply) => {
      const { commit, path } = request.query;
      return relay("GET", `/source/show${queryString({ commit, path })}`, undefined, reply);
    },
  );

  app.post(
    "/agent-ops/agent/spawn",
    async (request, reply) => relay("POST", "/agent/spawn", request.body ?? {}, reply, { timeoutMs: 0 }),
  );

  app.get<{ Querystring: { tab?: string; full?: string } }>(
    "/agent-ops/settings/list",
    async (request, reply) => {
      const tab = request.query?.tab?.trim();
      const qs = queryString({ tab, full: request.query?.full === "1" ? "1" : undefined });
      return relay("GET", `/settings${qs}`, undefined, reply);
    },
  );

  app.get<{ Querystring: { key?: string } }>(
    "/agent-ops/settings/get",
    async (request, reply) => {
      const key = request.query?.key?.trim() ?? "";
      const qs = `?${new URLSearchParams({ key }).toString()}`;
      return relay("GET", `/settings/detail${qs}`, undefined, reply);
    },
  );

  app.post(
    "/agent-ops/settings/propose",
    async (request, reply) => relay("POST", "/settings/propose", request.body ?? {}, reply),
  );

  app.get("/agent-ops/schedules", async (_request, reply) => relay("GET", "/schedules", undefined, reply));

  app.get<{ Querystring: { schedule?: string; run?: string; file?: string } }>(
    "/agent-ops/schedules/notes",
    async (request, reply) => {
      const { schedule, run, file } = request.query;
      return relay("GET", `/schedule-notes${queryString({ schedule, run, file })}`, undefined, reply);
    },
  );

  app.post(
    "/agent-ops/schedules/propose",
    async (request, reply) => relay("POST", "/schedules/propose", request.body ?? {}, reply),
  );

  app.get("/agent-ops/agent/roles", async (_request, reply) => relay("GET", "/agent/roles", undefined, reply));

  app.get("/agent-ops/agent/params", async (_request, reply) => relay("GET", "/agent/params", undefined, reply));

  app.get<{ Querystring: { spawnId?: string; wait?: string; timeout?: string; segment?: string } }>(
    "/agent-ops/agent/result",
    async (request, reply) => {
      const { spawnId, wait, timeout, segment } = request.query;
      const qs = queryString({ spawnId, wait: wait === "true" ? "true" : undefined, timeout, segment });
      // Bound half-open sockets while allowing the server's segment timer to finish first.
      const boundSecs = wait === "true" ? Number(segment) || Number(timeout) : NaN;
      const timeoutMs = Number.isFinite(boundSecs) && boundSecs > 0
        ? boundSecs * 1000 + 10_000
        : undefined;
      return relay(
        "GET",
        `/agent/result${qs}`,
        undefined,
        reply,
        timeoutMs !== undefined ? { timeoutMs } : undefined,
      );
    },
  );

  app.post(
    "/agent-ops/session/create",
    async (request, reply) => relay("POST", "/spawn", request.body ?? {}, reply),
  );

  app.get(
    "/agent-ops/session/repos",
    async (_request, reply) => relay("GET", "/spawn-repos", undefined, reply),
  );

  app.get<{ Querystring: { turn?: string } }>(
    "/agent-ops/session/list",
    async (request, reply) => {
      const { turn } = request.query;
      return relay("GET", `/children${queryString({ turn })}`, undefined, reply);
    },
  );

  app.get<{
    Querystring: {
      branch?: string;
      pr?: string;
      container?: string;
      id?: string;
      includeArchived?: string;
      includeWarm?: string;
      limit?: string;
      offset?: string;
    };
  }>(
    "/agent-ops/session/host-sessions",
    async (request, reply) => {
      const { branch, pr, container, id, includeArchived, includeWarm, limit, offset } = request.query;
      const qs = queryString({ branch, pr, container, id, includeArchived, includeWarm, limit, offset });
      return relay("GET", `/host-sessions${qs}`, undefined, reply);
    },
  );

  app.get<{
    Querystring: { target?: string; since?: string; until?: string; lines?: string };
  }>(
    "/agent-ops/session/host-session-logs",
    async (request, reply) => {
      const { target, since, until, lines } = request.query;
      return relay("GET", `/host-session-logs${queryString({ target, since, until, lines })}`, undefined, reply);
    },
  );

  app.get<{
    Querystring: {
      target?: string;
      since?: string;
      until?: string;
      last?: string;
      before?: string;
      full?: string;
    };
  }>(
    "/agent-ops/session/host-session-transcript",
    async (request, reply) => {
      const params = new URLSearchParams();
      for (const key of ["target", "since", "until", "last", "before", "full"] as const) {
        const value = request.query[key];
        // An empty value goes on as it is: the orchestrator rejects it.
        if (value !== undefined) params.set(key, value);
      }
      const qs = params.toString() ? `?${params.toString()}` : "";
      return relay("GET", `/host-session-transcript${qs}`, undefined, reply);
    },
  );

  app.get<{ Params: { childId: string } }>(
    "/agent-ops/session/view/:childId",
    async (request, reply) =>
      relay("GET", `/children/${encodeURIComponent(request.params.childId)}`, undefined, reply),
  );

  app.post<{ Params: { childId: string } }>(
    "/agent-ops/session/message/:childId",
    async (request, reply) =>
      relay(
        "POST",
        `/children/${encodeURIComponent(request.params.childId)}/message`,
        request.body ?? {},
        reply,
      ),
  );

  app.get<{
    Params: { childId: string };
    Querystring: { timeout?: string; segment?: string };
  }>(
    "/agent-ops/session/wait/:childId",
    async (request, reply) => {
      const { timeout, segment } = request.query;
      const params = new URLSearchParams({ wait: "true" });
      if (timeout) params.set("timeout", timeout);
      if (segment) params.set("segment", segment);
      const boundSecs = Number(segment) || Number(timeout);
      const timeoutMs = Number.isFinite(boundSecs) && boundSecs > 0
        ? boundSecs * 1000 + 10_000
        : undefined;
      return relay(
        "GET",
        `/children/${encodeURIComponent(request.params.childId)}?${params.toString()}`,
        undefined,
        reply,
        timeoutMs !== undefined ? { timeoutMs } : undefined,
      );
    },
  );

  app.post<{ Params: { childId: string } }>(
    "/agent-ops/session/notify-on-merge/:childId",
    async (request, reply) =>
      relay(
        "POST",
        `/children/${encodeURIComponent(request.params.childId)}/notify-on-merge`,
        {},
        reply,
      ),
  );

  app.post(
    "/agent-ops/session/notify-on-merge-self",
    async (_request, reply) => relay("POST", "/notify-on-merge-self", {}, reply),
  );

  app.post(
    "/agent-ops/session/continue-after-rebase",
    async (request, reply) => relay("POST", "/continue-after-rebase", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/session/restart",
    async (request, reply) => relay("POST", "/restart-after-turn", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/compact",
    async (request, reply) => relay("POST", "/compact-after-turn", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/session/done",
    async (request, reply) => relay("POST", "/done", request.body ?? {}, reply),
  );

  app.post<{ Params: { childId: string } }>(
    "/agent-ops/session/done/:childId",
    async (request, reply) =>
      relay("POST", `/children/${encodeURIComponent(request.params.childId)}/done`, request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/session/rename",
    async (request, reply) => relay("POST", "/rename", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/branch/reset-to-base",
    async (request, reply) => relay("POST", "/branch/reset-to-base", request.body ?? {}, reply),
  );

  // Read by block-branch-ops.mjs, which waits 3 s. Each attempt is limited so that a
  // stale orchestrator address leaves the next one time to answer (docs/130-block-branch-ops).
  app.get(
    "/agent-ops/branch/destructive-git-guard",
    async (_request, reply) =>
      relay("GET", "/branch/destructive-git-guard", undefined, reply, { timeoutMs: 1000 }),
  );

  app.get(
    "/agent-ops/session/cohort",
    async (_request, reply) => relay("GET", "/cohort", undefined, reply),
  );

  app.post(
    "/agent-ops/session/report",
    async (request, reply) => relay("POST", "/report", request.body ?? {}, reply),
  );

  app.post(
    "/agent-ops/session/inbox",
    async (request, reply) => relay("POST", "/inbox/read", request.body ?? {}, reply),
  );

  // docs/354-session-timers
  app.post(
    "/agent-ops/timers",
    async (request, reply) => relay("POST", "/timers", request.body ?? {}, reply),
  );

  app.get("/agent-ops/timers", async (_request, reply) => relay("GET", "/timers", undefined, reply));

  app.post(
    "/agent-ops/timers/read",
    async (request, reply) => relay("POST", "/timers/read", request.body ?? {}, reply),
  );

  app.post<{ Params: { timerId: string } }>(
    "/agent-ops/timers/:timerId/cancel",
    async (request, reply) =>
      relay("POST", `/timers/${encodeURIComponent(request.params.timerId)}/cancel`, {}, reply),
  );
}
