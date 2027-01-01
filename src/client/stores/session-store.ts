import { create } from "zustand";
import { saveDraftMessage } from "../utils/local-storage.js";
import type { ChatMessage } from "../components/MessageList.js";
import type { StreamingActivity } from "../components/StreamingIndicator.js";
import type { AgentMergeSetBy, ChildSessionLimit, SessionCapabilities, SessionListRow, SessionStatus, TurnUsage, RescuePhase, WsRewindPreview, WsReturnedQueueMessage, AgentId, ContainerFreshness, SessionSecretBlock, IssueRef, RewindAtGapAction } from "../../server/shared/types.js";
import type { AgentGoal } from "../../server/shared/types/agent-types.js";
import type { ArmedItem } from "../../server/shared/types.js";
import { latestContextTokens } from "../../server/shared/compaction-threshold.js";
import { reuseUnchangedRows } from "../utils/session-rows.js";
import { useUiStore } from "./ui-store.js";

/**
 * docs/144 — a transient sub-agent spawn spinner ("Asking Codex…"), live only
 * while the `shipit agent` call is in flight. Status only; never persisted. The
 * TERMINAL "Consulted Codex · 47s" record is NOT here — it's a persisted
 * `subAgentConsult` chat message that survives a switch/reload. When that card
 * arrives the spinner is removed by `spawnId`.
 */
export interface SubAgentSpawnChip {
  spawnId: string;
  subAgentId: AgentId;
}

/**
 * A row in the queue strip. `requestId` and `bubble` exist only on a predicted entry, which
 * this browser added at send time (`utils/predicted-queue.ts`). A server entry has `id`
 * instead: the `clientRequestId` of the message.
 */
export interface QueuedMessageEntry {
  text: string;
  position: number;
  id?: string;
  requestId?: string;
  bubble?: ChatMessage;
}

export interface RescueState {
  phase: RescuePhase;
  reason?: string;
  message?: string;

  startedAt?: number;
}

/** A session's status card and goal, as its socket last sent them (`session_details`). */
export interface SessionDetails {
  sessionStatus: SessionStatus | null;
  agentGoal: AgentGoal | null;
  /** docs/295-compact-context-on-merge req 5 — the server's saved choice. Absent means on. */
  compactAfterMergeOff?: boolean;
  /** docs/359-agent-cards-per-session — whose switch hides the status card here, if one does. */
  agentCardsOffBy?: { sessionId: string; title: string };
  /** docs/362-agent-merge-per-session — the value that decides here in place of the repository's. */
  agentMergeSetBy?: AgentMergeSetBy;
  /** docs/363-child-session-limit — set for this session in place of the default. */
  childLimit?: ChildSessionLimit;
  /** docs/360-session-instructions — the text an API client set for this session. */
  instructions?: string;
}

export interface RewindRecovery {
  sessionId: string;
  action: RewindAtGapAction;
  expiresAt: number;
}

interface SessionState {
  sessionId: string | undefined;
  messages: ChatMessage[];
  isLoading: boolean;
  activity: StreamingActivity | undefined;
  /**
   * docs/178 — a compaction is in flight. Set true on a `compaction_status`
   * with `active:true`, cleared on `active:false` (or when the matching card
   * lands). Never persisted — purely a live progress signal; it is what the
   * agent status bar says instead of the current activity.
   */
  compacting: boolean;
  /** docs/144: sub-agent spawns in flight, by spawnId. */
  subAgentSpawns: Record<string, SubAgentSpawnChip>;
  /** docs/354-session-timers — what the agent armed in this session, as the server last sent it. */
  armedItems: ArmedItem[];
  /** Counts the changes of the list, so that an older one of a history load is told apart. */
  armedItemsRevision: number;
  creatingRepo: boolean;
  sessions: SessionListRow[];
  /** By session id; not on the rows, which every tab receives again on each change. */
  sessionDetails: Record<string, SessionDetails>;
  /** docs/295-compact-context-on-merge req 5 — a compaction choice clicked and not yet saved, by session. */
  pendingCompactAfterMerge: Record<string, boolean>;
  /**
   * Counts the server's answers to a selection change, by session. A refused pick leaves the
   * session row unchanged, so the row alone cannot end the optimistic pick (docs/252).
   */
  modelSelectionEcho: Record<string, number>;
  activeRunnerSessions: Set<string>;
  /** docs/285: the runner generation of each session, as the server last sent it. */
  runnerIncarnations: Record<string, number>;
  /**
   * docs/285: bumped when the active session's runner was replaced, so that its WebSocket
   * attaches again; the old socket stays open but silent.
   */
  staleRunnerNonce: number;

