import { create } from "zustand";
import { saveDraftMessage } from "../utils/local-storage.js";
import type { ChatMessage } from "../components/MessageList.js";
import type { StreamingActivity } from "../components/StreamingIndicator.js";
import type { SessionCapabilities, SessionListRow, SessionStatus, TurnUsage, RescuePhase, WsRewindPreview, WsReturnedQueueMessage, AgentId, ContainerFreshness, SessionSecretBlock, IssueRef } from "../../server/shared/types.js";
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
 * A row in the queue strip above the composer.
 *
 * `requestId` and `bubble` are set on a **predicted** entry only — one this
 * browser added at send time because a compaction is about to run ahead of the
 * message (`utils/predicted-queue.ts`). A server-authoritative entry carries
 * neither, which is what tells the two apart. It carries `id` instead: the
 * `clientRequestId` of the message's bubble, which for a predicted entry is its
 * `requestId`.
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
}

export interface RewindRecovery {
  sessionId: string;
  action: "chat" | "code" | "both" | "fork";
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
  /**
   * docs/144 — transient sub-agent spawn chips keyed by spawnId. Set from
   * `sub_agent_spawn` WS messages; "Asking Codex…" while in flight, replaced by
   * "Consulted Codex · 47s · $0.03" on return. Status only, never persisted —
   * resets on reload/switch (the sub-agent's output reaches the user through the
   * primary's own voice).
   */
  subAgentSpawns: Record<string, SubAgentSpawnChip>;
  /** docs/354-session-timers — what the agent armed in this session, as the server last sent it. */
  armedItems: ArmedItem[];
  /** Counts the changes of the list, so that an older one of a history load is told apart. */
  armedItemsRevision: number;
  selectedRepoUrl: string | null;
  creatingRepo: boolean;
  sessions: SessionListRow[];
  /** By session id; not on the rows, which every tab receives again on each change. */
  sessionDetails: Record<string, SessionDetails>;
  /** docs/295-compact-context-on-merge req 5 — a compaction choice clicked and not yet saved, by session. */
  pendingCompactAfterMerge: Record<string, boolean>;
  /**
   * docs/252 phase 4 — how many times the server has answered a selection change
   * for a session, keyed by session id.
   *
   * The composer picks OPTIMISTICALLY, and the obvious clear signal — "the
   * session row now matches my pick" — cannot fire when the server REFUSED the
   * pick, because the row is then exactly what it was. Without a separate
   * signal the picker sits on a selection the session is not on, indefinitely
   * and invisibly (a same-id cross-service pick changes nothing else on screen).
   * A counter says "the server has answered", which is true of both outcomes.
   */
  modelSelectionEcho: Record<string, number>;
  activeRunnerSessions: Set<string>;
  /**
   * docs/285 — which runner GENERATION each session is on, as the server last
   * reported it. Bumped server-side whenever a session's runner is created, so a
   * value that moves means the runner this tab is attached to has been replaced
   * (a network-mode rebuild, a Rescue).
   *
   * It matters because disposal leaves the viewer's socket open with no
   * listeners on the other end: a tab that was watching when the container was
   * rebuilt receives nothing at all, forever, with no error to notice.
   */
  runnerIncarnations: Record<string, number>;
  /**
   * docs/285 — bumped when the ACTIVE session's runner generation moved, so this
   * tab's WebSocket reattaches to the replacement.
   *
   * A counter rather than a boolean because the same thing can happen twice, and
   * the second occurrence has to be distinguishable from the first.
   */
  staleRunnerNonce: number;

