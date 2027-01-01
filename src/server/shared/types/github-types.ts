import type { GitHubDeploymentStatus } from "./deployment-types.js";

export interface WsGitHubPushResult {
  type: "github_push_result";
  success: boolean;
  message: string;
  branch?: string;
}

/** GitHub reports unknown while recomputing mergeability; it is not a conflict. */
export type PrMergeableState = "mergeable" | "conflicting" | "unknown";

/** GitHub null maps to none (non-blocking); required/changes-requested block merging. */
export type PrReviewDecision =
  | "approved"
  | "changes_requested"
  | "review_required"
  | "none";

// Ahead/diverged can omit local work from a merge. Behind means the remote includes local ancestry.
export type BranchSyncState = "in-sync" | "ahead" | "behind" | "diverged";

export interface BranchSyncStatus {
  state: BranchSyncState;
  ahead: number;
  behind: number;
}

export interface CIFailureLog {
  checkName: string;
  conclusion: string;
  summary: string;
  annotations: {
    path: string;
    startLine: number;
    endLine: number;
    message: string;
    annotationLevel: "failure" | "warning" | "notice";
  }[];
  errorLines: string[];
  logExcerpt: string;
  logFilePath?: string;
}

export interface PrAutoMergeError {
  code: "auto_merge_not_enabled" | "no_branch_protection";
  message: string;
  settingsUrl: string;
}

// Only native-unavailable indicates repo configuration trouble; the others retain ShipIt's safety gates.
export type AutoMergeManagedReason = "native-unavailable" | "session-live" | "branch-unsynced" | "merge-check";

/** docs/362-merge-check-command — the repository's check command, before a merge from the card. */
export type PrMergeCheckView =
  | { state: "running"; command: string }
  /** `id` names this failure, so that "merge anyway" cannot be taken for another one. */
  | { state: "failed"; id: string; summary: string; output: string };

/** What the client sees of a PR's auto-merge. */
export interface PrAutoMergeView {
  enabled: boolean;
  mergeMethod: "squash" | "merge" | "rebase";
  managed?: boolean;
  /** Absent on legacy state means native-unavailable. */
  managedReason?: AutoMergeManagedReason;
  settingsUrl?: string;
  reason?: string;
  error?: PrAutoMergeError;
  /** A failure stays after auto-merge went off, until the head moves or the user asks again. */
  mergeCheck?: PrMergeCheckView;
}

export interface AutoMergeState extends PrAutoMergeView {
  /** Internal: what a failed `mergeCheck` is about. */
  mergeCheckOf?: { prNumber: number; headSha: string };
  /** Internal: merge call succeeded; keep enabled until polling confirms, and do not retry. */
  completed?: boolean;
  /** Internal: the PR that a managed merge was turned on for. */
  prNumber?: number;
  /** Internal: without `prNumber`, the finished PR that ShipIt knew when the user turned it on, so it is for a later one. */
  afterPr?: number;
  /** Internal: kept through a restart, so the session's files can hold work that ended while nobody saw it. */
  unseenWork?: boolean;
  /** Internal: kept through a restart, and no poll has read yet whether GitHub holds an auto-merge too. */
  unreadGitHub?: boolean;
  /** Internal: the PR on which GitHub can hold its own auto-merge, also after ShipIt took the merge over. */
  nativePr?: { owner: string; repo: string; number: number };
  /** Internal: read from GitHub, not set through ShipIt, so each poll updates it until the user changes it here. */
  followsGitHub?: boolean;
}

export interface PrCommentAuthor {
  login: string;
  avatarUrl: string;
}

export interface PrIssueComment {
  id: string;
  author: PrCommentAuthor;
  body: string;
  createdAt: string;
  url: string;
}

export interface PrReviewThreadComment {
  id: string;
  author: PrCommentAuthor;
  body: string;
  createdAt: string;
}

export interface PrReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  comments: PrReviewThreadComment[];
}