  awaitingPermissionSessions: Set<string>;
  /**
   * docs/235: sessions with background tasks, mapped to the task descriptions (empty when not
   * known). Do not fold into `activeRunnerSessions`, which its readers take as "a turn is in
   * flight". Keeps the descriptions because the status line is restored from them at turn end.
   */
  backgroundTaskSessions: Map<string, string[]>;
  queuedMessages: QueuedMessageEntry[];
  rewindPreviews: Record<string, WsRewindPreview>;
  rewindRecoveries: Record<string, RewindRecovery>;

  pendingWsMessage: Record<string, unknown> | undefined;

  prefillText: string | undefined;
  /**
   * planning#322: the issue this session was seeded with. Stays until the message is sent, and
   * only a send to that session attaches it.
   */
  pendingIssueRef: { sessionId: string; ref: IssueRef } | undefined;

  quoteReplyText: string | undefined;

  /**
   * docs/330-stop-returns-queued-messages — the messages that a Stop took out of the queue,
   * until the composer of their session has them. Scoped by `sessionId`: the composer of
   * another session must not take them.
   */
  returnedToComposer: { sessionId: string; messages: WsReturnedQueueMessage[] } | undefined;

  historyLoaded: boolean;

  rescueState: RescueState | null;

  recoveryActionError: string | null;

  interruptError: string | null;

  pauseNotice: { reason: "agent-reclaimed" | "memory-pressure"; idleMs?: number; at: number } | null;

  memoryExhausted: { countInWindow: number; windowMs: number; threshold: number; at: number } | null;

  containerFreshness: ContainerFreshness | null;
  /** The user asked for a restart of the agent container when the turn ends. */
  restartScheduled: boolean;
  /**
   * docs/213 / planning#317 — non-null while the active session's auto-commit is
   * refused because a likely credential sits in the working tree. Drives the
   * sticky `SecretBlockBanner`; the accompanying chat notice is a separate,
   * scrollable transcript row. Seeded on attach/session-switch from
   * `secret_block_status` and cleared when a commit lands.
   */
  secretBlock: SessionSecretBlock | null;

  turnUsage: Record<string, TurnUsage[]>;

