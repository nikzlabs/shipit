import type { AgentGoal, AgentId } from "../agent-types.js";
import type { PermissionMode } from "../attachment-types.js";
import type { ActionChecklistItem } from "./chat.js";
import type { ProviderRouteKind } from "./provider.js";
import type { BillingMode } from "../../catalogue/types.js";
import type { SecretFinding } from "../../secret-scan.js";
import type { LastTurnOutcome } from "./schedule.js";

/** Server-authoritative grants; never infer them from agent-writable workspace files. */
export interface SessionCapabilities {
  /** Credential broker access, not a network seal. */
  git: boolean;
  /** Session-scoped Docker, never the host socket. */
  docker: boolean;
  /** False tightens egress to lifelines; true retains normal containment. */
  network: boolean;
  dangerousGitHubOps: boolean;
  /** Start child sessions in the user's trusted repositories (docs/359-sandbox-child-sessions). */
  sessions: boolean;
}

export const DEFAULT_SANDBOX_CAPABILITIES: SessionCapabilities = {
  git: false,
  docker: false,
  network: true,
  dangerousGitHubOps: false,
  sessions: false,
};

export function normalizeCapabilities(input: unknown): SessionCapabilities {
  const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const flag = (key: keyof SessionCapabilities): boolean => {
    const v = obj[key];
    return typeof v === "boolean" ? v : DEFAULT_SANDBOX_CAPABILITIES[key];
  };
  const git = flag("git");
  return {
    git,
    docker: flag("docker"),
    network: flag("network"),
    dangerousGitHubOps: git && flag("dangerousGitHubOps"),
    sessions: flag("sessions"),
  };
}

/** docs/363-child-session-limit — how many unfinished children one session may have. */
export type ChildSessionLimit = number | "unlimited";

/** docs/362-agent-merge-per-session */
export type AgentMergeMode = "allow" | "deny" | "repository";

/** The nearest session, this one or one above it, that has a value. */
export interface AgentMergeSetBy {
  sessionId: string;
  title: string;
  mode: AgentMergeMode;
}

export interface SandboxCapabilitiesView {
  sessionId: string;
  capabilities: SessionCapabilities;
  /** Null for absent or rediscovered containers with unknown startup grants. */
  capabilitiesAtStart: SessionCapabilities | null;
  pendingRestart: boolean;
}

/** User titles are final; agent titles block the automatic namer. Absent means replaceable. */
export type SessionTitleSource = "user" | "agent";

