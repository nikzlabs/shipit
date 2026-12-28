import { SpawnedSessionCard } from "../../SpawnedSessionCard.js";
import { ChildMergedCard } from "../../ChildMergedCard.js";
import { SelfMergeWatchCard } from "../../SelfMergeWatchCard.js";
import { TimerCard } from "../../TimerCard.js";
import { SessionReportCard } from "../../SessionReportCard.js";
import { NonTurnFailureCard } from "../../NonTurnFailureCard.js";
import { SpawnFailedCard } from "../../SpawnFailedCard.js";
import { ReviewCard } from "../../ReviewCard.js";
import { UserReviewCard } from "../../UserReviewCard.js";
import { VoiceNoteCard } from "../../VoiceNoteCard.js";
import { BugReportCard } from "../../BugReportCard.js";
import { EgressPromptCard } from "../../EgressPromptCard.js";
import { PermissionRequestCard } from "../../PermissionRequestCard.js";
import { CompactionCard } from "../../CompactionCard.js";
import { IssueWriteCard } from "../../IssueWriteCard.js";
import { IssueRefCard } from "../../IssueRefCard.js";
import { ActionChecklistCard } from "../../ActionChecklistCard.js";
import { RepoSessionProposalCard } from "../../RepoSessionProposalCard.js";
import { SessionMessageProposalCard } from "../../SessionMessageProposalCard.js";
import { PresentInlineCard } from "../../PresentInlineCard.js";
import { BranchUpdatedCard } from "../../BranchUpdatedCard.js";
import { SessionRenamedCard } from "../../SessionRenamedCard.js";
import { SessionSettingsChangeCard } from "../../SessionSettingsChangeCard.js";
import { SshHostKeyCard } from "../../SshHostKeyCard.js";
import { SettingsProposalCard } from "../../SettingsProposalCard.js";
import { IssueRuleProposalCard, type IssueRuleProposalAction } from "../../IssueRuleProposalCard.js";
import { ScheduleProposalCard, type ScheduleProposalAction } from "../../ScheduleProposalCard.js";
import { ScheduleNotesAccessCard, type ScheduleNotesAccessAction } from "../../ScheduleNotesAccessCard.js";
import { BranchSyncedCard } from "../../BranchSyncedCard.js";
import { ReleaseLifecycleCard } from "../../ReleaseLifecycleCard.js";
import type { ChatMessage } from "../types.js";
import type { AgentInterfaceProvenance } from "../../../../server/shared/agent-interface-sdk/protocol.js";
import type { ReleaseMechanism } from "../../../../server/shared/types.js";
import type { TrackerId } from "../../../../server/shared/types.js";

export interface MessageCardCallbacks {

  sessionId?: string;

  onResumeSession?: (sessionId: string) => void;
  onSubmitBugReport?: (cardId: string, title: string, body: string) => void;
  onDismissBugReport?: (cardId: string) => void;

  onEgressDecision?: (cardId: string, host: string, action: "allow-once" | "add" | "deny") => void;

  onResolvePermission?: (requestId: string, behavior: "allow" | "deny", remember?: boolean) => void;

  onUndoIssueWrite?: (cardId: string) => void;

  onOpenIssue?: (ref: {
    tracker: TrackerId;
    id?: string;
    identifier: string;
    title?: string;
    url?: string;

    anchorCommentId?: string;
  }) => void;

  onSendFollowUp?: (text: string, options?: { actionChecklistCardId?: string }) => boolean;
  /** docs/299-agent-settings-access req 4 — the click that moves a setting. */
  onSettingsProposalDecision?: (cardId: string, action: "apply" | "dismiss") => void;
  onScheduleProposalDecision?: (cardId: string, action: ScheduleProposalAction, timeZone?: string) => Promise<void>;
  onIssueRuleProposalDecision?: (cardId: string, action: IssueRuleProposalAction) => Promise<void>;
  onScheduleNotesAccessDecision?: (cardId: string, action: ScheduleNotesAccessAction) => Promise<void>;

  onStartRepoSession?: (cardId: string, options?: { trust: true }) => Promise<void>;
  onDeclineRepoSession?: (cardId: string) => Promise<void>;
  onDeliverSessionMessage?: (cardId: string) => Promise<void>;
  onDeclineSessionMessage?: (cardId: string) => Promise<void>;

  onReleaseConfirm?: (version: string, mechanism: ReleaseMechanism) => void;

  onReleaseCancel?: (version: string) => void;

  onAgentInterfaceMessage?: (text: string, provenance: AgentInterfaceProvenance) => Promise<void>;
}

function cardFrame(card: React.ReactNode): React.ReactNode {
  return (
    <div className="flex justify-start">
      <div className="max-w-2xl w-full">{card}</div>
    </div>
  );
}

/**
 * The inline card for a card-carrying message, or `null` when it has none. The check order is
 * load-bearing.
 */