  setSessionId: (id: string | undefined) => void;
  setMessages: (
    messages: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[]),
  ) => void;
  setIsLoading: (loading: boolean) => void;
  setActivity: (activity: StreamingActivity | undefined) => void;
  setCompacting: (compacting: boolean) => void;

  upsertSubAgentSpawn: (chip: SubAgentSpawnChip) => void;

  removeSubAgentSpawn: (spawnId: string) => void;
  setHistoryLoaded: (loaded: boolean) => void;
  setRescueState: (state: RescueState | null) => void;
  setRecoveryActionError: (error: string | null) => void;
  setInterruptError: (error: string | null) => void;
  setPauseNotice: (notice: SessionState["pauseNotice"]) => void;
  setMemoryExhausted: (notice: SessionState["memoryExhausted"]) => void;
  setContainerFreshness: (freshness: ContainerFreshness | null) => void;
  setRestartScheduled: (restartScheduled: boolean) => void;
  setSecretBlock: (block: SessionSecretBlock | null) => void;
  setSessionDetails: (sessionId: string, details: SessionDetails) => void;
  setSessions: (
    sessions: SessionListRow[] | ((prev: SessionListRow[]) => SessionListRow[]),
  ) => void;

  bumpModelSelectionEcho: (sessionId: string) => void;

  setAutoFixCiPaused: (sessionId: string, paused: boolean) => Promise<void>;
  setAutoResolveConflictsPaused: (sessionId: string, paused: boolean) => Promise<void>;
  /** docs/295-compact-context-on-merge reqs 5, 16 — the post-merge compaction, kept for the session. */
  setCompactAfterMerge: (sessionId: string, enabled: boolean) => Promise<void>;

  setPinned: (sessionId: string, pinned: boolean) => Promise<void>;

  setKeepPreviewRunning: (sessionId: string, enabled: boolean) => Promise<void>;
  /**
   * docs/342-transient-provider-retry req 9 — the server's `session_transient_retry`, newest
   * first: no list fetch or cached row can overwrite it. Absent until the first event.
   */
  transientRetries: Record<string, string | null>;
  setTransientRetryAt: (sessionId: string, at: string | undefined) => void;
  /** A `session_list` carries these rows as they are now; their row value applies again. */
  forgetTransientRetries: (sessionIds: readonly string[]) => void;

  setMuted: (sessionId: string, muted: boolean) => Promise<void>;

  reorderPins: (remoteUrl: string, ids: string[]) => Promise<void>;
  setCreatingRepo: (creating: boolean) => void;
  setActiveRunnerSessions: (
    updater: (prev: Set<string>) => Set<string>,
  ) => void;
  /**
   * docs/285 — fold in the server's view of runner generations, and raise
   * `staleRunnerNonce` if the ACTIVE session's moved.
   *
   * `merge` distinguishes the two shapes that arrive here: the SSE connect
   * snapshot is authoritative and replaces the map, while a live per-session
   * signal carries one entry and must not erase what it does not mention.
   */
  noteRunnerIncarnations: (
    next: Record<string, number>,

    opts?: { merge?: boolean; live?: boolean },
  ) => void;
  setAwaitingPermissionSessions: (
    updater: (prev: Set<string>) => Set<string>,
  ) => void;
  setBackgroundTaskSessions: (
    updater: (prev: Map<string, string[]>) => Map<string, string[]>,
  ) => void;
  setQueuedMessages: (
    messages: QueuedMessageEntry[] | ((prev: QueuedMessageEntry[]) => QueuedMessageEntry[]),
  ) => void;
  setRewindPreview: (preview: WsRewindPreview) => void;
  setRewindRecovery: (recovery: RewindRecovery | null) => void;
  /** A turn started in that session: its in-place rewind can no longer be undone. */
  dropRewindRecovery: (sessionId: string) => void;
  setPendingWsMessage: (message: Record<string, unknown> | undefined) => void;

  setPrefillText: (text: string | undefined) => void;
  setPendingIssueRef: (pending: { sessionId: string; ref: IssueRef } | undefined) => void;

  setQuoteReplyText: (text: string | undefined) => void;
  setReturnedToComposer: (
    returned: { sessionId: string; messages: WsReturnedQueueMessage[] } | undefined,
  ) => void;

  appendTurnUsage: (sessionId: string, turn: TurnUsage) => void;

  setTurnUsageForSession: (sessionId: string, turns: TurnUsage[]) => void;
  reset: () => void;

  allSessions: SessionListRow[];
  allSessionsDialogOpen: boolean;
  /**
   * The repository the dialog was opened from, which can differ from the active session's;
   * `undefined` falls back to that one.
   */
  allSessionsDialogRepoUrl: string | undefined;
  setAllSessionsDialogOpen: (open: boolean, repoUrl?: string) => void;
  fetchAllSessions: () => Promise<SessionListRow[]>;
  unarchiveSession: (sessionId: string) => Promise<void>;

  archiveSession: (sessionId: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  refreshSessions: () => Promise<void>;

  createOpsSession: (targetSessionId?: string) => Promise<string | null>;

  createSandboxSession: (capabilities: SessionCapabilities) => Promise<string | null>;
}

