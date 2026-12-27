import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { InstallController } from "./install-controller.js";
import type { WorkerSSEEvent } from "./sse-broadcaster.js";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

// Quote "true" commands in YAML: booleans invalidate config and bypass the dep checks.
export function makeWorkspace(agentBlock: string): { workspaceDir: string; stateDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "install-controller-"));
  const workspaceDir = path.join(root, "workspace");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "shipit.yaml"), `agent:\n${agentBlock}`);
  fs.writeFileSync(
    path.join(workspaceDir, "package.json"),
    JSON.stringify({ name: "fixture", version: "0.0.0" }),
  );
  return { workspaceDir, stateDir };
}

export interface InstallHarness {
  app: FastifyInstance;
  events: WorkerSSEEvent[];
  register: (workspaceDir: string, stateDir: string) => void;
  /** Also removes the registered workspaces. */
  close: () => Promise<void>;
}

export function installHarness(): InstallHarness {
  const app = Fastify({ logger: false });
  const events: WorkerSSEEvent[] = [];
  const tmpRoots: string[] = [];
  return {
    app,
    events,
    register: (workspaceDir, stateDir) => {
      tmpRoots.push(path.dirname(workspaceDir));
      new InstallController({
        workspaceDir,
        stateDir,
        broadcast: (e) => events.push(e),
        mcpConfig: {} as never,
      }).registerRoutes(app);
    },
    close: async () => {
      await app.close();
      for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
