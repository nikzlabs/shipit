import type { EventEmitter } from "node:events";
import type { ImageAttachment, PermissionMode } from "./attachment-types.js";
import type { ApiStyle, BillingMode, CredentialTarget } from "../catalogue/types.js";
import type { McpServerConfig, McpServerStatus, ServiceMcpServer } from "./mcp-types.js";

export type AgentId = "claude" | "codex" | "opencode" | "opencode2" | "grok" | "antigravity";

export const CLAUDE_PERMISSION_MODES: PermissionMode[] = ["auto", "plan", "guarded"];

export const GROK_PERMISSION_MODES: PermissionMode[] = ["auto", "plan", "guarded"];

/** docs/301 req 8 — full-auto only at launch; the CLI's PreToolUse hook is the guarded-mode follow-up. */
export const ANTIGRAVITY_PERMISSION_MODES: PermissionMode[] = ["auto"];

export interface AgentReasoningCapability {
  label: string;
  /** CLI vocabulary; intersect with billing modes and model efforts for the picker. */
  options: { value: string; label: string }[];
  /** Modes that transmit effort. Absent means all; Grok drops it under API keys. */
  billingModes?: BillingMode[];
}

export interface RoleOverrides {
  harnessId?: AgentId | undefined;
  serviceId?: string | undefined;
  billingMode?: BillingMode | undefined;
  modelId?: string | undefined;
  reasoningEffort?: string | undefined;
}

export type SpawnTarget =
  | {
      kind: "role";
      role: string;
      overrides: RoleOverrides;
    }
  | {
      kind: "explicit";
      harnessId: AgentId;
      serviceId: string;
      billingMode: BillingMode;
      modelId: string;
      /** Required exactly when the harness offers levels. */
      reasoningEffort?: string;
    }
  | {
      kind: "inherit";
      overrides: RoleOverrides;
      /** Keep parent parameters but omit its role name and instructions. */
      noRole?: boolean;
    };

export type SubAgentSpawnTarget = Extract<SpawnTarget, { kind: "role" | "explicit" }>;

/** Order breaks distance ties; second can rank ahead of first. */
export type ReviewerSlot = "first" | "second";

export const REVIEWER_SLOTS: readonly ReviewerSlot[] = ["first", "second"];

/** Harness is derived per review, never pinned. */
export interface ReviewerPin {
  serviceId: string;
  billingMode: BillingMode;
  modelId: string;
  /** Absent only when the derived harness offers no levels. */
  reasoningEffort?: string;
}

export interface ReviewerResolved {
  serviceId: string;
  billingMode: BillingMode;
  modelId: string;
  serviceName: string;
  label: string;
  harnessId: AgentId;
  harnessName: string;
  reasoningEffort?: string;
  reasoningLabel?: string;
  /** All eligible harnesses that substitute for this pin's level, not just the displayed one. */
  effortSubstitutions?: ReviewerEffortElsewhere[];
}

export interface ReviewerEffortElsewhere {
  harnessId: AgentId;
  harnessName: string;
  reasoningEffort?: string;
  reasoningLabel?: string;
}

export interface ReviewerSlotView {
  slot: ReviewerSlot;
  source: "pinned" | "auto";
  pin?: ReviewerPin;
  resolved?: ReviewerResolved;
  unavailableReason?: "pin_unavailable" | "nothing_eligible";
}

export interface ReviewerPinPatch {
  serviceId: string;
  billingMode: BillingMode;
  modelId: string;
  /** Omission asks the server to derive the level for the new selection. */
  reasoningEffort?: string;
}

/** Exact, case-sensitive reservation. */
export const RESERVED_ROLE_NAME = "reviewer";

export interface RolePinnedParams {
  kind: "pinned";
  harnessId: AgentId;
  serviceId: string;
  billingMode: BillingMode;
  modelId: string;
  /** Absent means pass no flag; legal on every harness. */
  reasoningEffort?: string;
}

/** Only the reserved reviewer can derive its parameters per run. */
export interface RoleAutoParams {
  kind: "auto";
}