const initialResettableState = {
  messages: [] as ChatMessage[],
  isLoading: false,
  activity: undefined as StreamingActivity | undefined,
  compacting: false,
  subAgentSpawns: {},
  armedItems: [] as ArmedItem[],
  armedItemsRevision: 0,
  creatingRepo: false,
  queuedMessages: [] as QueuedMessageEntry[],
  rewindPreviews: {} as Record<string, WsRewindPreview>,
  pendingWsMessage: undefined as Record<string, unknown> | undefined,
  prefillText: undefined as string | undefined,
  pendingIssueRef: undefined as { sessionId: string; ref: IssueRef } | undefined,
  quoteReplyText: undefined as string | undefined,
  returnedToComposer: undefined as { sessionId: string; messages: WsReturnedQueueMessage[] } | undefined,
  historyLoaded: false,
  rescueState: null as RescueState | null,
  recoveryActionError: null as string | null,
  interruptError: null as string | null,
  pauseNotice: null as SessionState["pauseNotice"],
  memoryExhausted: null as SessionState["memoryExhausted"],
  containerFreshness: null as ContainerFreshness | null,
  restartScheduled: false,
  secretBlock: null as SessionSecretBlock | null,
  sessionDetails: {} as Record<string, SessionDetails>,
};

const initialTurnUsage: Record<string, TurnUsage[]> = {};

/**
 * docs/295-compact-context-on-merge reqs 5, 16 — what the composer box and the PR menu switch
 * show: the user's last click until its write settles, then the server's value.
 */
export function compactAfterMergeEnabled(
  state: Pick<SessionState, "pendingCompactAfterMerge" | "sessionDetails">,
  sessionId: string,
): boolean {
  return state.pendingCompactAfterMerge[sessionId] ?? !state.sessionDetails[sessionId]?.compactAfterMergeOff;
}

/**
 * docs/295-compact-context-on-merge req 15 — read with the server's own function: the last turn
 * that read a size, or a compaction card newer than it. An unknown size is not under.
 */
export function contextUnderCompactionMinimum(
  state: Pick<SessionState, "sessionId" | "turnUsage" | "messages">,
  sessionId: string,
  minimum: number,
): boolean {
  // The store holds only the transcript of the session on screen.
  const messages = state.sessionId === sessionId ? state.messages : [];
  let lastCompaction: ChatMessage["compaction"];
  for (let i = messages.length - 1; i >= 0 && !lastCompaction; i--) lastCompaction = messages[i].compaction;
  const context = latestContextTokens(state.turnUsage[sessionId] ?? [], lastCompaction);
  return context !== undefined && context < minimum;
}

// One session's writes go out one after another, so the saved choice is the last click.
const compactAfterMergeWrites = new Map<string, Promise<void>>();

