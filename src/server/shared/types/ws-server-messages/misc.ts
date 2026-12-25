import type { SubscriptionLimitsMap } from "../usage-limits-types.js";

/**
 * Answer to a client liveness probe (docs/311). Transport bookkeeping: the
 * client's socket layer consumes it, so it never reaches a message handler.
 */
export interface WsPong {
  type: "pong";
  id: string;
}

export interface WsError {
  type: "error";
  message: string;
  code?: string;
  sessionId?: string;
  /** Correlates rejection with the client's optimistic user bubble. */
  requestId?: string;
  /** Shared with the persisted row (its `noticeId`) for replay deduplication. */
  id?: string;
}

/** Complete SSE snapshot; replace the client's map. */
export interface WsSubscriptionLimits {
  type: "subscription_limits";
  limits: SubscriptionLimitsMap;
}
