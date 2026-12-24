import type {
  WsGitHubStatus,
  WsGitHubPushResult,
  WsGitHubRemotes,
  WsGitHubBranches,
  WsGitHubSearchResults,
  WsPrStatus,
  WsPrLifecycleUpdate,
  WsPrNotableFiles,
  WsSessionPrStatus,
  WsResetEligible,
} from "../github-types.js";
import type { WsTerminalOutput, WsTerminalExit, WsTerminalReconnecting, WsLogSnapshot, WsLogAppend } from "../terminal-types.js";
import type { WsUsageStats, WsUsageUpdate, WsTurnUsageUpdate } from "../usage-types.js";

import type {
  WsAuthRequired,
  WsAgentAuthPending,
  WsAgentAuthComplete,
  WsAgentAuthFailed,
  WsAgentAuthProgress,
  WsAgentAuthLog,
} from "./auth.js";
import type {
  WsAgentEvent,
  WsTurnSnapshot,
  WsSubAgentSpawn,
  WsSubagentReportUpdate,
  WsModelInfo,
  WsModelSelectionChanged,
  WsMessageQueued,
  WsQueueUpdated,
  WsMessageSteered,
  WsAgentListMessage,
  WsAgentInterrupted,
} from "./agent.js";
import type {
  WsGitLog,
  WsGitCommitted,
  WsGitIdentityRequired,
  WsGitIdentitySet,
  WsGitPushRejected,
  WsRebaseStarted,
  WsRebaseConflicts,
  WsRebaseComplete,
  WsRebaseAborted,
  WsAutoResolveStarted,
  WsAutoResolveResult,
} from "./git.js";
import type {
  WsInstallStatus,
  WsMcpServerStatus,
  WsInstallLog,
  WsServiceStatus,
  WsServiceList,
  WsComposeError,
  WsPluginReposUpdated,
  WsComposeNotConfigured,
  WsSecretsStatus,
} from "./service.js";
import type { WsDocList, WsDocContent, WsFileTree, WsFileContent, WsFilesChanged } from "./files.js";
import type { WsPreviewStatus } from "./preview.js";
import type {
  WsSessionList,
  WsSessionStarted,
  WsSessionRenamed,
  WsContainerRestarting,
  WsSessionContainerFreshness,
  WsSecretBlockStatus,
  WsSessionDetails,
  WsFullResetComplete,
  WsSessionStatus,
  WsBackgroundTasks,
  WsSessionMemoryExhausted,
  WsSessionAgentStarted,
  WsSessionAgentFinished,
  WsSystemUserMessage,
  WsSystemNotice,
} from "./session.js";
import type { WsRepoStatus, WsRepoWarmReady, WsRepoList } from "./repo.js";
import type {
  WsCommitLinked,
  WsRewindComplete,
  WsRewindSnapshotAvailable,
  WsRewindRestored,
  WsRewindPreview,
  WsSessionForked,
  WsForkBreadcrumb,
} from "./rollback.js";
import type {
  WsSessionSpawned,
  WsSessionSpawnFailed,
  WsChildMergedCard,
  WsSelfMergeWatchCard,
  WsTimerCard,
  WsArmedItems,
  WsSessionReportCard,
} from "./spawn.js";
import type {
  WsPresentContentMessage,
  WsPresentClearedMessage,
  WsPresentStateMessage,
} from "./present.js";
import type {
  WsVoiceNote,
  WsBugReportCard,
  WsBugReportFiled,
  WsBugReportFailed,
  WsBugReportDismissed,
  WsEgressPromptCard,
  WsEgressPromptResolved,
  WsPermissionRequestCard,
  WsPermissionResolved,
  WsIssueWriteCard,
  WsIssueWriteUpdate,
  WsIssueRefCard,
  WsCompactionStatus,
  WsCompactionCard,
  WsReleaseCard,
  WsSubAgentConsultCard,
  WsActionChecklistCard,
  WsActionChecklistUpdate,
  WsRepoSessionProposalCard,
  WsRepoSessionProposalUpdate,
  WsSessionMessageProposalCard,
  WsSessionMessageProposalUpdate,
  WsPresentInlineCard,
  WsBranchAutoResetCard,
  WsBranchSyncedCard,
  WsSessionRenamedCard,
  WsSessionSettingsChangeCard,
  WsSshHostKeyCard,
  WsSettingsProposalCard,
  WsSettingsProposalUpdate,
  WsScheduleProposalCard,
  WsScheduleProposalUpdate,
  WsIssueRuleProposalCard,
  WsIssueRuleProposalUpdate,
  WsScheduleNotesAccessCard,
  WsScheduleNotesAccessUpdate,
  WsNonTurnFailureCard,
  WsNonTurnFailureDismissed,
} from "./cards.js";
import type {
  WsError,
  WsPong,
  WsGlobalSettings,
  WsTemplateApplied,
  WsTurnDiff,
  WsSubscriptionLimits,
} from "./misc.js";