export interface SessionInfo {
  id: string;
  agentSessionId?: string;
  title: string;
  titleSource?: SessionTitleSource;
  kind?: "ops" | "sandbox";
  capabilities?: SessionCapabilities;
  /**
   * docs/305 — SSH destinations granted to this session, by host id.
   * Server-authoritative like `capabilities`: the agent can edit `~/.ssh/config`
   * but the signer reads only this.
   */
  sshHosts?: string[];
  createdAt: string;
  lastUsedAt: string;
  workspaceDir?: string;
  remoteUrl: string;
  /** Read-only legacy alias of userArchived. */
  archived?: boolean;
  diskTier?: "hot" | "light" | "evicted";
  userArchived?: boolean;
  /** docs/323-archived-session-data-retention — the start of an archived session's retention period. */
  archivedAt?: string;
  /** No retention period starts before this; set once, for sessions older than the feature. */
  retentionFloorAt?: string;
  /** Size of the files the retention sweep would delete; absent until it is measured. */
  retainedDataBytes?: number;
  retainedDataMeasuredAt?: string;
  /** Derived on the session lists, never stored: when ShipIt deletes the kept files. */
  dataDeletesAt?: string;
  /** Disk-idle clock only; viewing must not promote a resolved session to Active. */
  lastViewedAt?: string;
  /** Protects sidebar and disk persistence, not live capacity. */
  pinnedAt?: string;
  keepPreviewRunning?: boolean;
  /** Cleared at the start of the next turn, regardless of its source. */
  mutedAt?: string;
  branch?: string;
  warm?: boolean;
  branchRenamed?: boolean;
  conversationReplay?: string;
  /** docs/007 — a rewind's message id: the next spawn forks the stored conversation there. */
  agentResumeAt?: string;
  /** docs/341-code-mode-setting req 7 — Claude Code's Code Mode, as the conversation started. */
  agentCodeMode?: boolean;
  mergedAt?: string;
  closedAt?: string;
  /** docs/316-done-sessions-return-memory req 13 — the session itself, its parent or an API client says it is done. */
  markedDoneAt?: string;
  model?: string;
  reasoningEffort?: string;
  agentId?: AgentId;
  agentPinned?: boolean;
  serviceId?: string;
  billingMode?: BillingMode;
  // Clear all four route fields when selection crosses a service or billing mode.
  providerRouteKind?: ProviderRouteKind;
  providerRouteId?: string;
  providerRouteServiceId?: string;
  providerRouteBillingMode?: BillingMode;
  parentSessionId?: string;
  spawnedByTurn?: string;
  /** Immutable creation snapshot, not a live role reference. */
  originRoleName?: string;
  /** Active role, cleared on manual control changes; never inferred from matching parameters. */
  roleName?: string;
  rootSessionId?: string;
  lastTurnErrored?: boolean;
  autoFixCiPaused?: boolean;
  autoResolveConflictsPaused?: boolean;
  /** The parent's watch on this session's PR (docs/196). */
  mergeWatch?: SessionMergeWatch;
  /** This session's watch on its own PR (docs/239). Stored apart, so neither arm displaces the other. */
  selfMergeWatch?: SessionMergeWatch;
  secretBlock?: SessionSecretBlock;
  /** Set when the checkout cannot be made durable; exempts the row from the sidebar cap. */
  workspaceBlock?: WorkspaceBlockKind;
  /** Must not affect resolved status, sidebar grouping, or disk eviction. */
  previousMergedPr?: PreviousMergedPr;
  /** PR head.sha, never local HEAD at detection; reset fails closed if missing. */
  mergedHeadSha?: string;
  /**
   * docs/218 — identifies the merge whose continuation the user declined
   * (`mergeContinueAnchor`). Holds an identity rather than a flag so a LATER
   * merge re-offers by itself: the offer belongs to one merge, and this says
   * which one is spent.
   */
  mergeContinueDeclinedAnchor?: string;
  /** docs/218 req 6 — the merge whose compaction offer is spent (started, or unticked); same identity as above. */
  mergeContinueCompactedAnchor?: string;
  /** docs/295-compact-context-on-merge req 5 — the user turned the post-merge compaction off for this session. */
  compactAfterMergeOff?: boolean;
  /** docs/360-session-instructions — an API client's text for this session's system prompt. */
  instructions?: string;
  /** Durable, last-write-wins notice consumed atomically by the next interactive turn. */
  pendingAgentNotice?: string;
  /** Pair witnessed by ShipIt opening the PR; never derive from general PR status. */
  prNumber?: number;
  prRepoId?: string;
  /** docs/154 — last goal the agent CLI reported for this session's thread. */
  agentGoal?: AgentGoal;
  /** docs/303 — the agent-written card shown at the end of the conversation. */
  sessionStatus?: SessionStatus;
  /**
   * docs/324-scheduled-sessions — the schedule that started this run. Kept after
   * the schedule is deleted, so the run can say so.
   */
  scheduleId?: string;
  scheduleRunId?: string;
  /** docs/350-issue-event-triggers — the rule that started this session; kept after the rule is deleted. */
  issueRuleId?: string;
  /**
   * The zone the run's title names its time in, copied from the run row when the session is
   * linked to it, so the banner keeps it after the schedule and its run rows are deleted.
   */
  runTimeZone?: string;
  /** Set while the run counts as finished (req 22). */
  runFinishedAt?: string;
  /** Req 33 — when the user stopped the run. */
  runStoppedAt?: string;
  lastTurnOutcome?: LastTurnOutcome;
  /**
   * docs/342-transient-provider-retry req 9 — an automatic continuation after a temporary
   * provider error waits until this time. Derived from `quota_resume`, never stored.
   */
  transientRetryAt?: string;
  /** docs/322 — the last turn ended on a question or a plan to approve, and the user has not replied. */
  awaitingAnswer?: boolean;
  /** docs/354-session-timers req 19 — when the session's next timer is due; in the past while it is due and unread. */
  timerDueAt?: string;
  /** Set on runs only (docs/324 reqs 21, 31): the status card's manual-step count. */
  manualStepCount?: number;
  /** Req 28, req 30 — the schedules whose notes the user let this session read, by id. */
  scheduleNotesGrants?: string[];
}

/**
 * A row of the session lists, which every tab receives again on each change. The
 * status card, the goal and the compaction choice reach only the open session's viewer,
 * on `session_details` (the lists are filtered, so they can lack the open session);
 * the replay, the rewind point and the notice are for the agent.
 */
export type SessionListRow = Omit<
  SessionInfo,
  "sessionStatus" | "agentGoal" | "conversationReplay" | "agentResumeAt" | "agentCodeMode" | "pendingAgentNotice" | "compactAfterMergeOff" | "instructions"
>;

/**
 * docs/303-session-status-card — an offer the agent made, as stored.
 *
 * `offerId` is server-assigned and is the identity the checkbox, the submit and
 * the taken mark all use; the agent's `id` is a name that is unique only within
 * one call.
 */
