// Sub-agent spawns survive primary turns and interrupts; only their timeout or worker shutdown cancels them.

import type { FastifyInstance } from "fastify";
import type {
  AgentProcess,
  AgentEvent,
  AgentId,
} from "./agents/agent-process.js";
import type { PermissionMode, PermissionSubagent, ServiceRouting, WorkerAgentKillBody, WorkerAgentStartBody, WorkerAgentStatus } from "../shared/types.js";
import type {
  AgentBackgroundTasksEvent,
  AgentGoalCommand,
  WorkerAgentGoalBody,
  WorkerResidentSpawn,
  WorkerServiceMcpBody,
  WorkerServiceMcpResult,
} from "../shared/types/agent-types.js";
import type { ServiceMcpServer } from "../shared/types/mcp-types.js";
import { SubagentCallTracker, toolResultIds, type PermissionBroker } from "./permission-broker.js";
import type { WorkerSSEEvent } from "./sse-broadcaster.js";
import type { McpConfigController } from "./mcp-config-controller.js";
import { getErrorMessage } from "../shared/utils.js";
import { withHeldCredentials } from "../shared/held-credentials.js";
import { getAgentCapabilities } from "../shared/agent-registry.js";
import { isCommandInvocation } from "../shared/command-invocation.js";
import { reportedPermissionMode } from "../shared/cli-permission-mode.js";
import { adoptModelList } from "../shared/catalogue/model-list.js";
import { restoreFullResolutionScreenshots } from "./playwright-screenshot.js";
import { reclaimStillRenderingBrowsers } from "./agents/browser-reclaim.js";
import {
  formatNodeRuntimeNotice,
  prefixPromptWithNotice,
  whenNodeRuntimeReady,
} from "./node-runtime.js";
import {
  runAgentToCompletion,
  buildSubAgentRunParams,
  describeSubAgentFailure,
  type SubAgentRunHandle,
} from "../shared/sub-agent-run.js";

export type WorkerAgentFactory = (agentId: AgentId) => AgentProcess;

function isGoalCommandBody(command: unknown): command is AgentGoalCommand {
  if (!command || typeof command !== "object") return false;
  const c = command as { action?: unknown; objective?: unknown };
  if (c.action === "set") return typeof c.objective === "string" && c.objective.trim() !== "";
  return c.action === "get" || c.action === "clear" || c.action === "pause" || c.action === "resume";
}

export interface AgentControllerDeps {
  agentFactory: WorkerAgentFactory;
  workspaceDir: string;
  broadcast: (event: WorkerSSEEvent) => void;
  permissionBroker: PermissionBroker;
  mcpConfig: McpConfigController;
  latestSseSeq: () => number;
  oldestSseSeq?: () => number;
  /** Include other work in the status snapshot used for container reclamation. */
  otherWorkerLiveness?: () => { terminalActive: boolean; installRunning: boolean };
  /** Orchestrator streams open now; none means nothing sees a turn the CLI starts. */
  sseClientCount?: () => number;
  onUnheardTurn?: () => void;
  messageStartWaitMs?: number;
}

// Below the orchestrator's 10 s request timeout: a message refused here is re-queued
// there, and one applied after the caller gave up would run twice.
const MESSAGE_START_WAIT_MS = 5_000;

// Long against a local pipe, short against a card that a person reads.
const TOOL_CALL_SEEN_WAIT_MS = 250;

export class AgentController {
  private agent: AgentProcess | null = null;

  // Set across /agent/start's runtime wait, so a message sent in that gap reaches the
  // agent instead of failing the turn with "No agent running".
  private pendingStart: Promise<void> | null = null;

  private residentSpawn: {
    runToken?: string;
    streaming: boolean;
    spawn?: Omit<WorkerResidentSpawn, "serviceMcpServers">;
  } | null = null;

  /** docs/327 — the declared MCP servers the running agent process holds. */
  private liveServiceMcp: ServiceMcpServer[] = [];