async function postCompactAfterMerge(sessionId: string, enabled: boolean): Promise<string | undefined> {
  const failed = "Failed to change the compaction after a merge";
  try {
    const res = await fetch(`/api/sessions/${sessionId}/pr/compact-after-merge`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (res.ok) return undefined;
    const data = await res.json().catch(() => ({})) as { error?: string };
    return data.error ?? failed;
  } catch (err) {
    console.error("[session-store] Compact-after-merge toggle failed:", err);
    return failed;
  }
}

export const useSessionStore = create<SessionState>((set, get) => ({
  sessionId: undefined,
  ...initialResettableState,
  pendingCompactAfterMerge: {},
  sessions: [] as SessionListRow[],
  modelSelectionEcho: {},
  activeRunnerSessions: new Set<string>(),
  runnerIncarnations: {},
  staleRunnerNonce: 0,
  awaitingPermissionSessions: new Set<string>(),
  backgroundTaskSessions: new Map<string, string[]>(),
  rewindRecoveries: {},
  turnUsage: initialTurnUsage,
  allSessions: [] as SessionListRow[],
  transientRetries: {},
  allSessionsDialogOpen: false,
  allSessionsDialogRepoUrl: undefined,

  setSessionId: (sessionId) => set({ sessionId }),

  setMessages: (messages) =>
    set((state) => ({
      messages:
        typeof messages === "function" ? messages(state.messages) : messages,
    })),

  setIsLoading: (isLoading) => set({ isLoading }),

  setActivity: (activity) => set({ activity }),

  setCompacting: (compacting) => set({ compacting }),
  upsertSubAgentSpawn: (chip) =>
    set((s) => ({ subAgentSpawns: { ...s.subAgentSpawns, [chip.spawnId]: chip } })),
  removeSubAgentSpawn: (spawnId) =>
    set((s) => {
      if (!(spawnId in s.subAgentSpawns)) return s;
      const next = Object.fromEntries(
        Object.entries(s.subAgentSpawns).filter(([id]) => id !== spawnId),
      );
      return { subAgentSpawns: next };
    }),

  setHistoryLoaded: (historyLoaded) => set({ historyLoaded }),

  setRescueState: (rescueState) => set({ rescueState }),

  setRecoveryActionError: (recoveryActionError) => set({ recoveryActionError }),

  setInterruptError: (interruptError) => set({ interruptError }),

  setPauseNotice: (pauseNotice) => set({ pauseNotice }),

  setMemoryExhausted: (memoryExhausted) => set({ memoryExhausted }),

  setContainerFreshness: (containerFreshness) => set({ containerFreshness }),
  setRestartScheduled: (restartScheduled) => set({ restartScheduled }),
  setSecretBlock: (secretBlock) => set({ secretBlock }),

  setSessionDetails: (sessionId, details) =>
    set((state) => ({ sessionDetails: { ...state.sessionDetails, [sessionId]: details } })),

  setSessions: (sessions) =>
    set((state) => ({
      sessions: reuseUnchangedRows(
        state.sessions,
        typeof sessions === "function" ? sessions(state.sessions) : sessions,
      ),
    })),

  bumpModelSelectionEcho: (sessionId) =>
    set((state) => ({
      modelSelectionEcho: {
        ...state.modelSelectionEcho,
        [sessionId]: (state.modelSelectionEcho[sessionId] ?? 0) + 1,
      },
    })),

  setAutoFixCiPaused: async (sessionId, paused) => {
    const patch = (value: boolean) =>
      set((state) => ({
        sessions: state.sessions.map((s) =>
          s.id === sessionId ? { ...s, autoFixCiPaused: value } : s,
        ),
      }));
    const prev = get().sessions.find((s) => s.id === sessionId)?.autoFixCiPaused ?? false;
    patch(paused);              
    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/auto-fix-pause`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ paused }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        console.error("[session-store] Auto-fix pause toggle failed:", data.error);
        patch(prev);          
      }
    } catch (err) {
      console.error("[session-store] Auto-fix pause toggle failed:", err);
      patch(prev);
    }
  },

  setAutoResolveConflictsPaused: async (sessionId, paused) => {
    const patch = (value: boolean) =>
      set((state) => ({
        sessions: state.sessions.map((s) =>
          s.id === sessionId ? { ...s, autoResolveConflictsPaused: value } : s,
        ),
      }));
    const prev = get().sessions.find((s) => s.id === sessionId)?.autoResolveConflictsPaused ?? false;
    patch(paused);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/auto-resolve-pause`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ paused }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        console.error("[session-store] Auto-resolve pause toggle failed:", data.error);
        patch(prev);
      }
    } catch (err) {
      console.error("[session-store] Auto-resolve pause toggle failed:", err);
      patch(prev);
    }
  },

  setCompactAfterMerge: (sessionId, enabled) => {
    set((state) => ({ pendingCompactAfterMerge: { ...state.pendingCompactAfterMerge, [sessionId]: enabled } }));
    const previous = compactAfterMergeWrites.get(sessionId);
    let tail: Promise<void> | undefined = undefined;
    tail = (async () => {
      await previous;
      const error = await postCompactAfterMerge(sessionId, enabled);
      if (error) {
        useUiStore.getState().setToast({ message: error });
      } else {
        // The response can beat the `session_details` that confirms it, also after a switch
        // emptied `sessionDetails`; the next one replaces this entry whole.
        set((state) => {
          const details = state.sessionDetails[sessionId] ?? { sessionStatus: null, agentGoal: null };
          return { sessionDetails: { ...state.sessionDetails, [sessionId]: { ...details, compactAfterMergeOff: !enabled } } };
        });
      }
      if (compactAfterMergeWrites.get(sessionId) !== tail) return;
      compactAfterMergeWrites.delete(sessionId);
      set((state) => {
        const pending = { ...state.pendingCompactAfterMerge };
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete pending[sessionId];
        return { pendingCompactAfterMerge: pending };
      });
    })();
    compactAfterMergeWrites.set(sessionId, tail);
    return tail;
  },

  setPinned: async (sessionId, pinned) => {
    const patch = (value: string | undefined) =>
      set((state) => ({
        sessions: state.sessions.map((s) =>
          s.id === sessionId ? { ...s, pinnedAt: value } : s,
        ),
      }));
    const prev = get().sessions.find((s) => s.id === sessionId)?.pinnedAt;
    patch(pinned ? new Date().toISOString() : undefined);              
    try {
      const res = await fetch(`/api/sessions/${sessionId}/pin`, {
        method: pinned ? "POST" : "DELETE",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        console.error("[session-store] Pin toggle failed:", data.error);
        patch(prev);          
      }
      // On success the server broadcasts session_list, which reconciles ordering.
    } catch (err) {
      console.error("[session-store] Pin toggle failed:", err);
      patch(prev);          
    }
  },

  setTransientRetryAt: (sessionId, at) =>
    set((state) => ({ transientRetries: { ...state.transientRetries, [sessionId]: at ?? null } })),

  forgetTransientRetries: (sessionIds) => {
    const current = get().transientRetries;
    if (!sessionIds.some((id) => id in current)) return;
    const drop = new Set(sessionIds);
    set({ transientRetries: Object.fromEntries(Object.entries(current).filter(([id]) => !drop.has(id))) });
  },

  setKeepPreviewRunning: async (sessionId, enabled) => {

    const patch = (value: boolean) =>
      set((state) => ({
        sessions: state.sessions.map((s) =>
          s.id === sessionId ? { ...s, keepPreviewRunning: value || undefined } : s,
        ),
        allSessions: state.allSessions.map((s) =>
          s.id === sessionId ? { ...s, keepPreviewRunning: value || undefined } : s,
        ),
      }));

    // An archived row is only in `allSessions`.
    const prev = (get().sessions.find((s) => s.id === sessionId)
      ?? get().allSessions.find((s) => s.id === sessionId))?.keepPreviewRunning ?? false;
    patch(enabled);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/keep-preview-running`, {
        method: "PUT",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        patch(prev);
        useUiStore.getState().setToast({ message: data.error ?? "Failed to update preview reservation" });
      }
    } catch (err) {
      console.error("[session-store] Preview reservation toggle failed:", err);
      patch(prev);
      useUiStore.getState().setToast({ message: "Failed to update preview reservation" });
    }
  },

  setMuted: async (sessionId, muted) => {

    const patch = (value: string | undefined) =>
      set((state) => ({
        sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, mutedAt: value } : s)),
        allSessions: state.allSessions.map((s) => (s.id === sessionId ? { ...s, mutedAt: value } : s)),
      }));
    const prev = (get().sessions.find((s) => s.id === sessionId)
      ?? get().allSessions.find((s) => s.id === sessionId))?.mutedAt;

    patch(muted ? new Date().toISOString() : undefined);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/muted`, {
        method: "PUT",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ muted }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        patch(prev);
        useUiStore.getState().setToast({ message: data.error ?? "Failed to update session mute" });
      }
    } catch (err) {
      console.error("[session-store] Mute toggle failed:", err);
      patch(prev);
      useUiStore.getState().setToast({ message: "Failed to update session mute" });
    }
  },

  reorderPins: async (remoteUrl, ids) => {

    const prev = new Map(
      get().sessions.filter((s) => ids.includes(s.id)).map((s) => [s.id, s.pinnedAt]),
    );
    const restorePins = () => set((state) => ({
      sessions: state.sessions.map((s) => (prev.has(s.id) ? { ...s, pinnedAt: prev.get(s.id) } : s)),
    }));

    const base = Date.now();
    set((state) => ({
      sessions: state.sessions.map((s) => {
        const idx = ids.indexOf(s.id);
        return idx >= 0 ? { ...s, pinnedAt: new Date(base - idx * 1000).toISOString() } : s;
      }),
    }));
    try {
      const res = await fetch("/api/sessions/pin-order", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ remoteUrl, ids }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        console.error("[session-store] Pin reorder failed:", data.error);
        restorePins();
      }
    } catch (err) {
      console.error("[session-store] Pin reorder failed:", err);
      restorePins();
    }
  },

  setCreatingRepo: (creatingRepo) => set({ creatingRepo }),

  setActiveRunnerSessions: (updater) =>
    set((state) => ({
      activeRunnerSessions: updater(state.activeRunnerSessions),
    })),

  noteRunnerIncarnations: (next, opts) =>
    set((state) => {
      const merged = opts?.merge
        ? { ...state.runnerIncarnations, ...next }
        : next;
      const active = state.sessionId;

      const previous = active ? state.runnerIncarnations[active] : undefined;
      const current = active ? merged[active] : undefined;

      const replaced =
        active !== null
        && current !== undefined
        && (opts?.live === true

          ? previous === undefined || current > previous
          : previous !== undefined && current > previous);
      return {
        runnerIncarnations: merged,
        staleRunnerNonce: replaced ? state.staleRunnerNonce + 1 : state.staleRunnerNonce,
      };
    }),

  setAwaitingPermissionSessions: (updater) =>
    set((state) => ({
      awaitingPermissionSessions: updater(state.awaitingPermissionSessions),
    })),

  setBackgroundTaskSessions: (updater) =>
    set((state) => ({
      backgroundTaskSessions: updater(state.backgroundTaskSessions),
    })),

  setQueuedMessages: (messages) =>
    set((state) => ({
      queuedMessages:
        typeof messages === "function"
          ? messages(state.queuedMessages)
          : messages,
    })),

  setRewindPreview: (preview) =>
    set((state) => ({
      rewindPreviews: {
        ...state.rewindPreviews,
        [`${preview.gapPosition}:${preview.action}`]: preview,
      },
    })),

  setRewindRecovery: (recovery) =>
    set((state) => {
      if (!recovery) {
        const sid = state.sessionId;
        if (!sid || !(sid in state.rewindRecoveries)) return state;
        const { [sid]: _omit, ...rest } = state.rewindRecoveries;
        return { rewindRecoveries: rest };
      }
      return {
        rewindRecoveries: {
          ...state.rewindRecoveries,
          [recovery.sessionId]: recovery,
        },
      };
    }),

  dropRewindRecovery: (sessionId) =>
    set((state) => {
      const recovery = state.rewindRecoveries[sessionId] as RewindRecovery | undefined;
      // The server keeps a fork's undo through the parent's later turns.
      if (!recovery || recovery.action === "fork") return state;
      const { [sessionId]: _omit, ...rest } = state.rewindRecoveries;
      return { rewindRecoveries: rest };
    }),

  setPendingWsMessage: (pendingWsMessage) => set({ pendingWsMessage }),

  setPrefillText: (prefillText) => set({ prefillText }),

  setPendingIssueRef: (pendingIssueRef) => set({ pendingIssueRef }),

  setQuoteReplyText: (quoteReplyText) => set({ quoteReplyText }),

  setReturnedToComposer: (returnedToComposer) => set({ returnedToComposer }),

  appendTurnUsage: (sessionId, turn) =>
    set((state) => ({
      turnUsage: {
        ...state.turnUsage,
        [sessionId]: [...(state.turnUsage[sessionId] ?? []), turn],
      },
    })),

  setTurnUsageForSession: (sessionId, turns) =>
    set((state) => ({
      turnUsage: { ...state.turnUsage, [sessionId]: turns },
    })),

  reset: () => set(initialResettableState),

  setAllSessionsDialogOpen: (allSessionsDialogOpen, allSessionsDialogRepoUrl) =>
    // An omitted repoUrl clears the previous one.
    set({ allSessionsDialogOpen, allSessionsDialogRepoUrl }),

  fetchAllSessions: async () => {
    const res = await fetch("/api/sessions/all", {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`Failed to load all sessions (${res.status})`);
    const data = await res.json() as { sessions: SessionListRow[] };
    set({ allSessions: data.sessions });
    return data.sessions;
  },

  unarchiveSession: async (sessionId) => {
    const res = await fetch(`/api/sessions/${sessionId}/unarchive`, {
      method: "POST",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Unknown error" })) as { error?: string };
      throw new Error(err.error ?? `Failed to unarchive session (${res.status})`);
    }
    const result = await res.json() as { sessions: SessionListRow[] };
    set((state) => ({
      sessions: reuseUnchangedRows(state.sessions, result.sessions),
      allSessions: state.allSessions.map((s) =>
        s.id === sessionId
          ? { ...s, archived: undefined, userArchived: undefined, diskTier: "hot" as const, dataDeletesAt: undefined }
          : s,
      ),
    }));
  },

  archiveSession: async (sessionId) => {
    const res = await fetch(`/api/sessions/${sessionId}`, {
      method: "DELETE",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Unknown error" })) as { error?: string };
      throw new Error(err.error ?? `Failed to archive session (${res.status})`);
    }
    const result = await res.json() as {
      sessions: SessionListRow[];
      checkoutsRetained?: { sessionId: string; message: string }[];
    };
    // The server keeps a checkout when its commits are on no remote; say so, or the
    // session quietly keeps using disk with nothing to explain it. Archiving a parent
    // archives its children too, so more than one can come back.
    const retained = result.checkoutsRetained ?? [];
    if (retained.length > 0) {
      const others = retained.length - 1;
      useUiStore.getState().setToast({
        message: others > 0
          ? `${retained[0].message} (and ${others} other archived session${others > 1 ? "s" : ""})`
          : retained[0].message,
        variant: "error",
        duration: 15000,
      });
    }
    const archivedTier = retained.some((r) => r.sessionId === sessionId)
      ? "light" as const
      : "evicted" as const;
    set((state) => {

      const { [sessionId]: _omit, ...rest } = state.turnUsage;
      return {
        sessions: reuseUnchangedRows(state.sessions, result.sessions),
        allSessions: state.allSessions.map((s) =>
          s.id === sessionId
            // Mirror the server's released preview reservation in the cached row.
            ? { ...s, archived: true, userArchived: true, diskTier: archivedTier, keepPreviewRunning: undefined, dataDeletesAt: undefined }
            : s,
        ),
        turnUsage: rest,
      };
    });
  },

  renameSession: async (sessionId, title) => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ title }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      useUiStore.getState().setToast({ message: `Failed to rename the session: ${message}`, variant: "error" });
      return;
    }
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === sessionId ? { ...s, title } : s,
      ),
    }));
  },

  refreshSessions: async () => {
    const res = await fetch("/api/bootstrap", {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`Failed to refresh sessions (${res.status})`);
    const data = await res.json() as { sessions: SessionListRow[] };
    get().setSessions(data.sessions);
  },

  createOpsSession: async (targetSessionId) => {
    try {
      const res = await fetch("/api/sessions/new/template", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          templateId: "ops",
          ...(targetSessionId ? { targetSessionId } : {}),
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { session?: { id: string }; seedPrompt?: string };
      const id = data.session?.id;
      if (!id) return null;
      if (data.seedPrompt) saveDraftMessage(id, data.seedPrompt);
      await get().refreshSessions();
      return id;
    } catch (err) {
      console.error("[session-store] create ops session failed:", err);
      return null;
    }
  },

  createSandboxSession: async (capabilities) => {
    try {
      const res = await fetch("/api/sessions/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ capabilities }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { session?: { id: string } };
      const id = data.session?.id;
      if (!id) return null;
      await get().refreshSessions();
      return id;
    } catch (err) {
      console.error("[session-store] create sandbox session failed:", err);
      return null;
    }
  },
}));