export type RoleParams = RolePinnedParams | RoleAutoParams;

export interface AgentRole {
  name: string;
  description?: string;
  prompt?: string;
  params: RoleParams;
}

/** Edit stranded roles; reconnect disconnected services; wait for exhausted quota. */
export type RoleUnavailableReason = "stranded" | "disconnected" | "quota_exhausted";

export interface RoleResolved {
  harnessId: AgentId;
  harnessName: string;
  serviceId: string;
  billingMode: BillingMode;
  serviceName: string;
  modelId: string;
  label: string;
  reasoningEffort?: string;
  reasoningLabel?: string;
}

export interface RoleView {
  name: string;
  description?: string;
  prompt?: string;
  params: RoleParams;
  reserved: boolean;
  /** Absent for unavailable roles and the reviewer, whose two slots resolve separately. */
  resolved?: RoleResolved;
  unavailableReason?: RoleUnavailableReason;
  invalidField?: "harnessId" | "service" | "billingMode" | "model" | "reasoningEffort";
  earliestResetAt?: string | null;
}

export interface RoleWrite {
  /** Absent creates; different from the key renames. */
  previousName?: string;
  description?: string;
  prompt?: string;
  params: RoleParams;
}

export interface AgentCapabilities {
  supportsImages: boolean;
  supportedPermissionModes: PermissionMode[];
  toolNames: string[];
  models: string[];
  reasoning?: AgentReasoningCapability;
  supportsReview: boolean;
  supportsSteering: boolean;
  /** Absent is false; late output alone is not a new turn. */
  startsOwnTurns?: boolean;
  /** With steering on, the process still serves one turn: it exits after its result. Absent is false. */
  processEndsWithTurn?: boolean;
  /**
   * The CLI echoes every prompt back when it reads it (`agent_user_replay`).
   * Absent is false.
   */
  echoesPrompt?: boolean;
  supportsCompaction: boolean;
  /**
   * docs/007 — the CLI can start a conversation from a message of a stored one (`resumeAt`).
   * Absent is false.
   */
  forksAtMessage?: boolean;
  /**
   * docs/007 — the conversation named by `agent_init` already holds the prompt, so it
   * resumes even when the process is killed right after. Absent is false.
   */
  savesPromptAtInit?: boolean;
  /** docs/341-code-mode-setting req 7 — a stored conversation resumes only with the Code Mode it started with. */
  codeModePerConversation?: boolean;
  /** docs/154 — the CLI owns a goal ShipIt can read and change. Absent is false. */
  supportsGoals?: boolean;
  /** docs/154 — how ShipIt handles each `/goal` action for this harness: "control"
   *  = answered out of band, "turn" = the user's text rides the turn. An absent
   *  action is refused; an absent field means every action is "control". */
  goalActions?: Readonly<Partial<Record<AgentGoalCommand["action"], "control" | "turn">>>;
  /** docs/297 req 10 — the harness has no goal interface but its conversation, so a
   *  read costs a message in the model's context. Absent is false; set suppresses
   *  every read the user did not ask for. */
  goalReadEntersContext?: boolean;
  skillsDirName: string;
  skillInvocationPrefix: string;
}

/** docs/154 — Codex `ThreadGoal`; `status` stays the CLI's own string. */
export interface AgentGoal {
  objective: string;
  status: string;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  /** Unix seconds. */
  updatedAt: number;
}

export type AgentGoalCommand =
  | { action: "get" }
  | { action: "set"; objective: string }
  | { action: "clear" }
  | { action: "pause" }
  | { action: "resume" };

export interface AgentGoalCommandResult {
  goal: AgentGoal | null;
}

/** null means the thread has no goal. */
export interface AgentGoalUpdatedEvent {
  type: "agent_goal_updated";
  goal: AgentGoal | null;
}

export interface AgentInitEvent {
  type: "agent_init";
  agentId: AgentId;
  sessionId: string;
  model?: string;
  tools?: string[];
  /** Actual CLI mode: Claude's auto confirms guarded mode. */
  permissionMode?: string;
}

