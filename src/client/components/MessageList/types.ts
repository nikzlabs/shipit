import type {
  IssueWriteCard as IssueWriteCardData,
  IssueRefCard as IssueRefCardData,
  CompactionCard as CompactionCardData,
  SubAgentConsultCard as SubAgentConsultCardData,
  ActionChecklistCard as ActionChecklistCardData,
  RepoSessionProposalCard as RepoSessionProposalCardData,
  SessionMessageProposalCard as SessionMessageProposalCardData,
  PresentInlineCard as PresentInlineCardData,
  BranchAutoResetCard as BranchAutoResetCardData,
  BranchSyncedCard as BranchSyncedCardData,
  SessionRenamedCard as SessionRenamedCardData,
  SessionSettingsChangeCard as SessionSettingsChangeCardData,
  SshHostKeyCard as SshHostKeyCardData,
  SettingsProposalCard as SettingsProposalCardData,
  IssueRuleProposalCard as IssueRuleProposalCardData,
  ScheduleProposalCard as ScheduleProposalCardData,
  ScheduleNotesAccessCard as ScheduleNotesAccessCardData,
  SelfMergeWatchCard as SelfMergeWatchCardData,
  TimerCard as TimerCardData,
  AiReviewCard,
  PermissionUnanswered,
} from "../../../server/shared/types.js";
import type { ReleaseStatusSummary } from "../../../server/shared/types/release-types.js";
import type { AgentInterfaceProvenance } from "../../../server/shared/agent-interface-sdk/protocol.js";
import type { SessionMessageOrigin } from "../../../server/shared/types.js";

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;

  bodyTruncated?: true;

  diffStats?: { added: number; removed: number };

  inputChars?: Record<string, number>;
  /**
   * ISO time the orchestrator first observed this call — shown in the tool-call
   * detail modal next to the duration. Absent on messages persisted before the
   * stamp existed, in which case the modal simply omits the time.
   */
  startedAt?: string;
}

export interface ToolResultBlock {
  toolUseId: string;
  content: string;
  isError?: boolean;
  /** The user's own answer to a question or plan, not the tool's output. */
  fromUser?: true;

  durationMs?: number;

  truncated?: true;

  totalLines?: number;

  totalBytes?: number;
}

export type SubagentEvent =
  | {
      kind: "assistant";
      parentToolUseId: string;
      text: string;
      toolUse: ToolUseBlock[];
    }
  | {
      kind: "tool_result";
      parentToolUseId: string;
      toolResults: ToolResultBlock[];
    };

export interface ChatMessageImage {

  data?: string;
  mediaType: string;                     

  src?: string;
}

