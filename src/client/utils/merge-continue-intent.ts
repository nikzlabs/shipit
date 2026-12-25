import { usePrStore } from "../stores/pr-store.js";
import {
  compactAfterMergeEnabled,
  contextUnderCompactionMinimum,
  useSessionStore,
} from "../stores/session-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { isCompactCommand } from "../../server/shared/compact-command.js";
import { isGoalCommand } from "../../server/shared/goal-command.js";
import { getSavedMergeContinueOptOut, readOptOutSessionKey } from "./local-storage.js";

/**
 * The per-send intent for the two post-merge controls (docs/218,
 * docs/295-compact-context-on-merge). For the reset only an opt-out is carried; when absent,
 * the server's setting and eligibility checks decide. A card button is the user's click, so it
 * honours the untick; a wake turn never reaches this function.
 * The server keeps the compaction choice for the session, so the frame carries it only while
 * the last click is still being saved; otherwise a send could overtake that write.
 */
export interface MergeContinueFrameFields {
  resetMergedBranch?: boolean;
  compactContext?: boolean;
}

export function mergeContinueFrameFields(
  sessionId: string | undefined,
): MergeContinueFrameFields {
  if (!sessionId) return {};
  const optOut = usePrStore.getState().mergeContinueOptOutBySession[sessionId]
    ?? getSavedMergeContinueOptOut(sessionId);
  const unsavedCompact = useSessionStore.getState().pendingCompactAfterMerge[sessionId];
  return {
    ...(optOut.reset ? { resetMergedBranch: false } : {}),
    ...(unsavedCompact !== undefined ? { compactContext: unsavedCompact } : {}),
  };
}

/**
 * Predicts whether ShipIt compacts before this message's turn, so that the message can open in
 * the queue strip. The server decides (`shouldCompactBeforeTurn`) and its messages correct a
 * wrong guess. `!isLoading` is needed because a mid-turn send is queued or steered.
 * `/compact` and `/goal` are not predicted.
 */
export function compactRunsBeforeTurn(sessionId: string | undefined, text: string): boolean {
  if (!sessionId) return false;
  const trimmed = text.trim();
  if (isCompactCommand(trimmed) || isGoalCommand(trimmed)) return false;
  if (useSessionStore.getState().isLoading) return false;
  if (!usePrStore.getState().resetEligibleBySession[sessionId]) return false;
  if (usePrStore.getState().compactionSpentBySession[sessionId]) return false;
  if (!useSettingsStore.getState().autoResetMergedBranch) return false;
  const ui = useUiStore.getState();
  const supportsCompaction =
    ui.agentList.find((a) => a.id === ui.activeAgentId)?.supportsCompaction ?? false;
  if (!supportsCompaction) return false;
  const minimum = useSettingsStore.getState().compactionMinContextTokens;
  if (contextUnderCompactionMinimum(useSessionStore.getState(), sessionId, minimum)) return false;
  return compactAfterMergeEnabled(useSessionStore.getState(), sessionId);
}

/**
 * Spends the reset untick that this send carried (docs/218). Call only after the frame was
 * accepted (sent, or held for a reconnect), so a dropped send keeps the choice. Every caller of
 * `mergeContinueFrameFields` must pair it with this. The compaction untick belongs to the
 * session and is never spent (docs/295).
 */
export function consumeMergeContinueIntent(
  sessionId: string | undefined,
  carried: MergeContinueFrameFields,
): void {
  if (!sessionId) return;
  // Spend exactly what this send took, never "whatever is stored now". The HTTP
  // path snapshots the intent, awaits a response, and would otherwise delete an
  // untick the user made WHILE the request was in flight — a choice that send
  // never carried, for a message that has not gone yet.
  if (carried.resetMergedBranch === false) usePrStore.getState().setMergeContinueOptOut(sessionId, "reset", false);
}

/**
 * The composer memoises the opt-out and a send reads it afresh, so without this a tab could
 * show one choice and send another. `storage` fires only in the other tabs.
 */
export function syncMergeContinueOptOutAcrossTabs(): () => void {
  const onStorage = (event: StorageEvent) => {
    const sessionId = readOptOutSessionKey(event.key);
    if (!sessionId) return;
    const stored = getSavedMergeContinueOptOut(sessionId);
    usePrStore.setState((state) => ({
      mergeContinueOptOutBySession: {
        ...state.mergeContinueOptOutBySession,
        [sessionId]: stored,
      },
    }));
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
