import crypto from "node:crypto";
import type { DatabaseManager } from "../shared/database.js";
import type { SubagentEvent, ToolResultEntry } from "./session-runner.js";
import type { IssueWriteCard, IssueRefCard, IssueRuleProposalCard, CompactionCard, ChildMergedCard, SelfMergeWatchCard, TimerCard, SessionReportCard, SubAgentConsultCard, AiReviewCard, ActionChecklistCard, RepoSessionProposalCard, SessionMessageProposalCard, PresentInlineCard, BranchAutoResetCard, BranchSyncedCard, SessionRenamedCard, SessionSettingsChangeCard, SettingsProposalCard, ScheduleProposalCard, ScheduleNotesAccessCard, NonTurnFailureCard, SshHostKeyCard, SessionMessageOrigin, PermissionUnanswered } from "../shared/types.js";
import type { RewindAtGapAction, ShipitFixMeta, SpawnFailureReason } from "../shared/types.js";
import type { ReleaseStatusSummary } from "../shared/types/release-types.js";
import type { AgentInterfaceProvenance } from "../shared/agent-interface-sdk/protocol.js";
import { retireBackgroundSubagentResult } from "./subagent-completion.js";
import type {
  BackgroundSubagentCompletion,
  RetiredSubagentHit,
  RetiredSubagentResult,
} from "./subagent-completion.js";

export const REWIND_SNAPSHOT_TTL_MS = 5 * 60 * 1000;

export interface PersistedBugReport {
  cardId: string;
  phase: "draft" | "filing" | "filed" | "failed" | "dismissed";
  title: string;
  body: string;
  /** Whether semantic redaction ran. */
  stage2Ran: boolean;
  producer: "session" | "ops";
  /** GitHub login the issue is filed as. */
  filedAs?: string;
  createdAt?: string;
  issueNumber?: number;
  issueUrl?: string;
  errorMessage?: string;
  scopeError?: boolean;
  /** Per-card delivery prevents separate outcomes from replacing each other. */
  agentNotified?: boolean;
}

export type ResolvedBugReport = PersistedBugReport & { phase: "filed" | "dismissed" };

export interface PersistedEgressPrompt {
  cardId: string;
  host: string;
  phase: "pending" | "allowed-once" | "added" | "denied";
  createdAt: string;
}

export interface PersistedPermissionRequest {
  requestId: string;
  phase: "pending" | "approved" | "denied";
  toolName: string;
  path?: string;
  summary?: string;
  details?: string;
  agentId?: string;
  createdAt: string;
  remembered?: boolean;
  unanswered?: PermissionUnanswered;
}

/**
 * docs/007 — `resumeAt` is the rewind point pending before a chat rewind, restored by its
 * undo; `agentNotice` is the line a code rewind queued, removed by its undo; `uploadsStashId`
 * names the uploads it took away (rewound-uploads.ts).
 */
export type RewindSnapshotPayload =
  | { action: "chat"; messages: PersistedMessage[]; resumeAt?: string | null; uploadsStashId?: string }
  | { action: "code"; headHash: string; flippedMessageIds: number[]; agentNotice?: string }
  | { action: "both"; messages: PersistedMessage[]; headHash: string; resumeAt?: string | null; uploadsStashId?: string }
  | { action: "fork"; childSessionId: string; breadcrumbMessageId: number };

export interface RewindSnapshotInfo {
  id: string;
  sessionId: string;
  action: RewindAtGapAction;
  expiresAt: number;
}

interface RewindSnapshotRow {
  id: string;
  session_id: string;
  action: RewindAtGapAction;
  payload_json: string;
  created_at_ms: number;
  expires_at_ms: number;
}

export interface PersistedMessage {
  role: "user" | "assistant";
  text: string;
  agentInterface?: AgentInterfaceProvenance;
  messageOrigin?: SessionMessageOrigin;
  /** docs/337-waiting-card-stays-last req 1 — a user row of a turn that ran while a question waits. */
  whileAnswerWaits?: boolean;
  /**
   * docs/322 req 10 — a user row that ShipIt put in by itself. Absent on what a user or another
   * agent wrote, on what a user's click sent, and on rows older than the mark.
   */
  fromShipIt?: boolean;
  toolUse?: {
    type: "tool_use";
    id: string;
    name: string;
    input: Record<string, unknown>;
    /** ISO time the orchestrator first saw the call; absent on older rows. */
    startedAt?: string;
  }[];
  images?: {
    /** Stored as base64; served as a URL in `src`. */
    data?: string;
    mediaType: string;
    src?: string;
  }[];
  files?: {
    path: string;
    contentPreview: string;
    startLine?: number;
    endLine?: number;
  }[];
  isError?: boolean;
  toolResults?: ToolResultEntry[];
  inProgress?: boolean;
  commitHash?: string;
  parentCommitHash?: string;
  uploadPaths?: string[];
  /** Deduplicates user-message echoes across history loads. */
  clientRequestId?: string;
  /** docs/007 — the CLI's id of the last message of its conversation this row covers. */
  agentMessageId?: string;
  notice?: boolean;
  noticeLevel?: "info" | "warn";
  rolledBack?: boolean;
  forkChild?: { childSessionId: string; title: string; branch: string };
  codeRollbackHash?: string;
  voiceNote?: {
    id: string;
    headline: string;
    kind: "authored" | "ask" | "plan" | "permission";
    createdAt: string;
  };
  bugReport?: PersistedBugReport;
  permissionPrompt?: PersistedPermissionRequest;
  egressPrompt?: PersistedEgressPrompt;
  issueWrite?: IssueWriteCard;
  issueRef?: IssueRefCard;
  compaction?: CompactionCard;
  subAgentConsult?: SubAgentConsultCard;
  nonTurnFailure?: NonTurnFailureCard;
  actionChecklist?: ActionChecklistCard;
  repoSessionProposal?: RepoSessionProposalCard;
  sessionMessageProposal?: SessionMessageProposalCard;
  presentInline?: PresentInlineCard;
  branchAutoReset?: BranchAutoResetCard;
  branchSynced?: BranchSyncedCard;
  sessionRenamed?: SessionRenamedCard;
  sessionSettingsChange?: SessionSettingsChangeCard;
  sshHostKey?: SshHostKeyCard;
  settingsProposal?: SettingsProposalCard;
  scheduleProposal?: ScheduleProposalCard;
  issueRuleProposal?: IssueRuleProposalCard;
  scheduleNotesAccess?: ScheduleNotesAccessCard;
  childMerged?: ChildMergedCard;
  selfMergeWatch?: SelfMergeWatchCard;
  /** docs/354-session-timers — one timer that the agent set. */
  timerCard?: TimerCard;
  sessionReport?: SessionReportCard;
  releaseCard?: ReleaseStatusSummary;
  spawnedSession?: {
    childSessionId: string;
    title: string;
    branch?: string;
    spawnedAt: string;
    shipitFix?: ShipitFixMeta;
  };
  spawnFailed?: {
    id: string;
    title?: string;
    reason: SpawnFailureReason;
    message: string;
    statusCode: number;
    promptPreview?: string;
    shipitSource?: boolean;
    failedAt: string;
  };
  /** Legacy read path; new reviews use consult cards. */
  aiReview?: AiReviewCard;
  userReview?: {
    filePaths: string[];
    commentCount: number;
  };
  noticeId?: string;
  /** Flat event list linked to `toolUse` by `parentToolUseId`. */
  subagentEvents?: SubagentEvent[];
}

interface MessageRow {
  id: number;
  session_id: string;
  role: string;
  content: string;
  tool_use: string | null;
  images: string | null;
  files: string | null;
  is_error: number;
  commit_hash: string | null;
  parent_commit_hash: string | null;
  in_progress: number;
  tool_results: string | null;
  upload_paths: string | null;
  client_request_id: string | null;
  agent_message_id: string | null;
  rolled_back: number;
  notice: number;
  notice_level: string | null;
  fork_child: string | null;
  code_rollback_hash: string | null;
  voice_note: string | null;
  bug_report: string | null;
  permission_prompt: string | null;
  egress_prompt: string | null;
  issue_write: string | null;
  issue_ref: string | null;
  compaction: string | null;
  sub_agent_consult: string | null;
  non_turn_failure: string | null;
  action_checklist: string | null;
  repo_session_proposal: string | null;
  session_message_proposal: string | null;
  present_inline: string | null;
  branch_auto_reset: string | null;
  branch_synced: string | null;
  session_renamed: string | null;
  session_settings_change: string | null;
  ssh_host_key: string | null;
  settings_proposal: string | null;
  schedule_proposal: string | null;
  issue_rule_proposal: string | null;
  schedule_notes_access: string | null;
  child_merged: string | null;
  self_merge_watch: string | null;
  timer_card: string | null;
  session_report: string | null;
  release_card: string | null;
  spawned_session: string | null;
  spawn_failed: string | null;
  agent_review: string | null;
  ai_review: string | null;
  user_review: string | null;
  notice_id: string | null;
  agent_interface: string | null;
  message_origin: string | null;
  while_answer_waits: number;
  from_shipit: number;
  /** Legacy column; new usage records live in `usage_turns`. */
  turn_usage: string | null;
  subagent_events: string | null;
  created_at: string;
}

