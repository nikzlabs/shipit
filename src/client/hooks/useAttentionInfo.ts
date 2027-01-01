import { useCallback } from "react";
import { useSessionStore } from "../stores/session-store.js";
import { usePrStore } from "../stores/pr-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import type { PrCardState } from "../stores/pr-store.js";
import type { PrStatusSummary } from "../../server/shared/types/github-types.js";
import type { SessionListRow, WorkspaceBlockKind } from "../../server/shared/types.js";
import { isWorkResolved } from "../../server/shared/session-resolution.js";

/**
 * docs/298-broken-workspace-visibility req 3 — what to say about a workspace
 * ShipIt cannot put into a safe state. Exhaustive by construction: a new
 * `WorkspaceBlockKind` fails to compile until it has a sentence here.
 */
const WORKSPACE_BLOCK_REASON: Record<WorkspaceBlockKind, string> = {
  conflict: "Workspace has an unresolved merge or rebase",
  secret: "Workspace holds a secret that can't be committed",
  unreadable: "Workspace has a file ShipIt can't read",
  "no-repository": "Workspace is no longer a git repository",
  unknown: "Workspace has changes ShipIt can't commit",
};

export interface AttentionInputs {
  card: PrCardState | undefined;
  status: PrStatusSummary | undefined;
  isAgentRunning: boolean;

  awaitingPermission: boolean;

  hasBackgroundTasks: boolean;

  autoFixEnabled: boolean;

  autoResolveEnabled: boolean;
  /** docs/186 and docs/338 — the session's own pause subtracts from the workspace setting. */
  autoFixPaused?: boolean;
  autoResolvePaused?: boolean;
  /**
   * `isWorkResolved`, not `pr-store` state: that store can lag, and a row in "Recently
   * resolved" must never show the attention marker.
   */
  resolved: boolean;

  muted: boolean;
  /**
   * docs/298 — `SessionInfo.workspaceBlock`, or undefined when nothing blocks
   * the checkout. Unlike every other reason here, nothing in the session
   * resolves this one on its own.
   */
  workspaceBlockKind: WorkspaceBlockKind | undefined;
  /** docs/324-scheduled-sessions — from {@link runAttentionReason}; null for any other session. */
  runReason: string | null;
  /** docs/322 — the last turn ended on a question or a plan to approve, and automatic turns wait for the reply. */
  awaitingAnswer: boolean;
  /** docs/354-session-timers req 19 — the session goes on by itself, so it does not wait for input. */
  timerArmed: boolean;
}

/**
 * docs/324-scheduled-sessions reqs 21, 31 — what a scheduled run left for the
 * user, besides a question. The PR silences below assume the PR is all a session
 * has open; for a run, these are open as well, so they come first.
 */
export function runAttentionReason(session: SessionListRow, statusCardOn: boolean): string | null {
  if (!session.scheduleId) return null;
  if (session.lastTurnOutcome === "quota-refused") return "Run stopped: out of quota";
  if (session.lastTurnOutcome === "errored") return "Run stopped on an error";
  const steps = statusCardOn ? session.manualStepCount ?? 0 : 0;
  if (steps > 0) return steps === 1 ? "A manual step needs you" : `${steps} manual steps need you`;
  return null;
}

/** The inputs a session row decides by itself, the same for every caller. */
export function rowAttentionInputs(
  session: SessionListRow,
  statusCardOn: boolean,
): Pick<
  AttentionInputs,
  "resolved" | "muted" | "workspaceBlockKind" | "runReason" | "awaitingAnswer" | "timerArmed" | "autoFixPaused" | "autoResolvePaused"
> {
  return {
    autoFixPaused: !!session.autoFixCiPaused,
    autoResolvePaused: !!session.autoResolveConflictsPaused,
    resolved: isWorkResolved(session),
    muted: !!session.mutedAt,
    workspaceBlockKind: session.workspaceBlock,
    runReason: runAttentionReason(session, statusCardOn),
    awaitingAnswer: !!session.awaitingAnswer,
    timerArmed: !!session.timerDueAt,
  };
}

/**
 * Pure derivation of a session's attention reason from store snapshots.
 * Returns the highest-priority reason string, or `null` if no attention
 * is needed. This is the single source of truth for "session needs
 * attention" — the sidebar border, the tooltip, and notifications all
 * derive from this function so they can never disagree.
 *
 * Auto-behaviors (auto-fix, auto-resolve, auto-merge) move the ball out of
 * the user's court: when one is enabled and still has a path forward
 * (queued, running, cooling down, or with retry budget left), this returns
 * `null` so we stay silent. We only surface a reason at the *terminal*
 * state — the loop exhausted its attempts, hit a config blocker it can't
 * pass, or no automation covers the stop at all.
 */
