import type { WsServerMessage } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { Handler, HandlerContext, QueuedMessageStash } from "./types.js";

import { handleAgentEvent } from "./agent-event.js";
import { handleTurnSnapshot } from "./turn-snapshot.js";
import { handleAgentInterrupted } from "./agent-interrupted.js";
import { handleActionChecklistCard } from "./action-checklist-card.js";
import { handleActionChecklistUpdate } from "./action-checklist-update.js";
import {
  handleRepoSessionProposalCard,
  handleRepoSessionProposalUpdate,
} from "./repo-session-proposal.js";
import {
  handleSessionMessageProposalCard,
  handleSessionMessageProposalUpdate,
} from "./session-message-proposal.js";
import { handlePresentInlineCard } from "./present-inline-card.js";
import { handleBranchAutoResetCard } from "./branch-auto-reset-card.js";
import { handleSessionRenamedCard } from "./session-renamed-card.js";
import { handleSessionSettingsChangeCard } from "./session-settings-change-card.js";
import { handleSshHostKeyCard } from "./ssh-host-key-card.js";
import { handleSettingsProposalCard, handleSettingsProposalUpdate } from "./settings-proposal-card.js";
import { handleIssueRuleProposalCard, handleIssueRuleProposalUpdate } from "./issue-rule-proposal-card.js";
import { handleScheduleProposalCard, handleScheduleProposalUpdate } from "./schedule-proposal-card.js";
import { handleScheduleNotesAccessCard, handleScheduleNotesAccessUpdate } from "./schedule-notes-access-card.js";
import { handleBranchSyncedCard } from "./branch-synced-card.js";
import { handleAuthRequired } from "./auth-required.js";
import { handleAutoResolveResult } from "./auto-resolve-result.js";
import { handleAutoResolveStarted } from "./auto-resolve-started.js";
import { handleBackgroundTasks } from "./background-tasks.js";
import { handleBugReportCard } from "./bug-report-card.js";
import { handleBugReportFailed } from "./bug-report-failed.js";
import { handleBugReportFiled } from "./bug-report-filed.js";
import { handleBugReportDismissed } from "./bug-report-dismissed.js";
import { handleEgressPromptCard, handleEgressPromptResolved } from "./egress-card.js";
import { handlePermissionRequestCard } from "./permission-request-card.js";
import { handlePermissionResolved } from "./permission-resolved.js";
import { handleCommitLinked } from "./commit-linked.js";
import { handleCompactionCard } from "./compaction-card.js";
import { handleCompactionStatus } from "./compaction-status.js";
import { handleComposeError } from "./compose-error.js";
import { handleComposeNotConfigured } from "./compose-not-configured.js";
import { handleContainerRestarting } from "./container-restarting.js";
import { handleError } from "./error.js";
import { handleFileTree } from "./file-tree.js";
import { handleFilesChanged } from "./files-changed.js";
import { handlePluginReposUpdated } from "./plugin-repos-updated.js";
import { handleFullResetComplete } from "./full-reset-complete.js";
import { handleForkBreadcrumb } from "./fork-breadcrumb.js";
import { handleGithubStatus } from "./github-status.js";
import { handleGitCommitted } from "./git-committed.js";
import { handleGitIdentityRequired } from "./git-identity-required.js";
import { handleGitLog } from "./git-log.js";
import { handleGitPushRejected } from "./git-push-rejected.js";
import { handleGlobalSettings } from "./global-settings.js";
import { handleInstallLog } from "./install-log.js";
import { handleIssueWriteCard } from "./issue-write-card.js";
import { handleIssueWriteUpdate } from "./issue-write-update.js";
import { handleIssueRefCard } from "./issue-ref-card.js";
import { handleInstallStatus } from "./install-status.js";
import { handleLogAppend } from "./log-append.js";
import { handleLogSnapshot } from "./log-snapshot.js";
import { handleMcpServerStatus } from "./mcp-server-status.js";
import { handleMessageQueued } from "./message-queued.js";
import { handleMessageSteered } from "./message-steered.js";
import { handleModelInfo } from "./model-info.js";
import { handleModelSelectionChanged } from "./model-selection-changed.js";
import { handlePrLifecycleUpdate } from "./pr-lifecycle-update.js";
import { handlePrNotableFiles } from "./pr-notable-files.js";
import { handleSessionPrStatus } from "./session-pr-status.js";
import { handleResetEligible } from "./reset-eligible.js";
import { handlePresentCleared } from "./present-cleared.js";
import { handlePresentContent } from "./present-content.js";
import { handlePresentState } from "./present-state.js";
import { handlePreviewStatus } from "./preview-status.js";
import { handleQueueUpdated } from "./queue-updated.js";
import { handleRebaseAborted } from "./rebase-aborted.js";
import { handleRebaseComplete } from "./rebase-complete.js";
import { handleRebaseConflicts } from "./rebase-conflicts.js";
import { handleRebaseStarted } from "./rebase-started.js";
import { handleReleaseCard } from "./release-card.js";
import { handleRewindComplete } from "./rewind-complete.js";
import { handleRewindPreview } from "./rewind-preview.js";
import { handleRewindRestored } from "./rewind-restored.js";
import { handleRewindSnapshotAvailable } from "./rewind-snapshot-available.js";
import { handleSecretBlockStatus } from "./secret-block-status.js";
import { handleSessionDetails } from "./session-details.js";
import { handleSecretsStatus } from "./secrets-status.js";
import { handleServiceList } from "./service-list.js";
import { handleServiceStatus } from "./service-status.js";
import { handleSessionForked } from "./session-forked.js";
import { handleSessionMemoryExhausted } from "./session-memory-exhausted.js";
import { handleSessionSpawnFailed } from "./session-spawn-failed.js";
import { handleSessionSpawned } from "./session-spawned.js";
import { handleChildMergedCard } from "./child-merged.js";
import { handleSelfMergeWatchCard } from "./self-merge-watch.js";
import { handleArmedItems, handleTimerCard } from "./armed.js";
import { handleSessionReportCard } from "./session-report.js";
import { handleNonTurnFailureCard, handleNonTurnFailureDismissed } from "./non-turn-failure.js";
import { handleSessionStarted } from "./session-started.js";
import { handleSessionStatus } from "./session-status.js";
import { handleSessionContainerFreshness } from "./session-container-freshness.js";
import { handleSubAgentConsultCard } from "./sub-agent-consult-card.js";
import { handleSubAgentSpawn } from "./sub-agent-spawn.js";
import { handleSubagentReportUpdate } from "./subagent-report-update.js";
import { handleSystemNotice } from "./system-notice.js";
import { handleSystemUserMessage } from "./system-user-message.js";
import { handleTemplateApplied } from "./template-applied.js";
import { handleTerminalExit } from "./terminal-exit.js";
import { handleTerminalOutput } from "./terminal-output.js";
import { handleTerminalReconnecting } from "./terminal-reconnecting.js";
import { handleTurnDiff } from "./turn-diff.js";
import { handleTurnUsageUpdate } from "./turn-usage-update.js";
import { handleUsageUpdate } from "./usage-update.js";
import { handleVoiceNote } from "./voice-note.js";