  // Undefined is ShipIt's Auto mode, as on the wire.
  private permissionMode: PermissionMode | undefined;

  // Delivery identity belongs to the turn, not the resident process that can outlive it.
  private turnDeliveryId: string | undefined;
  // The id of a prompt that went in behind a turn the CLI started; the next turn takes it.
  private pendingDeliveryId: string | undefined;
  // docs/333-idle-compaction — turn-scoped like the delivery id, so a restarted orchestrator
  // adopts a silent compaction as the maintenance it is.
  private turnSilentCompaction = false;

  // docs/303 req 15 — likewise turn-scoped: a restarted orchestrator reads it back from
  // /agent/status, so the adopted turn settles as the nudge it is and is not nudged twice.

  private turnActive = false;
  private turnStartSseSeq = 0;
  // Set while the active turn is one the CLI started on its own (planning#639).
  private ownTurn: "heard" | "unheard" | undefined;

  private backgroundTasks: AgentBackgroundTasksEvent["tasks"] = [];
  private selfWakeActive = false;

  private readonly toolCalls = new SubagentCallTracker();

  private reclaimInFlight = false;
  private reclaimPending = false;

  private readonly spawnedAgents = new Map<string, SubAgentRunHandle>();

  // Warn again after container recreation, which resolves the Node pin again.
  private nodeNoticeDelivered = false;

  constructor(private readonly deps: AgentControllerDeps) {}

  get currentAgentId(): AgentId | undefined {
    return this.agent?.agentId;
  }

  // docs/193-sensitive-file-permission req 9 — ShipIt's Auto mode runs the Claude CLI in its
  // "default" mode, which still asks for sensitive files and symlinks out of the workspace.
  get approvesEveryCall(): boolean {
    return this.agent?.agentId === "claude"
      && (this.permissionMode === undefined || this.permissionMode === "auto");
  }

  get turnInProgress(): boolean {
    return this.turnActive;
  }

  interruptAgent(): void {
    this.agent?.interrupt();
  }

  async subagentCaller(toolUseId: string): Promise<PermissionSubagent | undefined> {
    await this.toolCalls.whenOpened(toolUseId, TOOL_CALL_SEEN_WAIT_MS);
    return this.toolCalls.callerOf(toolUseId);
  }