export interface AgentAssistantEvent {
  type: "agent_assistant";
  content: AgentContentBlock[];
  parentToolUseId?: string;
  /** Full final text for the summary; do not append again after streamed deltas. */
  isStreamCompletion?: boolean;
  /** Text the CLI or its adapter wrote itself (a refusal, a warning), not the model's answer. */
  synthetic?: boolean;
  /** docs/007 — the CLI's id of this message in its stored conversation (Claude's `uuid`). */
  messageId?: string;
}

export interface AgentToolResultEvent {
  type: "agent_tool_result";
  content: unknown[];
  parentToolUseId?: string;
  messageId?: string;
}

export interface AgentResultEvent {
  type: "agent_result";
  status: "success" | "error";
  sessionId: string;
  cost?: { totalUsd: number };
  /** Turn-wide sums for billing, not context occupancy. */
  tokens?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  /** Last call's input plus cache reads and writes. */
  contextTokens?: number;
  /**
   * Each model call of this turn, listed once, for prompt-length pricing
   * (docs/329-tiered-model-pricing). `tokens` stays the billing total; whatever
   * the list does not cover is priced at the tier `contextTokens` selects.
   */
  requests?: AgentRequestUsage[];
  /** Prefer the reported window to the static fallback. */
  contextWindow?: number;
  /**
   * docs/333-idle-compaction — the lifetime of the cache entries this turn's main-thread
   * calls wrote: "5m" if any was a 5-minute entry. Absent when the turn wrote none.
   */
  cacheTtl?: "5m" | "1h";
  durationMs?: number;
  error?: string;
  /** Classifier denials only, not model self-refusals. */
  permissionDenials?: { toolName: string; toolUseId?: string; toolInput?: unknown }[];
  /** Model calls the turn made: 0 when the CLI answered by itself. Absent where the harness does not say. */
  numTurns?: number;
  /** What the CLI answered when it was not a prompt, such as "task-notification". */
  origin?: string;
}

/** One model call's tokens, disjoint like `AgentResultEvent.tokens`. */
export interface AgentRequestUsage {
  input: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Absent where the harness does not report the call's final output. */
  output?: number;
}

/** Percentages are 0–100; null usage means unreported, not zero. */
export interface AgentRateLimitsEvent {
  type: "agent_rate_limits";
  session: { usedPct: number | null; resetAt: string } | null;
  weekly: { usedPct: number | null; resetAt: string } | null;
}

export interface AgentSteerRejectedEvent {
  type: "agent_steer_rejected";
  text: string;
}

/** Delivery ack, not proof of application in this turn; the CLI may start its own next turn. */
export interface AgentUserReplayEvent {
  type: "agent_user_replay";
  text: string;
  messageId?: string;
}

export interface AgentCompactionStartedEvent {
  type: "agent_compaction_started";
  trigger?: "manual" | "auto";
}

export interface AgentCompactedEvent {
  type: "agent_compacted";
  trigger?: "manual" | "auto";
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
}

export interface AgentPermissionRequestEvent {
  type: "agent_permission_request";
  requestId: string;
  toolName: string;
  path?: string;
  summary?: string;
  details?: string;
  agentId?: AgentId;
  subagent?: PermissionSubagent;
}

/**
 * A subagent made the gated call. `background`: its Agent call had returned, so the main
 * agent can act while the request waits. `foreground`: the main agent waits inside that call.
 */
export type PermissionSubagent = "foreground" | "background";

/** The user's answer, or a deny once the agent stops waiting (its own timeout, Stop, exit). */
export interface AgentPermissionResolvedEvent {
  type: "agent_permission_resolved";
  requestId: string;
  behavior: "allow" | "deny";
  remembered?: boolean;
  /**
   * The agent stopped waiting before anyone answered: the gated call got its result, or Codex
   * withdrew it. `waitedMs` is the broker's measured wait; a worker image older than it sends none.
   */
  callEnded?: { summary: string; waitedMs?: number };
}