export type { HandlerContext, Handler } from "./types.js";

export type WsMessageType = WsServerMessage["type"];

type WsMessageForType<T extends WsMessageType> = Extract<WsServerMessage, { type: T }>;

type MessageHandlerMap = {
  [T in WsMessageType]?: Handler<WsMessageForType<T>>;
};

/**
 * Dispatcher map from WS message `type` to its dedicated handler.
 *
 * Messages whose handlers live elsewhere (delivered via SSE / `useServerEvents`,
 * or intentionally ignored on the client) are simply absent from the map; the
 * dispatcher call site does an optional-chained lookup so missing types are
 * a no-op rather than an error.
 */
export const messageHandlers: MessageHandlerMap = {
  action_checklist_card: handleActionChecklistCard,
  action_checklist_update: handleActionChecklistUpdate,
  repo_session_proposal_card: handleRepoSessionProposalCard,
  repo_session_proposal_update: handleRepoSessionProposalUpdate,
  session_message_proposal_card: handleSessionMessageProposalCard,
  session_message_proposal_update: handleSessionMessageProposalUpdate,
  present_inline_card: handlePresentInlineCard,
  auto_resolve_result: handleAutoResolveResult,
  auto_resolve_started: handleAutoResolveStarted,
  branch_auto_reset_card: handleBranchAutoResetCard,
  session_renamed_card: handleSessionRenamedCard,
  session_settings_change_card: handleSessionSettingsChangeCard,
  ssh_host_key_card: handleSshHostKeyCard,
  settings_proposal_card: handleSettingsProposalCard,
  settings_proposal_update: handleSettingsProposalUpdate,
  schedule_proposal_card: handleScheduleProposalCard,
  schedule_proposal_update: handleScheduleProposalUpdate,
  issue_rule_proposal_card: handleIssueRuleProposalCard,
  issue_rule_proposal_update: handleIssueRuleProposalUpdate,
  schedule_notes_access_card: handleScheduleNotesAccessCard,
  schedule_notes_access_update: handleScheduleNotesAccessUpdate,
  branch_synced_card: handleBranchSyncedCard,
  agent_event: handleAgentEvent,
  turn_snapshot: handleTurnSnapshot,
  agent_interrupted: handleAgentInterrupted,
  auth_required: handleAuthRequired,
  background_tasks: handleBackgroundTasks,
  bug_report_card: handleBugReportCard,
  bug_report_failed: handleBugReportFailed,
  bug_report_filed: handleBugReportFiled,
  bug_report_dismissed: handleBugReportDismissed,
  egress_prompt_card: handleEgressPromptCard,
  egress_prompt_resolved: handleEgressPromptResolved,
  permission_request_card: handlePermissionRequestCard,
  permission_resolved: handlePermissionResolved,
  commit_linked: handleCommitLinked,
  compaction_card: handleCompactionCard,
  compaction_status: handleCompactionStatus,
  compose_error: handleComposeError,
  compose_not_configured: handleComposeNotConfigured,
  container_restarting: handleContainerRestarting,
  error: handleError,
  file_tree: handleFileTree,
  files_changed: handleFilesChanged,
  plugin_repos_updated: handlePluginReposUpdated,
  full_reset_complete: handleFullResetComplete,
  fork_breadcrumb: handleForkBreadcrumb,
  git_committed: handleGitCommitted,
  git_identity_required: handleGitIdentityRequired,
  git_log: handleGitLog,
  git_push_rejected: handleGitPushRejected,
  github_status: handleGithubStatus,
  global_settings: handleGlobalSettings,
  install_log: handleInstallLog,
  install_status: handleInstallStatus,
  issue_write_card: handleIssueWriteCard,
  issue_write_update: handleIssueWriteUpdate,
  issue_ref_card: handleIssueRefCard,
  log_append: handleLogAppend,
  log_snapshot: handleLogSnapshot,
  mcp_server_status: handleMcpServerStatus,
  message_queued: handleMessageQueued,
  message_steered: handleMessageSteered,
  model_info: handleModelInfo,
  model_selection_changed: handleModelSelectionChanged,
  pr_lifecycle_update: handlePrLifecycleUpdate,
  pr_notable_files: handlePrNotableFiles,
  session_pr_status: handleSessionPrStatus,
  reset_eligible: handleResetEligible,
  present_cleared: handlePresentCleared,
  present_content: handlePresentContent,
  present_state: handlePresentState,
  preview_status: handlePreviewStatus,
  queue_updated: handleQueueUpdated,
  rebase_aborted: handleRebaseAborted,
  rebase_complete: handleRebaseComplete,
  rebase_conflicts: handleRebaseConflicts,
  rebase_started: handleRebaseStarted,
  release_card: handleReleaseCard,
  rewind_complete: handleRewindComplete,
  rewind_preview: handleRewindPreview,
  rewind_restored: handleRewindRestored,
  rewind_snapshot_available: handleRewindSnapshotAvailable,
  secret_block_status: handleSecretBlockStatus,
  session_details: handleSessionDetails,
  secrets_status: handleSecretsStatus,
  service_list: handleServiceList,
  service_status: handleServiceStatus,
  session_forked: handleSessionForked,
  session_memory_exhausted: handleSessionMemoryExhausted,
  session_report_card: handleSessionReportCard,
  non_turn_failure_card: handleNonTurnFailureCard,
  non_turn_failure_dismissed: handleNonTurnFailureDismissed,
  session_spawn_failed: handleSessionSpawnFailed,
  session_spawned: handleSessionSpawned,
  child_merged_card: handleChildMergedCard,
  self_merge_watch_card: handleSelfMergeWatchCard,
  timer_card: handleTimerCard,
  armed_items: handleArmedItems,
  session_started: handleSessionStarted,
  session_status: handleSessionStatus,
  session_container_freshness: handleSessionContainerFreshness,
  sub_agent_consult_card: handleSubAgentConsultCard,
  sub_agent_spawn: handleSubAgentSpawn,
  subagent_report_update: handleSubagentReportUpdate,
  system_notice: handleSystemNotice,
  system_user_message: handleSystemUserMessage,
  template_applied: handleTemplateApplied,
  terminal_exit: handleTerminalExit,
  terminal_output: handleTerminalOutput,
  terminal_reconnecting: handleTerminalReconnecting,
  turn_diff: handleTurnDiff,
  turn_usage_update: handleTurnUsageUpdate,
  usage_update: handleUsageUpdate,
  voice_note: handleVoiceNote,
};

