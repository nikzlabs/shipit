import { EventEmitter } from "node:events";
import fs from "node:fs";
import { CLAUDE_CODE_MODE_SETTINGS_PATH } from "../../../shared/claude-managed-settings.js";
import {
  ClaudeProcess,
  StreamingClaudeProcess,
  frameUserMessage,
  scrubEnvAuthForScopedHome,
  allowAccountSwitch,
} from "./process.js";
import type {
  ClaudeEvent,
  ClaudeMcpServerInit,
  ClaudeUsageIteration,
  PermissionMode,
} from "../../../shared/types.js";
import { CLAUDE_PERMISSION_MODES } from "../../../shared/types.js";
import { CLAUDE_TOOL_NAMES } from "../../../shared/agent-registry.js";
import { catalogueModelIdsForHarness } from "../../../shared/catalogue/index.js";
import {
  harnessSpawnEnv,
  hideHarnessCredentialsFromShell,
  unshapeClaudeModelId,
} from "../../../shared/spawn-routing.js";
import type {
  AgentId,
  AgentCapabilities,
  AgentEvent,
  AgentGoalCommand,
  AgentGoalCommandResult,
  AgentMcpWriteContext,
  AgentMcpWriteResult,
  AgentProcess,
  AgentProcessEvents,
  AgentRequestUsage,
  AgentRunParams,
  McpServerConfig,
} from "../agent-process.js";
import {
  GOAL_CONTROL_TIMEOUT_MS,
  goalCommandText,
  goalFromAnswer,
  goalSetFromEvent,
  localGoalAnswer,
  runClaudeGoalControl,
} from "./claude-goal.js";
import { closesTaskNoticeWithoutTurn } from "./task-notice.js";
import type { AgentHomeResolver } from "../../../shared/agent-home.js";
import { resolveAgentHome } from "../../../shared/agent-home.js";
import type { McpServerStatus } from "../../../shared/types/mcp-types.js";
import type { SubscriptionLimitsWindow } from "../../../shared/types/usage-limits-types.js";
import { resolveMcpServer } from "../../mcp-resolve.js";
import { shipitToolSpec } from "../../mcp-tool-spec.js";
import {
  PLAYWRIGHT_MCP_ARGS,
  PLAYWRIGHT_MCP_COMMAND,
} from "../playwright-mcp.js";

function textFromUserContent(content: unknown[]): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b): b is { type: "text"; text: string } =>
        typeof b === "object" &&
        b !== null &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string",
    )
    .map((b) => b.text)
    .join("");
}

/**
 * docs/297 — the CLI is generating. A turn it starts itself reaches neither
 * `run()` nor `sendUserMessage()`, so this is the only notice; without it a goal
 * command is written to a working CLI, which hands the model a mid-turn user
 * message nobody sent. Excluded: `init`, repeated for a local command answered
 * without a turn, and a subagent stream, which runs between the CLI's own turns.
 */
export function indicatesTurnActivity(raw: ClaudeEvent): boolean {
  if (raw.type === "system") return raw.subtype === "task_notification";
  if (raw.type !== "assistant" && raw.type !== "stream_event") return false;
  return !raw.parent_tool_use_id;
}

interface PendingGoal {
  resolve: (result: AgentGoalCommandResult) => void;
  reject: (err: Error) => void;
  /** The answer has been read; the `result` event that follows it is ours too. */
  answered: boolean;
  timer: NodeJS.Timeout;
}

/** The answer and its result arrive together; this only bounds a CLI that stops short. */
const GOAL_RESULT_TAIL_MS = 5_000;

