import os from "node:os";
import { randomUUID } from "node:crypto";
import type { AgentId, AgentProcess, ServiceRouting } from "../shared/types.js";
import type { AgentHomeResolver } from "../shared/agent-home.js";
import {
  buildSubAgentRunParams,
  runAgentToCompletion,
  type SubAgentRunResult,
} from "../shared/sub-agent-run.js";
import {
  provisionSubAgentSpawnHome,
  releaseSubAgentSpawnHome,
  subAgentSpawnHomeDir,
} from "./session-credentials.js";
import { withHeldCredentials } from "../shared/held-credentials.js";
import { getErrorMessage } from "./validation.js";
import { toolsOffRefusal } from "../shared/agent-tools-off.js";

/** Cleanup prompts are one paragraph of tidied transcript, not a report. */
export const BACKGROUND_HARNESS_MAX_OUTPUT_CHARS = 8_000;

/** The default when the caller sets no deadline; a one-shot was measured at 3-4.5 s. */
export const BACKGROUND_HARNESS_TIMEOUT_MS = 30_000;

export interface BackgroundHarnessRun {
  harnessId: AgentId;
  prompt: string;
  model: string;
  serviceRouting?: ServiceRouting | undefined;
  /**
   * The routed credential's value. A session's worker holds every configured
   * credential; this container has none, so a
   * routed run must carry its own or the harness raises `auth_required` without
   * starting. `NonTurnTarget.credentialSecret` already resolves it.
   */
  credentialSecret?: string | undefined;
  /** Provider account whose credentials the spawn home projects. */
  accountId?: string | undefined;
  reasoningEffort?: string | undefined;
  /** Abandoning the run cancels the CLI; it does not merely stop waiting. */
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  maxOutputChars?: number | undefined;
}

/**
 * Run one prompt through the background-work harness, with no session, no
 * repository and no tools. The caller owns its own deadline: passing an aborted
 * signal cancels the CLI rather than leaving it running (docs/299 req 9).
 */
export interface BackgroundHarnessRunner {
  run(req: BackgroundHarnessRun): Promise<SubAgentRunResult>;
}

/**
 * Refuses a harness that cannot run with its tools off before the caller creates a container or a spawn
 * home for the run. The adapter refuses it too (`agent-tools-off.ts`).
 */
export function refuseIfToolsStayOn(
  harnessId: AgentId,
  startedAt: number,
): SubAgentRunResult | undefined {
  const refusal = toolsOffRefusal(harnessId);
  return refusal === undefined ? undefined : failedRun(refusal, startedAt);
}

export function failedRun(error: string, startedAt = Date.now()): SubAgentRunResult {
  return {
    status: "error",
    text: "",
    truncated: false,
    durationMs: Math.max(0, Date.now() - startedAt),
    costUsd: 0,
    error,
  };
}

/**
 * Borrow credentials into a private home for the duration of one spawn, and
 * publish anything the CLI rotated on the way out. Never bypass this:
 * `provisionSubAgentSpawnHome` also builds OpenCode's access-only ChatGPT
 * projection, and its release keeps the home when deleting it would destroy the
 * only copy of a refreshed token (`session-agent-credentials.ts`).
 */
export async function withSpawnHome<T>(
  credentialsDir: string,
  sessionId: string,
  harnessId: AgentId,
  accountId: string | undefined,
  signal: AbortSignal | undefined,
  body: (spawnId: string, hostHomeDir: string) => Promise<T>,
): Promise<T> {
  const spawnId = randomUUID();
  await provisionSubAgentSpawnHome(credentialsDir, sessionId, spawnId, harnessId, accountId, signal);
  try {
    // An abort event is not replayed: one that fired during the copy never reaches the body's listener.
    signal?.throwIfAborted();
    return await body(spawnId, subAgentSpawnHomeDir(credentialsDir, sessionId, spawnId));
  } finally {
    releaseSubAgentSpawnHome(credentialsDir, sessionId, spawnId);
  }
}

/** Deliver the routed credential for exactly the synchronous span that reads it. */
function withRoutedCredential(req: BackgroundHarnessRun, body: () => void): void {
  const name = req.serviceRouting?.credentialSourceEnv;
  if (!name || !req.credentialSecret) {
    body();
    return;
  }
  withHeldCredentials({ [name]: req.credentialSecret }, body);
}

export interface LocalBackgroundHarnessDeps {
  agentFactory: (agentId: AgentId, resolveHome?: AgentHomeResolver) => AgentProcess;
  credentialsDir: string;
  /** Reserved id the spawn homes hang off; it owns no session. */
  sessionId: string;
}

/**
 * `RUNTIME_MODE=local` has no container manager and so no cleanup container, so the same adapter runs
 * in the orchestrator.
 */
export class LocalBackgroundHarnessRunner implements BackgroundHarnessRunner {
  constructor(private readonly deps: LocalBackgroundHarnessDeps) {}

  async run(req: BackgroundHarnessRun): Promise<SubAgentRunResult> {
    const startedAt = Date.now();
    if (req.signal?.aborted) return failedRun("The cleanup run was abandoned before it started.", startedAt);
    const refusal = refuseIfToolsStayOn(req.harnessId, startedAt);
    if (refusal) return refusal;
    try {
      return await withSpawnHome(
        this.deps.credentialsDir,
        this.deps.sessionId,
        req.harnessId,
        req.accountId,
        req.signal,
        async (_spawnId, hostHomeDir) => this.runWithHome(req, hostHomeDir, startedAt),
      );
    } catch (err) {
      return failedRun(getErrorMessage(err), startedAt);
    }
  }

  private async runWithHome(
    req: BackgroundHarnessRun,
    homeDir: string,
    startedAt: number,
  ): Promise<SubAgentRunResult> {
    const opts = {
      prompt: req.prompt,
      // No repository: background work reads nothing from a tree.
      cwd: os.tmpdir(),
      model: req.model,
      homeDir,
      toolsOff: true,
      ...(req.serviceRouting !== undefined ? { serviceRouting: req.serviceRouting } : {}),
      ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}),
      timeoutMs: req.timeoutMs ?? BACKGROUND_HARNESS_TIMEOUT_MS,
      maxOutputChars: req.maxOutputChars ?? BACKGROUND_HARNESS_MAX_OUTPUT_CHARS,
    };
    const agent = this.deps.agentFactory(req.harnessId, () => homeDir);
    const handle = runAgentToCompletion(agent, opts, startedAt);
    const onAbort = (): void => { handle.cancel(); };
    req.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      // Every adapter reads the routed credential out of the environment inside
      // run(), synchronously; the value goes back before anything can await.
      withRoutedCredential(req, () => {
        handle.start(() => { agent.run(buildSubAgentRunParams(opts)); });
      });
      // cancel() does not settle the promise — the process does. Awaiting it is
      // what lets the spawn home outlive a CLI that is still shutting down.
      return await handle.promise;
    } finally {
      req.signal?.removeEventListener("abort", onAbort);
      // The adapters' kill() uses killProcessTree; a pid-only kill would strand children.
      try { agent.kill(); } catch { /* already exited */ }
    }
  }
}