/**
 * Message types that add a card row to the transcript. Each handler ignores a
 * card id it already holds, so applying one twice is safe.
 *
 * `useMessageHandler` holds these until the HTTP history load is installed:
 * the load replaces the transcript whole, and the `turn_snapshot` queued
 * behind it replaces every in-progress row, so a card applied in that window
 * was erased by a snapshot taken before the card existed.
 */
export const TRANSCRIPT_CARD_ARRIVALS: ReadonlySet<WsMessageType> = new Set<WsMessageType>([
  "action_checklist_card",
  "repo_session_proposal_card",
  "session_message_proposal_card",
  "present_inline_card",
  "branch_auto_reset_card",
  "branch_synced_card",
  "bug_report_card",
  "child_merged_card",
  "compaction_card",
  "egress_prompt_card",
  "issue_ref_card",
  "issue_write_card",
  "permission_request_card",
  "release_card",
  "self_merge_watch_card",
  "session_renamed_card",
  "session_settings_change_card",
  "ssh_host_key_card",
  "settings_proposal_card",
  "schedule_proposal_card",
  "issue_rule_proposal_card",
  "schedule_notes_access_card",
  "session_report_card",
  "non_turn_failure_card",
  "session_spawn_failed",
  "session_spawned",
  "sub_agent_consult_card",
  "system_notice",
  "timer_card",
  "voice_note",
]);