export interface PermissionDecision {
  behavior: "allow" | "deny";
  remember?: boolean;
  message?: string;
}

export interface PermissionRequestInput {
  toolName: string;
  input?: Record<string, unknown>;
  path?: string;
  summary?: string;
  agentId?: AgentId;
  /** Broker idempotency key; retries share one pending card. */
  toolUseId?: string;
  subagent?: PermissionSubagent;
  /** Aborted when the agent withdraws the request; the card then shows denied. */
  signal?: AbortSignal;
}

export type PermissionRequester = (input: PermissionRequestInput) => Promise<PermissionDecision>;

export interface AgentBackgroundTasksEvent {
  type: "agent_background_tasks";
  /** Complete list; empty means drained. */
  tasks: { id: string; type?: string; description?: string }[];
}

export interface AgentSelfWakeEvent {
  type: "agent_self_wake";
  taskId?: string;
  /** Shell status or full subagent report; distinguish by toolUseId, not text. */
  summary?: string;
  status?: string;
  toolUseId?: string;
  usage?: { totalTokens?: number; toolUses?: number; durationMs?: number };
}

export type AgentEvent =
  | AgentInitEvent
  | AgentAssistantEvent
  | AgentToolResultEvent
  | AgentResultEvent
  | AgentRateLimitsEvent
  | AgentSteerRejectedEvent
  | AgentUserReplayEvent
  | AgentCompactionStartedEvent
  | AgentCompactedEvent
  | AgentPermissionRequestEvent
  | AgentPermissionResolvedEvent
  | AgentBackgroundTasksEvent
  | AgentSelfWakeEvent
  | AgentGoalUpdatedEvent;

export type AgentContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

/** Names a worker env variable, never carries the secret itself. */
export interface StringServiceRouting {
  serviceId: string;
  serviceName: string;
  billingMode: BillingMode;
  style: ApiStyle;
  baseUrl: string;
  credentialSourceEnv: string;
  credentialTarget: CredentialTarget;
}

export interface OpenAIAccountRouting {
  serviceId: "openai";
  serviceName: string;
  billingMode: "sub";
  style: "openai-responses";
  baseUrl: string;
  credentialSourceEnv?: never;
  credentialTarget: { kind: "openai-chatgpt"; accountId: string };
}

/** docs/340 — OpenCode runs the session's own `claude` CLI, which reads the account's `.claude` login. */
export interface AnthropicAccountRouting {
  serviceId: "anthropic";
  serviceName: string;
  billingMode: "sub";
  style: "anthropic-messages";
  baseUrl: string;
  credentialSourceEnv?: never;
  credentialTarget: { kind: "anthropic-oauth"; accountId: string };
}

export type ServiceRouting = StringServiceRouting | OpenAIAccountRouting | AnthropicAccountRouting;

export interface AgentRunParams {
  prompt: string;
  sessionId?: string;
  /**
   * docs/007 — with `sessionId`: start a new conversation from this message of the stored
   * one. The CLI reports the new conversation's id like any other.
   */
  resumeAt?: string;
  systemPrompt?: string;
  images?: ImageAttachment[];
  cwd: string;
  permissionMode?: PermissionMode;
  mcpConfigPath?: string;
  /** Unresolved secret placeholders; the adapter resolves against its environment. */
  mcpServers?: McpServerConfig[];
  /** docs/344 — names in `mcpServers` that are signed in to; the worker gives each its token bridge. */
  signedInMcpServers?: string[];
  /** docs/327 — the worker adds each as a stdio proxy entry in `mcpServers`. */
  serviceMcpServers?: ServiceMcpServer[];
  /** docs/327 — names a server can still take while the process runs; the tool allowlist is fixed at spawn. */
  serviceMcpCandidates?: string[];
  model?: string;
  serviceRouting?: ServiceRouting;
  /** Per-spawn isolation overrides the adapter's home resolver. */
  homeDir?: string;
  reasoningEffort?: string;
  settingsPath?: string;
  autoCreatePr?: boolean;
  /** docs/303 req 21 — picks `session_status` over `propose_actions` in every tool list. */
  sessionStatusCard?: boolean;
  /** docs/359-agent-cards-per-session — neither tool in any list; never set together with `sessionStatusCard`. */
  agentCardsOff?: boolean;
  sandbox?: boolean;
  guardDestructiveGit?: boolean;
  useStreaming?: boolean;
  compact?: boolean;
  /** One-shot background work with no tool set; see shared/agent-tools-off.ts. */
  toolsOff?: boolean;
  /** docs/341-code-mode-setting — undefined leaves the CLI's own default. */
  codeMode?: boolean;
  /** Claude Code's auto memory; false turns it off, undefined leaves the CLI's default. */
  autoMemory?: boolean;
  /** Claude Code's auto-compact window in tokens; undefined leaves the CLI's default. */
  autoCompactWindow?: number;
  /** docs/360-session-instructions — which session instructions `systemPrompt` holds; for the spawn identity only. */
  sessionInstructionsKey?: string;
}