  registerRoutes(app: FastifyInstance): void {
    app.post<{ Body: WorkerAgentStartBody }>("/agent/start", async (request, reply) => {
      if (this.agent || this.pendingStart) {
        return reply.code(409).send({ error: "Agent already running" });
      }

      const { agentId, runToken, deliveryId, spawnIdentity } = request.body;
      if (!agentId || !request.body.params) {
        return reply.code(400).send({ error: "agentId and params are required" });
      }
      const signedIn = this.deps.mcpConfig.withSignedInMcpServers(request.body.params);
      const params = this.deps.mcpConfig.withServiceMcpServers(signedIn);
      // Unchanged params mean the proxy bundle is missing and the agent got no entry.
      this.liveServiceMcp = params === signedIn ? [] : (params.serviceMcpServers ?? []);
      adoptModelList(request.body.modelList);

      let startSettled!: () => void;
      this.pendingStart = new Promise<void>((resolve) => { startSettled = resolve; });
      try {
        const nodeRuntime = await whenNodeRuntimeReady();

        // Add the notice to the turn prompt so the cached system prompt stays byte-stable. A command
        // invocation is read only as the whole prompt (docs/299-native-command-prompt), so the
        // notice waits for the next turn.
        const promptIsCommand = isCommandInvocation(
          request.body.params.prompt,
          getAgentCapabilities(agentId)?.skillInvocationPrefix,
        );
        const nodeNotice = this.nodeNoticeDelivered || promptIsCommand ? null : formatNodeRuntimeNotice(nodeRuntime);
        if (nodeNotice) this.nodeNoticeDelivered = true;

        // Capture turn identity and replay position before the adapter emits anything.
        this.beginTurn();
        this.turnDeliveryId = deliveryId;
        this.turnSilentCompaction = request.body.silentCompaction === true;
        this.residentSpawn = {
          runToken,
          streaming: params.useStreaming === true,
          // From the params: what the process really got, whatever the orchestrator recorded.
          ...(typeof spawnIdentity === "string" && spawnIdentity
            ? {
                spawn: {
                  spawnIdentity,
                  sessionStatusCard: params.sessionStatusCard === true,
                  ...(params.permissionMode !== undefined ? { permissionMode: params.permissionMode } : {}),
                },
              }
            : {}),
        };
        const agent = this.deps.agentFactory(agentId);
        this.agent = agent;
        this.permissionMode = params.permissionMode;
        this.wireAgentEvents(agent, runToken);
        agent.setPermissionRequester?.((input) => this.deps.permissionBroker.request(input));
        const mcpWrite = this.deps.mcpConfig.invokeAgentMcpWriter(agent, params);
        // Before run: an adapter can end its turn inside run(), and done vacates the slot.
        if (mcpWrite.cleanup) agent.on("done", mcpWrite.cleanup);

        this.withTemporaryEnv(mcpWrite.runtimeEnv ?? {}, () => {
          agent.run({
            ...params,
            ...(nodeNotice ? { prompt: prefixPromptWithNotice(params.prompt, nodeNotice) } : {}),
            cwd: this.deps.workspaceDir,
            mcpConfigPath: mcpWrite.mcpConfigPath,
          });
        });

        return { started: true };
      } catch (err) {
        this.agent = null;
        this.endTurn();
        return await reply.code(500).send({ error: getErrorMessage(err) });
      } finally {
        this.pendingStart = null;
        startSettled();
      }
    });

    app.post("/agent/interrupt", async (_request, reply) => {
      await this.pendingStart;
      if (!this.agent) {
        return reply.code(404).send({ error: "No agent running" });
      }
      this.agent.interrupt();
      return { interrupted: true };
    });

    app.post<{ Body: WorkerAgentKillBody | null }>("/agent/kill", async (request, reply) => {
      await this.pendingStart;
      // A delayed kill must not target a replacement process. Missing tokens retain legacy behavior.
      const victimRunToken = request.body?.runToken;
      if (typeof victimRunToken === "string" && this.residentSpawn?.runToken !== victimRunToken) {
        console.warn(
          `[agent-kill] victim runToken=${victimRunToken} is not the resident spawn `
          + `(resident=${this.residentSpawn?.runToken ?? "none"}) — kill ignored`,
        );
        return { killed: false, staleVictim: true };
      }
      if (!this.agent) {
        return reply.code(404).send({ error: "No agent running" });
      }
      this.agent.kill();
      this.deps.permissionBroker.clearPending();
      this.vacateSlot();
      return { killed: true };
    });

    // Cancel one spawn without disturbing any other run in this container (docs/299 req 9).
    // /agent/kill targets the resident primary agent and is not this.
    app.post<{ Body: { spawnId?: string } | null }>("/agent/spawn/cancel", async (request, reply) => {
      const spawnId = request.body?.spawnId;
      if (typeof spawnId !== "string" || !spawnId) {
        return reply.code(400).send({ error: "spawnId is required" });
      }
      const handle = this.spawnedAgents.get(spawnId);
      if (!handle) return { cancelled: false, unknownSpawn: true };
      console.warn(`[sub-agent] worker cancelling spawn=${spawnId} (caller abandoned the run)`);
      handle.cancel();
      return { cancelled: true };
    });

    app.post<{ Body: { agentId: AgentId; prompt: string; spawnId: string; depth?: number; model?: string; serviceRouting?: ServiceRouting; homeDir?: string; reasoningEffort?: string; timeoutMs?: number; maxOutputChars?: number; toolsOff?: boolean; sandbox?: boolean; autoMemory?: boolean; credentialSecret?: string; modelList?: unknown } }>(
      "/agent/spawn",
      async (request, reply) => {
        const { agentId, prompt, spawnId, depth, model, serviceRouting, homeDir, reasoningEffort, timeoutMs, maxOutputChars, toolsOff, sandbox, autoMemory, credentialSecret } = request.body ?? {};
        if (!agentId || typeof prompt !== "string" || !spawnId) {
          console.warn("[sub-agent] worker rejected spawn: agentId, prompt, and spawnId are required");
          return reply.code(400).send({ error: "agentId, prompt, and spawnId are required" });
        }
        if (!model) {
          console.warn(`[sub-agent] worker rejected spawn=${spawnId}: no model named`);
          return reply.code(400).send({ error: "model is required — a spawn names the model it runs" });
        }
        adoptModelList(request.body.modelList);
        let agent: AgentProcess;
        try {
          agent = this.deps.agentFactory(agentId);
        } catch (err) {
          console.warn(`[sub-agent] worker rejected spawn=${spawnId}: unknown agent ${agentId}`);
          return reply.code(400).send({ error: `Unknown agent: ${agentId} (${getErrorMessage(err)})` });
        }
        console.log(
          `[sub-agent] worker spawn=${spawnId} agent=${agentId} depth=${depth ?? 0} `
          + `promptBytes=${Buffer.byteLength(prompt)} model=${model ?? "default"} `
          + `effort=${reasoningEffort ?? "default"} home=${homeDir ?? "session"}`,
        );

        const runOpts = {
          prompt,
          cwd: this.deps.workspaceDir,
          ...(model !== undefined ? { model } : {}),
          ...(serviceRouting !== undefined ? { serviceRouting } : {}),
          ...(homeDir !== undefined ? { homeDir } : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(maxOutputChars !== undefined ? { maxOutputChars } : {}),
          ...(toolsOff !== undefined ? { toolsOff } : {}),
          ...(sandbox === true ? { sandbox: true } : {}),
          ...(autoMemory === false ? { autoMemory: false } : {}),
        };
        const handle = runAgentToCompletion(agent, runOpts, Date.now());
        this.spawnedAgents.set(spawnId, handle);
        try {
          // The child captures this depth synchronously; the orchestrator uses it to reject recursion.
          const childDepth = String((depth ?? 0) + 1);
          // A caller whose container has no credential environment of its own
          // (docs/299's cleanup container) sends the routed secret with the
          // spawn. Adapters read it inside run(), synchronously.
          const routedCredential = credentialSecret && serviceRouting?.credentialSourceEnv
            ? { [serviceRouting.credentialSourceEnv]: credentialSecret }
            : {};
          this.withTemporaryEnv({ SHIPIT_AGENT_DEPTH: childDepth }, () => {
            withHeldCredentials(routedCredential, () => {
              handle.start(() => { agent.run(buildSubAgentRunParams(runOpts)); });
            });
          });
          const result = await handle.promise;
          const reason = describeSubAgentFailure(result);
          console.log(
            `[sub-agent] worker done spawn=${spawnId} status=${result.status} `
            + `durationMs=${result.durationMs} outputChars=${result.text.length} `
            + `truncated=${result.truncated}${reason ? ` reason=${JSON.stringify(reason)}` : ""}`,
          );
          return result;
        } catch (err) {
          console.warn(`[sub-agent] worker failed spawn=${spawnId}: ${getErrorMessage(err)}`);
          return await reply.code(500).send({ error: getErrorMessage(err) });
        } finally {
          this.spawnedAgents.delete(spawnId);
          try { agent.kill(); } catch { /* already exited */ }
          // This spawn may have been what blocked a reclaim when the primary turn ended.
          this.reclaimBrowsers();
        }
      },
    );

    app.post<{ Body: { data: string } }>("/agent/stdin", async (request, reply) => {
      await this.pendingStart;
      if (!this.agent) {
        return reply.code(404).send({ error: "No agent running" });
      }
      const { data } = request.body;
      if (typeof data !== "string") {
        return reply.code(400).send({ error: "data must be a string" });
      }
      this.agent.writeStdin(data);
      return { written: true };
    });

    const ALLOWED_MODES = new Set(["plan", "guarded", "auto"]);
    app.post<{ Body: { mode: string | null } }>(
      "/agent/permission-mode",
      async (request, reply) => {
        await this.pendingStart;
        if (!this.agent) {
          return reply.code(404).send({ error: "No agent running" });
        }
        if (!this.agent.setPermissionMode) {
          return reply.code(400).send({ error: "Agent does not support mid-stream permission-mode changes" });
        }
        const raw = request.body?.mode;
        let mode: PermissionMode | undefined;
        if (raw === null || raw === undefined) {
          mode = undefined;
        } else if (typeof raw === "string" && ALLOWED_MODES.has(raw)) {
          mode = raw as PermissionMode;
        } else {
          return reply.code(400).send({ error: `Invalid mode: ${JSON.stringify(raw)}` });
        }
        this.agent.setPermissionMode(mode);
        this.notePermissionMode(mode);
        return { success: true };
      },
    );

    // docs/327 — a plugin's version can go live while a resident agent runs.
    app.post<{ Body: WorkerServiceMcpBody }>("/agent/service-mcp", async (request): Promise<WorkerServiceMcpResult> => {
      await this.pendingStart;
      const agent = this.agent;
      if (!agent) return { live: null };
      const desired = request.body?.serviceMcpServers ?? [];
      const held = this.liveServiceMcp;
      const keepsAll = held.every((h) => desired.some((d) => d.name === h.name && d.url === h.url));
      // Only additions go to a running process; a changed or removed server needs a new one.
      if (keepsAll && desired.length > held.length) {
        const entries = this.deps.mcpConfig.serviceMcpEntries(desired);
        // The agent can have ended during the wait; its set must not go to the next one.
        if (entries && await agent.setLiveMcpServers?.(entries) && this.agent === agent) {
          this.liveServiceMcp = desired;
        }
      }
      return { live: this.liveServiceMcp };
    });

    app.post<{ Body: { text: string; deliveryId?: string; silentCompaction?: boolean } }>(
      "/agent/message",
      async (request, reply) => {
        if (!(await this.startSettledWithin(this.deps.messageStartWaitMs ?? MESSAGE_START_WAIT_MS))) {
          console.warn("[steer-worker] /agent/message rejected: agent is still starting");
          return reply.code(409).send({ error: "Agent is still starting" });
        }
        const text = request.body?.text;
        const snippet = typeof text === "string" ? JSON.stringify(text.slice(0, 80)) : "<non-string>";
        if (!this.agent) {
          console.warn(`[steer-worker] /agent/message rejected: no agent running (text=${snippet})`);
          return reply.code(400).send({ error: "No agent running" });
        }
        if (typeof text !== "string" || !text) {
          console.warn(`[steer-worker] /agent/message rejected: text is required (got ${typeof text})`);
          return reply.code(400).send({ error: "text is required" });
        }
        console.log(
          `[steer-worker] /agent/message → agent.sendUserMessage (bytes=${text.length}, text=${snippet})`,
        );
        // docs/299-native-command-prompt — a command turn left the Node notice pending, and a
        // resident process gets its next turn here rather than through /agent/start.
        const runtime = this.nodeNoticeDelivered ? null : await whenNodeRuntimeReady();
        let delivered = text;
        if (
          runtime && !this.turnActive
          && !isCommandInvocation(text, getAgentCapabilities(this.agent.agentId)?.skillInvocationPrefix)
        ) {
          const notice = formatNodeRuntimeNotice(runtime);
          if (notice) {
            this.nodeNoticeDelivered = true;
            delivered = prefixPromptWithNotice(text, notice);
          }
        }
        // Preserve the replay anchor when steering an active turn.
        const startsTurn = !this.turnActive;
        if (startsTurn) this.beginTurn();
        // A turn's own prompt names its delivery, as /agent/start does; a steer names none.
        // Behind a turn the CLI started, the id waits for the turn that runs the prompt.
        const deliveryId = request.body?.deliveryId;
        if (typeof deliveryId === "string" && deliveryId) {
          if (startsTurn) this.turnDeliveryId = deliveryId;
          else this.pendingDeliveryId = deliveryId;
        }
        // Only the turn this message starts. Behind a turn the CLI started, a compaction can
        // run without an event that marks its start here, so a mark kept for it would land
        // on whichever turn begins next.
        if (startsTurn) this.turnSilentCompaction = request.body?.silentCompaction === true;
        this.agent.sendUserMessage(delivered);
        return { success: true };
      },
    );

    app.post<{ Body: { instructions?: string } }>("/agent/compact", async (request, reply) => {
      await this.pendingStart;
      if (!this.agent) {
        return reply.code(404).send({ error: "No agent running" });
      }
      if (!this.agent.compact) {
        return reply.code(400).send({ error: "Agent does not support compaction" });
      }
      const instructions = typeof request.body?.instructions === "string" ? request.body.instructions : undefined;
      this.agent.compact(instructions);
      return { success: true };
    });

    // docs/154 — a live turn answers on its own process; otherwise a fresh adapter runs a control process.
    app.post<{ Body: WorkerAgentGoalBody | null }>("/agent/goal", async (request, reply) => {
      const { agentId, threadId, command } = request.body ?? {};
      if (!agentId || typeof threadId !== "string" || !threadId || !isGoalCommandBody(command)) {
        return reply.code(400).send({ error: "agentId, threadId and a goal command are required" });
      }
      let agent = this.agent;
      if (agent?.agentId !== agentId || !agent.goalCommand) {
        try {
          agent = this.deps.agentFactory(agentId);
        } catch (err) {
          return reply.code(400).send({ error: `Unknown agent: ${agentId} (${getErrorMessage(err)})` });
        }
      }
      if (!agent.goalCommand) {
        return reply.code(400).send({ error: `Agent ${agentId} does not support goals` });
      }
      try {
        return await agent.goalCommand(threadId, command);
      } catch (err) {
        return reply.code(502).send({ error: getErrorMessage(err) });
      }
    });

    app.get("/agent/status", async (): Promise<WorkerAgentStatus> => ({
      running: this.agent !== null || this.pendingStart !== null,
      latestSseSeq: this.deps.latestSseSeq(),
      oldestSseSeq: this.deps.oldestSseSeq?.() ?? 0,
      turnActive: this.turnActive,
      turnStartSseSeq: this.turnStartSseSeq,
      ...(this.residentSpawn?.spawn
        ? { resident: { ...this.residentSpawn.spawn, serviceMcpServers: this.liveServiceMcp } }
        : {}),
      backgroundTaskCount: this.backgroundTasks.length,
      backgroundTasks: this.backgroundTasks,
      selfWakeActive: this.selfWakeActive,
      ...(this.ownTurn !== undefined ? { ownTurn: this.ownTurn } : {}),
      terminalActive: this.deps.otherWorkerLiveness?.().terminalActive ?? false,
      installRunning: this.deps.otherWorkerLiveness?.().installRunning ?? false,
      pendingPermissionIds: this.deps.permissionBroker.unansweredIds,
      ...(this.residentSpawn?.runToken !== undefined ? { runToken: this.residentSpawn.runToken } : {}),
      ...(this.turnDeliveryId !== undefined ? { deliveryId: this.turnDeliveryId } : {}),
      ...(this.turnSilentCompaction ? { silentCompaction: true } : {}),
      ...(this.agent ? { agentId: this.agent.agentId } : {}),
      ...(this.residentSpawn
        ? { streaming: this.residentSpawn.streaming || this.agent?.isStreaming === true }
        : {}),
    }));
  }

  private async startSettledWithin(ms: number): Promise<boolean> {
    const start = this.pendingStart;
    if (!start) return true;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); });
    try {
      return (await Promise.race([start, timedOut])) !== "timeout";
    } finally {
      clearTimeout(timer);
    }
  }

  // The marker is set here, not only cleared at the end: a steered turn on a resident
  // process begins without /agent/start, and must not inherit the previous turn's.
  private beginTurn(): void {
    this.turnActive = true;
    this.turnStartSseSeq = this.deps.latestSseSeq();
    this.turnSilentCompaction = false;
    if (this.pendingDeliveryId !== undefined) {
      this.turnDeliveryId = this.pendingDeliveryId;
      this.pendingDeliveryId = undefined;
    }
  }

  private beginOwnTurn(): void {
    this.beginTurn();
    const heard = (this.deps.sseClientCount?.() ?? 1) > 0;
    this.ownTurn = heard ? "heard" : "unheard";
    if (!heard) this.deps.onUnheardTurn?.();
  }

  // From here an orchestrator can have saved rows of this turn, so a later one must replace them.
  noteOrchestratorStream(): void {
    if (this.ownTurn === "unheard") this.ownTurn = "heard";
  }

  // The two events with which a resident CLI starts a turn nobody sent it: a task
  // notification, and the answer to a late steer (docs/140-live-steering Phase 6.11).
  // The second is the executor's `adoptsCliStartedTurns` test, so the two layers agree.
  private startsOwnTurn(agent: AgentProcess, event: AgentEvent): boolean {
    // A one-shot process exits at its turn's end, so it has no turn of its own to start.
    if (this.residentSpawn?.streaming !== true && !agent.isStreaming) return false;
    if (event.type === "agent_self_wake") return true;
    if (event.type !== "agent_assistant" || event.parentToolUseId) return false;
    return getAgentCapabilities(agent.agentId)?.startsOwnTurns ?? false;
  }

  // planning#700 — a restarted orchestrator restores it, so it follows the CLI's own changes too.
  private notePermissionMode(mode: PermissionMode | undefined): void {
    this.permissionMode = mode;
    // A card opened in Plan or Guarded mode must not hold its call once Auto applies.
    if (this.approvesEveryCall) {
      const broker = this.deps.permissionBroker;
      for (const id of broker.unansweredIds) broker.resolve(id, { behavior: "allow" });
    }
    const resident = this.residentSpawn;
    if (!resident?.spawn) return;
    const { permissionMode: _previous, ...rest } = resident.spawn;
    resident.spawn = mode !== undefined ? { ...rest, permissionMode: mode } : rest;
  }

  // Clear process state here: late done events fail the identity guard after a kill.
  private vacateSlot(): void {
    this.agent = null;
    this.residentSpawn = null;
    this.pendingDeliveryId = undefined;
    this.endTurn();
    this.backgroundTasks = [];
    this.toolCalls.clear();
  }

  private endTurn(): void {
    this.turnActive = false;
    this.ownTurn = undefined;
    // Background tasks can outlive a turn; retain their count until the process ends.
    this.selfWakeActive = false;
    this.turnDeliveryId = undefined;
    this.turnSilentCompaction = false;
    this.reclaimBrowsers();
  }

  /**
   * docs/315-browser-cpu-between-turns req 2. Sits here rather than in an adapter so it
   * holds for every backend (req 6), and covers the crash and error paths, which reach
   * `endTurn` through `vacateSlot`. Deliberately not awaited: the turn is already
   * reported finished, and the CPU sample must not delay the next one.
   */
  private reclaimBrowsers(): void {
    // A skipped pass is deferred, never dropped: the browser this turn abandoned would
    // otherwise render until some later turn happened to end at a quiet moment, which is
    // the defect itself (docs/315 req 1). Whatever cleared the block calls back here.
    if (this.reclaimInFlight || !this.browsersAreUnattended()) {
      this.reclaimPending = true;
      return;
    }
    this.reclaimInFlight = true;
    this.reclaimPending = false;
    void reclaimStillRenderingBrowsers({ stillIdle: () => this.browsersAreUnattended() })
      .catch((err: unknown) => {
        console.warn(`[browser-reclaim] failed: ${getErrorMessage(err)}`);
      })
      .finally(() => {
        this.reclaimInFlight = false;
        // A turn that began and ended inside the sample opened a browser this pass never
        // saw, and its roots were fixed when the pass started.
        if (this.reclaimPending) this.reclaimBrowsers();
      });
  }

  /**
   * Work that outlives the primary turn drives a browser of its own, so `turnActive`
   * alone would let a reclaim kill a browser in use — docs/315 req 4. Sub-agent spawns
   * and background tasks are both such work (see the note at the top of this file, and
   * `endTurn`'s). A self-wake needs no entry here: `endTurn` clears its flag immediately
   * before calling us, and the turn it schedules sets `turnActive` before it dispatches.
   */
  private browsersAreUnattended(): boolean {
    return !this.turnActive && this.spawnedAgents.size === 0 && this.backgroundTasks.length === 0;
  }

  stop(): void {
    this.cancelAllSpawns();
    if (this.agent) {
      this.agent.kill();
      this.deps.permissionBroker.clearPending();
      this.vacateSlot();
    }
  }

  private withTemporaryEnv<T>(values: Record<string, string>, fn: () => T): T {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(values)) {
      previous.set(key, process.env[key]);
      process.env[key] = value;
    }
    try {
      return fn();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    }
  }

  private cancelAllSpawns(): void {
    for (const [spawnId, handle] of this.spawnedAgents) {
      console.warn(`[sub-agent] worker cancelling spawn=${spawnId} (worker shutting down)`);
      try { handle.cancel(); } catch { /* best-effort */ }
    }
  }

  // Capture instance and token so late events cannot clear a replacement locally or across SSE.
  private wireAgentEvents(agent: AgentProcess, runToken?: string): void {
    agent.on("event", (event: AgentEvent) => {
      // Before the broadcast, so a restarted orchestrator's replay starts at this event.
      if (this.agent === agent && !this.turnActive && this.startsOwnTurn(agent, event)) this.beginOwnTurn();
      const forWire = restoreFullResolutionScreenshots(event);
      this.deps.broadcast({ type: "agent_event", data: { ...forWire, runToken } });
      if (event.type === "agent_tool_result") {
        for (const id of toolResultIds(event.content)) this.deps.permissionBroker.endToolUse(id);
      }
      if (this.agent !== agent) return;
      // After the guard: a replaced process's late events must not enter its successor's calls.
      if (event.type === "agent_assistant") this.toolCalls.opened(event.content, event.parentToolUseId);
      else if (event.type === "agent_tool_result") {
        for (const id of toolResultIds(event.content)) this.toolCalls.closed(id);
      }
      const reported = reportedPermissionMode(event);
      if (reported) this.notePermissionMode(reported.mode);
      if (event.type === "agent_result") {
        this.deps.permissionBroker.endTurn();
        this.endTurn();
      } else if (event.type === "agent_background_tasks") this.backgroundTasks = event.tasks;
      else if (event.type === "agent_self_wake") this.selfWakeActive = true;
    });

    // The broker is shared: a killed process's late exit must not deny its replacement's requests.
    agent.on("done", (exitCode: number) => {
      if (this.agent === agent) this.deps.permissionBroker.clearPending();
      this.deps.broadcast({ type: "agent_done", data: { exitCode, runToken } });
      if (this.agent === agent) this.vacateSlot();
    });

    agent.on("error", (err: Error) => {
      if (this.agent === agent) this.deps.permissionBroker.clearPending();
      this.deps.broadcast({ type: "agent_error", data: { message: err.message, runToken } });
      if (this.agent === agent) this.vacateSlot();
    });

    agent.on("auth_required", () => {
      this.deps.broadcast({ type: "agent_auth_required", data: { runToken } });
    });

    agent.on("log", (source: string, text: string) => {
      this.deps.broadcast({ type: "agent_log", data: { source, text } });
    });

    agent.on("mcp_status", (statuses) => {
      for (const status of statuses) {
        this.deps.broadcast({
          type: "mcp_server_status",
          data: status,
        });
      }
    });
  }
}