export class ClaudeAdapter
  extends EventEmitter<AgentProcessEvents>
  implements AgentProcess
{
  readonly agentId: AgentId = "claude";

  // The CLI sends one window per event; retain the other for combined updates.
  private rateLimitSession: SubscriptionLimitsWindow | null = null;
  private rateLimitWeekly: SubscriptionLimitsWindow | null = null;

  // Providers can omit result iterations. DeepSeek supplies assistant usage;
  // GLM supplies only message_delta usage. The latest positive reading wins.
  private latestCallContextTokens: number | undefined;

  /**
   * This turn's top-level calls by `message.id`, for prompt-length pricing
   * (docs/329-tiered-model-pricing). A call's output is not final on its
   * events, so only the prompt side is listed.
   */
  private readonly turnCalls = new Map<string, ClaudeUsageIteration>();

  // docs/333-idle-compaction — main thread only: subagents write 5-minute entries by default.
  private turnCacheWrites = { fiveMinute: false, oneHour: false };

  private selectedModel: string | undefined;

  readonly capabilities: AgentCapabilities = {
    supportsResume: true,
    supportsImages: true,
    supportsSystemPrompt: true,
    supportsPermissionModes: true,
    supportedPermissionModes: CLAUDE_PERMISSION_MODES,
    toolNames: [...CLAUDE_TOOL_NAMES],
    // Read per access: the worker adopts the orchestrator's model list (docs/318).
    get models() {
      return catalogueModelIdsForHarness("claude");
    },
    supportsReview: true,
    supportsSteering: true,
    supportsCompaction: true,
    // docs/297 — the CLI's own `/goal`: no pause, no resume, and a set that
    // starts work at once, so it has to ride the turn.
    supportsGoals: true,
    goalActions: { get: "control", clear: "control", set: "turn" },
    goalReadEntersContext: true,
    skillsDirName: ".claude",
    skillInvocationPrefix: "/",
  };

  private inner: ClaudeProcess | StreamingClaudeProcess;
  private _isStreaming = false;
  private _permissionPromptTool: string | undefined;
  /** The MCP server names in the CLI's `--allowedTools`, which is fixed at spawn. */
  private allowedMcpNames = new Set<string>();

  // docs/297 — a goal control process resumes the live session id, so it must
  // not run beside a turn; and it runs where the turn ran. Tracks the CLI's own
  // turns too, not just the ones ShipIt dispatched — see `indicatesTurnActivity`.
  private turnLive = false;
  private spawnPromptUnread = false;
  private lastCwd: string | undefined;
  private spawnHomeOverride: string | undefined;
  private pendingGoal: PendingGoal | null = null;

  private readonly resolveHome: AgentHomeResolver | undefined;
  private readonly runGoalControl: typeof runClaudeGoalControl;

  constructor(
    inner?: ClaudeProcess,
    opts?: { resolveHome?: AgentHomeResolver; runGoalControl?: typeof runClaudeGoalControl },
  ) {
    super();
    this.resolveHome = opts?.resolveHome;
    this.runGoalControl = opts?.runGoalControl ?? runClaudeGoalControl;
    this.inner = inner ?? new ClaudeProcess(this.resolveHome);
    this.wireEvents(this.inner);
  }

  get isStreaming(): boolean {
    return this._isStreaming;
  }

  private wireEvents(proc: ClaudeProcess | StreamingClaudeProcess): void {
    proc.on("event", (raw: ClaudeEvent) => {
      // An answer to a command ShipIt injected belongs to that command, not the
      // transcript: the user typed no message and no turn ran.
      if (this.consumeGoalAnswer(raw)) return;
      if (this.dropsStaleNoticeResult(raw)) return;

      if (indicatesTurnActivity(raw)) this.turnLive = true;

      if (raw.type === "system" && raw.subtype === "init" && raw.mcp_servers) {
        const statuses = raw.mcp_servers.map(mapCliMcpStatus);
        if (statuses.length > 0) {
          this.emit("mcp_status", statuses);
        }
      }

      // docs/297 — the set acknowledgement is the only goal signal the stream carries.
      const setGoal = goalSetFromEvent(raw);
      if (setGoal) this.emit("event", { type: "agent_goal_updated", goal: setGoal });

      const mapped = this.mapEvent(raw);
      if (mapped) {
        this.emit("event", mapped);
      }
    });

    proc.on("done", (code: number) => {
      this.turnLive = false;
      this.spawnPromptUnread = false;
      this.failPendingGoal(new Error("the Claude CLI ended before answering the goal command"));
      this.emit("done", code);
    });

    proc.on("error", (err: Error) => {
      this.emit("error", err);
    });

    proc.on("auth_required", () => {
      this.emit("auth_required");
    });

    proc.on("log", (source: string, text: string) => {
      this.emit("log", source, text);
    });
  }

  /**
   * Only until the spawn prompt's own turn shows. Before that, every layer above already
   * counts this prompt's turn as running, so the notice started none of its own and its
   * result would end the prompt's turn before the CLI has read the prompt. Afterwards a
   * notice can have marked an idle session busy, and only its result clears that.
   */
  private dropsStaleNoticeResult(raw: ClaudeEvent): boolean {
    if (!this.spawnPromptUnread) return false;
    if (closesTaskNoticeWithoutTurn(raw)) {
      console.log("[claude-adapter] dropped the zero-turn result of a task notice the previous process left");
      return true;
    }
    if (raw.type === "result" || raw.type === "assistant" || raw.type === "stream_event" || raw.type === "user") {
      this.spawnPromptUnread = false;
    }
    return false;
  }

  private recordCallContext(usage: ClaudeUsageIteration | undefined): void {
    if (!usage) return;
    const contextTokens =
      (usage.input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0);
    if (contextTokens > 0) this.latestCallContextTokens = contextTokens;
  }

  private recordCacheWrites(usage: ClaudeUsageIteration | undefined): void {
    const writes = usage?.cache_creation;
    if ((writes?.ephemeral_5m_input_tokens ?? 0) > 0) this.turnCacheWrites.fiveMinute = true;
    if ((writes?.ephemeral_1h_input_tokens ?? 0) > 0) this.turnCacheWrites.oneHour = true;
  }

  // The CLI's own rule: one 5-minute write makes the turn's cache a 5-minute one.
  private takeTurnCacheTtl(): "5m" | "1h" | undefined {
    const { fiveMinute, oneHour } = this.turnCacheWrites;
    this.turnCacheWrites = { fiveMinute: false, oneHour: false };
    return fiveMinute ? "5m" : oneHour ? "1h" : undefined;
  }

  private recordCall(id: string | undefined, usage: ClaudeUsageIteration | undefined): void {
    if (!id || !usage) return;
    const seen = this.turnCalls.get(id);
    // A call's events repeat one usage; a snapshot can still read zero, so keep the largest.
    const max = (field: keyof Omit<ClaudeUsageIteration, "type" | "cache_creation">) =>
      Math.max(seen?.[field] ?? 0, usage[field] ?? 0);
    this.turnCalls.set(id, {
      input_tokens: max("input_tokens"),
      cache_read_input_tokens: max("cache_read_input_tokens"),
      cache_creation_input_tokens: max("cache_creation_input_tokens"),
    });
  }

  private takeTurnRequests(): AgentRequestUsage[] | undefined {
    const requests = [...this.turnCalls.values()].map((u) => ({
      input: u.input_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
    }));
    this.turnCalls.clear();
    return requests.length > 0 ? requests : undefined;
  }

  private mapEvent(raw: ClaudeEvent): AgentEvent | null {
    switch (raw.type) {
      case "system":
        switch (raw.subtype) {
          case "init":
            return {
              type: "agent_init",
              agentId: "claude",
              sessionId: raw.session_id,
              model: raw.model === undefined ? undefined : unshapeClaudeModelId(raw.model, this.selectedModel),
              tools: raw.tools,
              permissionMode: raw.permissionMode,
            };
          case "status":
            if (raw.status === "compacting") {
              return { type: "agent_compaction_started", trigger: "auto" };
            }
            return null;
          case "compact_boundary": {
            const meta = raw.compact_metadata;
            const event: AgentEvent = { type: "agent_compacted" };
            if (meta?.trigger) event.trigger = meta.trigger;
            if (typeof meta?.pre_tokens === "number") event.preTokens = meta.pre_tokens;
            if (typeof meta?.post_tokens === "number") event.postTokens = meta.post_tokens;
            if (typeof meta?.duration_ms === "number") event.durationMs = meta.duration_ms;
            return event;
          }
          case "background_tasks_changed":
            return {
              type: "agent_background_tasks",
              tasks: (raw.tasks ?? []).map((t) => ({
                id: t.task_id,
                type: t.task_type,
                description: t.description,
              })),
            };
          case "task_notification":
            // Background agents finish here without a second tool_result.
            return {
              type: "agent_self_wake",
              taskId: raw.task_id,
              summary: raw.summary,
              status: raw.status,
              ...(raw.tool_use_id ? { toolUseId: raw.tool_use_id } : {}),
              ...(raw.usage
                ? {
                    usage: {
                      ...(typeof raw.usage.total_tokens === "number" ? { totalTokens: raw.usage.total_tokens } : {}),
                      ...(typeof raw.usage.tool_uses === "number" ? { toolUses: raw.usage.tool_uses } : {}),
                      ...(typeof raw.usage.duration_ms === "number" ? { durationMs: raw.usage.duration_ms } : {}),
                    },
                  }
                : {}),
            };
          case "task_started":
          case "task_updated":
            // background_tasks_changed supplies the full authoritative list.
            return null;
          case "task_progress":
            return null;
          case "thinking_tokens":
            return null;
          default:
            return null;
        }

      case "stream_event":
        if (!raw.parent_tool_use_id && raw.event?.type === "message_delta") {
          this.recordCallContext(raw.event.usage);
        }
        return null;

      case "assistant":
        if (!raw.parent_tool_use_id) {
          this.recordCallContext(raw.message.usage);
          this.recordCall(raw.message.id, raw.message.usage);
          this.recordCacheWrites(raw.message.usage);
        }
        return {
          type: "agent_assistant",
          content: raw.message.content,
          parentToolUseId: raw.parent_tool_use_id,
          ...(raw.is_api_error_message === true ? { synthetic: true } : {}),
          ...(raw.uuid ? { messageId: raw.uuid } : {}),
        };

      case "user":
        // Replay acknowledges delivery; the user message is already rendered.
        if (raw.isReplay) {
          return {
            type: "agent_user_replay",
            text: textFromUserContent(raw.message.content),
            ...(raw.uuid ? { messageId: raw.uuid } : {}),
          };
        }
        return {
          type: "agent_tool_result",
          content: raw.message.content,
          parentToolUseId: raw.parent_tool_use_id,
          ...(raw.uuid ? { messageId: raw.uuid } : {}),
        };

      case "result": {
        this.turnLive = false;
        const u = raw.usage;
        // Context uses the last call's input, not the turn's summed usage.
        let contextTokens: number | undefined;
        const lastIter = u?.iterations?.length
          ? u.iterations[u.iterations.length - 1]
          : undefined;
        if (lastIter) {
          contextTokens =
            (lastIter.input_tokens ?? 0) +
            (lastIter.cache_read_input_tokens ?? 0) +
            (lastIter.cache_creation_input_tokens ?? 0);
        } else {
          contextTokens = this.latestCallContextTokens;
        }
        this.latestCallContextTokens = undefined;
        const requests = this.takeTurnRequests();
        const cacheTtl = this.takeTurnCacheTtl();
        const modelUsage = raw.modelUsage;
        let contextWindow: number | undefined;
        if (modelUsage) {
          for (const m of Object.values(modelUsage)) {
            if (m?.contextWindow && (!contextWindow || m.contextWindow > contextWindow)) {
              contextWindow = m.contextWindow;
            }
          }
        }
        // API errors can carry subtype="success" with is_error=true.
        const errored = raw.is_error === true || raw.subtype !== "success";
        return {
          type: "agent_result",
          status: errored ? "error" : "success",
          sessionId: raw.session_id,
          cost: raw.total_cost_usd !== null && raw.total_cost_usd !== undefined
            ? { totalUsd: raw.total_cost_usd }
            : undefined,
          tokens: u && (u.input_tokens !== undefined || u.output_tokens !== undefined)
            ? {
                input: u.input_tokens ?? 0,
                output: u.output_tokens ?? 0,
                cacheRead: u.cache_read_input_tokens,
                cacheWrite: u.cache_creation_input_tokens,
              }
            : undefined,
          contextTokens,
          ...(requests ? { requests } : {}),
          contextWindow,
          ...(cacheTtl ? { cacheTtl } : {}),
          durationMs: raw.duration_ms,
          error: errored ? raw.result : undefined,
          permissionDenials: raw.permission_denials?.length
            ? raw.permission_denials.map((d) => ({
                toolName: d.tool_name,
                toolUseId: d.tool_use_id,
                toolInput: d.tool_input,
              }))
            : undefined,
          ...(raw.num_turns !== undefined ? { numTurns: raw.num_turns } : {}),
          ...(raw.origin?.kind ? { origin: raw.origin.kind } : {}),
        };
      }

      case "rate_limit_event": {
        const info = raw.rate_limit_info;
        const type = info?.rateLimitType;
        if (type !== "five_hour" && type !== "seven_day") return null;
        const window = parseRateLimitWindow(info);
        if (!window) return null;
        if (type === "five_hour") {
          this.rateLimitSession = window;
        } else {
          this.rateLimitWeekly = window;
        }
        return {
          type: "agent_rate_limits",
          session: this.rateLimitSession,
          weekly: this.rateLimitWeekly,
        };
      }

      default:
        return null;
    }
  }

  run(params: AgentRunParams): void {
    // An abnormal prior turn may have left usage without a result to clear it.
    this.latestCallContextTokens = undefined;
    this.turnCalls.clear();
    this.turnCacheWrites = { fiveMinute: false, oneHour: false };
    this.turnLive = true;
    this.lastCwd = params.cwd;
    this.spawnHomeOverride = params.homeDir;
    if (params.useStreaming) {
      if (this._isStreaming) {
        this.sendUserMessage(params.prompt);
        return;
      }
      const streaming = new StreamingClaudeProcess(this.resolveHome);
      this.inner.removeAllListeners();
      this.inner = streaming;
      this._isStreaming = true;
      this.wireEvents(streaming);
    }

    this.selectedModel = params.model;
    this.spawnPromptUnread = true;
    // docs/327 — a candidate name has no server yet; its glob matches nothing until one arrives.
    this.allowedMcpNames = new Set([
      ...(params.mcpServers ?? []).filter((s) => s.enabled).map((s) => s.name),
      ...(params.serviceMcpCandidates ?? []),
    ]);
    this.inner.run({
      prompt: params.prompt,
      sessionId: params.sessionId,
      resumeAt: params.resumeAt,
      systemPrompt: params.systemPrompt,
      images: params.images,
      cwd: params.cwd,
      permissionMode: params.permissionMode,
      mcpConfigPath: params.mcpConfigPath,
      mcpServerNames: [...this.allowedMcpNames],
      model: params.model,
      serviceRouting: params.serviceRouting,
      homeDir: params.homeDir,
      reasoningEffort: params.reasoningEffort,
      // The orchestrator names no path for it: an older worker image has no such file.
      settingsPath: params.settingsPath && params.codeMode && !params.toolsOff
        ? CLAUDE_CODE_MODE_SETTINGS_PATH
        : params.settingsPath,
      autoCreatePr: params.autoCreatePr,
      sessionStatusCard: params.sessionStatusCard,
      sandbox: params.sandbox,
      guardDestructiveGit: params.guardDestructiveGit,
      permissionPromptTool: this._permissionPromptTool,
      toolsOff: params.toolsOff,
      autoMemory: params.autoMemory,
      autoCompactWindow: params.autoCompactWindow,
    });
  }

  sendUserMessage(text: string, _opts?: { images?: unknown[] }): void {
    this.latestCallContextTokens = undefined;
    this.turnLive = true;
    if (this.inner instanceof StreamingClaudeProcess) {
      console.log(
        `[claude-adapter] sendUserMessage → streaming (bytes=${text.length}, text=${JSON.stringify(text.slice(0, 80))})`,
      );
      this.inner.sendUserMessage(text);
      return;
    }
    console.warn(
      `[claude-adapter] sendUserMessage called on non-streaming inner — message DROPPED (text=${JSON.stringify(text.slice(0, 80))})`,
    );
    this.emit(
      "log",
      "server",
      "Live steering failed: the agent process is not in streaming mode. The message was not delivered to the CLI.",
    );
    this.emit(
      "error",
      new Error(
        "Live steering could not deliver the message: the agent process is not streaming. Try sending again after the current turn finishes, or toggle live steering off.",
      ),
    );
  }

  writeStdin(data: string): void {
    this.inner.writeStdin(data);
  }

  /**
   * docs/297 — Claude Code has no goal API, so the command is text for the CLI.
   * A resident CLI (live steering, the default) keeps the goal in its own memory:
   * measured, a second process cannot see or change it, so a clear run beside one
   * would leave the goal in force with no chip — the docs/154 incident. Hence: the
   * resident process when there is one, a short-lived CLI when there is not, and a
   * refusal while a turn runs, where a second process replays the live session's
   * pending notifications and both append to one session file.
   */
  async goalCommand(threadId: string, command: AgentGoalCommand): Promise<AgentGoalCommandResult> {
    if (this.turnLive) {
      throw new Error(
        "Claude Code answers a goal command only between turns — try again once this turn finishes",
      );
    }
    const text = goalCommandText(command);
    if (this.inner instanceof StreamingClaudeProcess && this.inner.alive) {
      return await this.askResidentProcess(this.inner, text);
    }
    const scopedHome = this.spawnHomeOverride ?? this.resolveHome?.();
    const env: Record<string, string> = {
      ...harnessSpawnEnv("claude"),
      HOME: resolveAgentHome(scopedHome),
    };
    scrubEnvAuthForScopedHome(env, scopedHome);
    hideHarnessCredentialsFromShell(env, "claude");
    allowAccountSwitch(env);
    return await this.runGoalControl({
      threadId,
      command,
      cwd: this.lastCwd ?? process.cwd(),
      env,
    });
  }

  private askResidentProcess(
    proc: StreamingClaudeProcess,
    text: string,
  ): Promise<AgentGoalCommandResult> {
    if (this.pendingGoal) throw new Error("A goal command is already in flight");
    return new Promise<AgentGoalCommandResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingGoal = null;
        reject(new Error("Claude Code did not answer the goal command in time"));
      }, GOAL_CONTROL_TIMEOUT_MS);
      this.pendingGoal = { resolve, reject, answered: false, timer };
      proc.writeStdin(frameUserMessage(text));
    });
  }

  /**
   * Measured on 2.1.260: a local `/goal` on a resident CLI emits a repeated init,
   * the answer, and a zero-turn `result`. The result must not reach the turn
   * machinery, which would read it as a CLI-started turn (`startsOwnTurns`).
   */
  private consumeGoalAnswer(raw: ClaudeEvent): boolean {
    const pending = this.pendingGoal;
    if (!pending) return false;
    if (pending.answered) {
      // Only the command's own result, never a model turn's: the CLI reports 0
      // turns for a command it answered itself (measured), and the resident CLI
      // can be running a turn of its own beside this one.
      if (raw.type !== "result" || raw.num_turns !== 0) return false;
      clearTimeout(pending.timer);
      this.pendingGoal = null;
      return true;
    }
    const answer = localGoalAnswer(raw);
    if (!answer) return false;

    // The caller has its answer; the slot stays open only to swallow the result,
    // on a short timer so a CLI that stops short cannot eat a later turn's.
    clearTimeout(pending.timer);
    pending.answered = true;
    pending.timer = setTimeout(() => { this.pendingGoal = null; }, GOAL_RESULT_TAIL_MS);
    try {
      pending.resolve({ goal: goalFromAnswer(answer) });
    } catch (err) {
      pending.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return true;
  }

  interrupt(): void {
    this.inner.interrupt();
  }

  kill(): void {
    this.turnLive = false;
    this.failPendingGoal(new Error("the Claude CLI was stopped before answering the goal command"));
    this.inner.kill();
  }

  private failPendingGoal(err: Error): void {
    const pending = this.pendingGoal;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingGoal = null;
    if (!pending.answered) pending.reject(err);
  }

  setPermissionMode(mode: PermissionMode | undefined): void {
    if (!(this.inner instanceof StreamingClaudeProcess)) return;
    const cliMode =
      mode === "plan" ? "plan" : mode === "guarded" ? "auto" : "default";
    this.inner.setPermissionMode(cliMode);
  }

  compact(instructions?: string): void {
    if (this.inner instanceof StreamingClaudeProcess) {
      // Compaction is work on the resident process: no goal command beside it.
      this.turnLive = true;
      const trimmed = instructions?.trim();
      this.inner.sendUserMessage(trimmed ? `/compact ${trimmed}` : "/compact");
      return;
    }
    console.warn(
      "[claude-adapter] compact() called on non-streaming inner — no resident process to compact (the orchestrator should have spawned a /compact turn instead)",
    );
  }

  async setLiveMcpServers(servers: McpServerConfig[]): Promise<boolean> {
    if (!(this.inner instanceof StreamingClaudeProcess)) return false;
    // A server outside the allowlist would work only through a permission card per call.
    if (servers.some((s) => !this.allowedMcpNames.has(s.name))) return false;
    const live: Record<string, unknown> = {};
    for (const server of servers) {
      const { resolved } = resolveMcpServer(server);
      if (!resolved) return false;
      live[server.name] = resolved;
    }
    return this.inner.setMcpServers(live);
  }

  writeMcpConfig(ctx: AgentMcpWriteContext): AgentMcpWriteResult {
    const configPath = `/tmp/mcp-config-${Date.now()}.json`;
    const mcpServers: Record<string, unknown> = {
      playwright: {
        command: PLAYWRIGHT_MCP_COMMAND,
        args: [...PLAYWRIGHT_MCP_ARGS],
      },
    };

    if (ctx.shipitBridge) {
      mcpServers.shipit = {
        command: ctx.shipitBridge.tsxBin,
        args: [ctx.shipitBridge.bridgePath],
        env: { SHIPIT_MCP_TOOLS: shipitToolSpec("present,unpresent,voice,bug,permission,propose_actions,propose_repo_session,propose_session_message", ctx) },
      };
      // CLI-only gate; exclude this tool from the model's allowlist.
      this._permissionPromptTool = "mcp__shipit__permission_prompt";
    } else {
      this._permissionPromptTool = undefined;
    }

    // Report failures now; only the CLI's connection report can establish "loaded".
    for (const server of ctx.servers) {
      const { resolved, missing } = resolveMcpServer(server);
      if (resolved) {
        mcpServers[server.name] = resolved;
      } else {
        const reason = `missing secret: ${missing.join(", ")}`;
        console.warn(`[mcp] dropping server "${server.name}": ${reason}`);
        ctx.onServerFailed(server.name, reason);
      }
    }

    fs.writeFileSync(configPath, JSON.stringify({ mcpServers }, null, 2));
    return {
      mcpConfigPath: configPath,
      cleanup: () => {
        try { fs.unlinkSync(configPath); } catch { /* ignore */ }
      },
    };
  }
}