export interface OfferedAction extends ActionChecklistItem {
  offerId: string;
  offeredAt: string;
  branch?: string;
  headSha?: string;
  /** When the user sent this offer to the agent; it stays on the card, greyed. */
  takenAt?: string;
  /** docs/303 req 40 — `turnSeq` when this offer was made, so the block can show its age. */
  offeredSeq?: number;
  /** docs/303 req 40 — `turnSeq` when the user sent it. */
  takenSeq?: number;
}

export interface SessionStatus {
  /**
   * docs/303 req 31 — one or two sentences on the turn that wrote this card, or
   * the direct answer when the user asked something. Never carried forward: an
   * accepted write that omits it clears it, because a line kept from an earlier
   * write describes a turn that is over.
   */
  lastTurn?: string;
  /** Markdown: the agent may use a list, so it is rendered, not printed. */
  status: string;
  /** One entry per thing only the user can do; absent when there is none. */
  needsYou?: string[];
  actions: OfferedAction[];
  /** The agent wrote or confirmed the whole card at the end of the last finished turn. */
  fresh: boolean;
  /** Moves only on an accepted agent write, so a settling predecessor can tell its own turn from a later one. */
  writeSeq: number;
  /**
   * docs/303 req 40 — turns settled against this card since it was written. It moves once
   * per checked turn, so a difference of seqs is an age in turns; a card stored before
   * req 40 reads 0 and its entries carry no seq, which shows as no age rather than a
   * wrong one.
   */
  turnSeq: number;
  /**
   * docs/303 req 38 — the last checked turn ended without an update, so the next turn's
   * prompt carries the miss notice. Cleared by any accepted call; never shown to a viewer.
   */
  nudgePending?: boolean;
  /**
   * docs/303 req 40 — `turnSeq` per `needsYou` entry, index-aligned and written with it.
   * `null` is a step whose turn was never recorded, which stays unrecorded.
   */
  stepSeq?: (number | null)[];
}

export interface PreviousMergedPr {
  number: number;
  url: string;
  title: string;
  baseBranch: string;
  /** Retains the PR's head.sha across re-arm; never refresh from local HEAD. */
  mergedHeadSha?: string;
}

export interface SessionSecretBlock {
  /** Already redacted by the detector. */
  findings: SecretFinding[];
  at: string;
  /** Bounds remediation so a persistent secret cannot cause endless agent turns. */
  notifyCount: number;
  /** The secret is in an unpushed commit, so work is committed but not pushed. */
  committed?: boolean;
}

/**
 * docs/298 — why a checkout could not be made durable. The same names as
 * `EvictBlockReason["kind"]` without its server-only payloads; the janitor
 * assigns `reason.kind` straight into this, so a new evict reason cannot ship
 * without a name here.
 */
export type WorkspaceBlockKind =
  | "secret"
  | "conflict"
  | "no-repository"
  | "unreadable"
  | "unknown";

export interface SessionMergeWatch {
  parentSessionId: string;
  kind?: "self";
  /** Check every settlement/cancel against this arming so stale events cannot settle a new watch. */
  watchId?: string;
  prNumber?: number;
  /** `cancelled` is a parent's watch that the user disarmed (docs/354-session-timers). */
  state: "armed" | "merge-observed" | "delivered" | "closed-unmerged" | "delivery-failed" | "cancelled";
  registeredAt: string;
  observedAt?: string;
  deliveredAt?: string;
  deliveryAttempts?: number;
  lastAttemptAt?: string;
  /** Worker-visible watchId:attempt; reconnect adoption uses it to avoid duplicate wakes. */
  deliveryId?: string;
  /** The merge this watch fires for. Kept here because a branch re-arm clears the session's PR snapshot. */
  mergedPr?: { prNumber: number; prUrl: string; prTitle: string; branch: string; mergeSha?: string };
  /** Parent's watch: the parent was already told about this PR. A later arm inherits it and does not fire for it again. */
  reportedPr?: { prNumber: number; outcome: "merged" | "closed" };
  /** Parent's watch, armed after the user disarmed the one before: a PR that ended before this is not told. */
  ignoresPrsEndedBefore?: string;
  /** Parent's watch: the parent armed again while this watch was `merge-observed`. A new watch follows when this one ends. */
  rearmedAt?: string;
  /** Parent's watch: the child's transcript revision when the parent was told it went idle with no open PR. */
  idleNoticeRevision?: number;
  /**
   * Parent's watch: the PRs that resolved while this watch could not report them (it held
   * another PR, or had reported), oldest first. The next arm inherits them and reports the first.
   */
  unreportedPrs?: SessionMergeWatchPr[];
  lastDeliveryError?: string;
  failedAt?: string;
  /** Self watch, docs/306-quota-continuation: wakes that no credential could run, after a quota refusal. They spend no attempt. */
  quotaRefusals?: number;
  /** Self watch: after such a refusal, no wake before `until`, and none once a later turn has taken the session on. */
  quotaWait?: { until: string; lastUsedAt: string };
}