export interface AgentMcpBridge {
  /** node for compiled bundles, tsx for source. */
  tsxBin: string;
  bridgePath: string;
}

export interface AgentMcpWriteContext {
  /** Unresolved placeholders. */
  servers: McpServerConfig[];
  /** null omits the bridge without failing agent start. */
  shipitBridge: AgentMcpBridge | null;
  /** docs/303 req 21 — the offer tool the bridge exposes, chosen per turn. */
  sessionStatusCard?: boolean;
  /** docs/359-agent-cards-per-session — the bridge exposes no offer tool. */
  agentCardsOff?: boolean;
  onServerFailed: (name: string, reason: string) => void;
}

export interface AgentMcpWriteResult {
  mcpConfigPath?: string;
  /** Pass secrets at spawn instead of storing them in config. */
  runtimeEnv?: Record<string, string>;
  cleanup?: () => void;
}

export interface AgentProcessEvents {
  event: [AgentEvent];
  done: [exitCode: number];
  error: [Error];
  auth_required: [];
  log: [source: string, text: string];
  mcp_status: [McpServerStatus[]];
  /** Settle only: the newer spawn owns teardown, queue drain, and commit. */
  superseded: [];
  /** Settle only: the next turn takes this process, and its listeners with it. */
  reused: [];
}

export interface AgentProcess extends EventEmitter<AgentProcessEvents> {
  readonly agentId: AgentId;

  run(params: AgentRunParams): void;
  writeStdin(data: string): void;
  /**
   * `deliveryId` marks the message as a turn's own prompt and names that turn's delivery
   * (docs/329-user-steers-every-turn). A steer passes none.
   */
  sendUserMessage(
    text: string,
    opts?: { images?: ImageAttachment[]; deliveryId?: string; silentCompaction?: boolean },
  ): void;
  /**
   * The last `run`/`sendUserMessage` submission, resolved once the process has
   * accepted it and rejected if it never did. Present only where submission is
   * NOT synchronous: `ProxyAgentProcess` posts to the session worker and returns
   * before the answer, so a caller that must know the prompt landed — the
   * settings outcome receipt, docs/299-agent-settings-access req 8 — has to wait
   * for this rather than for the method to return. `null` before any submission.
   */
  submissionSettled?(): Promise<unknown> | null;
  /** Resolves, never rejects, when every message written so far has its answer. */
  messagesSettled?(): Promise<unknown> | null;
  /** done fires on process exit, not on each turn's end. */
  readonly isStreaming: boolean;
  interrupt(): void;
  kill(): void;
  setPermissionMode?(mode: PermissionMode | undefined): void;
  /** Resident process only; without one, spawn run({ compact: true }). */
  compact?(instructions?: string): void;
  resolvePermission?(requestId: string, decision: PermissionDecision): void;
  setPermissionRequester?(requester: PermissionRequester): void;
  /** Correlates a surviving worker turn after orchestrator restart. */
  setDeliveryId?(deliveryId: string): void;
  /**
   * docs/333-idle-compaction — the turn this process runs is a silent compaction; a restarted
   * orchestrator reads it back from the worker and adopts the turn as maintenance.
   */
  markSilentCompaction?(): void;
  /** planning#700 — what this process is spawned as; the worker reports it back after a restart. */
  setSpawnIdentity?(spawnIdentity: string): void;
  /** docs/154 — works with or without a live process; `threadId` is the session's agentSessionId. */
  goalCommand?(threadId: string, command: AgentGoalCommand): Promise<AgentGoalCommandResult>;
  writeMcpConfig(ctx: AgentMcpWriteContext): AgentMcpWriteResult;
  /**
   * docs/327 — give a resident process these MCP servers while it runs. False
   * when it did not take them; the caller then lets the next turn respawn it.
   */
  setLiveMcpServers?(servers: McpServerConfig[]): Promise<boolean>;
}