export function renderMessageCard(msg: ChatMessage, cb: MessageCardCallbacks): React.ReactNode {
  if (msg.forkChild) {
    return cardFrame(
      <SpawnedSessionCard
        childSessionId={msg.forkChild.childSessionId}
        title={msg.forkChild.title}
        branch={msg.forkChild.branch}
        {...(cb.onResumeSession ? { onOpen: cb.onResumeSession } : {})}
      />,
    );
  }

  if (msg.spawnedSession) {
    return cardFrame(
      <SpawnedSessionCard
        childSessionId={msg.spawnedSession.childSessionId}
        title={msg.spawnedSession.title}
        {...(msg.spawnedSession.branch ? { branch: msg.spawnedSession.branch } : {})}
        {...(msg.spawnedSession.shipitFix ? { shipitFix: msg.spawnedSession.shipitFix } : {})}
        {...(cb.onResumeSession ? { onOpen: cb.onResumeSession } : {})}
      />,
    );
  }

  if (msg.childMerged) {
    return cardFrame(
      <ChildMergedCard
        childSessionId={msg.childMerged.childSessionId}
        childTitle={msg.childMerged.childTitle}
        {...(msg.childMerged.branch ? { branch: msg.childMerged.branch } : {})}
        outcome={msg.childMerged.outcome}
        prNumber={msg.childMerged.prNumber}
        prUrl={msg.childMerged.prUrl}
        {...(msg.childMerged.prTitle ? { prTitle: msg.childMerged.prTitle } : {})}
        {...(msg.childMerged.mergeSha ? { mergeSha: msg.childMerged.mergeSha } : {})}
        {...(msg.childMerged.deliveryFailure ? { deliveryFailure: msg.childMerged.deliveryFailure } : {})}
        {...(cb.onResumeSession ? { onOpen: cb.onResumeSession } : {})}
      />,
    );
  }

  if (msg.selfMergeWatch) {
    return cardFrame(<SelfMergeWatchCard card={msg.selfMergeWatch} sessionId={cb.sessionId ?? ""} />);
  }

  if (msg.timerCard) {
    return cardFrame(<TimerCard card={msg.timerCard} sessionId={cb.sessionId ?? ""} />);
  }

  if (msg.sessionReport) {
    return cardFrame(
      <SessionReportCard
        fromSessionId={msg.sessionReport.fromSessionId}
        fromTitle={msg.sessionReport.fromTitle}
        {...(msg.sessionReport.fromBranch ? { fromBranch: msg.sessionReport.fromBranch } : {})}
        relation={msg.sessionReport.relation}
        {...(msg.sessionReport.severity ? { severity: msg.sessionReport.severity } : {})}
        {...(msg.sessionReport.subject ? { subject: msg.sessionReport.subject } : {})}
        body={msg.sessionReport.body}
        {...(cb.onResumeSession ? { onOpen: cb.onResumeSession } : {})}
      />,
    );
  }

  if (msg.nonTurnFailure && cb.sessionId) {
    return cardFrame(
      <NonTurnFailureCard
        sessionId={cb.sessionId}
        cardId={msg.nonTurnFailure.cardId}
        purpose={msg.nonTurnFailure.purpose}
        {...(msg.nonTurnFailure.serviceName ? { serviceName: msg.nonTurnFailure.serviceName } : {})}
        {...(msg.nonTurnFailure.billingMode ? { billingMode: msg.nonTurnFailure.billingMode } : {})}
        {...(msg.nonTurnFailure.modelId ? { modelId: msg.nonTurnFailure.modelId } : {})}
        {...(msg.nonTurnFailure.pinned ? { pinned: true } : {})}
        fallback={msg.nonTurnFailure.fallback}
        {...(msg.nonTurnFailure.detail ? { detail: msg.nonTurnFailure.detail } : {})}
        {...(msg.nonTurnFailure.dismissedAt ? { dismissedAt: msg.nonTurnFailure.dismissedAt } : {})}
      />,
    );
  }

  if (msg.aiReview) {
    return cardFrame(<ReviewCard card={msg.aiReview} />);
  }

  if (msg.voiceNote) {
    return cardFrame(<VoiceNoteCard id={msg.voiceNote.id} headline={msg.voiceNote.headline} />);
  }

  if (msg.compaction) {
    return cardFrame(<CompactionCard card={msg.compaction} />);
  }

  if (msg.bugReport) {
    return cardFrame(
      <BugReportCard
        cardId={msg.bugReport.cardId}
        onSubmit={cb.onSubmitBugReport}
        onDismiss={cb.onDismissBugReport}
      />,
    );
  }

  if (msg.egressPrompt) {
    return cardFrame(<EgressPromptCard cardId={msg.egressPrompt.cardId} onDecide={cb.onEgressDecision} />);
  }

  if (msg.permissionPrompt) {
    return cardFrame(<PermissionRequestCard requestId={msg.permissionPrompt.requestId} onResolve={cb.onResolvePermission} />);
  }

  if (msg.issueWrite) {
    return cardFrame(<IssueWriteCard cardId={msg.issueWrite.cardId} onUndo={cb.onUndoIssueWrite} onOpen={cb.onOpenIssue} />);
  }

  if (msg.issueRef) {
    return cardFrame(<IssueRefCard card={msg.issueRef} onOpen={cb.onOpenIssue} />);
  }

  if (msg.actionChecklist) {
    return cardFrame(<ActionChecklistCard card={msg.actionChecklist} onSubmit={cb.onSendFollowUp} />);
  }

  if (msg.repoSessionProposal) {
    return cardFrame(
      <RepoSessionProposalCard
        card={msg.repoSessionProposal}
        onStart={cb.onStartRepoSession}
        onDecline={cb.onDeclineRepoSession}
        onOpenSession={cb.onResumeSession}
      />,
    );
  }

  if (msg.sessionMessageProposal) {
    return cardFrame(
      <SessionMessageProposalCard
        card={msg.sessionMessageProposal}
        onDeliver={cb.onDeliverSessionMessage}
        onDecline={cb.onDeclineSessionMessage}
        onOpenSession={cb.onResumeSession}
      />,
    );
  }

  // Wider than the other cards because an artifact needs room to read.
  if (msg.presentInline) {
    return (
      <div className="flex justify-start">
        <div className="max-w-3xl w-full">
          <PresentInlineCard
            card={msg.presentInline}
            {...(cb.onAgentInterfaceMessage ? { onAgentInterfaceMessage: cb.onAgentInterfaceMessage } : {})}
          />
        </div>
      </div>
    );
  }

  if (msg.branchAutoReset) {
    return cardFrame(<BranchUpdatedCard card={msg.branchAutoReset} />);
  }

  if (msg.sessionRenamed) {
    return cardFrame(<SessionRenamedCard card={msg.sessionRenamed} />);
  }

  if (msg.sessionSettingsChange) {
    return cardFrame(<SessionSettingsChangeCard card={msg.sessionSettingsChange} />);
  }

  if (msg.sshHostKey) {
    return cardFrame(<SshHostKeyCard card={msg.sshHostKey} />);
  }

  if (msg.settingsProposal) {
    return cardFrame(
      <SettingsProposalCard
        card={msg.settingsProposal}
        {...(cb.onSettingsProposalDecision ? { onDecide: cb.onSettingsProposalDecision } : {})}
      />,
    );
  }

  if (msg.scheduleProposal) {
    return cardFrame(
      <ScheduleProposalCard
        card={msg.scheduleProposal}
        {...(cb.onScheduleProposalDecision ? { onDecide: cb.onScheduleProposalDecision } : {})}
      />,
    );
  }

  if (msg.issueRuleProposal) {
    return cardFrame(
      <IssueRuleProposalCard
        card={msg.issueRuleProposal}
        {...(cb.onIssueRuleProposalDecision ? { onDecide: cb.onIssueRuleProposalDecision } : {})}
      />,
    );
  }

  if (msg.scheduleNotesAccess) {
    return cardFrame(
      <ScheduleNotesAccessCard
        card={msg.scheduleNotesAccess}
        {...(cb.onScheduleNotesAccessDecision ? { onDecide: cb.onScheduleNotesAccessDecision } : {})}
      />,
    );
  }

  if (msg.branchSynced) {
    return cardFrame(<BranchSyncedCard card={msg.branchSynced} />);
  }

  if (msg.releaseCard) {
    return cardFrame(
      <ReleaseLifecycleCard
        card={msg.releaseCard}
        {...(cb.onReleaseConfirm ? { onConfirm: cb.onReleaseConfirm } : {})}
        {...(cb.onReleaseCancel ? { onCancel: cb.onReleaseCancel } : {})}
      />,
    );
  }

  if (msg.role === "user" && msg.userReview) {
    return (
      <div className="flex justify-end">
        <div className="min-w-0">
          <UserReviewCard
            filePaths={msg.userReview.filePaths}
            commentCount={msg.userReview.commentCount}
            prompt={msg.text}
          />
        </div>
      </div>
    );
  }

  if (msg.spawnFailed) {
    return cardFrame(
      <SpawnFailedCard
        {...(msg.spawnFailed.title ? { title: msg.spawnFailed.title } : {})}
        reason={msg.spawnFailed.reason}
        message={msg.spawnFailed.message}
        statusCode={msg.spawnFailed.statusCode}
        {...(msg.spawnFailed.promptPreview ? { promptPreview: msg.spawnFailed.promptPreview } : {})}
        {...(msg.spawnFailed.shipitSource ? { shipitSource: true } : {})}
      />,
    );
  }

  return null;
}
