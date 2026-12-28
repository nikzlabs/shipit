import type { WsChatHistoryMessage } from "../domain-types.js";
import type { RewindAtGapAction } from "../ws-client-messages.js";

export interface WsCommitLinked {
  type: "commit_linked";
  messageIndex: number;
  commitHash: string;
  parentCommitHash: string;
}

export type WsRewindComplete =
  | {
      type: "rewind_complete";
      gapPosition: number;
      action: "chat";
      droppedMessageCount: number;
      snapshotSessionId?: string;
      snapshotExpiresAt?: number;
    }
  | {
      type: "rewind_complete";
      gapPosition: number;
      action: "code";
      commitHash: string;
      snapshotSessionId?: string;
      snapshotExpiresAt?: number;
    }
  | {
      type: "rewind_complete";
      gapPosition: number;
      action: "both";
      droppedMessageCount: number;
      /** Omitted when the session had no auto-commits and "both" degraded to chat-only. */
      commitHash?: string;
      snapshotSessionId?: string;
      snapshotExpiresAt?: number;
    };

export interface WsRewindSnapshotAvailable {
  type: "rewind_snapshot_available";
  sessionId: string;
  action: RewindAtGapAction;
  expiresAt: number;
}

export interface WsRewindRestored {
  type: "rewind_restored";
  sessionId: string;
  action: RewindAtGapAction;
  archivedSessionId?: string;
}

export interface WsRewindPreview {
  type: "rewind_preview";
  gapPosition: number;
  action: RewindAtGapAction;
  discardedTurnGroupCount?: number;
  keptTurnGroupCount?: number;
  fileCount?: number;
  /** docs/007 reqs 6, 9 — why the agent cannot rewind its conversation here in place; names fork. */
  unavailableReason?: string;
}

export interface WsSessionForked {
  type: "session_forked";
  parentSessionId: string;
  childSessionId: string;
  title: string;
  branch: string;
  snapshotSessionId?: string;
  snapshotExpiresAt?: number;
  sessionId?: string;
  sessionName?: string;
}

export interface WsForkBreadcrumb {
  type: "fork_breadcrumb";
  parentSessionId: string;
  message: WsChatHistoryMessage;
}