const INSERT_SQL = `
  INSERT INTO messages (session_id, role, content, tool_use, images, files, is_error, commit_hash, parent_commit_hash, in_progress, tool_results, upload_paths, client_request_id, agent_message_id, turn_usage, subagent_events, rolled_back, notice, notice_level, fork_child, code_rollback_hash, voice_note, bug_report, permission_prompt, egress_prompt, issue_write, issue_ref, compaction, sub_agent_consult, non_turn_failure, action_checklist, repo_session_proposal, session_message_proposal, present_inline, branch_auto_reset, branch_synced, session_renamed, session_settings_change, ssh_host_key, settings_proposal, schedule_proposal, issue_rule_proposal, schedule_notes_access, child_merged, self_merge_watch, timer_card, session_report, release_card, spawned_session, spawn_failed, agent_review, ai_review, user_review, notice_id, agent_interface, message_origin, while_answer_waits, from_shipit)
  VALUES (@session_id, @role, @content, @tool_use, @images, @files, @is_error, @commit_hash, @parent_commit_hash, @in_progress, @tool_results, @upload_paths, @client_request_id, @agent_message_id, @turn_usage, @subagent_events, @rolled_back, @notice, @notice_level, @fork_child, @code_rollback_hash, @voice_note, @bug_report, @permission_prompt, @egress_prompt, @issue_write, @issue_ref, @compaction, @sub_agent_consult, @non_turn_failure, @action_checklist, @repo_session_proposal, @session_message_proposal, @present_inline, @branch_auto_reset, @branch_synced, @session_renamed, @session_settings_change, @ssh_host_key, @settings_proposal, @schedule_proposal, @issue_rule_proposal, @schedule_notes_access, @child_merged, @self_merge_watch, @timer_card, @session_report, @release_card, @spawned_session, @spawn_failed, @agent_review, @ai_review, @user_review, @notice_id, @agent_interface, @message_origin, @while_answer_waits, @from_shipit)
`;

const UPDATE_SQL = `
  UPDATE messages SET role=@role, content=@content, tool_use=@tool_use, images=@images,
    files=@files, is_error=@is_error, commit_hash=@commit_hash, parent_commit_hash=@parent_commit_hash,
    in_progress=@in_progress, tool_results=@tool_results, upload_paths=@upload_paths,
    client_request_id=@client_request_id, agent_message_id=@agent_message_id,
    turn_usage=@turn_usage, subagent_events=@subagent_events, rolled_back=@rolled_back,
    notice=@notice, notice_level=@notice_level, fork_child=@fork_child, code_rollback_hash=@code_rollback_hash,
    voice_note=@voice_note, bug_report=@bug_report, permission_prompt=@permission_prompt, egress_prompt=@egress_prompt, issue_write=@issue_write, issue_ref=@issue_ref, compaction=@compaction, sub_agent_consult=@sub_agent_consult, non_turn_failure=@non_turn_failure, action_checklist=@action_checklist, repo_session_proposal=@repo_session_proposal, session_message_proposal=@session_message_proposal, present_inline=@present_inline, branch_auto_reset=@branch_auto_reset, branch_synced=@branch_synced, session_renamed=@session_renamed, session_settings_change=@session_settings_change, ssh_host_key=@ssh_host_key, settings_proposal=@settings_proposal, schedule_proposal=@schedule_proposal, issue_rule_proposal=@issue_rule_proposal, schedule_notes_access=@schedule_notes_access, child_merged=@child_merged, self_merge_watch=@self_merge_watch, timer_card=@timer_card, session_report=@session_report, release_card=@release_card,
    spawned_session=@spawned_session, spawn_failed=@spawn_failed, agent_review=@agent_review, ai_review=@ai_review, user_review=@user_review, notice_id=@notice_id, agent_interface=@agent_interface, message_origin=@message_origin, while_answer_waits=@while_answer_waits, from_shipit=@from_shipit
  WHERE id = @id
`;

/**
 * The transcript fields that hold a card the user decides on, by their columns
 * (docs/324-scheduled-sessions plan.md → Cards: proposals and approvals). The
 * shared claim (`services/card-claim.ts`) updates a card through this map, and a
 * field added here does not compile until its outcome notice is registered
 * (`services/card-kinds.ts`).
 */
const DECISION_CARD_COLUMNS = {
  settingsProposal: "settings_proposal",
  scheduleProposal: "schedule_proposal",
  issueRuleProposal: "issue_rule_proposal",
  scheduleNotesAccess: "schedule_notes_access",
} as const satisfies { [F in keyof PersistedMessage]?: keyof MessageRow };

export type DecisionCardField = keyof typeof DECISION_CARD_COLUMNS;
export type DecisionCardOf<F extends DecisionCardField> = NonNullable<PersistedMessage[F]>;