export interface ChatMessageFile {
  path: string;
  contentPreview: string;
  startLine?: number;
  endLine?: number;
}

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
  agentInterface?: AgentInterfaceProvenance;
  messageOrigin?: SessionMessageOrigin;
  /** docs/337-waiting-card-stays-last req 1 — this user row starts a turn that ran while a question waits. */
  whileAnswerWaits?: boolean;
  /** Live only — this user row was sent or steered into the running turn, so it does not start a turn (docs/339). */
  steered?: true;

  clientRequestId?: string;
  toolUse?: ToolUseBlock[];
  toolResults?: ToolResultBlock[];
  images?: ChatMessageImage[];
  files?: ChatMessageFile[];
  streaming?: boolean;

  inProgress?: boolean;

  isError?: boolean;

  notice?: boolean;
  noticeLevel?: "info" | "warn";

  noticeId?: string;

  queued?: boolean;

  queuePosition?: number;

  pendingDispatch?: true;

  commitHash?: string;

  parentCommitHash?: string;

  uploadPaths?: string[];

  rolledBack?: boolean;
  codeRollbackHash?: string;
  forkChild?: {
    childSessionId: string;
    title: string;
    branch: string;
  };

  subagentEvents?: SubagentEvent[];
  spawnedSession?: {
    childSessionId: string;
    title: string;
    branch?: string;
    spawnedAt: string;

    shipitFix?: {
      sourceRef: string;
      sourceExact: boolean;
      refSource?: "build-id" | "checkout-head";
      targetRepo?: string;
      diagnosis?: string;
    };
  };

  childMerged?: {
    cardId: string;
    childSessionId: string;
    childTitle: string;
    branch?: string;
    outcome: "merged" | "closed-unmerged";
    prNumber: number;
    prUrl: string;
    prTitle?: string;
    mergeSha?: string;

    deliveryFailure?: { attempts: number; error?: string };
    createdAt: string;
  };

  selfMergeWatch?: SelfMergeWatchCardData;

  timerCard?: TimerCardData;

  sessionReport?: {
    cardId: string;
    fromSessionId: string;
    fromTitle: string;
    fromBranch?: string;
    relation: "child" | "sibling" | "parent" | "proposed";
    /** A report has one; a message from another session has none. */
    severity?: "fyi" | "warn" | "blocker";
    subject?: string;
    body: string;
    createdAt: string;
  };
  /** `dismissedAt` is kept on the row, so a dismissed notice stays in the scrollback. */
  nonTurnFailure?: {
    cardId: string;
    purpose: "session-naming" | "pr-description";
    serviceId?: string;
    serviceName?: string;
    billingMode?: "sub" | "key";
    modelId?: string;
    pinned?: boolean;
    fallback: string;
    detail?: string;
    createdAt: string;
    dismissedAt?: string;
  };

  releaseCard?: ReleaseStatusSummary;

  spawnFailed?: {

    id?: string;
    title?: string;
    reason:
      | "quota_per_turn"
      | "quota_per_parent"
      | "invalid_request"
      | "parent_missing"
      | "error";
    message: string;
    statusCode: number;
    promptPreview?: string;

    shipitSource?: boolean;
    failedAt: string;
  };

  aiReview?: AiReviewCard;
  /** Only the ear-shaped headline, never the turn body. */
  voiceNote?: {
    id: string;
    headline: string;
    kind: "authored" | "ask" | "plan" | "permission";
    createdAt: string;
  };

  userReview?: {

    filePaths: string[];

    commentCount: number;
  };

  bugReport?: {
    cardId: string;
    phase?: "draft" | "filing" | "filed" | "failed";
    title?: string;
    body?: string;
    stage2Ran?: boolean;
    producer?: "session" | "ops";
    filedAs?: string;
    createdAt?: string;
    issueNumber?: number;
    issueUrl?: string;
    errorMessage?: string;
    scopeError?: boolean;
  };

  permissionPrompt?: {
    requestId: string;
    phase?: "pending" | "approved" | "denied";
    toolName?: string;
    path?: string;
    summary?: string;
    details?: string;
    agentId?: string;
    createdAt?: string;
    remembered?: boolean;
    unanswered?: PermissionUnanswered;
  };

  egressPrompt?: {
    cardId: string;
    host?: string;
    phase?: "pending" | "allowed-once" | "added" | "denied";
    createdAt?: string;
  };

  issueWrite?: {
    cardId: string;
  } & Partial<IssueWriteCardData>;

  issueRef?: IssueRefCardData;

  compaction?: CompactionCardData;

  subAgentConsult?: SubAgentConsultCardData;
  /**
   * The first accepted submission persists `submittedAt`, but does not lock the checklist.
   */
  actionChecklist?: ActionChecklistCardData;

  /** docs/303 — work the agent says belongs in a different repository. */
  repoSessionProposal?: RepoSessionProposalCardData;
  sessionMessageProposal?: SessionMessageProposalCardData;

  presentInline?: PresentInlineCardData;

  branchAutoReset?: BranchAutoResetCardData;

  branchSynced?: BranchSyncedCardData;

  sessionRenamed?: SessionRenamedCardData;

  sessionSettingsChange?: SessionSettingsChangeCardData;

  /** docs/305 req 9 — the pinned server host key, or a refused mismatch. */
  sshHostKey?: SshHostKeyCardData;
  /**
   * Every phase rides on this field; there is no client store (docs/299-agent-settings-access
   * req 4).
   */
  settingsProposal?: SettingsProposalCardData;

  /**
   * docs/324-scheduled-sessions req 9 — a schedule, or a change to one, that the agent proposes.
   * It is saved only when the user confirms; like the settings card, every phase rides here.
   */
  scheduleProposal?: ScheduleProposalCardData;
  issueRuleProposal?: IssueRuleProposalCardData;

  /** docs/324-scheduled-sessions reqs 28, 30 — an agent asks to read a schedule's notes; every phase rides here. */
  scheduleNotesAccess?: ScheduleNotesAccessCardData;
}

export interface TextSegment {
  type: "text";
  content: string;
  offset: number;
}

export interface CodeSegment {
  type: "code";
  content: string;
  language: string;
  offset: number;
}

export type MessageSegment = TextSegment | CodeSegment;
