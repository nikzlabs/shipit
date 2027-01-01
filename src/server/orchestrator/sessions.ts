import path from "node:path";
import type { AgentMergeMode, AgentMergeSetBy, ChildSessionLimit, LastTurnOutcome, PreviousMergedPr, ProviderRouteKind, SessionCapabilities, SessionInfo, SessionIssueClaim, SessionListRow, SessionMergeWatch, SessionQuotaResume, SessionSecretBlock, SessionStatus, SessionTitleSource, WorkspaceBlockKind } from "../shared/types.js";
import { normalizeCapabilities } from "../shared/types.js";
import { doneSessionTest, isWorkResolved, retentionDoneTest, scheduledViewTest, workResolvedAt } from "../shared/session-resolution.js";
import { dataDeletionTimeMs, type DataRetentionConfig } from "../shared/session-retention.js";
import { parseTimestampMs } from "../shared/utils.js";
import { dataRetentionConfigFromEnv } from "./data-retention-config.js";

export { holdsActiveReservation } from "../shared/session-resolution.js";
import type { DatabaseManager } from "../shared/database.js";
import type { PrStatusSummary } from "../shared/types/github-types.js";
import type { AgentGoal, AgentId } from "../shared/types/agent-types.js";
import type { BillingMode, ModelSelection } from "../shared/catalogue/index.js";
import { allHarnesses, resolveModelSelection, sameCredentialOwner } from "../shared/catalogue/index.js";
import { repoId, stripRemoteUrlCredentials } from "./git-utils.js";
import type { QueuedMessage } from "./session-runner.js";
import type { EmptyTurnReason, TurnOutcome } from "./turn-settlement.js";
import type { PublishedBranch } from "./checkout-durability.js";
import type { StoredAutoMerge } from "./auto-merge-manager.js";

// Bill by the actual route, which can differ from the session's requested mode.
export function billingModeForRoute(
  kind: ProviderRouteKind,
  routeId: string,
): BillingMode | undefined {
  if (kind === "account") return "sub";
  if (routeId === "claude-env-oauth") return "sub";
  if (routeId === "claude-api-key" || routeId === "codex-api-key") return "key";
  return undefined;
}

interface SessionRow {
  id: string;
  agent_session_id: string | null;
  title: string;
  title_source: string | null;
  created_at: string;
  last_used_at: string;
  workspace_dir: string | null;
  remote_url: string | null;
  conversation_replay: string | null;
  agent_resume_at: string | null;
  agent_code_mode: number | null;
  archived: number;
  disk_tier: string;
  user_archived: number;
  archived_at: string | null;
  retention_floor_at: string | null;
  retained_data_bytes: number | null;
  retained_data_measured_at: string | null;
  last_viewed_at: string | null;
  warm: number;
  branch: string | null;
  session_type: string | null;
  kind: string | null;
  capabilities: string | null;
  ssh_hosts: string | null;
  branch_renamed: number;
  merged_at: string | null;
  closed_at: string | null;
  marked_done_at: string | null;
  model: string | null;
  reasoning_effort: string | null;
  agent_id: string | null;
  agent_pinned: number;
  provider_route_kind: string | null;
  provider_route_id: string | null;
  service_id: string | null;
  billing_mode: string | null;
  provider_route_service_id: string | null;
  provider_route_billing_mode: string | null;
  pr_status: string | null;
  parent_session_id: string | null;
  spawned_by_turn: string | null;
  root_session_id: string | null;
  origin_role_name: string | null;
  role_name: string | null;
  last_turn_errored: number;
  auto_fix_ci_paused: number;
  auto_resolve_conflicts_paused: number;
  pinned_at: string | null;
  keep_preview_running: number;
  muted_at: string | null;
  merge_watch: string | null;
  self_merge_watch: string | null;
  secret_block: string | null;
  workspace_block: string | null;
  merge_issue_effects: string | null;
  previous_merged_pr: string | null;
  merged_head_sha: string | null;
  merge_continue_declined_anchor: string | null;
  merge_continue_compacted_anchor: string | null;
  compact_after_merge_off: number;
  pending_agent_notice: string | null;
  pr_repo_id: string | null;
  pr_number: number | null;
  agent_goal: string | null;
  session_status: string | null;
  agent_cards_off: number;
  agent_merge: string | null;
  child_limit: string | null;
  instructions: string | null;
  awaiting_answer: number;
  timer_due_at: string | null;
  schedule_id: string | null;
  schedule_run_id: string | null;
  issue_rule_id: string | null;
  run_time_zone: string | null;
  run_finished_at: string | null;
  run_stopped_at: string | null;
  last_turn_outcome: string | null;
  schedule_notes_grants: string | null;
  quota_resume: string | null;
}

const LAST_TURN_OUTCOMES: readonly LastTurnOutcome[] = ["ok", "errored", "quota-refused"];

/** A held turn as stored: everything but the process-bound callback and its own row id. */
function serializeHeldTurn(entry: QueuedMessage): string {
  const { onTurnComplete: _callback, heldId: _heldId, sendOrder: _sendOrder, ...stored } = entry;
  return JSON.stringify(stored);
}

function parseHeldTurn(json: string): QueuedMessage | null {
  try {
    const parsed = JSON.parse(json) as Partial<QueuedMessage> | null;
    if (typeof parsed?.text !== "string") return null;
    if (parsed.execution !== "interactive" && parsed.execution !== "dispatched") return null;
    return parsed as QueuedMessage;
  } catch {
    return null;
  }
}

function parseAgentGoal(json: string): AgentGoal | undefined {
  try {
    const goal = JSON.parse(json) as Partial<AgentGoal> | null;
    return goal && typeof goal.objective === "string" && typeof goal.status === "string"
      ? goal as AgentGoal
      : undefined;
  } catch {
    return undefined;
  }
}

/** docs/303 — a card whose JSON no longer parses reads as no card; the next turn writes one. */
function parseSessionStatus(json: string): SessionStatus | undefined {
  try {
    const card = JSON.parse(json) as Partial<SessionStatus> | null;
    if (!card || typeof card.status !== "string") return undefined;
    return {
      ...(typeof card.lastTurn === "string" && card.lastTurn ? { lastTurn: card.lastTurn } : {}),
      status: card.status,
      ...(Array.isArray(card.needsYou) && card.needsYou.length > 0
        ? { needsYou: card.needsYou.filter((item: unknown): item is string => typeof item === "string") }
        : {}),
      ...(Array.isArray(card.stepSeq)
        ? { stepSeq: card.stepSeq.map((n: unknown) => (typeof n === "number" ? n : null)) }
        : {}),
      actions: Array.isArray(card.actions) ? card.actions : [],
      fresh: card.fresh === true,
      writeSeq: typeof card.writeSeq === "number" ? card.writeSeq : 0,
      turnSeq: typeof card.turnSeq === "number" ? card.turnSeq : 0,
      ...(card.nudgePending === true ? { nudgePending: true } : {}),
    };
  } catch {
    return undefined;
  }
}

// Usage counters move on every update; only what the chip shows is worth a write and a broadcast.
function sameShownGoal(a: AgentGoal | null, b: AgentGoal | null): boolean {
  if (!a || !b) return a === b;
  return a.objective === b.objective && a.status === b.status && a.tokenBudget === b.tokenBudget;
}

/** Nullable text columns that are read one at a time. */
type TextColumn =
  | "agent_goal" | "branch" | "issue_claim" | "merge_issue_effects" | "pending_agent_notice" | "pending_compaction"
  | "pending_compaction_notice" | "pending_restart_note" | "pending_user_restart" | "pr_status" | "published_branch"
  | "quota_resume" | "remote_url" | "role_name" | "schedule_notes_grants";

export const MAX_MERGED_SESSIONS_PER_REPO = 5;