function likeEscape(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** The id of a card about another session: it reaches a turn from outside and is not its agent's work. */
export function outsideCardId(message: PersistedMessage): string | undefined {
  return message.sessionReport?.cardId ?? message.childMerged?.cardId;
}

interface SavedTurnRow {
  /** Null when a finalized notice or consult row already stands for the message. */
  id: number | null;
  message: PersistedMessage;
}

interface SavedTurn {
  rows: SavedTurnRow[];
  revision: number;
}

/** Copies the arrays too: a running turn adds tool calls to its last group's array in place. */
function snapshotContent(message: PersistedMessage): PersistedMessage {
  const copy: Record<string, unknown> = { ...message };
  for (const key in copy) {
    const value = copy[key];
    if (Array.isArray(value)) copy[key] = value.slice();
  }
  return copy as unknown as PersistedMessage;
}

function sameItems(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** By reference: what a message or its arrays hold is replaced, never edited in place. */
function sameContent(a: PersistedMessage, b: PersistedMessage): boolean {
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  for (const key in right) {
    if (left[key] !== right[key] && key !== "inProgress" && !sameItems(left[key], right[key])) return false;
  }
  for (const key in left) {
    if (right[key] === undefined && left[key] !== undefined && key !== "inProgress") return false;
  }
  return true;
}

export class ChatHistoryManager {
  private db;
  private stmtInsert;
  private stmtUpdate;
  private stmtLoadAll;
  private stmtLoadBugReportRows;
  private stmtLoadDecisionCardRows;
  private stmtLoadRepoSessionProposalRows;
  private stmtLoadSessionMessageProposalRows;
  private stmtLoadSelfMergeWatchRows;
  private stmtLoadTimerRows;
  private stmtLoadPermissionRows;
  private stmtLoadById;
  private stmtLoadSubAgentCards;
  private stmtLoadByToolUseId;
  private stmtLoadAllPendingSubAgentCards;
  private stmtLoadLast;
  private stmtDeleteBySession;
  private stmtDeleteInProgress;
  private stmtHasInProgress;
  private stmtFinalizeInProgress;
  private stmtFinalizeConsultRows;
  private stmtLoadInProgressConsultRows;
  private stmtLoadInProgressOutsideCardRows;
  private stmtLoadFinalizedConsultRows;
  private stmtFinalizeRowById;
  private stmtDeleteRowById;
  private stmtDeleteExpiredSnapshots;
  private stmtDeleteInPlaceSnapshots;
  private stmtTranscriptRevision;
  private stmtInProgressSeq;
  private stmtSetInProgressSeq;
  // Sessions whose in-progress rows this process has written (docs/240-turn-survives-orchestrator-restart).
  private readonly inProgressWrittenHere = new Set<string>();
  // The rows of each running turn as last written, with the transcript revision of that write.
  private readonly savedTurnRows = new Map<string, SavedTurn>();

  constructor(dbManager: DatabaseManager) {
    this.db = dbManager.db;
    this.stmtInsert = this.db.prepare(INSERT_SQL);
    this.stmtUpdate = this.db.prepare(UPDATE_SQL);
    this.stmtLoadAll = this.db.prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY id");
    this.stmtLoadBugReportRows = this.db.prepare(
      "SELECT id, bug_report FROM messages WHERE session_id = ? AND bug_report IS NOT NULL ORDER BY id",
    );
    this.stmtLoadDecisionCardRows = new Map(
      Object.values(DECISION_CARD_COLUMNS).map((column) => [
        column,
        this.db.prepare(
          `SELECT id, ${column} AS card FROM messages WHERE session_id = ? AND ${column} IS NOT NULL ORDER BY id`,
        ),
      ]),
    );
    this.stmtLoadRepoSessionProposalRows = this.db.prepare(
      "SELECT id, repo_session_proposal FROM messages WHERE session_id = ? AND repo_session_proposal IS NOT NULL ORDER BY id",
    );
    this.stmtLoadSessionMessageProposalRows = this.db.prepare(
      "SELECT id, session_message_proposal FROM messages WHERE session_id = ? AND session_message_proposal IS NOT NULL ORDER BY id",
    );
    this.stmtLoadSelfMergeWatchRows = this.db.prepare(
      "SELECT * FROM messages WHERE session_id = ? AND self_merge_watch IS NOT NULL ORDER BY id",
    );
    this.stmtLoadTimerRows = this.db.prepare(
      "SELECT * FROM messages WHERE session_id = ? AND timer_card IS NOT NULL ORDER BY id",
    );
    this.stmtLoadPermissionRows = this.db.prepare(
      "SELECT id, permission_prompt FROM messages WHERE session_id = ? AND permission_prompt IS NOT NULL ORDER BY id",
    );
    this.stmtLoadById = this.db.prepare("SELECT * FROM messages WHERE id = ?");
    // Include in-progress rows: consults can finish before their owning turn.
    this.stmtLoadSubAgentCards = this.db.prepare(
      "SELECT sub_agent_consult FROM messages WHERE session_id = ? AND sub_agent_consult IS NOT NULL ORDER BY id",
    );
    // LIKE selects candidates; retireBackgroundSubagentResult checks their structure.
    this.stmtLoadByToolUseId = this.db.prepare(
      "SELECT * FROM messages WHERE session_id = ? AND tool_results IS NOT NULL "
      + "AND tool_use LIKE ? ESCAPE '\\' ORDER BY id",
    );
    this.stmtLoadAllPendingSubAgentCards = this.db.prepare(
      "SELECT session_id, sub_agent_consult FROM messages WHERE sub_agent_consult IS NOT NULL ORDER BY id",
    );
    // Post-turn commit metadata must not land on the next turn's transient rows.
    this.stmtLoadLast = this.db.prepare("SELECT * FROM messages WHERE session_id = ? AND in_progress = 0 ORDER BY id DESC LIMIT 1");
    this.stmtDeleteBySession = this.db.prepare("DELETE FROM messages WHERE session_id = ?");
    this.stmtDeleteInProgress = this.db.prepare("DELETE FROM messages WHERE session_id = ? AND in_progress = 1");
    this.stmtHasInProgress = this.db.prepare(
      "SELECT 1 FROM messages WHERE session_id = ? AND in_progress = 1 LIMIT 1",
    );
    this.stmtFinalizeInProgress = this.db.prepare("UPDATE messages SET in_progress = 0 WHERE session_id = ? AND in_progress = 1");
    this.stmtFinalizeConsultRows = this.db.prepare(
      "UPDATE messages SET in_progress = 0 WHERE session_id = ? AND in_progress = 1 AND sub_agent_consult IS NOT NULL",
    );
    this.stmtLoadInProgressConsultRows = this.db.prepare(
      "SELECT id, sub_agent_consult FROM messages WHERE session_id = ? AND in_progress = 1 AND sub_agent_consult IS NOT NULL ORDER BY id",
    );
    this.stmtLoadFinalizedConsultRows = this.db.prepare(
      "SELECT id, sub_agent_consult FROM messages WHERE session_id = ? AND in_progress = 0 AND sub_agent_consult IS NOT NULL ORDER BY id",
    );
    this.stmtLoadInProgressOutsideCardRows = this.db.prepare(
      "SELECT id, COALESCE(session_report, child_merged) AS card FROM messages WHERE session_id = ? AND in_progress = 1 AND (session_report IS NOT NULL OR child_merged IS NOT NULL)",
    );
    this.stmtFinalizeRowById = this.db.prepare("UPDATE messages SET in_progress = 0 WHERE id = ?");
    this.stmtDeleteRowById = this.db.prepare("DELETE FROM messages WHERE id = ?");
    this.stmtDeleteExpiredSnapshots = this.db.prepare("DELETE FROM rewind_snapshots WHERE expires_at_ms <= ?");
    this.stmtDeleteInPlaceSnapshots = this.db.prepare(
      "DELETE FROM rewind_snapshots WHERE session_id = ? AND action != 'fork'",
    );
    this.stmtTranscriptRevision = this.db.prepare(
      "SELECT revision FROM transcript_revisions WHERE session_id = ?",
    );
    this.stmtInProgressSeq = this.db.prepare(
      "SELECT in_progress_seq AS seq FROM transcript_revisions WHERE session_id = ?",
    );
    this.stmtSetInProgressSeq = this.db.prepare(
      "UPDATE transcript_revisions SET in_progress_seq = ? WHERE session_id = ?",
    );
  }

  /** SQL triggers advance the revision for every transcript write. */
  transcriptRevision(sessionId: string): number {
    const row = this.stmtTranscriptRevision.get(sessionId) as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  private toRow(sessionId: string, msg: PersistedMessage) {
    return {
      session_id: sessionId,
      role: msg.role,
      content: msg.text,
      tool_use: msg.toolUse ? JSON.stringify(msg.toolUse) : null,
      images: msg.images ? JSON.stringify(msg.images) : null,
      files: msg.files ? JSON.stringify(msg.files) : null,
      is_error: msg.isError ? 1 : 0,
      commit_hash: msg.commitHash ?? null,
      parent_commit_hash: msg.parentCommitHash ?? null,
      in_progress: msg.inProgress ? 1 : 0,
      tool_results: msg.toolResults ? JSON.stringify(msg.toolResults) : null,
      upload_paths: msg.uploadPaths ? JSON.stringify(msg.uploadPaths) : null,
      client_request_id: msg.clientRequestId ?? null,
      agent_message_id: msg.agentMessageId ?? null,
      turn_usage: null,
      subagent_events: msg.subagentEvents ? JSON.stringify(msg.subagentEvents) : null,
      rolled_back: msg.rolledBack ? 1 : 0,
      notice: msg.notice ? 1 : 0,
      notice_level: msg.noticeLevel ?? null,
      fork_child: msg.forkChild ? JSON.stringify(msg.forkChild) : null,
      code_rollback_hash: msg.codeRollbackHash ?? null,
      voice_note: msg.voiceNote ? JSON.stringify(msg.voiceNote) : null,
      bug_report: msg.bugReport ? JSON.stringify(msg.bugReport) : null,
      permission_prompt: msg.permissionPrompt ? JSON.stringify(msg.permissionPrompt) : null,
      egress_prompt: msg.egressPrompt ? JSON.stringify(msg.egressPrompt) : null,
      issue_write: msg.issueWrite ? JSON.stringify(msg.issueWrite) : null,
      issue_ref: msg.issueRef ? JSON.stringify(msg.issueRef) : null,
      compaction: msg.compaction ? JSON.stringify(msg.compaction) : null,
      sub_agent_consult: msg.subAgentConsult ? JSON.stringify(msg.subAgentConsult) : null,
      non_turn_failure: msg.nonTurnFailure ? JSON.stringify(msg.nonTurnFailure) : null,
      action_checklist: msg.actionChecklist ? JSON.stringify(msg.actionChecklist) : null,
      repo_session_proposal: msg.repoSessionProposal ? JSON.stringify(msg.repoSessionProposal) : null,
      session_message_proposal: msg.sessionMessageProposal ? JSON.stringify(msg.sessionMessageProposal) : null,
      present_inline: msg.presentInline ? JSON.stringify(msg.presentInline) : null,
      branch_auto_reset: msg.branchAutoReset ? JSON.stringify(msg.branchAutoReset) : null,
      session_renamed: msg.sessionRenamed ? JSON.stringify(msg.sessionRenamed) : null,
      session_settings_change: msg.sessionSettingsChange ? JSON.stringify(msg.sessionSettingsChange) : null,
      ssh_host_key: msg.sshHostKey ? JSON.stringify(msg.sshHostKey) : null,
      settings_proposal: msg.settingsProposal ? JSON.stringify(msg.settingsProposal) : null,
      schedule_proposal: msg.scheduleProposal ? JSON.stringify(msg.scheduleProposal) : null,
      issue_rule_proposal: msg.issueRuleProposal ? JSON.stringify(msg.issueRuleProposal) : null,
      schedule_notes_access: msg.scheduleNotesAccess ? JSON.stringify(msg.scheduleNotesAccess) : null,
      branch_synced: msg.branchSynced ? JSON.stringify(msg.branchSynced) : null,
      child_merged: msg.childMerged ? JSON.stringify(msg.childMerged) : null,
      self_merge_watch: msg.selfMergeWatch ? JSON.stringify(msg.selfMergeWatch) : null,
      timer_card: msg.timerCard ? JSON.stringify(msg.timerCard) : null,
      session_report: msg.sessionReport ? JSON.stringify(msg.sessionReport) : null,
      release_card: msg.releaseCard ? JSON.stringify(msg.releaseCard) : null,
      spawned_session: msg.spawnedSession ? JSON.stringify(msg.spawnedSession) : null,
      spawn_failed: msg.spawnFailed ? JSON.stringify(msg.spawnFailed) : null,
      agent_review: null,
      ai_review: msg.aiReview ? JSON.stringify(msg.aiReview) : null,
      user_review: msg.userReview ? JSON.stringify(msg.userReview) : null,
      notice_id: msg.noticeId ?? null,
      agent_interface: msg.agentInterface ? JSON.stringify(msg.agentInterface) : null,
      message_origin: msg.messageOrigin ? JSON.stringify(msg.messageOrigin) : null,
      while_answer_waits: msg.whileAnswerWaits ? 1 : 0,
      from_shipit: msg.fromShipIt ? 1 : 0,
    };
  }

  private fromRow(row: MessageRow): PersistedMessage {
    const msg: PersistedMessage = {
      role: row.role as PersistedMessage["role"],
      text: row.content,
    };
    if (row.tool_use) msg.toolUse = JSON.parse(row.tool_use) as PersistedMessage["toolUse"];
    if (row.images) msg.images = JSON.parse(row.images) as PersistedMessage["images"];
    if (row.files) msg.files = JSON.parse(row.files) as PersistedMessage["files"];
    if (row.is_error) msg.isError = true;
    if (row.tool_results) msg.toolResults = JSON.parse(row.tool_results) as PersistedMessage["toolResults"];
    if (row.in_progress) msg.inProgress = true;
    if (row.commit_hash) msg.commitHash = row.commit_hash;
    if (row.parent_commit_hash) msg.parentCommitHash = row.parent_commit_hash;
    if (row.upload_paths) msg.uploadPaths = JSON.parse(row.upload_paths) as string[];
    if (row.client_request_id) msg.clientRequestId = row.client_request_id;
    if (row.agent_message_id) msg.agentMessageId = row.agent_message_id;
    if (row.subagent_events) msg.subagentEvents = JSON.parse(row.subagent_events) as PersistedMessage["subagentEvents"];
    if (row.notice) msg.notice = true;
    if (row.notice_level === "info" || row.notice_level === "warn") msg.noticeLevel = row.notice_level;
    if (row.rolled_back) msg.rolledBack = true;
    if (row.fork_child) msg.forkChild = JSON.parse(row.fork_child) as PersistedMessage["forkChild"];
    if (row.code_rollback_hash) msg.codeRollbackHash = row.code_rollback_hash;
    if (row.voice_note) msg.voiceNote = JSON.parse(row.voice_note) as PersistedMessage["voiceNote"];
    if (row.bug_report) msg.bugReport = JSON.parse(row.bug_report) as PersistedBugReport;
    if (row.permission_prompt) msg.permissionPrompt = JSON.parse(row.permission_prompt) as PersistedPermissionRequest;
    if (row.egress_prompt) msg.egressPrompt = JSON.parse(row.egress_prompt) as PersistedEgressPrompt;
    if (row.issue_write) msg.issueWrite = JSON.parse(row.issue_write) as IssueWriteCard;
    if (row.issue_ref) msg.issueRef = JSON.parse(row.issue_ref) as IssueRefCard;
    if (row.compaction) msg.compaction = JSON.parse(row.compaction) as CompactionCard;
    if (row.sub_agent_consult) msg.subAgentConsult = JSON.parse(row.sub_agent_consult) as SubAgentConsultCard;
    if (row.non_turn_failure) msg.nonTurnFailure = JSON.parse(row.non_turn_failure) as NonTurnFailureCard;
    if (row.action_checklist) msg.actionChecklist = JSON.parse(row.action_checklist) as ActionChecklistCard;
    if (row.repo_session_proposal) msg.repoSessionProposal = JSON.parse(row.repo_session_proposal) as RepoSessionProposalCard;
    if (row.session_message_proposal) msg.sessionMessageProposal = JSON.parse(row.session_message_proposal) as SessionMessageProposalCard;
    if (row.present_inline) msg.presentInline = JSON.parse(row.present_inline) as PresentInlineCard;
    if (row.branch_auto_reset) msg.branchAutoReset = JSON.parse(row.branch_auto_reset) as BranchAutoResetCard;
    if (row.session_renamed) msg.sessionRenamed = JSON.parse(row.session_renamed) as SessionRenamedCard;
    if (row.session_settings_change) msg.sessionSettingsChange = JSON.parse(row.session_settings_change) as SessionSettingsChangeCard;
    if (row.ssh_host_key) msg.sshHostKey = JSON.parse(row.ssh_host_key) as SshHostKeyCard;
    if (row.settings_proposal) msg.settingsProposal = JSON.parse(row.settings_proposal) as SettingsProposalCard;
    if (row.schedule_proposal) msg.scheduleProposal = JSON.parse(row.schedule_proposal) as ScheduleProposalCard;
    if (row.issue_rule_proposal) msg.issueRuleProposal = JSON.parse(row.issue_rule_proposal) as IssueRuleProposalCard;
    if (row.schedule_notes_access) {
      msg.scheduleNotesAccess = JSON.parse(row.schedule_notes_access) as ScheduleNotesAccessCard;
    }
    if (row.branch_synced) msg.branchSynced = JSON.parse(row.branch_synced) as BranchSyncedCard;
    if (row.child_merged) msg.childMerged = JSON.parse(row.child_merged) as ChildMergedCard;
    if (row.self_merge_watch) msg.selfMergeWatch = JSON.parse(row.self_merge_watch) as SelfMergeWatchCard;
    if (row.timer_card) msg.timerCard = JSON.parse(row.timer_card) as TimerCard;
    if (row.session_report) msg.sessionReport = JSON.parse(row.session_report) as SessionReportCard;
    if (row.release_card) msg.releaseCard = JSON.parse(row.release_card) as ReleaseStatusSummary;
    if (row.spawned_session) msg.spawnedSession = JSON.parse(row.spawned_session) as PersistedMessage["spawnedSession"];
    if (row.spawn_failed) msg.spawnFailed = JSON.parse(row.spawn_failed) as PersistedMessage["spawnFailed"];
    if (row.ai_review) {
      msg.aiReview = JSON.parse(row.ai_review) as AiReviewCard;
    } else if (row.agent_review) {
      const legacy = JSON.parse(row.agent_review) as {
        reviewId: string;
        filePath: string;
        findingCount?: number;
        createdAt: string;
      };
      msg.aiReview = {
        reviewId: legacy.reviewId,
        filePath: legacy.filePath,
        markdown: "",
        reviewerLabel: "Reviewed earlier",
        legacy: true,
        findingCount: legacy.findingCount ?? 0,
        createdAt: legacy.createdAt,
      };
    }
    if (row.user_review) msg.userReview = JSON.parse(row.user_review) as PersistedMessage["userReview"];
    if (row.notice_id) msg.noticeId = row.notice_id;
    if (row.agent_interface) msg.agentInterface = JSON.parse(row.agent_interface) as PersistedMessage["agentInterface"];
    if (row.message_origin) msg.messageOrigin = JSON.parse(row.message_origin) as PersistedMessage["messageOrigin"];
    if (row.while_answer_waits) msg.whileAnswerWaits = true;
    if (row.from_shipit) msg.fromShipIt = true;
    return msg;
  }

  append(sessionId: string, message: PersistedMessage): number {
    const id = this.stmtInsert.run(this.toRow(sessionId, message)).lastInsertRowid as number;
    if (message.inProgress) this.inProgressWrittenHere.add(sessionId);
    return id;
  }

  load(sessionId: string): PersistedMessage[] {
    const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
    return rows.map((r) => this.fromRow(r));
  }

  /** Transcript order. `createdAt` is when the row was inserted: a chat rewind inserts the kept rows again. */
  listRowTimes(sessionId: string): { id: number; createdAt: string | null }[] {
    return this.db.prepare(
      "SELECT id, created_at AS createdAt FROM messages WHERE session_id = ? ORDER BY id",
    ).all(sessionId) as { id: number; createdAt: string | null }[];
  }

  loadRowById(sessionId: string, id: number): PersistedMessage | undefined {
    const row = this.db.prepare("SELECT * FROM messages WHERE session_id = ? AND id = ?").get(sessionId, id) as
      | MessageRow
      | undefined;
    return row ? this.fromRow(row) : undefined;
  }

  latestCompactionCard(sessionId: string): CompactionCard | undefined {
    const row = this.db.prepare(
      "SELECT compaction FROM messages WHERE session_id = ? AND compaction IS NOT NULL ORDER BY id DESC LIMIT 1",
    ).get(sessionId) as { compaction: string } | undefined;
    return row ? JSON.parse(row.compaction) as CompactionCard : undefined;
  }

  /** A user row with exactly this text that no rollback has marked. */
  hasUserMessage(sessionId: string, text: string): boolean {
    return this.db.prepare(
      "SELECT 1 FROM messages WHERE session_id = ? AND role = 'user' AND content = ? AND rolled_back = 0 LIMIT 1",
    ).get(sessionId, text) !== undefined;
  }

  loadLatestAssistantText(sessionId: string): string | undefined {
    const row = this.db.prepare(
      "SELECT content FROM messages WHERE session_id = ? AND role = 'assistant' AND content != '' AND notice = 0 ORDER BY id DESC LIMIT 1",
    ).get(sessionId) as { content: string } | undefined;
    return row?.content;
  }

  /** Updates the last finalized row and returns its id. */
  updateLastMessage(sessionId: string, update: Partial<PersistedMessage>): number | null {
    return this.db.transaction(() => {
      const lastRow = this.stmtLoadLast.get(sessionId) as MessageRow | undefined;
      if (!lastRow) return null;

      const last = this.fromRow(lastRow);
      Object.assign(last, update);
      const row = this.toRow(sessionId, last);
      this.stmtUpdate.run({ ...row, id: lastRow.id });
      return lastRow.id;
    })();
  }

  updateBugReportCard(
    sessionId: string,
    cardId: string,
    patch: Partial<PersistedBugReport>,
  ): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      for (const row of rows) {
        if (!row.bug_report) continue;
        const card = JSON.parse(row.bug_report) as PersistedBugReport;
        if (card.cardId !== cardId) continue;
        const merged: PersistedBugReport = { ...card, ...patch };
        const msg = this.fromRow(row);
        msg.bugReport = merged;
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  hasInProgress(sessionId: string): boolean {
    return this.stmtHasInProgress.get(sessionId) !== undefined;
  }

  loadInProgress(sessionId: string): PersistedMessage[] {
    const rows = this.db.prepare(
      "SELECT * FROM messages WHERE session_id = ? AND in_progress = 1 ORDER BY id",
    ).all(sessionId) as MessageRow[];
    return rows.map((r) => this.fromRow(r));
  }

  /** The last worker event that the in-progress rows hold, when their writer knew it. */
  inProgressSeq(sessionId: string): number | undefined {
    return (this.stmtInProgressSeq.get(sessionId) as { seq: number | null } | undefined)?.seq ?? undefined;
  }

  sessionsWithInProgressRows(): string[] {
    const rows = this.db.prepare("SELECT DISTINCT session_id FROM messages WHERE in_progress = 1").all() as {
      session_id: string;
    }[];
    return rows.map((r) => r.session_id);
  }

  getBugReportCard(sessionId: string, cardId: string): PersistedBugReport | undefined {
    for (const { card } of this.bugReportRows(sessionId)) {
      if (card.cardId === cardId) return card;
    }
    return undefined;
  }

  private bugReportRows(sessionId: string): { id: number; card: PersistedBugReport }[] {
    const rows = this.stmtLoadBugReportRows.all(sessionId) as { id: number; bug_report: string }[];
    const out: { id: number; card: PersistedBugReport }[] = [];
    for (const r of rows) {
      try {
        out.push({ id: r.id, card: JSON.parse(r.bug_report) as PersistedBugReport });
      } catch {
        console.error(`[chat-history] skipping unparseable bug_report on message ${r.id}`);
      }
    }
    return out;
  }

  /** Marks outcomes before prompt assembly: delivery is at most once, even if spawning fails. */
  consumeUnreportedBugOutcomes(sessionId: string): ResolvedBugReport[] {
    const pending = this.bugReportRows(sessionId).filter(
      (r): r is { id: number; card: ResolvedBugReport } =>
        !r.card.agentNotified && (r.card.phase === "filed" || r.card.phase === "dismissed"),
    );
    if (pending.length === 0) return [];

    return this.db.transaction(() => {
      const out: ResolvedBugReport[] = [];
      for (const { id, card } of pending) {
        const marked: ResolvedBugReport = { ...card, agentNotified: true };
        const row = this.stmtLoadById.get(id) as MessageRow | undefined;
        if (!row) continue;
        const msg = this.fromRow(row);
        msg.bugReport = marked;
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id });
        out.push(marked);
      }
      return out;
    })();
  }

  upsertReleaseCard(sessionId: string, card: ReleaseStatusSummary): void {
    this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      for (const row of rows) {
        if (!row.release_card) continue;
        const existing = JSON.parse(row.release_card) as ReleaseStatusSummary;
        if (existing.cardId !== card.cardId) continue;
        const msg = this.fromRow(row);
        msg.releaseCard = card;
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return;
      }
      this.append(sessionId, { role: "assistant", text: "", releaseCard: card });
    })();
  }

  /** Every session's release cards, each with the time of its last change. */
  listReleaseCards(): ReleaseStatusSummary[] {
    const rows = this.db.prepare(
      "SELECT session_id, release_card, created_at FROM messages WHERE release_card IS NOT NULL ORDER BY session_id, id",
    ).all() as { session_id: string; release_card: string; created_at: string }[];
    const out: ReleaseStatusSummary[] = [];
    for (const row of rows) {
      try {
        const card = JSON.parse(row.release_card) as ReleaseStatusSummary;
        // A fork's copied history keeps the cards of its source session.
        if (card.sessionId !== row.session_id) continue;
        // A card saved before `changedAt` existed has only the time of its row.
        out.push({ ...card, changedAt: card.changedAt ?? Date.parse(`${row.created_at.replace(" ", "T")}Z`) });
      } catch {
        // Skip corrupt cards.
      }
    }
    return out;
  }

  updateEgressPromptCard(
    sessionId: string,
    cardId: string,
    patch: Partial<PersistedEgressPrompt>,
  ): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      for (const row of rows) {
        if (!row.egress_prompt) continue;
        const card = JSON.parse(row.egress_prompt) as PersistedEgressPrompt;
        if (card.cardId !== cardId) continue;
        const merged: PersistedEgressPrompt = { ...card, ...patch };
        const msg = this.fromRow(row);
        msg.egressPrompt = merged;
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  /** The message id and stored card for one decision card, or null when this session has none by that id. */
  private findDecisionCard<F extends DecisionCardField>(
    field: F,
    sessionId: string,
    cardId: string,
  ): { id: number; card: DecisionCardOf<F> } | null {
    const column = DECISION_CARD_COLUMNS[field];
    const stmt = this.stmtLoadDecisionCardRows.get(column);
    if (!stmt) return null;
    for (const row of stmt.all(sessionId) as { id: number; card: string }[]) {
      try {
        const card = JSON.parse(row.card) as DecisionCardOf<F>;
        if (card.cardId === cardId) return { id: row.id, card };
      } catch {
        console.error(`[chat-history] skipping unparseable ${column} on message ${row.id}`);
      }
    }
    return null;
  }

  getDecisionCard<F extends DecisionCardField>(
    field: F,
    sessionId: string,
    cardId: string,
  ): DecisionCardOf<F> | undefined {
    return this.findDecisionCard(field, sessionId, cardId)?.card;
  }

  /** Returns the merged card, so a caller emits exactly what it stored. */
  updateDecisionCard<F extends DecisionCardField>(
    field: F,
    sessionId: string,
    cardId: string,
    patch: Partial<DecisionCardOf<F>>,
  ): DecisionCardOf<F> | null {
    return this.db.transaction(() => {
      const found = this.findDecisionCard(field, sessionId, cardId);
      const row = found ? this.stmtLoadById.get(found.id) as MessageRow | undefined : undefined;
      if (!found || !row) return null;
      const merged: DecisionCardOf<F> = { ...found.card, ...patch };
      const msg: PersistedMessage = { ...this.fromRow(row), [field]: merged };
      this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
      return merged;
    })();
  }

  getSettingsProposalCard(sessionId: string, cardId: string): SettingsProposalCard | undefined {
    return this.getDecisionCard("settingsProposal", sessionId, cardId);
  }

  /** Whether a card waits for the user. The same rule as the browser's, in `useCompactConversation.ts`. */
  hasCardThatNeedsUser(sessionId: string): boolean {
    const phase = (column: string, ...waiting: string[]): string =>
      `json_extract(${column}, '$.phase') IN (${waiting.map((p) => `'${p}'`).join(", ")})`;
    const unsettled = (column: string): string =>
      `(${column} IS NOT NULL AND COALESCE(json_extract(${column}, '$.state'), '') NOT IN ('started', 'delivered', 'declined'))`;
    const waits = [
      phase("bug_report", "draft", "failed"),
      ...["permission_prompt", "egress_prompt", "settings_proposal", "schedule_proposal", "issue_rule_proposal",
        "schedule_notes_access"].map((column) => phase(column, "pending")),
      unsettled("repo_session_proposal"),
      unsettled("session_message_proposal"),
      phase("release_card", "proposed"),
    ];
    return this.db.prepare(`SELECT 1 FROM messages WHERE session_id = ? AND (${waits.join(" OR ")}) LIMIT 1`)
      .get(sessionId) !== undefined;
  }

  pendingPermissionRequestIds(sessionId: string): string[] {
    const rows = this.stmtLoadPermissionRows.all(sessionId) as { id: number; permission_prompt: string }[];
    const ids: string[] = [];
    for (const row of rows) {
      try {
        const card = JSON.parse(row.permission_prompt) as PersistedPermissionRequest;
        if (card.phase === "pending") ids.push(card.requestId);
      } catch {
        console.error(`[chat-history] skipping unparseable permission_prompt on message ${row.id}`);
      }
    }
    return ids;
  }

  updatePermissionCard(
    sessionId: string,
    requestId: string,
    patch: Partial<PersistedPermissionRequest>,
  ): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      for (const row of rows) {
        if (!row.permission_prompt) continue;
        const card = JSON.parse(row.permission_prompt) as PersistedPermissionRequest;
        if (card.requestId !== requestId) continue;
        const merged: PersistedPermissionRequest = { ...card, ...patch };
        const msg = this.fromRow(row);
        msg.permissionPrompt = merged;
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  retireBackgroundSubagentResult(
    sessionId: string,
    completion: BackgroundSubagentCompletion,
    built: RetiredSubagentResult,
  ): RetiredSubagentHit | null {
    const pattern = `%${likeEscape(JSON.stringify(completion.toolUseId))}%`;
    return this.db.transaction(() => {
      const rows = this.stmtLoadByToolUseId.all(sessionId, pattern) as MessageRow[];
      for (const row of rows) {
        const msg = this.fromRow(row);
        const hit = retireBackgroundSubagentResult(msg, completion, built);
        if (!hit) continue;
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return hit;
      }
      return null;
    })();
  }

  listSubAgentConsultCards(sessionId: string): SubAgentConsultCard[] {
    const rows = this.stmtLoadSubAgentCards.all(sessionId) as { sub_agent_consult: string }[];
    const out: SubAgentConsultCard[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.sub_agent_consult) as SubAgentConsultCard);
      } catch {
        // One corrupt card must not block other results.
      }
    }
    return out;
  }

  listPendingSubAgentConsultCards(): { sessionId: string; card: SubAgentConsultCard }[] {
    const rows = this.stmtLoadAllPendingSubAgentCards.all() as {
      session_id: string;
      sub_agent_consult: string;
    }[];
    const out: { sessionId: string; card: SubAgentConsultCard }[] = [];
    for (const row of rows) {
      try {
        const card = JSON.parse(row.sub_agent_consult) as SubAgentConsultCard;
        if (card.status === "pending") out.push({ sessionId: row.session_id, card });
      } catch {
        // Skip corrupt cards.
      }
    }
    return out;
  }

  updateSubAgentConsultCard(
    sessionId: string,
    cardId: string,
    patch: Partial<SubAgentConsultCard>,
    opts?: { finalize?: boolean },
  ): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      for (const row of rows) {
        if (!row.sub_agent_consult) continue;
        const card = JSON.parse(row.sub_agent_consult) as SubAgentConsultCard;
        if (card.cardId !== cardId) continue;
        const msg = this.fromRow(row);
        msg.subAgentConsult = { ...card, ...patch };
        if (opts?.finalize) msg.inProgress = false;
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  updateNonTurnFailureCard(
    sessionId: string,
    cardId: string,
    patch: Partial<NonTurnFailureCard>,
  ): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      for (const row of rows) {
        if (!row.non_turn_failure) continue;
        const card = JSON.parse(row.non_turn_failure) as NonTurnFailureCard;
        if (card.cardId !== cardId) continue;
        const msg = this.fromRow(row);
        msg.nonTurnFailure = { ...card, ...patch };
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  findIssueWriteCard(sessionId: string, cardId: string): IssueWriteCard | null {
    const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
    for (const row of rows) {
      if (!row.issue_write) continue;
      const card = JSON.parse(row.issue_write) as IssueWriteCard;
      if (card.cardId === cardId) return card;
    }
    return null;
  }

  updateIssueWriteCard(
    sessionId: string,
    cardId: string,
    patch: Partial<IssueWriteCard>,
  ): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      for (const row of rows) {
        if (!row.issue_write) continue;
        const card = JSON.parse(row.issue_write) as IssueWriteCard;
        if (card.cardId !== cardId) continue;
        const merged: IssueWriteCard = { ...card, ...patch };
        const msg = this.fromRow(row);
        msg.issueWrite = merged;
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  findRepoSessionProposalCard(sessionId: string, cardId: string): RepoSessionProposalCard | null {
    const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
    for (const row of rows) {
      if (!row.repo_session_proposal) continue;
      const card = JSON.parse(row.repo_session_proposal) as RepoSessionProposalCard;
      if (card.cardId === cardId) return card;
    }
    return null;
  }

  /** Read on every turn's prompt assembly, so it loads only the rows that carry one. */
  listRepoSessionProposalCards(sessionId: string): RepoSessionProposalCard[] {
    const rows = this.stmtLoadRepoSessionProposalRows.all(sessionId) as {
      id: number;
      repo_session_proposal: string;
    }[];
    const out: RepoSessionProposalCard[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.repo_session_proposal) as RepoSessionProposalCard);
      } catch {
        console.error(`[chat-history] skipping unparseable repo_session_proposal on message ${row.id}`);
      }
    }
    return out;
  }

  updateRepoSessionProposalCard(
    sessionId: string,
    cardId: string,
    patch: Partial<RepoSessionProposalCard>,
  ): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      for (const row of rows) {
        if (!row.repo_session_proposal) continue;
        const card = JSON.parse(row.repo_session_proposal) as RepoSessionProposalCard;
        if (card.cardId !== cardId) continue;
        const msg = this.fromRow(row);
        msg.repoSessionProposal = { ...card, ...patch };
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  findSessionMessageProposalCard(sessionId: string, cardId: string): SessionMessageProposalCard | null {
    const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
    for (const row of rows) {
      if (!row.session_message_proposal) continue;
      const card = JSON.parse(row.session_message_proposal) as SessionMessageProposalCard;
      if (card.cardId === cardId) return card;
    }
    return null;
  }

  /** Read on every turn's prompt assembly, so it loads only the rows that carry one. */
  listSessionMessageProposalCards(sessionId: string): SessionMessageProposalCard[] {
    const rows = this.stmtLoadSessionMessageProposalRows.all(sessionId) as {
      id: number;
      session_message_proposal: string;
    }[];
    const out: SessionMessageProposalCard[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.session_message_proposal) as SessionMessageProposalCard);
      } catch {
        console.error(`[chat-history] skipping unparseable session_message_proposal on message ${row.id}`);
      }
    }
    return out;
  }

  updateSessionMessageProposalCard(
    sessionId: string,
    cardId: string,
    patch: Partial<SessionMessageProposalCard>,
  ): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      for (const row of rows) {
        if (!row.session_message_proposal) continue;
        const card = JSON.parse(row.session_message_proposal) as SessionMessageProposalCard;
        if (card.cardId !== cardId) continue;
        const msg = this.fromRow(row);
        msg.sessionMessageProposal = { ...card, ...patch };
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  /** The arm card of one arming; a session keeps the cards of its earlier watches too. */
  findSelfMergeWatchCard(sessionId: string, watchId: string): SelfMergeWatchCard | null {
    const rows = this.stmtLoadSelfMergeWatchRows.all(sessionId) as MessageRow[];
    for (const row of rows) {
      const card = JSON.parse(row.self_merge_watch!) as SelfMergeWatchCard;
      if (card.watchId === watchId) return card;
    }
    return null;
  }

  updateSelfMergeWatchCard(
    sessionId: string,
    watchId: string,
    patch: Partial<SelfMergeWatchCard>,
  ): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadSelfMergeWatchRows.all(sessionId) as MessageRow[];
      for (const row of rows) {
        const card = JSON.parse(row.self_merge_watch!) as SelfMergeWatchCard;
        if (card.watchId !== watchId) continue;
        const msg = this.fromRow(row);
        msg.selfMergeWatch = { ...card, ...patch };
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  findTimerCard(sessionId: string, timerId: string): TimerCard | null {
    const rows = this.stmtLoadTimerRows.all(sessionId) as MessageRow[];
    for (const row of rows) {
      const card = JSON.parse(row.timer_card!) as TimerCard;
      if (card.timerId === timerId) return card;
    }
    return null;
  }

  updateTimerCard(sessionId: string, timerId: string, patch: Partial<TimerCard>): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadTimerRows.all(sessionId) as MessageRow[];
      for (const row of rows) {
        const card = JSON.parse(row.timer_card!) as TimerCard;
        if (card.timerId !== timerId) continue;
        const msg = this.fromRow(row);
        msg.timerCard = { ...card, ...patch };
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  findActionChecklistCard(sessionId: string, cardId: string): ActionChecklistCard | null {
    const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
    for (const row of rows) {
      if (!row.action_checklist) continue;
      const card = JSON.parse(row.action_checklist) as ActionChecklistCard;
      if (card.cardId === cardId) return card;
    }
    return null;
  }

  updateActionChecklistCard(
    sessionId: string,
    cardId: string,
    patch: Partial<ActionChecklistCard>,
  ): boolean {
    return this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      for (const row of rows) {
        if (!row.action_checklist) continue;
        const card = JSON.parse(row.action_checklist) as ActionChecklistCard;
        if (card.cardId !== cardId) continue;
        const msg = this.fromRow(row);
        msg.actionChecklist = { ...card, ...patch };
        this.stmtUpdate.run({ ...this.toRow(sessionId, msg), id: row.id });
        return true;
      }
      return false;
    })();
  }

  indexOfMessageId(sessionId: string, id: number): number {
    const ids = this.db.prepare("SELECT id FROM messages WHERE session_id = ? ORDER BY id").all(sessionId) as { id: number }[];
    return ids.findIndex((r) => r.id === id);
  }

  saveMessages(sessionId: string, messages: PersistedMessage[]): void {
    this.db.transaction(() => {
      this.stmtDeleteBySession.run(sessionId);
      for (const msg of messages) {
        this.stmtInsert.run(this.toRow(sessionId, msg));
      }
    })();
    if (messages.some((m) => m.inProgress)) this.inProgressWrittenHere.add(sessionId);
  }

  markRolledBackFromIndex(sessionId: string, gapPosition: number, codeRollbackHash: string): number[] {
    return this.db.transaction(() => {
      const rows = this.stmtLoadAll.all(sessionId) as MessageRow[];
      const targetRows = rows.slice(gapPosition);
      if (targetRows.length === 0) return [];

      const firstId = targetRows[0].id;
      this.db.prepare(`
        UPDATE messages
           SET rolled_back = 1,
               code_rollback_hash = CASE WHEN id = ? THEN ? ELSE code_rollback_hash END
         WHERE session_id = ? AND id >= ?
      `).run(firstId, codeRollbackHash, sessionId, firstId);
      return targetRows.map((r) => r.id);
    })();
  }

  /** docs/007 req 5 — the CLI echoed the turn's prompt; a retry's echo replaces an earlier one. */
  recordUserMessageAgentId(sessionId: string, messageId: number, agentMessageId: string): void {
    this.db.prepare(
      "UPDATE messages SET agent_message_id = ? WHERE session_id = ? AND id = ? AND role = 'user'",
    ).run(agentMessageId, sessionId, messageId);
  }

  clearRolledBack(sessionId: string, messageIds: number[]): void {
    if (messageIds.length === 0) return;
    const placeholders = messageIds.map(() => "?").join(",");
    this.db.prepare(`
      UPDATE messages
         SET rolled_back = 0,
             code_rollback_hash = NULL
       WHERE session_id = ? AND id IN (${placeholders})
    `).run(sessionId, ...messageIds);
  }

  deleteMessageById(sessionId: string, messageId: number): boolean {
    const result = this.db.prepare("DELETE FROM messages WHERE session_id = ? AND id = ?").run(sessionId, messageId);
    return result.changes > 0;
  }

  /** The session's one warning row with this id: replaced by `text`, or removed without one. */
  setNotice(sessionId: string, noticeId: string, text: string | null): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM messages WHERE session_id = ? AND notice_id = ?").run(sessionId, noticeId);
      if (text) this.append(sessionId, { role: "assistant", text, notice: true, noticeLevel: "warn", noticeId });
    })();
  }

  createRewindSnapshot(sessionId: string, payload: RewindSnapshotPayload, now = Date.now()): RewindSnapshotInfo {
    const expiresAt = now + REWIND_SNAPSHOT_TTL_MS;
    const id = crypto.randomUUID();
    this.db.prepare(`
      INSERT INTO rewind_snapshots (id, session_id, action, payload_json, created_at_ms, expires_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, sessionId, payload.action, JSON.stringify(payload), now, expiresAt);
    return { id, sessionId, action: payload.action, expiresAt };
  }

  latestRewindSnapshot(sessionId: string, now = Date.now()): RewindSnapshotInfo | null {
    this.stmtDeleteExpiredSnapshots.run(now);
    const row = this.db.prepare(`
      SELECT * FROM rewind_snapshots
       WHERE session_id = ? AND expires_at_ms > ?
       ORDER BY created_at_ms DESC
       LIMIT 1
    `).get(sessionId, now) as RewindSnapshotRow | undefined;
    return row ? { id: row.id, sessionId: row.session_id, action: row.action, expiresAt: row.expires_at_ms } : null;
  }

  consumeRewindSnapshot(sessionId: string, snapshotId?: string, now = Date.now()): RewindSnapshotPayload | null {
    this.stmtDeleteExpiredSnapshots.run(now);
    const row = this.db.prepare(`
      SELECT * FROM rewind_snapshots
       WHERE session_id = ? AND expires_at_ms > ? ${snapshotId ? "AND id = ?" : ""}
       ORDER BY created_at_ms DESC
       LIMIT 1
    `).get(...(snapshotId ? [sessionId, now, snapshotId] : [sessionId, now])) as RewindSnapshotRow | undefined;
    if (!row) return null;
    this.db.prepare("DELETE FROM rewind_snapshots WHERE id = ?").run(row.id);
    return JSON.parse(row.payload_json) as RewindSnapshotPayload;
  }

  /**
   * planning#637 — a turn that starts is in no earlier snapshot, so undoing that rewind would
   * remove the turn. A fork's undo leaves the parent's transcript and tree alone, so it stays.
   */
  retireInPlaceRewindSnapshots(sessionId: string): void {
    this.stmtDeleteInPlaceSnapshots.run(sessionId);
  }

  /**
   * Make `messages` the turn's saved rows. Writes only what differs from the last call, so a long
   * turn costs one row per tool result (docs/191-card-persist-on-emit). `workerSeq` is the last
   * worker event they hold.
   */
  replaceInProgress(sessionId: string, messages: PersistedMessage[], workerSeq?: number): void {
    const saved = this.savedTurnRows.get(sessionId);
    // A save that throws leaves nothing to compare with, so the next one rewrites the turn.
    this.savedTurnRows.delete(sessionId);
    const written = this.db.transaction(() => {
      const rows = this.updateChangedTurnRows(sessionId, messages, saved) ?? this.rewriteTurnRows(sessionId, messages);
      this.stmtSetInProgressSeq.run(workerSeq ?? null, sessionId);
      return { rows, revision: this.transcriptRevision(sessionId) };
    })();
    // Only now: after a failed save, the in-progress rows are still those of an earlier process.
    this.inProgressWrittenHere.add(sessionId);
    // An outer transaction could still roll these rows back.
    if (this.db.inTransaction) return;
    if (messages.length > 0 && messages.every((m) => m.inProgress)) this.savedTurnRows.set(sessionId, written);
  }

  /** Null, with nothing written, when only a full rewrite gives the right rows. */
  private updateChangedTurnRows(
    sessionId: string,
    messages: PersistedMessage[],
    saved: SavedTurn | undefined,
  ): SavedTurnRow[] | null {
    // Any other write to the transcript can have changed these rows, or put one after them.
    if (saved?.revision !== this.transcriptRevision(sessionId)) return null;

    const unchanged = saved.rows.map((row, i) => i < messages.length && sameContent(row.message, messages[i]));
    // The full rewrite decides what a consult or a notice that moved, left or changed does to its other row.
    const needsRewrite = saved.rows.some(({ id, message }, i) => {
      if (unchanged[i]) return false;
      const next = messages.at(i);
      return id === null
        || message.subAgentConsult?.cardId !== next?.subAgentConsult?.cardId
        || outsideCardId(message) !== (next && outsideCardId(next))
        || message.noticeId !== next?.noticeId;
    });
    if (needsRewrite) return null;

    const insert = this.turnRowInserter(sessionId);
    const rows = messages.map((message, i): SavedTurnRow => {
      if (i >= saved.rows.length) return insert(message);
      const row = saved.rows[i];
      if (!unchanged[i]) {
        this.stmtUpdate.run({ ...this.toRow(sessionId, message), id: row.id });
        return { id: row.id, message: snapshotContent(message) };
      }
      if (!message.inProgress && row.id !== null) this.stmtFinalizeRowById.run(row.id);
      return row;
    });
    for (const row of saved.rows.slice(messages.length)) this.stmtDeleteRowById.run(row.id);
    return rows;
  }

  /** Preserve consults absent from the rebuild; deduplicate finalized notices and consults. */
  private rewriteTurnRows(sessionId: string, messages: PersistedMessage[]): SavedTurnRow[] {
    const batchCardIds = new Set<string>();
    for (const msg of messages) {
      if (msg.subAgentConsult) batchCardIds.add(msg.subAgentConsult.cardId);
    }
    this.preserveOrphanedConsultRows(sessionId, batchCardIds);
    this.preserveOrphanedOutsideCardRows(sessionId, messages);

    this.stmtDeleteInProgress.run(sessionId);
    return messages.map(this.turnRowInserter(sessionId));
  }

  private turnRowInserter(sessionId: string): (msg: PersistedMessage) => SavedTurnRow {
    let finalizedNoticeIds: Set<string> | null = null;
    let finalizedConsults: Map<string, { id: number; card: SubAgentConsultCard }> | null = null;
    return (msg) => {
      const message = snapshotContent(msg);
      if (msg.noticeId) {
        finalizedNoticeIds ??= new Set(
          (this.db.prepare(
            "SELECT notice_id FROM messages WHERE session_id = ? AND notice_id IS NOT NULL AND in_progress = 0",
          ).all(sessionId) as { notice_id: string }[]).map((r) => r.notice_id),
        );
        if (finalizedNoticeIds.has(msg.noticeId)) return { id: null, message };
      }
      if (msg.subAgentConsult) {
        finalizedConsults ??= this.loadFinalizedConsultRows(sessionId);
        const existing = finalizedConsults.get(msg.subAgentConsult.cardId);
        if (existing) {
          if (existing.card.status !== "pending" && msg.subAgentConsult.status === "pending") {
            // A stale snapshot must not replace a completed result.
            return { id: null, message };
          }
          // Reinsert at the batch position so a fixed row id cannot reorder the card.
          this.stmtDeleteRowById.run(existing.id);
          finalizedConsults.delete(msg.subAgentConsult.cardId);
        }
      }
      return { id: this.stmtInsert.run(this.toRow(sessionId, msg)).lastInsertRowid as number, message };
    };
  }

  /** Finalize only cards absent from the batch; the rebuild restores the others in order. */
  private preserveOrphanedConsultRows(sessionId: string, batchCardIds: Set<string>): void {
    if (batchCardIds.size === 0) {
      this.stmtFinalizeConsultRows.run(sessionId);
      return;
    }
    const rows = this.stmtLoadInProgressConsultRows.all(sessionId) as {
      id: number;
      sub_agent_consult: string;
    }[];
    for (const row of rows) {
      let cardId: string | null = null;
      try {
        cardId = (JSON.parse(row.sub_agent_consult) as SubAgentConsultCard).cardId;
      } catch {
        // Preserve corrupt cards as evidence of the consult.
      }
      if (cardId !== null && batchCardIds.has(cardId)) continue;
      this.stmtFinalizeRowById.run(row.id);
    }
  }

  /** A turn can end without final rows (a Kill, for one); a card about another session must outlive it. */
  private preserveOrphanedOutsideCardRows(sessionId: string, messages: PersistedMessage[]): void {
    const rows = this.stmtLoadInProgressOutsideCardRows.all(sessionId) as { id: number; card: string }[];
    if (rows.length === 0) return;
    const rebuilt = new Set(messages.map(outsideCardId));
    for (const row of rows) {
      if (!rebuilt.has((JSON.parse(row.card) as { cardId: string }).cardId)) this.stmtFinalizeRowById.run(row.id);
    }
  }

  private loadFinalizedConsultRows(sessionId: string): Map<string, { id: number; card: SubAgentConsultCard }> {
    const rows = this.stmtLoadFinalizedConsultRows.all(sessionId) as {
      id: number;
      sub_agent_consult: string;
    }[];
    const out = new Map<string, { id: number; card: SubAgentConsultCard }>();
    for (const row of rows) {
      try {
        const card = JSON.parse(row.sub_agent_consult) as SubAgentConsultCard;
        out.set(card.cardId, { id: row.id, card });
      } catch {
        // A corrupt card cannot match by cardId.
      }
    }
    return out;
  }

  finalizeInProgress(sessionId: string): void {
    this.savedTurnRows.delete(sessionId);
    this.stmtFinalizeInProgress.run(sessionId);
  }

  // Only rows an earlier orchestrator process left: once this process writes a session's
  // in-progress rows, they belong to a turn here, and replaceInProgress replaces them whole.
  finalizeInheritedInProgress(sessionId: string): void {
    if (this.inProgressWrittenHere.has(sessionId)) return;
    this.stmtFinalizeInProgress.run(sessionId);
  }

  /**
   * docs/357-interrupted-turn-notice — keeps the inherited rows of a turn that a restart cut off
   * and adds a warning after them; `alongside` writes in the same transaction. False when there
   * was nothing inherited to close, so a second call adds no second notice.
   */
  closeInterruptedTurn(sessionId: string, notice: string, alongside?: () => void): boolean {
    if (this.inProgressWrittenHere.has(sessionId)) return false;
    return this.db.transaction(() => {
      if (this.stmtHasInProgress.get(sessionId) === undefined) return false;
      this.stmtFinalizeInProgress.run(sessionId);
      this.append(sessionId, {
        role: "assistant", text: notice, notice: true, noticeLevel: "warn", noticeId: `notice-${crypto.randomUUID()}`,
      });
      alongside?.();
      return true;
    })();
  }

  delete(sessionId: string): boolean {
    this.savedTurnRows.delete(sessionId);
    const result = this.stmtDeleteBySession.run(sessionId);
    return result.changes > 0;
  }
}

/** Called where a turn starts. It never stops the turn, and a hand-made test fake may lack the method. */
export function retireRewindUndo(
  chatHistoryManager: { retireInPlaceRewindSnapshots?(sessionId: string): void },
  sessionId: string,
): void {
  try {
    chatHistoryManager.retireInPlaceRewindSnapshots?.(sessionId);
  } catch (err) {
    console.error(`[rewind] retiring the undo for ${sessionId} failed:`, err);
  }
}