export function computeAttentionReason({
  card,
  status,
  isAgentRunning,
  awaitingPermission,
  hasBackgroundTasks,
  autoFixEnabled,
  autoResolveEnabled,
  autoFixPaused,
  autoResolvePaused,
  resolved,
  muted,
  workspaceBlockKind,
  runReason,
  awaitingAnswer,
  timerArmed,
}: AttentionInputs): string | null {
  if (muted) return null;

  const checks = card?.checks;
  const autoFix = card?.autoFix;
  const autoResolve = card?.autoResolve;
  const autoMerge = card?.autoMerge;
  const prState = status?.prState;
  const mergeable = status?.mergeable;

  // Before `isAgentRunning`: the agent counts as running while it is held inside the gated
  // call.
  if (awaitingPermission) return "Needs your approval to continue";

  // docs/298-broken-workspace-visibility reqs 3-5 — a workspace ShipIt cannot
  // put into a safe state. It sits above the two short-circuits below because
  // neither premise holds for it: no turn repairs a stuck rebase by finishing,
  // and a merged PR does not make an uncommittable checkout stop needing the
  // user. Below the permission prompt, which is the more immediate block.
  if (workspaceBlockKind) return WORKSPACE_BLOCK_REASON[workspaceBlockKind];

  if (isAgentRunning) return null;

  if (resolved) return null;

  // Before every rule that waits for other work to end: none of that work answers the question,
  // and docs/322 holds the automatic turns it would start.
  if (awaitingAnswer) return "Waiting for your answer";

  if (hasBackgroundTasks) return null;

  if (runReason) return runReason;

  if (prState === "merged" || prState === "closed") return null;
  if (card?.phase === "merged" || card?.phase === "closed") return null;

  const ciFailed = checks?.state === "failure";
  if (ciFailed) {
    if (autoFix?.status === "exhausted") return `CI fix failed after ${autoFix.maxAttempts} attempts`;
    const autoFixing = autoFix?.status === "running" || (autoFixEnabled && !autoFixPaused);
    if (!autoFixing) return "CI checks failed";
  }

  // Auto-fix and auto-resolve cannot repair this one.
  const notStarted = checks?.startupFailures?.length ? "A CI workflow did not start" : null;

  // Not inside the CI branch: a CI failure auto-fix is handling must not hide a conflict nobody is.
  if (prState === "open" && mergeable === "conflicting") {
    if (autoResolve?.status === "exhausted") return `Conflict resolution failed after ${autoResolve.maxAttempts} attempts`;
    if (autoResolve?.status === "running") return null;
    if (autoResolveEnabled && !autoResolvePaused) return notStarted;
    return "PR has merge conflicts";
  }

  if (prState === "open" && autoMerge?.mergeCheck?.state === "failed") return "The check command failed, so the PR did not merge";

  if (!ciFailed && autoMerge?.error) {
    return "Auto-merge needs repo configuration";
  }

  // After what stops the merge, which this does not.
  if (notStarted) return notStarted;

  if (ciFailed) return null;

  if (checks?.state === "pending") return null;

  if (autoMerge?.enabled) return null;

  if (timerArmed) return null;

  return "Waiting for your input";
}

/**
 * The row's own fields are read from the row passed in rather than looked up:
 * its `SessionInfo` may come from a list the store has not caught up with — or
 * from All sessions, which the sidebar list does not hold — and a lookup would
 * contradict the row itself.
 */
export function useAttentionInfo(session: SessionListRow): string | null {
  const sessionId = session.id;
  const card = usePrStore((s) => s.cardBySession[sessionId]);
  const status = usePrStore((s) => s.statusBySession[sessionId]);
  const isAgentRunning = useSessionStore((s) => s.activeRunnerSessions.has(sessionId));
  const awaitingPermission = useSessionStore((s) => s.awaitingPermissionSessions.has(sessionId));
  const hasBackgroundTasks = useSessionStore((s) => s.backgroundTaskSessions.has(sessionId));
  const autoFixEnabled = useSettingsStore((s) => s.autoFixCi);
  const autoResolveEnabled = useSettingsStore((s) => s.autoResolveConflicts);
  const statusCardOn = useSettingsStore((s) => s.sessionStatusCard);
  return computeAttentionReason({
    card, status, isAgentRunning, awaitingPermission, hasBackgroundTasks, autoFixEnabled, autoResolveEnabled,
    ...rowAttentionInputs(session, statusCardOn),
  });
}

/** The same answer for a list: the returned function changes only when an input of an attention reason does. */
export function useAttentionReasonOf(): (session: SessionListRow) => string | null {
  const activeRunnerSessions = useSessionStore((s) => s.activeRunnerSessions);
  const awaitingPermissionSessions = useSessionStore((s) => s.awaitingPermissionSessions);
  const backgroundTaskSessions = useSessionStore((s) => s.backgroundTaskSessions);
  const cardBySession = usePrStore((s) => s.cardBySession);
  const statusBySession = usePrStore((s) => s.statusBySession);
  const autoFixEnabled = useSettingsStore((s) => s.autoFixCi);
  const autoResolveEnabled = useSettingsStore((s) => s.autoResolveConflicts);
  const statusCardOn = useSettingsStore((s) => s.sessionStatusCard);

  return useCallback((session: SessionListRow) => computeAttentionReason({
    card: cardBySession[session.id],
    status: statusBySession[session.id],
    isAgentRunning: activeRunnerSessions.has(session.id),
    awaitingPermission: awaitingPermissionSessions.has(session.id),
    hasBackgroundTasks: backgroundTaskSessions.has(session.id),
    autoFixEnabled,
    autoResolveEnabled,
    ...rowAttentionInputs(session, statusCardOn),
  }), [activeRunnerSessions, awaitingPermissionSessions, backgroundTaskSessions, cardBySession, statusBySession, autoFixEnabled, autoResolveEnabled, statusCardOn]);
}