function parseStringList(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** Absent and corrupt JSON both read as undefined. The shape is not checked. */
function parseJson(json: string | null | undefined): unknown {
  if (!json) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** docs/324-agent-requested-compaction — what `shipit compact` asked for. */
export interface PendingCompaction {
  instructions?: string;
  note?: string;
  /** req 13 — the user asked for it, so it compacts under the req 12 minimum, as `/compact` does. */
  userAsked?: true;
}

export interface DiskLadderThresholds {
  lightAfterMs: number;
  evictMergedAfterMs: number;
  evictUnmergedAfterMs: number;
}

export const DEFAULT_DISK_LADDER: DiskLadderThresholds = {
  lightAfterMs: 24 * 60 * 60 * 1000,
  evictMergedAfterMs: 2 * 24 * 60 * 60 * 1000,
  evictUnmergedAfterMs: 14 * 24 * 60 * 60 * 1000,
};

export function assertDiskLadderOrdering(t: DiskLadderThresholds): void {
  if (!(t.lightAfterMs <= t.evictMergedAfterMs && t.evictMergedAfterMs <= t.evictUnmergedAfterMs)) {
    throw new Error(
      "Incoherent disk-ladder thresholds: expected "
      + "lightAfterMs ≤ evictMergedAfterMs ≤ evictUnmergedAfterMs, got "
      + `lightAfterMs=${t.lightAfterMs}ms, evictMergedAfterMs=${t.evictMergedAfterMs}ms, `
      + `evictUnmergedAfterMs=${t.evictUnmergedAfterMs}ms`,
    );
  }
}

/** Not yet terminal: such a watch can still deliver, and holds the PR polling gate open. */
export function isLiveMergeWatch(watch: SessionMergeWatch): boolean {
  return watch.state === "armed" || watch.state === "merge-observed";
}

/** The same session as a list row, for an event that carries one session to every tab. */
export function toListRow(session: SessionInfo): SessionListRow {
  const {
    sessionStatus: _sessionStatus,
    agentGoal: _agentGoal,
    conversationReplay: _conversationReplay,
    agentResumeAt: _agentResumeAt,
    agentCodeMode: _agentCodeMode,
    pendingAgentNotice: _pendingAgentNotice,
    instructions: _instructions,
    ...row
  } = session;
  return row;
}

export function filterVisibleInSidebar<T extends SessionListRow>(
  sessions: T[],
  maxMerged = MAX_MERGED_SESSIONS_PER_REPO,
  isAgentWorking: (sessionId: string) => boolean = () => false,
): T[] {
  // Archived rows keep their rank so archiving does not promote an older session.
  // docs/324-scheduled-sessions — each view has its own cap, so daily runs never
  // push the user's own resolved sessions out of the regular list.
  const isScheduled = scheduledViewTest(sessions);
  const resolvedByRepo = new Map<string, T[]>();
  for (const s of sessions) {
    if (!isWorkResolved(s)) continue;
    const key = `${isScheduled(s) ? "scheduled" : "regular"}\n${s.remoteUrl ?? ""}`;
    let group = resolvedByRepo.get(key);
    if (!group) {
      group = [];
      resolvedByRepo.set(key, group);
    }
    group.push(s);
  }
  const topResolvedIds = new Set<string>();
  for (const group of resolvedByRepo.values()) {
    // The sidebar orders by the same parse, so the rows the cap keeps are the ones listed first.
    const resolvedMs = (s: T) => parseTimestampMs(workResolvedAt(s) ?? "") || 0;
    group.sort((a, b) => resolvedMs(b) - resolvedMs(a));
    for (const s of group.slice(0, maxMerged)) topResolvedIds.add(s.id);
  }
  // docs/316-done-sessions-return-memory req 2 — the cap hides only done
  // sessions, so a hidden session is always one the idle enforcer may stop.
  // A root with unfinished work below it is not done, so it stays; a done
  // member stays with its root so the spawn tree is not torn apart.
  const isDone = doneSessionTest(sessions, isAgentWorking);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const shownOnItsOwn = (s: T | undefined): boolean =>
    !!s && !s.userArchived && (!isDone(s) || topResolvedIds.has(s.id));
  return sessions.filter((s) => {
    if (s.userArchived) return false;
    const root = s.rootSessionId !== undefined && s.rootSessionId !== s.id ? byId.get(s.rootSessionId) : undefined;
    // docs/324-scheduled-sessions — the browser tells a run's spawned session by
    // its run, so a done one is never listed without it.
    if (root?.scheduleId && isDone(s)) return shownOnItsOwn(root);
    return shownOnItsOwn(s) || shownOnItsOwn(root);
  });
}

export class SessionManager {
  private db;
  private readonly heldTurnCallbacks = new Map<number, (outcome: TurnOutcome) => void>();
  private readonly detailsListeners = new Set<(sessionId: string) => void>();

  readonly dataRetention: DataRetentionConfig;

  // The runner registry is built after this manager, so bootstrap sets the test later.
  private agentWorkingTest: (sessionId: string) => boolean = () => false;
  readonly isAgentWorking = (sessionId: string): boolean => this.agentWorkingTest(sessionId);

  constructor(dbManager: DatabaseManager, opts: { dataRetention?: DataRetentionConfig } = {}) {
    this.db = dbManager.db;
    this.dataRetention = opts.dataRetention ?? dataRetentionConfigFromEnv();
    this.adoptLegacySelfMergeWatches();
  }

  private archiveListener: (sessionId: string) => void = () => {};

  /** docs/350-issue-event-triggers req 26 — archiving releases the issues a session is attached to. */
  setArchiveListener(listener: (sessionId: string) => void): void {
    this.archiveListener = listener;
  }

  private archiveWrites: (sessionId: string) => void = () => {};

  /** Database writes that an archive must not do without: they join its transaction, and stop it if they fail. */
  setArchiveWrites(writes: (sessionId: string) => void): void {
    this.archiveWrites = writes;
  }

  private armedListener: (sessionId: string) => void = () => {};

  private doneMarkEndedListener: (sessionId: string, wasMarked: boolean) => void = () => {};

  /** docs/354-session-timers — a merge watch that `sessionId` lists changed, also one on its child. */
  setArmedListener(listener: (sessionId: string) => void): void {
    this.armedListener = listener;
  }

  setAgentWorkingTest(test: (sessionId: string) => boolean): void {
    this.agentWorkingTest = test;
  }

  /** For a store whose rows reference `sessions`: they must be in this database, not in another. */
  get database(): Pick<DatabaseManager, "db"> {
    return { db: this.db };
  }

  /**
   * docs/239-self-merge-wake — a session's own watch belongs in `self_merge_watch`. Code older than
   * that column wrote it into `merge_watch`, and does so again after a rollback, so this runs on
   * every start and not as a one-time migration. Such a value is always the newer state (only the
   * older code writes it, and only while this code does not run), so it replaces what the new
   * column holds, as a re-arm does. A session is never its own parent, so `parentSessionId` also
   * identifies a watch the older code already delivered, which it stored without `kind`.
   */
  private adoptLegacySelfMergeWatches(): void {
    const rows = this.db
      .prepare("SELECT id, merge_watch, self_merge_watch FROM sessions WHERE merge_watch IS NOT NULL")
      .all() as { id: string; merge_watch: string; self_merge_watch: string | null }[];
    for (const row of rows) {
      try {
        const watch = JSON.parse(row.merge_watch) as SessionMergeWatch;
        if (watch.kind !== "self" && watch.parentSessionId !== row.id) continue;
      } catch {
        continue;
      }
      this.db
        .prepare("UPDATE sessions SET self_merge_watch = ?, merge_watch = NULL WHERE id = ?")
        .run(row.merge_watch, row.id);
      const replaced = row.self_merge_watch ? "; it replaces an older self-watch there" : "";
      console.log(`[merge-watch] moved the self-watch of ${row.id} to its own column${replaced}`);
    }
  }

  /** Runs after each write of a session's status card, goal or compaction choice; returns the unsubscribe. */
  onDetailsChanged(listener: (sessionId: string) => void): () => void {
    this.detailsListeners.add(listener);
    return () => {
      this.detailsListeners.delete(listener);
    };
  }

  private detailsChanged(id: string): void {
    for (const listener of this.detailsListeners) {
      try {
        listener(id);
      } catch (err) {
        console.error(`[sessions] details listener for ${id} failed:`, err);
      }
    }
  }

  private fromRow(row: SessionRow): SessionInfo {
    const info: SessionInfo = this.listRowFromRow(row);
    if (row.conversation_replay) info.conversationReplay = row.conversation_replay;
    if (row.agent_resume_at) info.agentResumeAt = row.agent_resume_at;
    if (row.agent_code_mode === 1) info.agentCodeMode = true;
    if (row.pending_agent_notice) info.pendingAgentNotice = row.pending_agent_notice;
    if (row.compact_after_merge_off) info.compactAfterMergeOff = true;
    if (row.instructions) info.instructions = row.instructions;
    if (row.agent_goal) {
      const goal = parseAgentGoal(row.agent_goal);
      if (goal) info.agentGoal = goal;
    }
    if (row.session_status) {
      const status = parseSessionStatus(row.session_status);
      if (status) info.sessionStatus = status;
    }
    return info;
  }

  private listRowFromRow(row: SessionRow): SessionListRow {
    const info: SessionListRow = {
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      remoteUrl: row.remote_url ?? "",
    };
    if (row.title_source === "user" || row.title_source === "agent") info.titleSource = row.title_source;
    if (row.agent_session_id) info.agentSessionId = row.agent_session_id;
    if (row.workspace_dir) info.workspaceDir = row.workspace_dir;
    info.diskTier = row.disk_tier === "light" || row.disk_tier === "evicted" ? row.disk_tier : "hot";
    if (row.user_archived) {
      info.userArchived = true;
      info.archived = true;
    }
    if (row.archived_at) info.archivedAt = row.archived_at;
    if (row.retention_floor_at) info.retentionFloorAt = row.retention_floor_at;
    if (row.retained_data_bytes !== null) {
      info.retainedDataBytes = row.retained_data_bytes;
      if (row.retained_data_measured_at) info.retainedDataMeasuredAt = row.retained_data_measured_at;
    }
    if (row.last_viewed_at) info.lastViewedAt = row.last_viewed_at;
    if (row.warm) info.warm = true;
    if (row.branch) info.branch = row.branch;
    if (row.kind === "ops") info.kind = "ops";
    if (row.kind === "sandbox") {
      info.kind = "sandbox";
      info.capabilities = normalizeCapabilities(parseJson(row.capabilities));
    }
    const sshHosts = parseStringList(row.ssh_hosts);
    if (sshHosts.length > 0) info.sshHosts = sshHosts;
    if (row.branch_renamed) info.branchRenamed = true;
    if (row.merged_at) info.mergedAt = row.merged_at;
    if (row.closed_at) info.closedAt = row.closed_at;
    if (row.marked_done_at) info.markedDoneAt = row.marked_done_at;
    if (row.model) info.model = row.model;
    if (row.reasoning_effort) info.reasoningEffort = row.reasoning_effort;
    if (row.agent_id !== null && allHarnesses().some((h) => (h.id as string) === row.agent_id)) {
      info.agentId = row.agent_id as AgentId;
    }
    if (row.agent_pinned) info.agentPinned = true;
    // Service/mode and model may be populated independently on legacy selections.
    if (row.service_id) info.serviceId = row.service_id;
    if (row.billing_mode === "sub" || row.billing_mode === "key") info.billingMode = row.billing_mode;
    if ((row.provider_route_kind === "account" || row.provider_route_kind === "reserved") && row.provider_route_id) {
      info.providerRouteKind = row.provider_route_kind;
      info.providerRouteId = row.provider_route_id;
      if (row.provider_route_service_id) info.providerRouteServiceId = row.provider_route_service_id;
      if (row.provider_route_billing_mode === "sub" || row.provider_route_billing_mode === "key") {
        info.providerRouteBillingMode = row.provider_route_billing_mode;
      }
    }
    if (row.parent_session_id) info.parentSessionId = row.parent_session_id;
    if (row.spawned_by_turn) info.spawnedByTurn = row.spawned_by_turn;
    if (row.origin_role_name) info.originRoleName = row.origin_role_name;
    if (row.role_name) info.roleName = row.role_name;
    if (row.root_session_id) info.rootSessionId = row.root_session_id;
    if (row.last_turn_errored) info.lastTurnErrored = true;
    if (row.auto_fix_ci_paused) info.autoFixCiPaused = true;
    if (row.auto_resolve_conflicts_paused) info.autoResolveConflictsPaused = true;
    if (row.pinned_at) info.pinnedAt = row.pinned_at;
    if (row.keep_preview_running) info.keepPreviewRunning = true;
    if (row.muted_at) info.mutedAt = row.muted_at;
    const mergeWatch = parseJson(row.merge_watch) as SessionMergeWatch | undefined;
    if (mergeWatch) info.mergeWatch = mergeWatch;
    const selfMergeWatch = parseJson(row.self_merge_watch) as SessionMergeWatch | undefined;
    if (selfMergeWatch) info.selfMergeWatch = selfMergeWatch;
    const previousMergedPr = parseJson(row.previous_merged_pr) as SessionInfo["previousMergedPr"];
    if (previousMergedPr) info.previousMergedPr = previousMergedPr;
    const secretBlock = parseJson(row.secret_block) as SessionSecretBlock | undefined;
    // Corrupt JSON reads as no block: the next auto-commit rescans and restores it if needed.
    if (secretBlock) info.secretBlock = secretBlock;
    if (row.workspace_block) info.workspaceBlock = row.workspace_block as WorkspaceBlockKind;
    if (row.merged_head_sha) info.mergedHeadSha = row.merged_head_sha;
    if (row.merge_continue_declined_anchor) {
      info.mergeContinueDeclinedAnchor = row.merge_continue_declined_anchor;
    }
    if (row.merge_continue_compacted_anchor) {
      info.mergeContinueCompactedAnchor = row.merge_continue_compacted_anchor;
    }
    // Partial provenance must not authorize a merge.
    if (row.pr_number && row.pr_repo_id) {
      info.prNumber = row.pr_number;
      info.prRepoId = row.pr_repo_id;
    }
    if (row.awaiting_answer) info.awaitingAnswer = true;
    if (row.timer_due_at) info.timerDueAt = row.timer_due_at;
    if (row.schedule_id) {
      info.scheduleId = row.schedule_id;
      const steps = row.session_status ? parseSessionStatus(row.session_status)?.needsYou?.length ?? 0 : 0;
      // Most runs have no parent, so the list needs no lookup for them.
      const cardsOff = row.agent_cards_off === 1 || (!!row.parent_session_id && !!this.agentCardsOffBy(row.id));
      if (steps > 0 && !cardsOff) info.manualStepCount = steps;
    }
    if (row.schedule_run_id) info.scheduleRunId = row.schedule_run_id;
    if (row.issue_rule_id) info.issueRuleId = row.issue_rule_id;
    if (row.run_time_zone) info.runTimeZone = row.run_time_zone;
    if (row.run_finished_at) info.runFinishedAt = row.run_finished_at;
    if (row.run_stopped_at) info.runStoppedAt = row.run_stopped_at;
    const outcome = LAST_TURN_OUTCOMES.find((o) => o === row.last_turn_outcome);
    if (outcome) info.lastTurnOutcome = outcome;
    const resume = parseJson(row.quota_resume) as SessionQuotaResume | undefined;
    // A newer turn supersedes the entry at once, though the manager drops it only at its sweep.
    if (resume?.cause === "transient" && resume.notBefore && resume.lastUsedAt === row.last_used_at) {
      info.transientRetryAt = resume.notBefore;
    }
    const grants = parseStringList(row.schedule_notes_grants);
    if (grants.length > 0) info.scheduleNotesGrants = grants;
    return info;
  }

  // Include archived rows for ranking; filterVisibleInSidebar removes them afterwards.
  list(): SessionListRow[] {
    return filterVisibleInSidebar(this.listAll(), MAX_MERGED_SESSIONS_PER_REPO, this.isAgentWorking);
  }

  // docs/323-archived-session-data-retention req 7 — needs the whole list, because
  // "done" is decided from it.
  private withDataDeletionDates(sessions: SessionListRow[]): SessionListRow[] {
    if (!sessions.some((s) => (s.retainedDataBytes ?? 0) > 0)) return sessions;
    const isDone = retentionDoneTest(sessions, this.isAgentWorking);
    for (const s of sessions) {
      if (!s.retainedDataBytes) continue;
      const at = dataDeletionTimeMs(s, isDone(s), this.dataRetention);
      if (at !== undefined) s.dataDeletesAt = new Date(at).toISOString();
    }
    return sessions;
  }

  allIds(): string[] {
    const rows = this.db.prepare("SELECT id FROM sessions").all() as { id: string }[];
    return rows.map((r) => r.id);
  }

  // The sessions that may legitimately own Docker resources: archiving destroys the
  // container, so one still running for an archived session is a leak to reclaim.
  unarchivedIds(): string[] {
    const rows = this.db
      .prepare("SELECT id FROM sessions WHERE user_archived = 0")
      .all() as { id: string }[];
    return rows.map((r) => r.id);
  }

  /** Undefined when there is no such session. */
  private column(id: string, name: TextColumn): string | null | undefined {
    const row = this.db.prepare(`SELECT ${name} AS value FROM sessions WHERE id = ?`).get(id) as
      { value: string | null } | undefined;
    return row?.value;
  }

  get(id: string): SessionInfo | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
    return row ? this.fromRow(row) : undefined;
  }

  // docs/316-done-sessions-return-memory req 5: only a turn that starts after
  // the merge reopens a session, so work inside an earlier turn must not. Nor may an
  // open question let it: the session would stay active after the answer.
  touchUnlessResolved(id: string): void {
    const session = this.get(id);
    if (!session || isWorkResolved({ ...session, awaitingAnswer: false })) return;
    this.db.prepare("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  }

  /** `warm` applies only to a new row, so it is warm from its first read. */
  track(id: string, title?: string, workspaceDir?: string, opts?: { warm?: boolean }): SessionInfo {
    const now = new Date().toISOString();
    const existing = this.get(id);
    if (existing) {
      const updates: string[] = ["last_used_at = ?", "marked_done_at = NULL"];
      const params: unknown[] = [now];
      if (title) {
        updates.push("title = ?");
        params.push(title);
      }
      if (workspaceDir && !existing.workspaceDir) {
        updates.push("workspace_dir = ?");
        params.push(workspaceDir);
      }
      params.push(id);
      this.db.prepare(`UPDATE sessions SET ${updates.join(", ")} WHERE id = ?`).run(...params);
      return this.get(id)!;
    }

    this.db.prepare(`
      INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, warm)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, title || "New session", now, now, workspaceDir ?? null, opts?.warm ? 1 : 0);
    return this.get(id)!;
  }

  // Record when setup finishes, not when the warm-pool row was inserted.
  markStarted(id: string): void {
    const now = new Date().toISOString();
    this.db.prepare(
      "UPDATE sessions SET created_at = ?, last_used_at = ? WHERE id = ?",
    ).run(now, now, id);
  }

  /**
   * Only the CLI-reported id is written here. The conversation it names now holds any
   * armed replay, so the replay is retired in the same write (docs/007). A rewind point is
   * retired only by a different id: the fork it asked for reports one, a resume does not.
   */
  setAgentSessionId(id: string, agentSessionId: string): void {
    this.db.prepare(`
      UPDATE sessions
         SET agent_resume_at = CASE WHEN agent_session_id IS ? THEN agent_resume_at ELSE NULL END,
             agent_session_id = ?,
             conversation_replay = NULL
       WHERE id = ?
    `).run(agentSessionId, agentSessionId, id);
  }

  /** docs/007 req 4 — the message the next spawn forks the stored conversation at; null clears it. */
  setAgentResumeAt(id: string, messageId: string | null): void {
    this.db.prepare("UPDATE sessions SET agent_resume_at = ? WHERE id = ?").run(messageId, id);
  }

  /** docs/341-code-mode-setting req 7 — written by each spawn that starts a conversation. */
  setAgentCodeMode(id: string, codeMode: boolean): void {
    this.db.prepare("UPDATE sessions SET agent_code_mode = ? WHERE id = ?").run(codeMode ? 1 : 0, id);
  }

  /**
   * docs/154 — returns whether the shown goal changed, so callers broadcast only then.
   * A stored JSON `null` means "read, no goal"; SQL NULL means "never read".
   */
  setAgentGoal(id: string, goal: AgentGoal | null): boolean {
    if (this.agentGoalChecked(id) && sameShownGoal(this.get(id)?.agentGoal ?? null, goal)) return false;
    this.db.prepare("UPDATE sessions SET agent_goal = ? WHERE id = ?").run(JSON.stringify(goal), id);
    // A goal is work that the user gave; it does not pass through a turn's start.
    if (goal?.status === "active") this.endDoneMark(id);
    this.detailsChanged(id);
    return true;
  }

  /** docs/303 — the whole card is written at once; the service owns the merge. */
  setSessionStatus(id: string, status: SessionStatus | null): void {
    this.db.prepare("UPDATE sessions SET session_status = ? WHERE id = ?")
      .run(status ? JSON.stringify(status) : null, id);
    if (status?.needsYou?.length) this.endDoneMark(id);
    this.detailsChanged(id);
  }

  /** Every session holding a card, archived ones included: a restore brings its card back. */
  sessionIdsWithStatus(): string[] {
    const rows = this.db.prepare(
      "SELECT id FROM sessions WHERE session_status IS NOT NULL",
    ).all() as { id: string }[];
    return rows.map((r) => r.id);
  }

  agentGoalChecked(id: string): boolean {
    return typeof this.column(id, "agent_goal") === "string";
  }

  setConversationReplay(id: string, replay: string): void {
    this.db.prepare("UPDATE sessions SET conversation_replay = ? WHERE id = ?").run(replay, id);
  }

  // Branch movement supersedes earlier notices, including appended ones.
  setPendingAgentNotice(id: string, notice: string): void {
    this.db.prepare("UPDATE sessions SET pending_agent_notice = ? WHERE id = ?").run(notice, id);
  }

  appendPendingAgentNotice(id: string, notice: string): void {
    this.db.transaction(() => {
      const existing = this.column(id, "pending_agent_notice") ?? "";
      if (existing.includes(notice)) return;
      const combined = existing ? `${existing}\n\n${notice}` : notice;
      this.db.prepare("UPDATE sessions SET pending_agent_notice = ? WHERE id = ?").run(combined, id);
    })();
  }

  /** docs/007 req 3 — an undone code rewind takes back its line if no turn has read it yet. */
  removePendingAgentNotice(id: string, notice: string): void {
    this.db.transaction(() => {
      const existing = this.column(id, "pending_agent_notice");
      if (!existing?.includes(notice)) return;
      const remaining = existing.split("\n\n").filter((part) => part !== notice).join("\n\n");
      this.db.prepare("UPDATE sessions SET pending_agent_notice = ? WHERE id = ?").run(remaining || null, id);
    })();
  }

  // docs/321-agent-requested-restart — one restart per request: a later note replaces this one.
  setPendingRestartNote(id: string, note: string | null): void {
    this.db.prepare("UPDATE sessions SET pending_restart_note = ? WHERE id = ?").run(note, id);
  }

  getPendingRestartNote(id: string): string | undefined {
    return this.column(id, "pending_restart_note") ?? undefined;
  }

  // docs/242-stale-session-container-indicator req 9 — the user's "Restart after turn", stored
  // as the id of the container it is for: any replacement of that container satisfies it.
  setPendingUserRestart(id: string, containerId: string): void {
    this.db.prepare("UPDATE sessions SET pending_user_restart = ? WHERE id = ?").run(containerId, id);
  }

  getPendingUserRestart(id: string): string | undefined {
    return this.column(id, "pending_user_restart") ?? undefined;
  }

  clearPendingUserRestart(id: string): void {
    this.db.prepare("UPDATE sessions SET pending_user_restart = NULL WHERE id = ?").run(id);
  }

  /** One write for both requests: a failure must not clear the note and keep the other. */
  clearPendingRestart(id: string): void {
    this.db.prepare(
      "UPDATE sessions SET pending_restart_note = NULL, pending_user_restart = NULL WHERE id = ?",
    ).run(id);
  }

  setIssueClaim(id: string, claim: SessionIssueClaim | null): void {
    this.db.prepare("UPDATE sessions SET issue_claim = ? WHERE id = ?")
      .run(claim ? JSON.stringify(claim) : null, id);
  }

  getIssueClaim(id: string): SessionIssueClaim | undefined {
    return parseJson(this.column(id, "issue_claim")) as SessionIssueClaim | undefined;
  }

  /** Newest session first. */
  listIssueClaims(): { sessionId: string; userArchived: boolean; claim: SessionIssueClaim }[] {
    const rows = this.db.prepare(
      "SELECT id, user_archived, issue_claim FROM sessions WHERE issue_claim IS NOT NULL ORDER BY created_at DESC, rowid DESC",
    ).all() as { id: string; user_archived: number; issue_claim: string }[];
    return rows.flatMap((row) => {
      const claim = parseJson(row.issue_claim) as SessionIssueClaim | undefined;
      return claim ? [{ sessionId: row.id, userArchived: row.user_archived === 1, claim }] : [];
    });
  }

  // docs/306-quota-continuation — QuotaContinuationManager's registry.
  setQuotaResume(id: string, resume: SessionQuotaResume | null): void {
    this.db.prepare("UPDATE sessions SET quota_resume = ? WHERE id = ?")
      .run(resume ? JSON.stringify(resume) : null, id);
  }

  getQuotaResume(id: string): SessionQuotaResume | undefined {
    return parseJson(this.column(id, "quota_resume")) as SessionQuotaResume | undefined;
  }

  listQuotaResumes(): { sessionId: string; resume: SessionQuotaResume }[] {
    const rows = this.db.prepare(
      "SELECT id, quota_resume FROM sessions WHERE quota_resume IS NOT NULL",
    ).all() as { id: string; quota_resume: string }[];
    return rows.flatMap((row) => {
      const resume = parseJson(row.quota_resume) as SessionQuotaResume | undefined;
      return resume ? [{ sessionId: row.id, resume }] : [];
    });
  }

  // docs/324-agent-requested-compaction — one compaction per request: a later one replaces it.
  setPendingCompaction(id: string, request: PendingCompaction | null): void {
    this.db.prepare("UPDATE sessions SET pending_compaction = ? WHERE id = ?")
      .run(request ? JSON.stringify(request) : null, id);
  }

  getPendingCompaction(id: string): PendingCompaction | undefined {
    const json = this.column(id, "pending_compaction");
    if (!json) return undefined;
    try {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      return {
        ...(typeof parsed.instructions === "string" ? { instructions: parsed.instructions } : {}),
        ...(typeof parsed.note === "string" ? { note: parsed.note } : {}),
        ...(parsed.userAsked === true ? { userAsked: true as const } : {}),
      };
    } catch {
      return {};
    }
  }

  /** docs/324-agent-requested-compaction req 10 — Stop keeps the compaction, drops the continuation. */
  dropPendingCompactionNote(id: string): void {
    const request = this.getPendingCompaction(id);
    if (request?.note === undefined) return;
    const { note: _dropped, ...kept } = request;
    this.setPendingCompaction(id, kept);
  }

  /**
   * docs/324-agent-requested-compaction req 9 — kept apart from the agent notice, which a branch move overwrites
   * whole; delivered with it by `consumePendingAgentNotice`.
   */
  appendPendingCompactionNotice(id: string, notice: string): void {
    this.db.transaction(() => {
      const existing = this.column(id, "pending_compaction_notice") ?? "";
      if (existing.includes(notice)) return;
      const combined = existing ? `${existing}\n\n${notice}` : notice;
      this.db.prepare("UPDATE sessions SET pending_compaction_notice = ? WHERE id = ?").run(combined, id);
    })();
  }

  // Read-and-clear prevents repeats; a crash before delivery can lose the notice.
  consumePendingAgentNotice(id: string): string | undefined {
    let notice: string | undefined;
    this.db.transaction(() => {
      const row = this.db.prepare(
        "SELECT pending_agent_notice, pending_compaction_notice FROM sessions WHERE id = ?",
      ).get(id) as { pending_agent_notice: string | null; pending_compaction_notice: string | null } | undefined;
      if (row?.pending_agent_notice || row?.pending_compaction_notice) {
        this.db.prepare(
          "UPDATE sessions SET pending_agent_notice = NULL, pending_compaction_notice = NULL WHERE id = ?",
        ).run(id);
        notice = [row.pending_agent_notice, row.pending_compaction_notice].filter(Boolean).join("\n\n");
      }
    })();
    return notice;
  }

  /**
   * docs/303 — the card is marked stale rather than cleared: after a rewind it may describe
   * work that is gone, and "Stale" is how it says so. A chat rewind also drops the shown
   * goal, which the forked conversation may not have. The stored agent session id is never
   * cleared (docs/007 req 2).
   */
  markRewound(id: string, opts: { chat: boolean }): void {
    this.endDoneMark(id);
    if (opts.chat) this.db.prepare("UPDATE sessions SET agent_goal = NULL WHERE id = ?").run(id);
    const card = this.get(id)?.sessionStatus;
    if (card?.fresh) this.setSessionStatus(id, { ...card, fresh: false });
    else this.detailsChanged(id);
  }

  remoteUrlForWorkspaceDir(workspaceDir: string): string | null {
    const row = this.db
      .prepare("SELECT remote_url FROM sessions WHERE workspace_dir = ? AND remote_url IS NOT NULL LIMIT 1")
      .get(path.resolve(workspaceDir)) as { remote_url: string } | undefined;
    return row?.remote_url ?? null;
  }

  // This URL is later written into agent-readable clone configs.
  setRemoteUrl(id: string, remoteUrl: string | undefined): void {
    const stored = remoteUrl === undefined ? null : stripRemoteUrlCredentials(remoteUrl);
    const previous = this.column(id, "remote_url");
    this.db.prepare("UPDATE sessions SET remote_url = ? WHERE id = ?").run(stored, id);
    // Equivalent URL spellings keep provenance; a different repository invalidates it.
    if (previous !== undefined && repoId(previous ?? "") !== repoId(stored ?? "")) {
      this.clearPrProvenance(id);
    }
  }

  // Only record PRs ShipIt created, never ones it merely discovered.
  recordPrProvenance(id: string, prNumber: number, repoIdentity: string): void {
    if (!Number.isInteger(prNumber) || prNumber <= 0 || !repoIdentity) return;
    this.db
      .prepare("UPDATE sessions SET pr_number = ?, pr_repo_id = ? WHERE id = ?")
      .run(prNumber, repoIdentity, id);
    this.endDoneMark(id);
  }

  clearPrProvenance(id: string): void {
    this.db
      .prepare("UPDATE sessions SET pr_number = NULL, pr_repo_id = NULL WHERE id = ?")
      .run(id);
  }

  // Callers enforce title precedence before entering their naming flow.
  rename(id: string, title: string, source?: SessionTitleSource): SessionInfo | null {
    const result = this.db
      .prepare("UPDATE sessions SET title = ?, title_source = ? WHERE id = ?")
      .run(title, source ?? null, id);
    if (result.changes === 0) return null;
    const renamed = this.get(id) ?? null;
    // The parent's armed list names this session.
    if (renamed?.mergeWatch) this.armedListener(renamed.mergeWatch.parentSessionId);
    return renamed;
  }

  // The caller removes the workspace; hidden sessions release pins and preview capacity.
  // `keepCheckout` is for the caller that could NOT remove it — work that is on no
  // remote keeps the checkout, and the tier has to say so or the disk janitor (which
  // skips 'evicted') never comes back to finish the job.
  archive(id: string, opts: { keepCheckout?: boolean } = {}): boolean {
    const tier = opts.keepCheckout ? "light" : "evicted";
    // A new archive starts a new retention period, with a new measurement
    // (docs/323-archived-session-data-retention req 4).
    const archived = this.db.transaction(() => {
      const result = this.db.prepare(
        "UPDATE sessions SET user_archived = 1, disk_tier = ?, pinned_at = NULL, keep_preview_running = 0, "
        + "archived_at = ?, retained_data_bytes = NULL, retained_data_measured_at = NULL WHERE id = ?",
      ).run(tier, new Date().toISOString(), id);
      this.archiveWrites(id);
      return result.changes > 0;
    })();
    this.archiveListener(id);
    return archived;
  }

  /**
   * Call before a checkout is deleted. A managed auto-merge reads it.
   * A session with files again can get new commits, so `setDiskTier` and `unarchive` forget it.
   */
  recordPublishedBranch(id: string, published: PublishedBranch): void {
    this.db.prepare("UPDATE sessions SET published_branch = ? WHERE id = ?").run(JSON.stringify(published), id);
  }

  publishedBranch(id: string): PublishedBranch | undefined {
    return parseJson(this.column(id, "published_branch")) as PublishedBranch | undefined;
  }

  forgetPublishedBranch(id: string): void {
    this.db.prepare(
      "UPDATE sessions SET published_branch = NULL WHERE id = ? AND published_branch IS NOT NULL",
    ).run(id);
  }

  setManagedAutoMerge(id: string, stored: StoredAutoMerge | null): void {
    if (stored) {
      this.db.prepare("UPDATE sessions SET managed_auto_merge = ? WHERE id = ?").run(JSON.stringify(stored), id);
    } else {
      this.db.prepare(
        "UPDATE sessions SET managed_auto_merge = NULL WHERE id = ? AND managed_auto_merge IS NOT NULL",
      ).run(id);
    }
  }

  listManagedAutoMerges(): { sessionId: string; stored: StoredAutoMerge }[] {
    const rows = this.db.prepare(
      "SELECT id, managed_auto_merge AS json FROM sessions WHERE managed_auto_merge IS NOT NULL",
    ).all() as { id: string; json: string }[];
    const out: { sessionId: string; stored: StoredAutoMerge }[] = [];
    for (const row of rows) {
      try {
        out.push({ sessionId: row.id, stored: JSON.parse(row.json) as StoredAutoMerge });
      } catch {
        // Skip corrupt JSON.
      }
    }
    return out;
  }

  private readonly archiving = new Set<string>();

  /** The session's container and checkout go before the archive is recorded; nothing may wake it meanwhile. */
  isArchiving(id: string): boolean {
    return this.archiving.has(id);
  }

  async whileArchiving<T>(id: string, act: () => Promise<T>): Promise<T> {
    this.archiving.add(id);
    try {
      return await act();
    } finally {
      this.archiving.delete(id);
    }
  }

  setRetainedData(id: string, bytes: number, measuredAt: string): void {
    this.db.prepare(
      "UPDATE sessions SET retained_data_bytes = ?, retained_data_measured_at = ? WHERE id = ?",
    ).run(bytes, measuredAt, id);
  }

  unarchive(id: string): boolean {
    const row = this.db.prepare(
      "SELECT user_archived, disk_tier FROM sessions WHERE id = ?",
    ).get(id) as { user_archived: number; disk_tier: string } | undefined;
    if (!row || (!row.user_archived && row.disk_tier !== "evicted")) return false;
    // Another session may now own the preview slot; restore must not reclaim it.
    this.db.prepare(
      "UPDATE sessions SET marked_done_at = CASE WHEN user_archived = 1 THEN NULL ELSE marked_done_at END, "
      + "user_archived = 0, disk_tier = 'hot', keep_preview_running = 0, published_branch = NULL, "
      + "archived_at = NULL, retained_data_bytes = NULL, retained_data_measured_at = NULL WHERE id = ?",
    ).run(id);
    return true;
  }

  markMerged(id: string): boolean {
    const result = this.db.prepare(
      "UPDATE sessions SET merged_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND merged_at IS NULL",
    ).run(id);
    return result.changes > 0;
  }

  setMergedHeadSha(id: string, sha: string): void {
    this.db.prepare("UPDATE sessions SET merged_head_sha = ? WHERE id = ?").run(sha, id);
  }

  /**
   * docs/218 — record that the user declined this merge's continuation, so the
   * offer is not made again for it. Takes a `mergeContinueAnchor`, which
   * identifies the merge; retiring a merge clears it as well, so the two
   * defences do not rely on each other.
   */
  setMergeContinueDeclined(id: string, anchor: string): void {
    this.db.prepare(
      "UPDATE sessions SET merge_continue_declined_anchor = ? WHERE id = ?",
    ).run(anchor, id);
  }

  /** docs/218 req 6 — this merge's compaction offer is spent; a later message must not compact. */
  setMergeContinueCompacted(id: string, anchor: string): void {
    this.db.prepare(
      "UPDATE sessions SET merge_continue_compacted_anchor = ? WHERE id = ?",
    ).run(anchor, id);
  }

  clearMerged(id: string, previousMergedPr: PreviousMergedPr | null): boolean {
    const json = previousMergedPr === null ? null : JSON.stringify(previousMergedPr);
    const result = this.db.prepare(
      "UPDATE sessions SET merged_at = NULL, previous_merged_pr = ?, merged_head_sha = NULL, "
      + "merge_continue_declined_anchor = NULL, merge_continue_compacted_anchor = NULL, "
      + "pr_number = NULL, pr_repo_id = NULL WHERE id = ? AND merged_at IS NOT NULL",
    ).run(json, id);
    return result.changes > 0;
  }

  // Pair with PrStatusPoller.clearPersisted when replacing the branch on unarchive.
  clearPriorPrRecord(id: string): void {
    this.db.prepare(
      "UPDATE sessions SET merged_at = NULL, merged_head_sha = NULL, previous_merged_pr = NULL, "
      + "merge_continue_declined_anchor = NULL, merge_continue_compacted_anchor = NULL, "
      + "pr_number = NULL, pr_repo_id = NULL WHERE id = ?",
    ).run(id);
  }

  markClosed(id: string): boolean {
    const result = this.db.prepare(
      "UPDATE sessions SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND closed_at IS NULL AND merged_at IS NULL",
    ).run(id);
    return result.changes > 0;
  }

  setDoneMarkEndedListener(listener: (sessionId: string, wasMarked: boolean) => void): void {
    this.doneMarkEndedListener = listener;
  }

  /** Something new came with no start of a turn. It also cancels a mark that waits for its turn's end. */
  endDoneMark(id: string): void {
    const wasMarked = this.db.prepare(
      "UPDATE sessions SET marked_done_at = NULL WHERE id = ? AND marked_done_at IS NOT NULL",
    ).run(id).changes > 0;
    this.doneMarkEndedListener(id, wasMarked);
  }

  /** docs/316-done-sessions-return-memory req 13. `track` and a restore from the archive end the mark too. */
  setMarkedDone(id: string, done: boolean): void {
    this.db.prepare("UPDATE sessions SET marked_done_at = ? WHERE id = ?")
      .run(done ? new Date().toISOString() : null, id);
  }

  private query(sql: string, ...params: unknown[]): SessionInfo[] {
    return (this.db.prepare(sql).all(...params) as SessionRow[]).map((r) => this.fromRow(r));
  }

  // This legacy name means disk-evicted, not necessarily user-hidden.
  listArchived(): SessionInfo[] {
    return this.query(
      "SELECT * FROM sessions WHERE disk_tier = 'evicted' ORDER BY last_used_at DESC, rowid DESC",
    );
  }

  listAll(): SessionListRow[] {
    const rows = this.db.prepare(
      "SELECT * FROM sessions WHERE warm = 0 ORDER BY last_used_at DESC, rowid DESC",
    ).all() as SessionRow[];
    return this.withDataDeletionDates(rows.map((r) => this.listRowFromRow(r)));
  }

  /** Also those the sidebar cap hides from `list()`. */
  listMarkedDone(): SessionInfo[] {
    return this.query("SELECT * FROM sessions WHERE user_archived = 0 AND marked_done_at IS NOT NULL");
  }

  /** toListRow() with the deletion date, which only the whole list can give. */
  listRow(session: SessionInfo): SessionListRow {
    const listed = session.retainedDataBytes ? this.listAll().find((s) => s.id === session.id) : undefined;
    return listed ?? toListRow(session);
  }

  // What listAll() leaves out: pool standbys and drafts claimed before their first message.
  listWarm(): SessionInfo[] {
    return this.query("SELECT * FROM sessions WHERE warm = 1");
  }

  // Disk-reclaim callers need warm rows too: their containers mount live artifacts.
  listAllIncludingWarm(): SessionInfo[] {
    return this.query("SELECT * FROM sessions ORDER BY last_used_at DESC, rowid DESC");
  }

  delete(id: string): boolean {
    const watcher = this.getMergeWatch(id)?.parentSessionId;
    const result = this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    if (watcher) this.armedListener(watcher);
    return result.changes > 0;
  }

  setWarm(id: string, warm: boolean): void {
    this.db.prepare("UPDATE sessions SET warm = ? WHERE id = ?").run(warm ? 1 : 0, id);
  }

  findAllByRemoteUrl(remoteUrl: string): SessionInfo[] {
    return this.query("SELECT * FROM sessions WHERE remote_url = ?", remoteUrl);
  }

  setBranchRenamed(id: string, renamed: boolean): void {
    this.db.prepare("UPDATE sessions SET branch_renamed = ? WHERE id = ?").run(renamed ? 1 : 0, id);
  }

  setBranch(id: string, branch: string): void {
    const previous = this.column(id, "branch");
    this.db.prepare(
      "UPDATE sessions SET branch = ? WHERE id = ?",
    ).run(branch, id);
    if (previous !== undefined && previous !== branch) this.clearPrProvenance(id);
  }

  setDiskTier(id: string, tier: "hot" | "light" | "evicted"): void {
    if (tier !== "evicted") this.forgetPublishedBranch(id);
    this.db.prepare("UPDATE sessions SET disk_tier = ? WHERE id = ?").run(tier, id);
  }

  setPinned(id: string, pinnedAt: string | null): SessionInfo | null {
    const result = this.db.prepare(
      "UPDATE sessions SET pinned_at = ? WHERE id = ?",
    ).run(pinnedAt, id);
    if (result.changes === 0) return null;
    return this.get(id) ?? null;
  }

  setMuted(id: string, mutedAt: string | null): SessionInfo | null {
    const current = this.get(id);
    if (!current) return null;
    // Muting is a flag; a repeated request must not update its timestamp.
    if (!!current.mutedAt === !!mutedAt) return null;
    this.db.prepare("UPDATE sessions SET muted_at = ? WHERE id = ?").run(mutedAt, id);
    return this.get(id) ?? null;
  }

  setKeepPreviewRunning(id: string, enabled: boolean): SessionInfo | null {
    const result = this.db.prepare(
      "UPDATE sessions SET keep_preview_running = ? WHERE id = ?",
    ).run(enabled ? 1 : 0, id);
    if (result.changes === 0) return null;
    return this.get(id) ?? null;
  }

  reorderPins(remoteUrl: string, ids: string[], now = Date.now()): SessionInfo[] {
    const apply = this.db.transaction((orderedIds: string[]) => {
      orderedIds.forEach((id, i) => {
        this.db.prepare(
          "UPDATE sessions SET pinned_at = ? WHERE id = ? AND remote_url = ? AND pinned_at IS NOT NULL",
        ).run(new Date(now - i * 1000).toISOString(), id, remoteUrl);
      });
    });
    apply(ids);
    return this.list();
  }

  // Viewer activity protects disk state without promoting a resolved session to Active.
  setLastViewedAt(id: string, iso?: string): void {
    this.db.prepare("UPDATE sessions SET last_viewed_at = ? WHERE id = ?")
      .run(iso ?? new Date().toISOString(), id);
  }

  setKind(id: string, kind: "ops" | "sandbox"): void {
    this.db.prepare("UPDATE sessions SET kind = ? WHERE id = ?").run(kind, id);
  }

  // Creation routes own this write; the agent must not grant itself capabilities.
  setCapabilities(id: string, capabilities: SessionCapabilities): void {
    this.db.prepare("UPDATE sessions SET capabilities = ? WHERE id = ?")
      .run(JSON.stringify(capabilities), id);
  }

  /**
   * docs/305 — browser-only, like `setCapabilities`: a session container that
   * could widen its own grant would defeat the signer's first rule.
   */
  setSshHosts(id: string, hostIds: string[]): void {
    const unique = [...new Set(hostIds.filter((h) => typeof h === "string" && h.length > 0))];
    this.db.prepare("UPDATE sessions SET ssh_hosts = ? WHERE id = ?")
      .run(unique.length > 0 ? JSON.stringify(unique) : null, id);
  }

  setModel(id: string, model: string, preferredServiceId?: string): void {
    const selection = resolveModelSelection(model, preferredServiceId);
    if (selection) {
      this.setModelSelection(id, selection);
      return;
    }
    // Unknown models cannot prove the old service, billing mode, or route still fits.
    this.db
      .prepare(
        `UPDATE sessions
         SET model = ?, service_id = NULL, billing_mode = NULL,
             provider_route_kind = NULL, provider_route_id = NULL,
             provider_route_service_id = NULL, provider_route_billing_mode = NULL
         WHERE id = ?`,
      )
      .run(model, id);
  }

  // Callers validate the catalogue selection. Keep credentials only within the same owner.
  setModelSelection(id: string, selection: ModelSelection): void {
    const current = this.get(id);
    const owner = current?.providerRouteId
      ? {
          serviceId: current.providerRouteServiceId ?? current.serviceId ?? "",
          billingMode: current.providerRouteBillingMode ?? current.billingMode ?? selection.billingMode,
          modelId: selection.modelId,
        }
      : undefined;
    const keepRoute = owner === undefined || sameCredentialOwner(owner, selection);
    if (keepRoute) {
      this.db
        .prepare("UPDATE sessions SET model = ?, service_id = ?, billing_mode = ? WHERE id = ?")
        .run(selection.modelId, selection.serviceId, selection.billingMode, id);
      return;
    }
    this.db
      .prepare(
        `UPDATE sessions
         SET model = ?, service_id = ?, billing_mode = ?,
             provider_route_kind = NULL, provider_route_id = NULL,
             provider_route_service_id = NULL, provider_route_billing_mode = NULL
         WHERE id = ?`,
      )
      .run(selection.modelId, selection.serviceId, selection.billingMode, id);
  }

  setReasoning(id: string, effort: string | null): void {
    this.db.prepare("UPDATE sessions SET reasoning_effort = ? WHERE id = ?").run(effort, id);
  }

  setAgentId(id: string, agentId: AgentId): void {
    this.db.prepare("UPDATE sessions SET agent_id = ? WHERE id = ?").run(agentId, id);
  }

  setAgentPinned(id: string): void {
    this.db.prepare("UPDATE sessions SET agent_pinned = 1 WHERE id = ?").run(id);
  }

  setLastTurnErrored(id: string, errored: boolean): void {
    this.db.prepare("UPDATE sessions SET last_turn_errored = ? WHERE id = ?").run(errored ? 1 : 0, id);
  }

  setAutoFixCiPaused(id: string, paused: boolean): void {
    this.db.prepare("UPDATE sessions SET auto_fix_ci_paused = ? WHERE id = ?").run(paused ? 1 : 0, id);
  }

  setAutoResolveConflictsPaused(id: string, paused: boolean): void {
    this.db.prepare("UPDATE sessions SET auto_resolve_conflicts_paused = ? WHERE id = ?").run(paused ? 1 : 0, id);
  }

  setCompactAfterMergeOff(id: string, off: boolean): void {
    this.db.prepare("UPDATE sessions SET compact_after_merge_off = ? WHERE id = ?").run(off ? 1 : 0, id);
    this.detailsChanged(id);
  }

  setInstructions(id: string, text: string | undefined): void {
    this.db.prepare("UPDATE sessions SET instructions = ? WHERE id = ?").run(text ?? null, id);
    this.detailsChanged(id);
  }

  /**
   * docs/359-agent-cards-per-session — the nearest session, from this one up its parents, whose
   * agent cards the user turned off. `UNION` drops a repeated row, so a parent cycle ends.
   */
  agentCardsOffBy(id: string): { sessionId: string; title: string } | undefined {
    return this.db.prepare(`
      WITH RECURSIVE up(id, title, parent, off) AS (
        SELECT id, title, parent_session_id, agent_cards_off FROM sessions WHERE id = ?
        UNION
        SELECT s.id, s.title, s.parent_session_id, s.agent_cards_off
          FROM sessions s JOIN up ON s.id = up.parent WHERE up.off = 0
      )
      SELECT id AS sessionId, title FROM up WHERE off = 1
    `).get(id) as { sessionId: string; title: string } | undefined;
  }

  /** docs/362-agent-merge-per-session — the nearest value, from this session up its parents. */
  agentMergeSetBy(id: string): AgentMergeSetBy | undefined {
    return this.db.prepare(`
      WITH RECURSIVE up(id, title, parent, mode) AS (
        SELECT id, title, parent_session_id, agent_merge FROM sessions WHERE id = ?
        UNION
        SELECT s.id, s.title, s.parent_session_id, s.agent_merge
          FROM sessions s JOIN up ON s.id = up.parent WHERE up.mode IS NULL
      )
      SELECT id AS sessionId, title, mode FROM up WHERE mode IS NOT NULL
    `).get(id) as AgentMergeSetBy | undefined;
  }

  setAgentMerge(id: string, mode: AgentMergeMode | null): void {
    this.db.prepare("UPDATE sessions SET agent_merge = ? WHERE id = ?").run(mode, id);
    for (const s of this.withDescendants(id)) this.detailsChanged(s);
  }

  /** docs/363-child-session-limit — this session's own value; the sessions below do not take it. */
  childLimit(id: string): ChildSessionLimit | undefined {
    const row = this.db.prepare("SELECT child_limit FROM sessions WHERE id = ?")
      .get(id) as Pick<SessionRow, "child_limit"> | undefined;
    if (!row?.child_limit) return undefined;
    return row.child_limit === "unlimited" ? "unlimited" : Number(row.child_limit);
  }

  setChildLimit(id: string, limit: ChildSessionLimit | null): void {
    this.db.prepare("UPDATE sessions SET child_limit = ? WHERE id = ?")
      .run(limit === null ? null : String(limit), id);
    this.detailsChanged(id);
  }

  /** This session and all below it through the parent link, archived ones too. `UNION` ends a parent cycle. */
  withDescendants(id: string): string[] {
    return (this.db.prepare(`
      WITH RECURSIVE down(id) AS (
        SELECT id FROM sessions WHERE id = ?
        UNION
        SELECT s.id FROM sessions s JOIN down ON s.parent_session_id = down.id
      )
      SELECT id FROM down
    `).all(id) as { id: string }[]).map((row) => row.id);
  }

  /** Returns the sessions whose agent cards the switch turned on or off. */
  setAgentCardsOff(id: string, off: boolean): string[] {
    return this.changingAgentCards(id, () => {
      this.db.prepare("UPDATE sessions SET agent_cards_off = ? WHERE id = ?").run(off ? 1 : 0, id);
    });
  }

  /**
   * docs/361-session-parent — puts a session, with all below it, under another one, or with null
   * at the top level. The caller refuses a loop. `spawned_by_turn` stays: it counts toward the
   * cap of the turn that started the session. Returns what `setAgentCardsOff` returns, because
   * that switch is read from the parents.
   */
  moveToParent(id: string, parentSessionId: string | null): string[] {
    return this.changingAgentCards(id, (tree) => {
      const root = parentSessionId === null ? null : this.get(parentSessionId)?.rootSessionId ?? parentSessionId;
      this.db.prepare("UPDATE sessions SET parent_session_id = ?, root_session_id = ? WHERE id = ?")
        .run(parentSessionId, root, id);
      const setRoot = this.db.prepare("UPDATE sessions SET root_session_id = ? WHERE id = ?");
      for (const s of tree) if (s !== id) setRoot.run(root ?? id, s);
    });
  }

  /**
   * Returns the sessions, of this one and all below it, for which `write` turned the cards on
   * or off. A card that comes back is marked stale (docs/303 req 23).
   */
  private changingAgentCards(id: string, write: (tree: string[]) => void): string[] {
    const tree = this.withDescendants(id);
    const changed = this.db.transaction(() => {
      const wasOff = new Set(tree.filter((s) => this.agentCardsOffBy(s)));
      write(tree);
      const now = tree.filter((s) => wasOff.has(s) !== !!this.agentCardsOffBy(s));
      for (const s of now) {
        const card = this.get(s)?.sessionStatus;
        if (!wasOff.has(s) || !card?.fresh) continue;
        this.db.prepare("UPDATE sessions SET session_status = ? WHERE id = ?")
          .run(JSON.stringify({ ...card, fresh: false }), s);
      }
      return now;
    })();
    // All of them: the session a viewer is told to turn on can change where the mode does not.
    for (const s of tree) this.detailsChanged(s);
    return changed;
  }

  /** docs/322 — the agent's last turn ended waiting for the user, so automatic turns wait too. */
  isAwaitingAnswer(id: string): boolean {
    const row = this.db.prepare("SELECT awaiting_answer FROM sessions WHERE id = ?").get(id) as
      { awaiting_answer: number } | undefined;
    return row?.awaiting_answer === 1;
  }

  /** Returns whether the mark changed. */
  setAwaitingAnswer(id: string, awaiting: boolean): boolean {
    const value = awaiting ? 1 : 0;
    return this.db.prepare("UPDATE sessions SET awaiting_answer = ? WHERE id = ? AND awaiting_answer != ?")
      .run(value, id, value).changes > 0;
  }

  /** docs/324-scheduled-sessions — stamped when a run's session is created. */
  setScheduleRun(id: string, scheduleId: string, scheduleRunId: string, runTimeZone?: string): void {
    this.db.prepare("UPDATE sessions SET schedule_id = ?, schedule_run_id = ?, run_time_zone = ? WHERE id = ?")
      .run(scheduleId, scheduleRunId, runTimeZone ?? null, id);
  }

  /** docs/350-issue-event-triggers req 43 — stamped with the first dispatch. */
  setIssueRule(id: string, issueRuleId: string): void {
    this.db.prepare("UPDATE sessions SET issue_rule_id = ? WHERE id = ?").run(issueRuleId, id);
  }

  sessionIdsOfIssueRule(issueRuleId: string): string[] {
    const rows = this.db.prepare("SELECT id FROM sessions WHERE issue_rule_id = ? AND user_archived = 0")
      .all(issueRuleId) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /** The session a schedule run started, if it got that far. */
  sessionIdForScheduleRun(scheduleRunId: string): string | undefined {
    const row = this.db.prepare("SELECT id FROM sessions WHERE schedule_run_id = ? LIMIT 1")
      .get(scheduleRunId) as { id: string } | undefined;
    return row?.id;
  }

  /**
   * Req 32 — archived runs too: Delete waits for every run. Warm ones too: a repository
   * run's claimed session stays warm until its first dispatch.
   */
  runSessionsOfSchedule(scheduleId: string): SessionInfo[] {
    return this.query("SELECT * FROM sessions WHERE schedule_id = ? ORDER BY created_at, rowid", scheduleId);
  }

  /**
   * Runs whose last turn ended, or that the user stopped, with no "finished" saved: the two
   * are separate writes, and a restart can come between them.
   */
  undecidedRunSessionIds(): string[] {
    const rows = this.db.prepare(
      `SELECT id FROM sessions WHERE schedule_id IS NOT NULL AND run_finished_at IS NULL
       AND (last_turn_outcome IS NOT NULL OR run_stopped_at IS NOT NULL)`,
    ).all() as { id: string }[];
    return rows.map((row) => row.id);
  }

  setRunFinishedAt(id: string, at: string | null): void {
    this.db.prepare("UPDATE sessions SET run_finished_at = ? WHERE id = ?").run(at, id);
  }

  /**
   * docs/324-scheduled-sessions — a user turn makes a finished or stopped run active again
   * (req 33). Returns whether anything changed.
   */
  reopenRun(id: string): boolean {
    return this.db.prepare(
      `UPDATE sessions SET run_finished_at = NULL, run_stopped_at = NULL
       WHERE id = ? AND (run_finished_at IS NOT NULL OR run_stopped_at IS NOT NULL)`,
    ).run(id).changes > 0;
  }

  /**
   * docs/322 and docs/324 req 33 — a question that waits for the user, or a stopped run, holds every
   * automatic turn. `exceptQuestion` reads the stopped run only: the inbox turn passes a question (docs/322 req 2).
   */
  automaticTurnsHeld(id: string, opts: { exceptQuestion?: boolean } = {}): boolean {
    const row = this.db.prepare("SELECT awaiting_answer, run_stopped_at FROM sessions WHERE id = ?").get(id) as
      { awaiting_answer: number; run_stopped_at: string | null } | undefined;
    return (!opts.exceptQuestion && row?.awaiting_answer === 1) || !!row?.run_stopped_at;
  }

  setRunStoppedAt(id: string, at: string | null): void {
    this.db.prepare("UPDATE sessions SET run_stopped_at = ? WHERE id = ?").run(at, id);
  }

  /** `emptyReason` is null for a turn that replied, used a tool, or failed (planning#222). */
  setLastTurnOutcome(id: string, outcome: LastTurnOutcome | null, emptyReason: EmptyTurnReason | null = null): void {
    this.db
      .prepare("UPDATE sessions SET last_turn_outcome = ?, last_turn_empty_reason = ? WHERE id = ?")
      .run(outcome, emptyReason, id);
  }

  /** Req 30 — one approval covers one schedule, so a grant is per schedule id. */
  grantScheduleNotes(id: string, scheduleId: string): void {
    this.db.transaction(() => {
      const stored = this.column(id, "schedule_notes_grants");
      if (stored === undefined) return;
      const grants = parseStringList(stored);
      if (grants.includes(scheduleId)) return;
      this.db.prepare("UPDATE sessions SET schedule_notes_grants = ? WHERE id = ?")
        .run(JSON.stringify([...grants, scheduleId]), id);
    })();
  }

  /**
   * docs/322-question-holds-automatic-turns req 8 — keep an automatic turn held for the user's
   * answer. The row outlives the runner and the process; the completion callback lives only as
   * long as this process, as its caller does. A second hold of the same turn or delivery keeps
   * the one row.
   */
  holdTurn(sessionId: string, entry: QueuedMessage): number {
    const existing = entry.heldId !== undefined && this.heldTurnExists(entry.heldId)
      ? entry.heldId
      : entry.deliveryId !== undefined
        ? this.heldDelivery(sessionId, entry.deliveryId)
        : undefined;
    const id = existing ?? Number(
      this.db
        .prepare("INSERT INTO held_turns (session_id, delivery_id, entry, created_at) VALUES (?, ?, ?, ?)")
        .run(sessionId, entry.deliveryId ?? null, serializeHeldTurn(entry), new Date().toISOString())
        .lastInsertRowid,
    );
    if (entry.onTurnComplete) this.heldTurnCallbacks.set(id, entry.onTurnComplete);
    return id;
  }

  /** Oldest first, each carrying its `heldId` and, within this process, its callback. */
  heldTurns(sessionId: string): QueuedMessage[] {
    const rows = this.db
      .prepare("SELECT id, entry FROM held_turns WHERE session_id = ? ORDER BY id")
      .all(sessionId) as { id: number; entry: string }[];
    const turns: QueuedMessage[] = [];
    for (const row of rows) {
      const entry = parseHeldTurn(row.entry);
      if (!entry) {
        console.error(`[held-turns] dropping unreadable held turn ${row.id} of ${sessionId}`);
        this.forgetHeldTurn(row.id);
        continue;
      }
      const callback = this.heldTurnCallbacks.get(row.id);
      turns.push({ ...entry, heldId: row.id, ...(callback ? { onTurnComplete: callback } : {}) });
    }
    return turns;
  }

  forgetHeldTurn(heldId: number): void {
    this.db.prepare("DELETE FROM held_turns WHERE id = ?").run(heldId);
    this.heldTurnCallbacks.delete(heldId);
  }

  hasHeldDelivery(sessionId: string, deliveryId: string): boolean {
    return this.heldDelivery(sessionId, deliveryId) !== undefined;
  }

  private heldDelivery(sessionId: string, deliveryId: string): number | undefined {
    const row = this.db
      .prepare("SELECT id FROM held_turns WHERE session_id = ? AND delivery_id = ? ORDER BY id LIMIT 1")
      .get(sessionId, deliveryId) as { id: number } | undefined;
    return row?.id;
  }

  private heldTurnExists(heldId: number): boolean {
    return this.db.prepare("SELECT 1 FROM held_turns WHERE id = ?").get(heldId) !== undefined;
  }

  // Callers compute rootSessionId as parent.rootSessionId ?? parent.id.
  setParentSession(id: string, parentSessionId: string, spawnedByTurn?: string, rootSessionId?: string): void {
    this.db.prepare(
      "UPDATE sessions SET parent_session_id = ?, spawned_by_turn = ?, root_session_id = ? WHERE id = ?",
    ).run(parentSessionId, spawnedByTurn ?? null, rootSessionId ?? null, id);
  }

  // Detached spawns still count against the turn's spawn cap.
  setSpawnedByTurn(id: string, spawnedByTurn: string): void {
    this.db.prepare("UPDATE sessions SET spawned_by_turn = ? WHERE id = ?").run(spawnedByTurn, id);
  }

  // Snapshot the original name; later role edits must not rewrite provenance.
  setOriginRoleName(id: string, originRoleName: string): void {
    this.db.prepare(
      "UPDATE sessions SET origin_role_name = ? WHERE id = ? AND origin_role_name IS NULL",
    ).run(originRoleName, id);
  }

  // The marker is what makes the role's brief a one-shot take; clearing it hands the take
  // back to a turn that never delivered the brief (planning#609).
  clearOriginRoleName(id: string, expected: string): void {
    this.db.prepare(
      "UPDATE sessions SET origin_role_name = NULL WHERE id = ? AND origin_role_name = ?",
    ).run(id, expected);
  }

  setRoleName(id: string, roleName: string | null): void {
    this.db.prepare("UPDATE sessions SET role_name = ? WHERE id = ?").run(roleName, id);
  }

  // Empty string blocks stale ?role= reconnect seeds; automatic clears use NULL.
  clearRoleName(id: string): void {
    this.db.prepare("UPDATE sessions SET role_name = '' WHERE id = ?").run(id);
  }

  roleExplicitlyCleared(id: string): boolean {
    return this.column(id, "role_name") === "";
  }

  countDetachedSpawnedInTurn(spawnedByTurn: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM sessions WHERE parent_session_id IS NULL AND spawned_by_turn = ? AND user_archived = 0",
    ).get(spawnedByTurn) as { n: number };
    return row.n;
  }

  findChildren(parentSessionId: string): SessionInfo[] {
    return this.query(
      "SELECT * FROM sessions WHERE parent_session_id = ? AND user_archived = 0 ORDER BY last_used_at DESC, rowid DESC",
      parentSessionId,
    );
  }

  findByBranch(branch: string): SessionInfo[] {
    return this.query(
      "SELECT * FROM sessions WHERE branch = ? ORDER BY last_used_at DESC, rowid DESC",
      branch,
    );
  }

  findByIdPrefix(prefix: string): SessionInfo[] {
    if (!prefix) return [];
    const escaped = prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    return this.query(
      "SELECT * FROM sessions WHERE id LIKE ? ESCAPE '\\' ORDER BY last_used_at DESC, rowid DESC",
      `${escaped}%`,
    );
  }

  // Only the current and immediately previous PR survive. CASE guards corrupt JSON before extraction.
  findByPrNumber(prNumber: number): SessionInfo[] {
    return this.query(
      `SELECT * FROM sessions
         WHERE (CASE WHEN json_valid(pr_status)
                     THEN json_extract(pr_status, '$.prNumber') END) = ?
            OR (CASE WHEN json_valid(previous_merged_pr)
                     THEN json_extract(previous_merged_pr, '$.number') END) = ?
         ORDER BY last_used_at DESC, rowid DESC`,
      prNumber, prNumber,
    );
  }

  getPrStatus(id: string): PrStatusSummary | null {
    return (parseJson(this.column(id, "pr_status")) as PrStatusSummary | undefined) ?? null;
  }

  setPrStatus(id: string, status: PrStatusSummary | null): void {
    const json = status === null ? null : JSON.stringify(status);
    const before = this.getPrStatus(id);
    this.db.prepare("UPDATE sessions SET pr_status = ? WHERE id = ?").run(json, id);
    // The armed list names the pull request, here and in the box of a parent that watches.
    if (before?.prNumber !== status?.prNumber || before?.prTitle !== status?.prTitle || before?.prState !== status?.prState) {
      this.armedListener(id);
      const watch = this.getMergeWatch(id);
      if (watch) this.armedListener(watch.parentSessionId);
    }
    if (status?.prState === "open") {
      this.db.prepare(
        "UPDATE sessions SET closed_at = NULL WHERE id = ? AND closed_at IS NOT NULL",
      ).run(id);
      this.endDoneMark(id);
    }
  }

  hasAppliedMergeIssueEffect(id: string, key: string): boolean {
    return parseStringList(this.column(id, "merge_issue_effects") ?? null).includes(key);
  }

  // Mark only after the external effect succeeds so failures remain retryable.
  markAppliedMergeIssueEffect(id: string, key: string): void {
    const keys = parseStringList(this.column(id, "merge_issue_effects") ?? null);
    if (keys.includes(key)) return;
    keys.push(key);
    this.db
      .prepare("UPDATE sessions SET merge_issue_effects = ? WHERE id = ?")
      .run(JSON.stringify(keys), id);
  }

  setMergeWatch(id: string, watch: SessionMergeWatch | null): void {
    const json = watch === null ? null : JSON.stringify(watch);
    const parentBefore = this.getMergeWatch(id)?.parentSessionId;
    this.db.prepare("UPDATE sessions SET merge_watch = ? WHERE id = ?").run(json, id);
    if (parentBefore && parentBefore !== watch?.parentSessionId) this.armedListener(parentBefore);
    if (watch) this.armedListener(watch.parentSessionId);
  }

  getMergeWatch(id: string): SessionMergeWatch | undefined {
    return this.get(id)?.mergeWatch;
  }

  setSelfMergeWatch(id: string, watch: SessionMergeWatch | null): void {
    const json = watch === null ? null : JSON.stringify(watch);
    this.db.prepare("UPDATE sessions SET self_merge_watch = ? WHERE id = ?").run(json, id);
    this.armedListener(id);
  }

  /** docs/354-session-timers — the armed watches of `parentId` on its children, archived ones too. */
  armedChildWatches(parentId: string): { childId: string; childTitle: string; watch: SessionMergeWatch }[] {
    const rows = this.db.prepare(
      "SELECT id, title, merge_watch FROM sessions WHERE merge_watch IS NOT NULL AND CASE WHEN json_valid(merge_watch) "
      + "THEN json_extract(merge_watch, '$.parentSessionId') = ? AND json_extract(merge_watch, '$.state') = 'armed' END "
      + "ORDER BY rowid",
    ).all(parentId) as { id: string; title: string; merge_watch: string }[];
    return rows.map((row) => ({
      childId: row.id,
      childTitle: row.title,
      watch: JSON.parse(row.merge_watch) as SessionMergeWatch,
    }));
  }

  getSelfMergeWatch(id: string): SessionMergeWatch | undefined {
    return this.get(id)?.selfMergeWatch;
  }

  setSecretBlock(id: string, block: SessionSecretBlock | null): void {
    const json = block === null ? null : JSON.stringify(block);
    this.db.prepare("UPDATE sessions SET secret_block = ? WHERE id = ?").run(json, id);
  }

  getSecretBlock(id: string): SessionSecretBlock | undefined {
    return this.get(id)?.secretBlock;
  }

  /**
   * docs/298 — record or clear the broken-workspace state. Returns whether the
   * stored value changed: the janitor re-observes a stuck session every pass, and
   * only a real change is worth broadcasting the whole session list for.
   */
  setWorkspaceBlock(id: string, kind: WorkspaceBlockKind | null): boolean {
    const current = this.get(id);
    if (!current || current.workspaceBlock === (kind ?? undefined)) return false;
    this.db.prepare("UPDATE sessions SET workspace_block = ? WHERE id = ?").run(kind, id);
    return true;
  }

  // Archived children can still owe a merge notification. One session can appear twice:
  // once for its parent's watch and once for its own (`watch.kind === "self"`).
  listPendingMergeWatches(): { childSessionId: string; watch: SessionMergeWatch }[] {
    const rows = this.db.prepare(
      "SELECT id, merge_watch, self_merge_watch FROM sessions "
      + "WHERE merge_watch IS NOT NULL OR self_merge_watch IS NOT NULL",
    ).all() as { id: string; merge_watch: string | null; self_merge_watch: string | null }[];
    const out: { childSessionId: string; watch: SessionMergeWatch }[] = [];
    for (const row of rows) {
      for (const json of [row.merge_watch, row.self_merge_watch]) {
        if (!json) continue;
        try {
          const watch = JSON.parse(json) as SessionMergeWatch;
          if (isLiveMergeWatch(watch)) out.push({ childSessionId: row.id, watch });
        } catch {
          // Skip corrupt JSON.
        }
      }
    }
    return out;
  }

  getAllPrStatuses(): PrStatusSummary[] {
    const rows = this.db.prepare(
      "SELECT pr_status FROM sessions WHERE pr_status IS NOT NULL",
    ).all() as { pr_status: string }[];
    const out: PrStatusSummary[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.pr_status) as PrStatusSummary);
      } catch {
        // Skip corrupt JSON.
      }
    }
    return out;
  }
}
