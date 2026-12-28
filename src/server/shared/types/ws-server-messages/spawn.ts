import type { ArmedItem, ChildMergedCard, SelfMergeWatchCard, SessionReportCard, TimerCard } from "../domain-types.js";

export interface ShipitFixMeta {
  sourceRef: string;
  /** True only for the exact deployed build commit. */
  sourceExact: boolean;
  refSource?: "build-id" | "checkout-head";
  targetRepo?: string;
  diagnosis?: string;
}

export type SpawnFailureReason =
  | "quota_per_turn"
  | "quota_per_parent"
  | "invalid_request"
  | "parent_missing"
  | "error";

export interface WsSessionSpawned {
  type: "session_spawned";
  sessionId: string;
  childSessionId: string;
  title: string;
  branch?: string;
  spawnedAt: string;
  shipitFix?: ShipitFixMeta;
}

export interface WsSessionSpawnFailed {
  type: "session_spawn_failed";
  sessionId: string;
  /** Generated replay-deduplication key; no child exists to supply one. */
  id: string;
  message: string;
  statusCode: number;
  reason: SpawnFailureReason;
  title?: string;
  promptPreview?: string;
  shipitSource?: boolean;
  failedAt: string;
}

export interface WsChildMergedCard {
  type: "child_merged_card";
  sessionId: string;
  card: ChildMergedCard;
}

export interface WsSessionReportCard {
  type: "session_report_card";
  /** Recipient session. */
  sessionId: string;
  card: SessionReportCard;
}

export interface WsSelfMergeWatchCard {
  type: "self_merge_watch_card";
  sessionId: string;
  card: SelfMergeWatchCard;
}

/** Sent when a timer is set, and again when it ends. */
export interface WsTimerCard {
  type: "timer_card";
  sessionId: string;
  card: TimerCard;
}

/** docs/354-session-timers — the session's whole list, on every change of it. */
export interface WsArmedItems {
  type: "armed_items";
  sessionId: string;
  items: ArmedItem[];
}