  awaitingPermissionSessions: Set<string>;
  /**
   * docs/235 — sessions holding outstanding agent-initiated background tasks,
   * mapped to those tasks' descriptions (empty when the descriptions aren't
   * known — the SSE reconnect snapshot carries ids only).
   *
   * Deliberately SEPARATE from `activeRunnerSessions` rather than folded into
   * it: consumers of that set (`PrStatusControls`, `SpawnedSessionCard`,
   * `useAttentionNotifications`) read it as "a turn is in flight", so widening
   * it would silently change PR-action gating as a side effect. Sites that
   * should treat the two alike OR them explicitly.
   *
   * A Map rather than a Set of ids because the chat status line names the work
   * ("Waiting for: npm test"), and that line is restored at *turn end* — by
   * which point the `background_tasks` message that carried the descriptions is
   * long gone. Keeping them here means the marker and its label can't drift.
   */
  backgroundTaskSessions: Map<string, string[]>;
  queuedMessages: QueuedMessageEntry[];
  rewindPreviews: Record<string, WsRewindPreview>;
  rewindRecoveries: Record<string, RewindRecovery>;

  pendingWsMessage: Record<string, unknown> | undefined;

  prefillText: string | undefined;
  /**
   * planning#322 — the issue the Issues tab's "Start session" seeded this session
   * with, waiting to ride along with the first message. It is NOT the prefill
   * text's twin: the text is consumed by the composer immediately and may then
   * be edited or discarded, while this stays until the message is actually
   * sent, which is the moment the server can act on it (branch pin + `→
   * started`). Scoped by `sessionId` because prefilling doesn't stop the user
   * from switching sessions first — the send only attaches the ref when the
   * session it was seeded for is the one being sent to.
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
  updateLastMessage: (updater: (msg: ChatMessage) => ChatMessage) => void;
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
  setSelectedRepoUrl: (url: string | null) => void;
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
   * Repo the dialog opens filtered to, when it was opened FROM a repo (the
   * sidebar's "View All Sessions"). `undefined` means "no repo was named" and
   * the dialog falls back to the current session's repo. Carried here rather
   * than read off the active session because the two differ exactly when it
   * matters — opening the menu on repo B while a session of repo A is current.
   */
  allSessionsDialogRepoUrl: string | undefined;
  setAllSessionsDialogOpen: (open: boolean, repoUrl?: string) => void;
  fetchAllSessions: () => Promise<void>;
  unarchiveSession: (sessionId: string) => Promise<void>;

  archiveSession: (sessionId: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  refreshSessions: () => Promise<void>;

  createOpsSession: (targetSessionId?: string) => Promise<string | null>;

  createSandboxSession: (capabilities: SessionCapabilities) => Promise<string | null>;

  getChildren: (parentSessionId: string) => SessionListRow[];
}

const initialResettableState = {
  messages: [] as ChatMessage[],
  isLoading: false,
  activity: undefined as StreamingActivity | undefined,
  compacting: false,
  subAgentSpawns: {},
  armedItems: [] as ArmedItem[],
  armedItemsRevision: 0,
  selectedRepoUrl: null as string | null,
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

  updateLastMessage: (updater) =>
    set((state) => {
      if (state.messages.length === 0) return state;
      const updated = [...state.messages];
      updated[updated.length - 1] = updater(updated[updated.length - 1]);
      return { messages: updated };
    }),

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

    // dialog may not be in `sessions` at all, and a revert must restore its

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
        set((state) => ({
          sessions: state.sessions.map((s) =>
            prev.has(s.id) ? { ...s, pinnedAt: prev.get(s.id) } : s,
          ),
        }));
      }
    } catch (err) {
      console.error("[session-store] Pin reorder failed:", err);
      set((state) => ({
        sessions: state.sessions.map((s) =>
          prev.has(s.id) ? { ...s, pinnedAt: prev.get(s.id) } : s,
        ),
      }));
    }
  },

  setSelectedRepoUrl: (selectedRepoUrl) => set({ selectedRepoUrl }),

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

    // open never inherits the previous one's repo.
    set({ allSessionsDialogOpen, allSessionsDialogRepoUrl }),

  fetchAllSessions: async () => {
    const res = await fetch("/api/sessions/all", {
      headers: { Accept: "application/json" },
    });
    const data = await res.json() as { sessions: SessionListRow[] };
    set({ allSessions: data.sessions });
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
    await fetch(`/api/sessions/${sessionId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ title }),
    });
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

      // already typed (no race with container boot — this is a plain draft, not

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

  getChildren: (parentSessionId) =>
    get().sessions.filter((s) => s.parentSessionId === parentSessionId),
}));
