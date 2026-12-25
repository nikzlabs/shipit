import { describe, it, expect, vi } from "vitest";
import Fastify from "fastify";
import { EventEmitter } from "node:events";
import { registerContainerRoutes } from "./api-routes-container.js";
import type { ApiDeps } from "./api-routes.js";

describe("restart routes", () => {
  it.each(["container/restart", "agent/container/restart"])("%s commits the stopped turn's edits", async (route) => {
    const autoCommit = vi.fn(async () => ({
      commitHash: null, parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [], unreadable: null,
    }));
    const git = {
      autoCommit,
      getHeadHash: async () => "head",
      currentBranchOrNull: async () => "main",
      aheadBehind: async () => ({ ahead: 0, behind: 0 }),
      isRebaseInProgress: async () => false,
      isMergeOrSequencerInProgress: async () => false,
    };
    const runner = Object.assign(new EventEmitter(), {
      sessionId: "s1", sessionDir: "/tmp/s1", running: true, disposed: false,
      killAgentOnWorker: async () => undefined, emitMessage: () => undefined,
    });
    const deps = {
      sessionManager: {
        get: () => ({ id: "s1", title: "t", workspaceDir: "/tmp/s1" }),
        getSecretBlock: () => undefined, setSecretBlock: () => undefined, setWorkspaceBlock: () => false, getPrStatus: () => null,
      },
      containerManager: {
        get: () => ({ status: "running" }), destroy: async () => undefined, destroyAgentContainer: async () => undefined,
        reapOrphans: async () => undefined, clearCreateError: () => undefined, getLastCreateError: () => null,
      },
      runnerRegistry: { get: () => runner, dispose: () => { runner.disposed = true; }, getOrCreate: () => runner, incarnation: () => 1,
        whileReplacing: (_id: string, restart: () => Promise<unknown>) => restart() },
      chatHistoryManager: { append: () => undefined, updateLastMessage: () => null, indexOfMessageId: () => -1 },
      prStatusPoller: {}, githubAuthManager: {}, credentialStore: {},
      generateText: async () => "", createGitManager: () => git, sseBroadcast: () => undefined, defaultAgentId: "claude",
    } as unknown as ApiDeps;
    const app = Fastify();
    await registerContainerRoutes(app, deps);
    const res = await app.inject({ method: "POST", url: `/api/sessions/s1/${route}` });
    expect(res.json()).toMatchObject({ ok: true });
    expect(autoCommit).toHaveBeenCalledOnce();
    await app.close();
  });
});
