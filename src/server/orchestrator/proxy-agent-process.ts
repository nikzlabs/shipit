import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { AgentProcess, AgentId, AgentEvent, AgentMcpWriteContext, AgentMcpWriteResult, AgentRunParams, PermissionMode, PermissionDecision } from "../shared/types.js";
import type { AgentGoalCommand, AgentGoalCommandResult } from "../shared/types/agent-types.js";
import { WorkerTimeoutError } from "./worker-http.js";

function describeWorkerError(err: unknown, op: "start" | "stdin" | "interrupt"): Error {
  if (err instanceof WorkerTimeoutError) {
    const hint = op === "start"
      ? "The agent container is not responding. If this persists, use Restart all on the health strip in the Terminal tab."
      : op === "interrupt"
        ? "Interrupt request timed out. Try Kill agent."
        : "Failed to send input — the agent container is not responding.";
    const wrapped = new Error(hint);
    wrapped.cause = err;
    return wrapped;
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** The session was stopped before its agent started: the turn ends as stopped, not as failed. */
export class AgentStartCancelledError extends Error {}

/** What the worker keeps for a turn and reports back to a restarted orchestrator. */
export interface WorkerTurnIdentity {
  deliveryId?: string;
  silentCompaction?: boolean;
}

export interface ProxyAgentRunner {
  _startAgentViaProxy(
    agentId: AgentId,
    params: AgentRunParams,
    runToken?: string,
    turn?: WorkerTurnIdentity,
    spawnIdentity?: string,
  ): Promise<void>;
  writeAgentStdin(data: string): Promise<void>;
  sendAgentMessage(text: string, turn?: WorkerTurnIdentity): Promise<void>;
  interruptAgentOnWorker(): Promise<void>;
  killAgentOnWorker(opts?: { victimRunToken?: string }): Promise<void>;
  setAgentPermissionModeOnWorker(mode: PermissionMode | undefined): Promise<void>;
  compactAgentOnWorker(instructions?: string): Promise<void>;
  goalCommandOnWorker(agentId: AgentId, threadId: string, command: AgentGoalCommand): Promise<AgentGoalCommandResult>;
  resolvePermissionOnWorker(requestId: string, decision: PermissionDecision): Promise<void>;
}

export class ProxyAgentProcess extends EventEmitter<{
  event: [AgentEvent];
  done: [exitCode: number];
  error: [Error];
  auth_required: [];
  log: [source: string, text: string];
  superseded: [];
}> implements AgentProcess {
  readonly agentId: AgentId;
  /** Correlates spawn events to reject stale exits. Inherit it when adopting a running worker. */
  readonly runToken: string;
  readonly capabilities = {
    supportsResume: true,
    supportsImages: true,
    supportsSystemPrompt: true,
    supportsPermissionModes: true,
    supportedPermissionModes: [] as PermissionMode[],
    toolNames: [] as string[],
    models: [] as string[],
    // The agent registry publishes the target's actual capabilities.
    supportsReview: false,
    supportsSteering: false,
    supportsCompaction: false,
    skillsDirName: ".claude",
    skillInvocationPrefix: "/",
  };

  /** Durable work identity, distinct from the spawn's runToken. */
  deliveryId: string | undefined;

  private silentCompaction = false;

  private spawnIdentity: string | undefined;

  private runner: ProxyAgentRunner;
  private lastSubmission: Promise<unknown> | null = null;

  constructor(agentId: AgentId, runner: ProxyAgentRunner, opts?: { runToken?: string; deliveryId?: string }) {
    super();
    this.agentId = agentId;
    this.runner = runner;
    this.runToken = opts?.runToken ?? randomUUID();
    this.deliveryId = opts?.deliveryId;
  }

  setDeliveryId(deliveryId: string): void {
    this.deliveryId = deliveryId;
  }

  markSilentCompaction(): void {
    this.silentCompaction = true;
  }

  setSpawnIdentity(spawnIdentity: string): void {
    this.spawnIdentity = spawnIdentity;
  }

  run(params: AgentRunParams): void {
    const started = this.runner._startAgentViaProxy(this.agentId, params, this.runToken, {
      ...(this.deliveryId !== undefined ? { deliveryId: this.deliveryId } : {}),
      ...(this.silentCompaction ? { silentCompaction: true } : {}),
    }, this.spawnIdentity);
    // Tracked before the catch, so a caller awaiting it sees the rejection.
    this.lastSubmission = started;
    started.catch((err: unknown) => {
      if (err instanceof AgentStartCancelledError) this.emit("done", 0);
      else this.emit("error", describeWorkerError(err, "start"));
    });
  }

  writeStdin(data: string): void {
    this.runner.writeAgentStdin(data).catch((err: unknown) => {
      this.emit("error", describeWorkerError(err, "stdin"));
    });
  }

  readonly isStreaming = false;

  sendUserMessage(text: string, opts?: { images?: unknown[]; deliveryId?: string; silentCompaction?: boolean }): void {
    console.log(
      `[steer-proxy] agentId=${this.agentId} → /agent/message (bytes=${text.length}, text=${JSON.stringify(text.slice(0, 80))})`,
    );
    const turn: WorkerTurnIdentity = {
      ...(opts?.deliveryId !== undefined ? { deliveryId: opts.deliveryId } : {}),
      ...(opts?.silentCompaction ? { silentCompaction: true } : {}),
    };
    const accepted = Object.keys(turn).length > 0
      ? this.runner.sendAgentMessage(text, turn)
      : this.runner.sendAgentMessage(text);
    this.lastSubmission = accepted;
    void this._logSubmission(accepted, text);
  }

  // A failed steer re-queues the message; an error here would end a turn the worker may
  // still be running, orphaning its output (verifyRunningState ends a truly dead one).
  private async _logSubmission(accepted: Promise<unknown>, text: string): Promise<void> {
    try {
      await accepted;
      console.log(`[steer-proxy] /agent/message accepted (agentId=${this.agentId})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[steer-proxy] /agent/message FAILED (agentId=${this.agentId}): ${msg} — re-queueing`);
      this.emit("event", { type: "agent_steer_rejected", text });
    }
  }

  /**
   * These submissions return before the worker has answered, so returning from
   * one proves nothing about the prompt having landed. A caller that must know
   * awaits this instead (docs/299-agent-settings-access req 8).
   */
  submissionSettled(): Promise<unknown> | null {
    return this.lastSubmission;
  }

  interrupt(): void {
    this.runner.interruptAgentOnWorker().catch((err: unknown) => {
      this.emit("error", describeWorkerError(err, "interrupt"));
    });
  }

  // Log control failures; emitting error would end the active turn.
  setPermissionMode(mode: PermissionMode | undefined): void {
    this.runner.setAgentPermissionModeOnWorker(mode).catch((err: unknown) => {
      const msgText = err instanceof Error ? err.message : String(err);
      this.emit("log", "server", `Failed to change permission mode on worker: ${msgText}`);
    });
  }

  resolvePermission(requestId: string, decision: PermissionDecision): void {
    this.runner.resolvePermissionOnWorker(requestId, decision).catch((err: unknown) => {
      const msgText = err instanceof Error ? err.message : String(err);
      this.emit("log", "server", `Failed to resolve permission on worker: ${msgText}`);
    });
  }

  compact(instructions?: string): void {
    this.runner.compactAgentOnWorker(instructions).catch((err: unknown) => {
      const msgText = err instanceof Error ? err.message : String(err);
      this.emit("log", "server", `Failed to compact agent on worker: ${msgText}`);
    });
  }

  // The worker answers with or without a live turn, so the caller owns the error.
  goalCommand(threadId: string, command: AgentGoalCommand): Promise<AgentGoalCommandResult> {
    return this.runner.goalCommandOnWorker(this.agentId, threadId, command);
  }

  // Target this spawn so a delayed kill cannot terminate its replacement.
  kill(): void {
    this.runner.killAgentOnWorker({ victimRunToken: this.runToken }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.emit("log", "server", `Failed to kill agent on worker: ${msg}`);
    });
  }

  writeMcpConfig(_ctx: AgentMcpWriteContext): AgentMcpWriteResult {
    throw new Error("writeMcpConfig is not supported on ProxyAgentProcess — the worker writes its own MCP config before spawning the in-container adapter");
  }
}