/**
 * Message types that change a card already in the transcript. They wait for the
 * history load too: the load and the attach snapshot can be read before an
 * update and would revert it. Applied after both in wire order, they leave each
 * card at the newest state the server sent.
 */
export const TRANSCRIPT_CARD_UPDATES: ReadonlySet<WsMessageType> = new Set<WsMessageType>([
  "action_checklist_update",
  "repo_session_proposal_update",
  "session_message_proposal_update",
  "bug_report_failed",
  "bug_report_filed",
  "bug_report_dismissed",
  "egress_prompt_resolved",
  "issue_write_update",
  "permission_resolved",
  "settings_proposal_update",
  "schedule_proposal_update",
  "issue_rule_proposal_update",
  "schedule_notes_access_update",
  "non_turn_failure_dismissed",
  // No card, but the same order: the history response carries an older list.
  "armed_items",
]);

/**
 * Message types whose `sessionId` names the session that OWNS the chat
 * transcript they belong to — cards, notices, and the transient chips that sit
 * beside them. The client keeps exactly one transcript in memory (the active
 * session's `messages` array), so applying one of these for any other session
 * writes it into the wrong scrollback.
 *
 * That is not hypothetical: the per-session WS is keyed off the *route*
 * (`urlSessionId`) while every handler writes through the *store*
 * (`useSessionStore.sessionId`). Those two agree in the steady state but not
 * across every switch/fork/claim transition, and a card arriving inside that
 * window used to land in whichever session was active — the symptom this set
 * exists to prevent. Cross-session messages that legitimately describe *other*
 * sessions (`session_status` sidebar dots, `pr_lifecycle_update`,
 * `reset_eligible`, `usage_update`, `session_forked`, `rewind_restored`, …) are
 * deliberately absent — they are keyed by their own `sessionId` inside their
 * stores and must keep flowing.
 *
 * Dropping (rather than re-routing) is correct: every one of these is either
 * persisted in the owning session's chat history — so switching to that session
 * rehydrates it — or transient live activity that is meaningless once stale.
 */
const TRANSCRIPT_SCOPED_MESSAGES: ReadonlySet<WsMessageType> = new Set<WsMessageType>([
  ...TRANSCRIPT_CARD_ARRIVALS,
  ...TRANSCRIPT_CARD_UPDATES,
  "compaction_status",
  "session_container_freshness",
  "secret_block_status",
  "sub_agent_spawn",
  "subagent_report_update",
  "system_user_message",
  "message_steered",
  // planning#691 — they change the queue strip, and a bubble of the transcript.
  "message_queued",
  "queue_updated",
  "agent_interrupted",
  // Streamed rows, plan mode and the activity label all belong to the turn's own session.
  "agent_event",
  "turn_snapshot",
]);

/**
 * True when a transcript-scoped message belongs to a session other than the one
 * currently rendered. Lenient by construction: a message with no `sessionId`,
 * or a store with no active session, is never dropped — the guard only fires on
 * a positive mismatch.
 */
export function isForeignTranscriptMessage(data: WsServerMessage): boolean {
  if (!TRANSCRIPT_SCOPED_MESSAGES.has(data.type)) return false;
  const msgSessionId = (data as { sessionId?: string }).sessionId;
  const activeSessionId = useSessionStore.getState().sessionId;
  return !!msgSessionId && !!activeSessionId && msgSessionId !== activeSessionId;
}

export function dispatchMessage(ctx: HandlerContext, data: WsServerMessage): void {
  if (isForeignTranscriptMessage(data)) return;
  const handler = messageHandlers[data.type] as Handler | undefined;
  handler?.(ctx, data);
}

export function createQueuedMessageStash(): QueuedMessageStash {
  return new Map();
}