/**
 * docs/306-quota-continuation — a session that ShipIt continues by itself once a credential has
 * quota again. Persisted, so a restart does not lose the promise its notice made.
 */
export interface SessionQuotaResume {
  agentId: AgentId;
  /**
   * What the continuation turn is told: a turn that a quota limit, a renewed sign-in or a
   * temporary provider error (docs/342-transient-provider-retry) cut short, or a wake that never ran.
   */
  cause: "quota" | "auth" | "wake" | "transient";
  /** docs/342-transient-provider-retry — which automatic continuation in a row this wake is, from 1. */
  transientRetry?: number;
  /** The mode the stopped turn ran in; absent is Auto. A continuation must not get more freedom than the turn it resumes. */
  permissionMode?: PermissionMode;
  /** Every turn start stamps lastUsedAt; a change means another turn may have taken the session on. */
  lastUsedAt: string;
  wakeAttempts: number;
  /** No wake before this: the earliest reset that the refusing providers stated. */
  notBefore?: string;
  /** Continuations in a row that every credential refused for quota. */
  quotaRefusals?: number;
}

export interface SessionMergeWatchPr {
  outcome: "merged" | "closed";
  prNumber: number;
  prUrl: string;
  prTitle: string;
  branch: string;
  mergeSha?: string;
}

export interface ChildMergedCard {
  cardId: string;
  childSessionId: string;
  childTitle: string;
  branch?: string;
  outcome: "merged" | "closed-unmerged";
  prNumber: number;
  prUrl: string;
  prTitle?: string;
  mergeSha?: string;
  deliveryFailure?: {
    attempts: number;
    error?: string;
  };
  createdAt: string;
}

export type SelfMergeWatchEnd =
  | "merged"
  | "closed"
  | "cancelled"
  | "replaced"
  | "other-pr-merged"
  | "wake-failed";

export interface SelfMergeWatchCard {
  cardId: string;
  watchId: string;
  prNumber: number;
  prUrl: string;
  prTitle?: string;
  branch?: string;
  createdAt: string;
  /** Why this card's watch is gone. Absent while the watch can still fire. */
  ended?: SelfMergeWatchEnd;
}

export type SessionReportSeverity = "fyi" | "warn" | "blocker";

export interface SessionReportCard {
  cardId: string;
  fromSessionId: string;
  fromTitle: string;
  fromBranch?: string;
  /**
   * `child` is a report; `sibling` is a legacy persisted report. `parent`, `proposed` and `other`
   * are a message, shown to the user of the session that received it (docs/328).
   */
  relation: "child" | "sibling" | "parent" | "proposed" | "other";
  /** A report has one; a message has none. */
  severity?: SessionReportSeverity;
  subject?: string;
  body: string;
  createdAt: string;
}

export interface RepoInfo {
  url: string;
  addedAt: string;
  lastUsedAt: string;
  status: "cloning" | "ready" | "failed";
  /** Why the last clone failed; set only while `status` is `failed`. */
  cloneError?: string;
  warmSessionId?: string;
  /** Gates repo-declared install/Compose execution, not clone, reads, or chat. */
  trusted?: boolean;
  /** Browser-only grant; never derive from agent-writable repository content. */
  allowAgentMerge?: boolean;
  /** Browser-only grant of the Docker socket to Compose services (docs/318 req 8). */
  allowDockerSocket?: boolean;
  /** Browser-only grants to pages in the preview pane (docs/351-preview-browser-permissions). */
  allowPreviewCamera?: boolean;
  allowPreviewMicrophone?: boolean;
  allowPreviewScreenCapture?: boolean;
  hidden?: boolean;
  defaultBranch?: string;
  colorIndex?: number;
  /** Not dismissed; absent when there is none. */
  notices?: RepoNotice[];
}

/** A background task that keeps failing until the user acts (docs/358-repo-attention-notice). */
export interface RepoNotice {
  /** The failing task. A repository has at most one notice per task. */
  source: "lfs-cache";
  /** Identifies the cause: a dismissal holds until this changes. */
  problem: string;
  title: string;
  /** `detail` and `fix` render `backticks` as code. */
  detail: string;
  fix: string;
  snippet?: string;
  action?: "project-secrets" | "integrations";
}

export interface NonTurnFailureCard {
  cardId: string;
  purpose: "session-naming" | "pr-description";
  serviceId?: string;
  serviceName?: string;
  billingMode?: BillingMode;
  modelId?: string;
  pinned?: boolean;
  fallback: string;
  detail?: string;
  createdAt: string;
  /** Dismissal keeps the row as a record of the failure. */
  dismissedAt?: string;
}