export interface ChecksSummary {
  state: "pending" | "success" | "failure" | "none";
  total: number;
  passed: number;
  failed: number;
  pending: number;
}

export interface PrStatusSummary {
  sessionId: string;
  prNumber: number;
  prUrl: string;
  prTitle: string;
  prBody: string;
  prCreatedAt?: string;
  prAuthor?: PrCommentAuthor;
  prState: "open" | "merged" | "closed";
  /** When it merged or closed on GitHub. */
  prEndedAt?: string;
  isDraft?: boolean;
  baseBranch: string;
  headBranch: string;
  insertions: number;
  deletions: number;
  files?: PrFileStat[];
  checks: ChecksSummary & {
    failedChecks?: { name: string; summary: string }[];
    /**
     * Workflows GitHub refused to start on this head. Shown as failures but kept out of `state` and the
     * counts, which decide merges and auto-fix: GitHub reports no check for them.
     */
    startupFailures?: { name: string; summary: string }[];
    /** Epoch ms: expire synthetic pending-with-zero-checks even while polling is paused. */
    graceUntil?: number;
  };
  mergeable: PrMergeableState;
  reviewDecision: PrReviewDecision;
  /** Absent means unknown and does not block; only ahead/diverged block merging. */
  branchSync?: BranchSyncStatus;
  autoMergeEnabled: boolean;
  autoFix?: {
    status: "idle" | "running" | "deferred" | "exhausted";
    attemptCount: number;
    maxAttempts: number;
  };
  deployments?: GitHubDeploymentStatus[];
  /** Undefined means not fetched; [] means no comments. */
  issueComments?: PrIssueComment[];
  /** Same fetch semantics as issueComments. */
  reviewThreads?: PrReviewThread[];
  autoMerge?: PrAutoMergeView;
  /** Omitted when auto-resolution is disabled so its failure banner stays hidden. */
  autoResolve?: {
    status: "idle" | "running" | "deferred" | "exhausted";
    attemptCount: number;
    maxAttempts: number;
    lastError?: string;
    nextEligibleAt?: number;
  };
}

export interface PrFileStat {
  path: string;
  status: string;
  insertions: number;
  deletions: number;
}

export interface NotableFileChange {
  path: string;
  label: string;
  kind: "doc" | "config" | "image";
  /** Renames and copies map to M. */
  status: "M" | "A" | "D";
}

export interface WsPrLifecycleUpdate {
  type: "pr_lifecycle_update";
  sessionId: string;
  cardId: string;
  phase: "ready" | "creating" | "open" | "merged" | "error";
  headBranch?: string;
  files?: PrFileStat[];
  totalInsertions?: number;
  totalDeletions?: number;
  /** Omission preserves the client's last list. */
  notableFiles?: NotableFileChange[];
  pr?: {
    number: number;
    title: string;
    body?: string;
    url: string;
    baseBranch: string;
    headBranch: string;
    insertions: number;
    deletions: number;
  };
  checks?: ChecksSummary;
  autoMerge?: PrAutoMergeView;
  errorMessage?: string;
  /** Also permits this re-armed card to replace a stale terminal card. */
  previousMergedPr?: {
    number: number;
    url: string;
    title: string;
    baseBranch: string;
  };
}

/** Patch only the file list; leave poller-owned phase, checks, and PR state intact. */
export interface WsPrNotableFiles {
  type: "pr_notable_files";
  sessionId: string;
  cardId: string;
  notableFiles: NotableFileChange[];
}

/** The attached session's PR status at attach: the SSE connect snapshot covers only the sidebar's sessions. */
export interface WsSessionPrStatus {
  type: "session_pr_status";
  sessionId: string;
  status: PrStatusSummary;
}

/** Transient safety signal; the client also checks autoResetMergedBranch. */
export interface WsResetEligible {
  type: "reset_eligible";
  sessionId: string;
  eligible: boolean;
  /** docs/295 — this merge's compaction is no longer on offer; only the reset control is shown. */
  compactionSpent?: boolean;
}
