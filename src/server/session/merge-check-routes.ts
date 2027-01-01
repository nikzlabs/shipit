import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { MergeCheckRequest } from "../shared/merge-check.js";
import { runMergeCheck } from "../shared/merge-check-run.js";
import { tuneNpmInstall } from "./install-runtime.js";
import { whenNodeRuntimeReady } from "./node-runtime.js";

/** docs/362-merge-check-command — the answer is held until the command ends; a caller that leaves stops it. */
export function registerMergeCheckRoute(app: FastifyInstance, workspaceDir: string): void {
  app.post<{ Body: Partial<MergeCheckRequest> }>("/merge-check", async (request, reply) => {
    const { repoSubdir = "", commit, command, install } = request.body ?? {};
    if (!Array.isArray(install) || typeof commit !== "string" || !/^[0-9a-f]{40,64}$/.test(commit) || typeof command !== "string" || !command.trim()) {
      return reply.code(400).send({ error: "commit, command and install are required" });
    }
    const repoDir = path.resolve(workspaceDir, repoSubdir);
    if (repoDir !== workspaceDir && !repoDir.startsWith(`${workspaceDir}${path.sep}`)) {
      return reply.code(400).send({ error: "repoSubdir must stay inside the workspace" });
    }
    const caller = new AbortController();
    reply.raw.on("close", () => { caller.abort(); });
    await whenNodeRuntimeReady();
    return runMergeCheck({ repoDir, commit, command, install, signal: caller.signal, tuneInstall: tuneNpmInstall });
  });
}