export * from "./auth.js";
export * from "./agent.js";
export * from "./git.js";
export * from "./service.js";
export * from "./files.js";
export * from "./preview.js";
export * from "./session.js";
export * from "./repo.js";
export * from "./rollback.js";
export * from "./spawn.js";
export * from "./present.js";
export * from "./cards.js";
export * from "./misc.js";

export type WsServerMessage =
  | WsAgentEvent
  | WsTurnSnapshot
  | WsVoiceNote
  | WsCompactionStatus
  | WsCompactionCard
  | WsReleaseCard
  | WsSubAgentConsultCard
  | WsActionChecklistCard
  | WsActionChecklistUpdate
  | WsRepoSessionProposalCard
  | WsRepoSessionProposalUpdate
  | WsSessionMessageProposalCard
  | WsSessionMessageProposalUpdate
  | WsPresentInlineCard
  | WsBranchAutoResetCard
  | WsBranchSyncedCard
  | WsSessionRenamedCard
  | WsSessionSettingsChangeCard
  | WsSshHostKeyCard
  | WsSettingsProposalCard
  | WsSettingsProposalUpdate
  | WsScheduleProposalCard
  | WsScheduleProposalUpdate
  | WsIssueRuleProposalCard
  | WsIssueRuleProposalUpdate
  | WsScheduleNotesAccessCard
  | WsScheduleNotesAccessUpdate
  | WsNonTurnFailureCard
  | WsNonTurnFailureDismissed
  | WsBugReportCard
  | WsBugReportFiled
  | WsBugReportFailed
  | WsBugReportDismissed
  | WsEgressPromptCard
  | WsEgressPromptResolved
  | WsPermissionRequestCard
  | WsPermissionResolved
  | WsIssueWriteCard
  | WsIssueWriteUpdate
  | WsIssueRefCard
  | WsError
  | WsPong
  | WsPreviewStatus
  | WsGitLog
  | WsGitCommitted
  | WsAuthRequired
  | WsAgentAuthPending
  | WsAgentAuthComplete
  | WsAgentAuthFailed
  | WsAgentAuthProgress
  | WsAgentAuthLog
  | WsSessionList
  | WsSessionStarted
  | WsSessionRenamed
  | WsDocList
  | WsDocContent
  | WsFileTree
  | WsFileContent
  | WsLogSnapshot
  | WsLogAppend
  | WsUsageStats
  | WsUsageUpdate
  | WsTurnUsageUpdate
  | WsTemplateApplied
  | WsGlobalSettings
  | WsSubAgentSpawn
  | WsSubagentReportUpdate
  | WsFilesChanged
  | WsGitHubStatus
  | WsGitHubPushResult
  | WsGitHubRemotes
  | WsGitHubBranches
  | WsGitIdentityRequired
  | WsGitIdentitySet
  | WsGitHubSearchResults
  | WsPrStatus
  | WsModelInfo
  | WsModelSelectionChanged
  | WsTerminalOutput
  | WsTerminalExit
  | WsTerminalReconnecting
  | WsMessageQueued
  | WsQueueUpdated
  | WsMessageSteered
  | WsAgentListMessage
  | WsAgentInterrupted
  | WsContainerRestarting
  | WsSessionContainerFreshness
  | WsSecretBlockStatus
  | WsSessionDetails
  | WsFullResetComplete
  | WsTurnDiff
  | WsSessionStatus
  | WsBackgroundTasks
  | WsSessionAgentStarted
  | WsSessionAgentFinished
  | WsRepoStatus
  | WsRepoWarmReady
  | WsRepoList
  | WsPrLifecycleUpdate
  | WsPrNotableFiles
  | WsSessionPrStatus
  | WsResetEligible
  | WsSystemUserMessage
  | WsSystemNotice
  | WsCommitLinked
  | WsRewindComplete
  | WsRewindPreview
  | WsRewindSnapshotAvailable
  | WsRewindRestored
  | WsSessionForked
  | WsForkBreadcrumb
  | WsSessionSpawned
  | WsSessionSpawnFailed
  | WsChildMergedCard
  | WsSelfMergeWatchCard
  | WsTimerCard
  | WsArmedItems
  | WsSessionReportCard
  | WsServiceStatus
  | WsServiceList
  | WsSessionMemoryExhausted
  | WsComposeError
  | WsPluginReposUpdated
  | WsComposeNotConfigured
  | WsSecretsStatus
  | WsInstallStatus
  | WsInstallLog
  | WsMcpServerStatus
  | WsGitPushRejected
  | WsRebaseStarted
  | WsRebaseConflicts
  | WsRebaseComplete
  | WsRebaseAborted
  | WsAutoResolveStarted
  | WsAutoResolveResult
  | WsPresentContentMessage
  | WsPresentClearedMessage
  | WsPresentStateMessage
  | WsSubscriptionLimits;