// Header utilization is a fraction, unlike /api/oauth/usage's percentage.
// CLI 2.1.140 omits utilization below warning thresholds; null permits countdown-only display.
function parseRateLimitWindow(
  info: { utilization?: number; resetsAt?: number } | undefined,
): SubscriptionLimitsWindow | null {
  if (!info) return null;
  const { utilization, resetsAt } = info;
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  // resetsAt is epoch seconds; tolerate a ms value defensively.
  const ms = resetsAt < 10_000_000_000 ? resetsAt * 1000 : resetsAt;
  const resetAt = new Date(ms).toISOString();
  if (typeof utilization !== "number" || !Number.isFinite(utilization)) {
    return { usedPct: null, resetAt };
  }
  const pct = utilization > 1 ? utilization : utilization * 100;
  const usedPct = Math.min(100, Math.max(0, pct));
  return { usedPct, resetAt };
}

export function mapCliMcpStatus(entry: ClaudeMcpServerInit): McpServerStatus {
  switch (entry.status) {
    case "connected":
      return { name: entry.name, state: "loaded" };
    case "needs-auth":
      return {
        name: entry.name,
        state: "failed",
        reason: "authentication required",
      };
    case "failed":
      return { name: entry.name, state: "failed", reason: "connection failed" };
    default:
      return {
        name: entry.name,
        state: "failed",
        reason: `unknown status: ${entry.status}`,
      };
  }
}