export interface WorkerServiceMcpBody {
  serviceMcpServers: ServiceMcpServer[];
}

export interface WorkerServiceMcpResult {
  /** What the agent process holds after this call; null when no process runs. */
  live: ServiceMcpServer[] | null;
}

export interface WorkerAgentGoalBody {
  agentId: AgentId;
  threadId: string;
  command: AgentGoalCommand;
}

/** Keep additive: old workers survive orchestrator deploys. */
export interface WorkerAgentStartBody {
  agentId: AgentId;
  params: AgentRunParams;
  runToken?: string;
  deliveryId?: string;
  /** docs/333-idle-compaction — reported back as `WorkerAgentStatus.silentCompaction`. */
  silentCompaction?: boolean;
  /** planning#700 — `sessionSpawnIdentity` at spawn, reported back as `WorkerAgentStatus.resident`. */
  spawnIdentity?: string;
  /** docs/318 — the orchestrator's published model list; the worker's embedded one can predate it. */
  modelList?: unknown;
}

/** planning#700 — what the process in the slot was started with, for a restarted orchestrator. */
export interface WorkerResidentSpawn {
  spawnIdentity: string;
  sessionStatusCard: boolean;
  /** Absent also from an older worker, whose process has `propose_actions`. */
  agentCardsOff?: boolean;
  /** The current mode: the start params', then each change requested or reported. Absent is the CLI default. */
  permissionMode?: PermissionMode;
  /** docs/327 — the declared MCP servers the process holds. */
  serviceMcpServers: ServiceMcpServer[];
}

export interface WorkerAgentKillBody {
  /** Ignore delayed kills for a different spawn; absent is an unconditional legacy kill. */
  runToken?: string;
}

export interface WorkerAgentStatus {
  /** Process exists, including idle-resident. */
  running: boolean;
  latestSseSeq: number;
  oldestSseSeq?: number;
  /** A turn is active; absent means unknown on legacy workers. */
  turnActive?: boolean;
  turnStartSseSeq?: number;
  /**
   * Present while the active turn is one the CLI started on its own. "unheard": no
   * orchestrator stream has been open since it began, so no saved row can be this turn's.
   */
  ownTurn?: "heard" | "unheard";
  runToken?: string;
  deliveryId?: string;
  /** docs/333-idle-compaction — the active turn is a silent compaction ShipIt started. */
  silentCompaction?: boolean;
  agentId?: AgentId;
  streaming?: boolean;
  /** Absent on workers from before planning#700, and when the start named no identity. */
  resident?: WorkerResidentSpawn;
  backgroundTaskCount?: number;
  backgroundTasks?: AgentBackgroundTasksEvent["tasks"];
  /** A turn that waits to start, or a `shipit agent run`; absent on older workers. */
  otherWork?: boolean;
  /** Busy, but does not assert replayability from turnStartSseSeq. */
  selfWakeActive?: boolean;
  /** A PTY exists; does not imply it is doing work. */
  terminalActive?: boolean;
  installRunning?: boolean;
  /** Permission requests still waiting for the user; absent on workers from before docs/193's restart reconcile. */
  pendingPermissionIds?: string[];
}
