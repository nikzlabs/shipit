import { create } from "zustand";
import type {
  AutoMergeManagedReason,
  PrStatusSummary,
  PrFileStat,
  PrIssueComment,
  PrReviewThread,
  PrReviewThreadComment,
  NotableFileChange,
} from "../../server/shared/types/github-types.js";
import { useSettingsStore } from "./settings-store.js";
import { useUiStore } from "./ui-store.js";
import {
  getSavedMergeContinueOptOut,
  saveMergeContinueOptOut,
  type MergeContinueControl,
  type MergeContinueOptOut,
} from "../utils/local-storage.js";

interface ImportSearchResult {
  fullName: string;
  description: string | null;
  private: boolean;
  defaultBranch: string;
  cloneUrl: string;
}

export interface PrCardState {
  cardId: string;
  phase: "ready" | "creating" | "open" | "merged" | "closed" | "error";

  headBranch?: string;

  files?: PrFileStat[];
  totalInsertions?: number;
  totalDeletions?: number;

  pr?: {
    number: number;
    title: string;

    body?: string;
    createdAt?: string;
    author?: { login: string; avatarUrl: string };
    url: string;
    isDraft?: boolean;
    baseBranch: string;
    headBranch: string;
    insertions: number;
    deletions: number;
    files?: PrFileStat[];
  };

  checks?: {
    state: "pending" | "success" | "failure" | "none";
    total: number;
    passed: number;
    failed: number;
    pending: number;

    failedChecks?: { name: string; summary: string }[];
    startupFailures?: { name: string; summary: string }[];

    graceUntil?: number;
  };

  autoFix?: {
    status: "idle" | "running" | "deferred" | "exhausted";
    attemptCount: number;
    maxAttempts: number;
  };

  autoMerge?: {
    enabled: boolean;
    mergeMethod: "squash" | "merge" | "rebase";

    managed?: boolean;
    /**
     * Why ShipIt owns it (docs/266). `native-unavailable` is a repo
     * misconfiguration and gets the settings tooltip; `session-live` and
     * `branch-unsynced` are normal waits and must NOT read as errors. Absent is
     * treated as `native-unavailable` (the only case before docs/266).
     */
    managedReason?: AutoMergeManagedReason;

    settingsUrl?: string;

    reason?: string;
    error?: { code: string; message: string; settingsUrl: string };
    /**
     * Client-only: the PR this arming belongs to. `undefined` means a pre-arm for the next PR.
     */
    armedForPrNumber?: number;
  };

  autoResolve?: {
    status: "idle" | "running" | "deferred" | "exhausted";
    attemptCount: number;
    maxAttempts: number;
    lastError?: string;
    nextEligibleAt?: number;
  };

  issueComments?: PrIssueComment[];

  reviewThreads?: PrReviewThread[];

  previousMergedPr?: {
    number: number;
    url: string;
    title: string;
    baseBranch: string;
  };

  errorMessage?: string;

  errorKind?: "auth" | "generic";
}

interface PrState {

  statusBySession: Record<string, PrStatusSummary>;

  cardBySession: Record<string, PrCardState>;

  autoMergeBySession: Record<string, NonNullable<PrCardState["autoMerge"]>>;
  /**
   * Not on the card, because a poller rebuild of the card would drop it, and a patch can arrive
   * before the card does (docs/210).
   */
  notableFilesBySession: Record<string, NotableFileChange[]>;

  /**
   * docs/218: whether the server offers a post-merge reset. Never persisted; the server works
   * it out again when the session is activated.
   */
  resetEligibleBySession: Record<string, boolean>;
  /**
   * docs/295 — rides `reset_eligible`: this merge's compaction is no longer on
   * offer, so the composer shows the reset control alone.
   */
  compactionSpentBySession: Record<string, boolean>;

  /**
   * docs/218, docs/295: the merge-continue controls the user unticked. Holds opt-outs only.
   * In the store because the composer remounts; a session missing here falls back to
   * localStorage.
   */
  mergeContinueOptOutBySession: Record<string, MergeContinueOptOut>;

  importSearchResults: ImportSearchResult[];

  /**
   * A snapshot drops what it does not carry. With `snapshotScope` it speaks only
   * for those sessions: the server's connect snapshot covers the sidebar, so a
   * session opened from outside it keeps the status its own socket delivered.
   */
  applyPrStatusUpdates: (
    updates: PrStatusSummary[],
    removals?: string[],
    isSnapshot?: boolean,
    snapshotScope?: readonly string[],
  ) => void;

  updateCard: (sessionId: string, card: PrCardState) => void;

  setNotableFiles: (sessionId: string, notableFiles: NotableFileChange[]) => void;

  setResetEligible: (sessionId: string, eligible: boolean, compactionSpent?: boolean) => void;
  /** docs/295 — record (or take back) an untick, durable mirror included. */
  setMergeContinueOptOut: (
    sessionId: string,
    control: MergeContinueControl,
    optedOut: boolean,
  ) => void;
  /** Re-tick both: the message the untick was made for has been sent (req 5). */
  clearMergeContinueOptOut: (sessionId: string) => void;

  fixCI: (sessionId: string) => Promise<string | null>;

  postComment: (sessionId: string, body: string) => Promise<string | null>;

  replyToThread: (sessionId: string, threadId: string, body: string) => Promise<string | null>;

  resolveThread: (sessionId: string, threadId: string) => Promise<string | null>;

  unresolveThread: (sessionId: string, threadId: string) => Promise<string | null>;

  updatePr: (
    sessionId: string,
    changes: { title?: string; body?: string },
  ) => Promise<string | null>;

  merge: (sessionId: string, method?: string) => Promise<string | null>;

  closePr: (sessionId: string) => Promise<string | null>;

  /** Marks the open PR draft or ready for review; resolves an error message or null. */
  setDraft: (sessionId: string, draft: boolean) => Promise<string | null>;

  toggleAutoMerge: (sessionId: string, enabled: boolean) => Promise<void>;

  setMergeMethod: (sessionId: string, method: "squash" | "merge" | "rebase") => Promise<void>;

  setImportSearchResults: (results: ImportSearchResult[]) => void;
  searchRepos: (query: string) => Promise<void>;

  reset: () => void;
}

const initialState = {
  statusBySession: {} as Record<string, PrStatusSummary>,
  cardBySession: {} as Record<string, PrCardState>,
  autoMergeBySession: {} as Record<string, NonNullable<PrCardState["autoMerge"]>>,
  notableFilesBySession: {} as Record<string, NotableFileChange[]>,
  resetEligibleBySession: {} as Record<string, boolean>,
  compactionSpentBySession: {} as Record<string, boolean>,
  mergeContinueOptOutBySession: {} as Record<string, MergeContinueOptOut>,
  importSearchResults: [] as ImportSearchResult[],
};

/**
 * Monotonic id for the in-flight repo search. Module-scoped rather than store
 * state: it must not be reset by `reset()` mid-flight, or an abandoned response
 * would become current again.
 */
let repoSearchGeneration = 0;

/**
 * The draft state of an in-flight toggle, per session: a poll that started
 * before the mutation must not flip the button back while it runs.
 */
const pendingDraft = new Map<string, { prNumber: number; draft: boolean }>();

function draftFromUpdate(update: PrStatusSummary): boolean | undefined {
  const pending = pendingDraft.get(update.sessionId);
  return pending?.prNumber === update.prNumber ? pending.draft : update.isDraft;
}

export const usePrStore = create<PrState>((set, get) => ({
  ...initialState,

  applyPrStatusUpdates: (updates, removals, isSnapshot, snapshotScope) => {
    set((state) => {
      const nextStatus = { ...state.statusBySession };
      const nextCards = { ...state.cardBySession };
      const nextAutoMerge = { ...state.autoMergeBySession };
      const nextNotable = { ...state.notableFilesBySession };

      if (isSnapshot) {
        const present = new Set(updates.map((u) => u.sessionId));
        const scope = snapshotScope ? new Set(snapshotScope) : undefined;
        const dropped = (sessionId: string): boolean =>
          !present.has(sessionId) && (!scope || scope.has(sessionId));
        for (const sessionId of Object.keys(nextStatus)) {
          if (dropped(sessionId)) {
            // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
            delete nextStatus[sessionId];
          }
        }
        for (const [sessionId, card] of Object.entries(nextCards)) {
          const pollerPhase = card.phase === "open" || card.phase === "merged" || card.phase === "closed";
          if (pollerPhase && dropped(sessionId)) {
            // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
            delete nextCards[sessionId];

            // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
            delete nextNotable[sessionId];
          }
        }
      }

      if (removals) {
        for (const sessionId of removals) {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete nextStatus[sessionId];
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete nextCards[sessionId];
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete nextAutoMerge[sessionId];
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete nextNotable[sessionId];
        }
      }

      for (const update of updates) {
        nextStatus[update.sessionId] = update;
        const isTerminal = update.prState === "merged" || update.prState === "closed";
        if (update.autoMerge) {
          nextAutoMerge[update.sessionId] = {
            ...update.autoMerge,
            // On a terminal summary it is a pre-arm for the next PR.
            armedForPrNumber: isTerminal ? undefined : update.prNumber,
          };
        } else if (isTerminal) {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete nextAutoMerge[update.sessionId];
        }

        const existing = nextCards[update.sessionId];
        if (isTerminal) {
          nextCards[update.sessionId] = {
            cardId: existing?.cardId ?? `pr-card-${update.sessionId}`,
            phase: update.prState,
            pr: {
              number: update.prNumber,
              title: update.prTitle,
              body: update.prBody,
              createdAt: update.prCreatedAt,
              author: update.prAuthor,
              url: update.prUrl,
              isDraft: draftFromUpdate(update),
              baseBranch: update.baseBranch,
              headBranch: update.headBranch,
              insertions: update.insertions,
              deletions: update.deletions,
              files: update.files,
            },
            autoMerge: nextAutoMerge[update.sessionId],

            issueComments: update.issueComments ?? existing?.issueComments,
            reviewThreads: update.reviewThreads ?? existing?.reviewThreads,
          };
        } else {
          nextCards[update.sessionId] = {
            cardId: existing?.cardId ?? `pr-card-${update.sessionId}`,
            phase: "open",
            pr: {
              number: update.prNumber,
              title: update.prTitle,
              body: update.prBody,
              createdAt: update.prCreatedAt,
              author: update.prAuthor,
              url: update.prUrl,
              isDraft: draftFromUpdate(update),
              baseBranch: update.baseBranch,
              headBranch: update.headBranch,
              insertions: update.insertions,
              deletions: update.deletions,
              files: update.files,
            },
            checks: update.checks,
            autoFix: update.autoFix,
            autoMerge: nextAutoMerge[update.sessionId] ?? update.autoMerge,
            ...(update.autoResolve !== undefined ? { autoResolve: update.autoResolve } : {}),

            issueComments: update.issueComments ?? existing?.issueComments,
            reviewThreads: update.reviewThreads ?? existing?.reviewThreads,
          };
        }
      }

      return {
        statusBySession: nextStatus,
        cardBySession: nextCards,
        autoMergeBySession: nextAutoMerge,
        notableFilesBySession: nextNotable,
      };
    });
  },

  updateCard: (sessionId, card) => {
    set((state) => {
      const existing = state.cardBySession[sessionId];

      // Only a re-armed card (`previousMergedPr`, docs/202) may take a terminal card back to a
      // live phase.
      if (existing && (existing.phase === "merged" || existing.phase === "closed") &&
          card.phase !== "merged" && card.phase !== "closed" &&
          !card.previousMergedPr) {
        return state;
      }

      // The server clears its status silently on a re-arm, so drop the stale one here.
      const reArmed = Boolean(card.previousMergedPr) && card.phase !== "merged" && card.phase !== "closed";
      let nextStatus = state.statusBySession;
      if (reArmed && state.statusBySession[sessionId]) {
        nextStatus = { ...state.statusBySession };
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete nextStatus[sessionId];
      }
      return {
        statusBySession: nextStatus,
        autoMergeBySession: card.autoMerge
          ? { ...state.autoMergeBySession, [sessionId]: card.autoMerge }
          : state.autoMergeBySession,
        cardBySession: {
          ...state.cardBySession,
          [sessionId]: {
            ...card,
            autoMerge: card.autoMerge ?? existing?.autoMerge ?? state.autoMergeBySession[sessionId],
          },
        },
      };
    });
  },

  setNotableFiles: (sessionId, notableFiles) => {
    set((state) => {
      const next = { ...state.notableFilesBySession };

      if (notableFiles.length === 0) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete next[sessionId];
      } else {
        next[sessionId] = notableFiles;
      }
      return { notableFilesBySession: next };
    });
  },

  setResetEligible: (sessionId, eligible, compactionSpent) => {
    set((state) => {

      const next = { ...state.resetEligibleBySession };
      const spent = { ...state.compactionSpentBySession };
      if (eligible) {
        next[sessionId] = true;
      } else {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete next[sessionId];
      }
      // Meaningful only beside an eligible answer; an optimistic hide leaves it alone.
      if (compactionSpent !== undefined) {
        if (compactionSpent) spent[sessionId] = true;
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        else delete spent[sessionId];
      }
      return { resetEligibleBySession: next, compactionSpentBySession: spent };
    });
  },

  setMergeContinueOptOut: (sessionId, control, optedOut) => {
    set((state) => {
      const current = state.mergeContinueOptOutBySession[sessionId]
        ?? getSavedMergeContinueOptOut(sessionId);
      const updated: MergeContinueOptOut = { ...current };
      if (optedOut) {
        updated[control] = true;
      } else {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete updated[control];
      }
      saveMergeContinueOptOut(sessionId, updated);
      return {
        mergeContinueOptOutBySession: { ...state.mergeContinueOptOutBySession, [sessionId]: updated },
      };
    });
  },

  clearMergeContinueOptOut: (sessionId) => {
    saveMergeContinueOptOut(sessionId, {});
    // Write an empty entry, not none: after a reload the untick is only in localStorage, and
    // the composer's memo sees no change when a missing entry stays missing.
    set((state) => ({
      mergeContinueOptOutBySession: { ...state.mergeContinueOptOutBySession, [sessionId]: {} },
    }));
  },

  fixCI: async (sessionId) => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/fix-ci`, {
        method: "POST",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        const data = await res.json() as { error?: string };
        return data.error || "Failed to fix CI issues";
      }

      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "Failed to fix CI issues";
    }
  },

  postComment: async (sessionId, body) => {
    const trimmed = body.trim();
    if (!trimmed) return "Comment cannot be empty";

    const ghUser = useSettingsStore.getState().githubStatus;
    const optimisticId = `optimistic-${Date.now()}`;
    const optimistic: PrIssueComment = {
      id: optimisticId,
      author: { login: ghUser.username ?? "you", avatarUrl: ghUser.avatarUrl ?? "" },
      body: trimmed,
      createdAt: new Date().toISOString(),
      url: "",
    };

    set((state) => {
      const existing = state.cardBySession[sessionId];
      if (!existing) return state;
      return {
        cardBySession: {
          ...state.cardBySession,
          [sessionId]: {
            ...existing,
            issueComments: [...(existing.issueComments ?? []), optimistic],
          },
        },
      };
    });

    const revert = () => {
      set((state) => {
        const existing = state.cardBySession[sessionId];
        if (!existing?.issueComments) return state;
        return {
          cardBySession: {
            ...state.cardBySession,
            [sessionId]: {
              ...existing,
              issueComments: existing.issueComments.filter((c) => c.id !== optimisticId),
            },
          },
        };
      });
    };

    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/comments`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ body: trimmed }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        revert();
        return data.error || "Failed to post comment";
      }
      return null;
    } catch (err) {
      revert();
      return err instanceof Error ? err.message : "Failed to post comment";
    }
  },

  replyToThread: async (sessionId, threadId, body) => {
    const trimmed = body.trim();
    if (!trimmed) return "Reply cannot be empty";

    const ghUser = useSettingsStore.getState().githubStatus;
    const optimisticId = `optimistic-reply-${Date.now()}`;
    const optimisticComment: PrReviewThreadComment = {
      id: optimisticId,
      author: { login: ghUser.username ?? "you", avatarUrl: ghUser.avatarUrl ?? "" },
      body: trimmed,
      createdAt: new Date().toISOString(),
    };

    let snapshot: PrReviewThread[] | undefined;
    set((state) => {
      const existing = state.cardBySession[sessionId];
      if (!existing?.reviewThreads) return state;
      snapshot = existing.reviewThreads;
      return {
        cardBySession: {
          ...state.cardBySession,
          [sessionId]: {
            ...existing,
            reviewThreads: existing.reviewThreads.map((t) =>
              t.id === threadId ? { ...t, comments: [...t.comments, optimisticComment] } : t,
            ),
          },
        },
      };
    });

    const revert = () => {
      if (!snapshot) return;
      set((state) => {
        const existing = state.cardBySession[sessionId];
        if (!existing) return state;
        return {
          cardBySession: {
            ...state.cardBySession,
            [sessionId]: { ...existing, reviewThreads: snapshot },
          },
        };
      });
    };

    try {
      const res = await fetch(
        `/api/sessions/${sessionId}/pr/threads/${encodeURIComponent(threadId)}/reply`,
        {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ body: trimmed }),
        },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        revert();
        return data.error || "Failed to post reply";
      }
      return null;
    } catch (err) {
      revert();
      return err instanceof Error ? err.message : "Failed to post reply";
    }
  },

  resolveThread: async (sessionId, threadId) => {
    let snapshot: PrReviewThread[] | undefined;
    set((state) => {
      const existing = state.cardBySession[sessionId];
      if (!existing?.reviewThreads) return state;
      snapshot = existing.reviewThreads;
      return {
        cardBySession: {
          ...state.cardBySession,
          [sessionId]: {
            ...existing,
            reviewThreads: existing.reviewThreads.map((t) =>
              t.id === threadId ? { ...t, isResolved: true } : t,
            ),
          },
        },
      };
    });

    const revert = () => {
      if (!snapshot) return;
      set((state) => {
        const existing = state.cardBySession[sessionId];
        if (!existing) return state;
        return {
          cardBySession: {
            ...state.cardBySession,
            [sessionId]: { ...existing, reviewThreads: snapshot },
          },
        };
      });
    };

    try {
      const res = await fetch(
        `/api/sessions/${sessionId}/pr/threads/${encodeURIComponent(threadId)}/resolve`,
        {
          method: "POST",
          headers: { Accept: "application/json" },
        },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        revert();
        return data.error || "Failed to resolve thread";
      }
      return null;
    } catch (err) {
      revert();
      return err instanceof Error ? err.message : "Failed to resolve thread";
    }
  },

  unresolveThread: async (sessionId, threadId) => {
    let snapshot: PrReviewThread[] | undefined;
    set((state) => {
      const existing = state.cardBySession[sessionId];
      if (!existing?.reviewThreads) return state;
      snapshot = existing.reviewThreads;
      return {
        cardBySession: {
          ...state.cardBySession,
          [sessionId]: {
            ...existing,
            reviewThreads: existing.reviewThreads.map((t) =>
              t.id === threadId ? { ...t, isResolved: false } : t,
            ),
          },
        },
      };
    });

    const revert = () => {
      if (!snapshot) return;
      set((state) => {
        const existing = state.cardBySession[sessionId];
        if (!existing) return state;
        return {
          cardBySession: {
            ...state.cardBySession,
            [sessionId]: { ...existing, reviewThreads: snapshot },
          },
        };
      });
    };

    try {
      const res = await fetch(
        `/api/sessions/${sessionId}/pr/threads/${encodeURIComponent(threadId)}/unresolve`,
        {
          method: "POST",
          headers: { Accept: "application/json" },
        },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        revert();
        return data.error || "Failed to reopen thread";
      }
      return null;
    } catch (err) {
      revert();
      return err instanceof Error ? err.message : "Failed to reopen thread";
    }
  },

  updatePr: async (sessionId, changes) => {
    const card = get().cardBySession[sessionId];
    if (!card?.pr) return "No pull request to update";
    if (typeof changes.title !== "string" && typeof changes.body !== "string") {
      return "Provide a title or body to update";
    }
    const prNumber = card.pr.number;
    const prev = { title: card.pr.title, body: card.pr.body };

    const applyPr = (pr: NonNullable<PrCardState["pr"]>) => {
      set((state) => {
        const existing = state.cardBySession[sessionId];
        if (!existing?.pr) return state;
        return {
          cardBySession: {
            ...state.cardBySession,
            [sessionId]: { ...existing, pr },
          },
        };
      });
    };

    applyPr({
      ...card.pr,
      ...(typeof changes.title === "string" ? { title: changes.title } : {}),
      ...(typeof changes.body === "string" ? { body: changes.body } : {}),
    });

    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/${prNumber}`, {
        method: "PATCH",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(changes),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };

        const current = get().cardBySession[sessionId];
        if (current?.pr) applyPr({ ...current.pr, title: prev.title, body: prev.body });
        return data.error || "Failed to update pull request";
      }
      return null;
    } catch (err) {
      const current = get().cardBySession[sessionId];
      if (current?.pr) applyPr({ ...current.pr, title: prev.title, body: prev.body });
      return err instanceof Error ? err.message : "Failed to update pull request";
    }
  },

  merge: async (sessionId, method) => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/merge`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ method }),
      });
      if (!res.ok) {
        const data = await res.json() as { message?: string; error?: string };
        return data.message || data.error || "Failed to merge pull request";
      }
      const data = await res.json() as { success: boolean; message: string; autoMergeEnabled?: boolean };
      if (!data.success) {
        return data.message || "Failed to merge pull request";
      }

      if (!data.autoMergeEnabled) {
        set((state) => {
          const existing = state.cardBySession[sessionId];
          if (!existing) return state;
          return {
            cardBySession: {
              ...state.cardBySession,
              [sessionId]: { ...existing, phase: "merged" as const },
            },
          };
        });
      }
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "Failed to merge pull request";
    }
  },

  closePr: async (sessionId) => {

    const prNumber =
      get().cardBySession[sessionId]?.pr?.number ?? get().statusBySession[sessionId]?.prNumber;
    if (!prNumber) return "No open pull request to close";
    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/${prNumber}/close`, {
        method: "POST",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
        return data.error || data.message || "Failed to close pull request";
      }

      set((state) => {
        const existing = state.cardBySession[sessionId];
        if (!existing) return state;
        return {
          cardBySession: {
            ...state.cardBySession,
            [sessionId]: { ...existing, phase: "closed" as const },
          },
        };
      });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "Failed to close pull request";
    }
  },

  setDraft: async (sessionId, draft) => {
    const card = get().cardBySession[sessionId];
    if (!card?.pr || card.phase !== "open") return "No open pull request";
    const prNumber = card.pr.number;
    const prev = card.pr.isDraft;
    const fallback = draft ? "Failed to convert to draft" : "Failed to mark ready for review";

    const applyDraft = (isDraft: boolean | undefined) => {
      set((state) => {
        const existing = state.cardBySession[sessionId];
        if (existing?.pr?.number !== prNumber) return state;
        return {
          cardBySession: {
            ...state.cardBySession,
            [sessionId]: { ...existing, pr: { ...existing.pr, isDraft } },
          },
        };
      });
    };

    const entry = { prNumber, draft };
    pendingDraft.set(sessionId, entry);
    applyDraft(draft);
    const owns = () => pendingDraft.get(sessionId) === entry;
    // Falls back to the latest polled state, and only while this request is the newest one.
    const revert = () => {
      if (!owns()) return;
      pendingDraft.delete(sessionId);
      const status = get().statusBySession[sessionId];
      applyDraft(status?.prNumber === prNumber ? status.isDraft : prev);
    };
    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/${prNumber}/${draft ? "draft" : "ready"}`, {
        method: "POST",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
        revert();
        return data.error || data.message || fallback;
      }
      if (owns()) pendingDraft.delete(sessionId);
      return null;
    } catch (err) {
      revert();
      return err instanceof Error ? err.message : fallback;
    }
  },

  toggleAutoMerge: async (sessionId, enabled) => {
    const prevAutoMerge = get().autoMergeBySession[sessionId];
    const prevCardAutoMerge = get().cardBySession[sessionId]?.autoMerge;
    const armedForPrNumber = livePrNumber(get(), sessionId);
    const base = selectActiveAutoMerge(get(), sessionId) ?? { mergeMethod: "squash" as const };
    const optimistic = { ...base, enabled, armedForPrNumber };

    set((state) => {
      const existing = state.cardBySession[sessionId];
      return {
        autoMergeBySession: {
          ...state.autoMergeBySession,
          [sessionId]: optimistic,
        },
        cardBySession: {
          ...state.cardBySession,
          ...(existing ? { [sessionId]: { ...existing, autoMerge: optimistic } } : {}),
        },
      };
    });

    const revert = () => {
      set((state) => {
        const existing = state.cardBySession[sessionId];
        const nextAutoMerge = { ...state.autoMergeBySession };
        if (prevAutoMerge) {
          nextAutoMerge[sessionId] = prevAutoMerge;
        } else {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete nextAutoMerge[sessionId];
        }
        return {
          autoMergeBySession: nextAutoMerge,
          cardBySession: {
            ...state.cardBySession,
            ...(existing ? { [sessionId]: { ...existing, autoMerge: prevCardAutoMerge } } : {}),
          },
        };
      });
    };

    const prRepoUrl = get().cardBySession[sessionId]?.pr?.url ?? get().statusBySession[sessionId]?.prUrl;
    const failed = (message = "Failed to change auto-merge") => {
      // The status stream can confirm Off while the HTTP request is still waiting for GitHub.
      const current = get().autoMergeBySession[sessionId];
      if (current === optimistic) {
        revert();
      } else if (!enabled && armedForPrNumber !== undefined
        && current?.armedForPrNumber === armedForPrNumber && !current.enabled) {
        message = `Auto-merge is off in ShipIt. GitHub may still merge PR #${armedForPrNumber}.`;
      }
      useUiStore.getState().setToast({ message, variant: "error", ...(prRepoUrl ? { prRepoUrl } : {}) });
    };

    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/auto-merge`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ enabled, prNumber: armedForPrNumber }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        console.error("[pr-store] Auto-merge toggle failed:", data.error);
        failed(data.error);
        return;
      }
      const data = await res.json() as {
        enabled: boolean;
        mergeMethod: "squash" | "merge" | "rebase";
        managed?: boolean;
        managedReason?: AutoMergeManagedReason;
        reason?: string;
        warning?: string;
      };
      if (data.warning) {
        useUiStore.getState().setToast({ message: data.warning, variant: "error", ...(prRepoUrl ? { prRepoUrl } : {}) });
      }
      set((state) => {
        const existing = state.cardBySession[sessionId];

        if (armedForPrNumber !== undefined && isPrTerminal(state, sessionId)) {
          const cleared = { ...state.autoMergeBySession };
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete cleared[sessionId];
          return {
            autoMergeBySession: cleared,
            cardBySession: {
              ...state.cardBySession,
              ...(existing ? { [sessionId]: { ...existing, autoMerge: undefined } } : {}),
            },
          };
        }
        const autoMerge = {
          ...state.autoMergeBySession[sessionId],
          enabled: data.enabled,
          mergeMethod: data.mergeMethod,
          managed: data.managed,
          // Taken from the response, so the tooltip does not flash the misconfiguration text.
          managedReason: data.managedReason,
          reason: data.reason,

          armedForPrNumber,
        };
        return {
          autoMergeBySession: {
            ...state.autoMergeBySession,
            [sessionId]: autoMerge,
          },
          cardBySession: {
            ...state.cardBySession,
            ...(existing ? { [sessionId]: { ...existing, autoMerge } } : {}),
          },
        };
      });
    } catch (err) {
      console.error("[pr-store] Auto-merge toggle failed:", err);
      failed();
    }
  },

  setMergeMethod: async (sessionId, method) => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/pr/merge-method`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ method }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        console.error("[pr-store] Set merge method failed:", data.error);
        useUiStore.getState().setToast({ message: data.error ?? "Failed to change the merge method", variant: "error" });
      }

    } catch (err) {
      console.error("[pr-store] Set merge method failed:", err);
      useUiStore.getState().setToast({ message: "Failed to change the merge method", variant: "error" });
    }
  },

  setImportSearchResults: (importSearchResults) => set({ importSearchResults }),

  reset: () => {
    pendingDraft.clear();
    set(initialState);
  },

  searchRepos: async (query) => {
    // Claimed before the await: responses can settle out of order, and a slow
    // reply to an abandoned query must not overwrite a newer one — which is how
    // clearing the search box could end up redisplaying the old query's results.
    const generation = ++repoSearchGeneration;
    const res = await fetch(
      `/api/github/repos?q=${encodeURIComponent(query)}`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
      },
    );
    const data = await res.json() as { repos: ImportSearchResult[] };
    if (generation !== repoSearchGeneration) return;
    set({ importSearchResults: data.repos });
  },
}));

/**
 * True when the session's CURRENT pull request has reached a terminal state
 * (merged, or closed without merging).
 *
 * Reads BOTH halves of the model because they converge on different transports:
 * the card phase is what the inline card renders, `statusBySession.prState` is
 * the poller's own last word. Either saying "terminal" is enough — an arming
 * that outlives its PR must not be rendered because one channel lagged.
 */
function isPrTerminal(state: PrState, sessionId: string): boolean {
  const phase = state.cardBySession[sessionId]?.phase;
  if (phase === "merged" || phase === "closed") return true;
  const prState = state.statusBySession[sessionId]?.prState;
  return prState === "merged" || prState === "closed";
}

function livePrNumber(state: PrState, sessionId: string): number | undefined {
  if (isPrTerminal(state, sessionId)) return undefined;
  return state.cardBySession[sessionId]?.pr?.number ?? state.statusBySession[sessionId]?.prNumber;
}

/**
 * Use this, not the raw maps: a stamped arming dies with its PR, while an unstamped one is a
 * pre-arm for the next PR (docs/077). Do not decide by phase, which would hide that pre-arm.
 * Returns existing references, so subscriptions stay stable.
 */
export function selectActiveAutoMerge(
  state: PrState,
  sessionId: string,
): NonNullable<PrCardState["autoMerge"]> | undefined {
  const arming = state.autoMergeBySession[sessionId] ?? state.cardBySession[sessionId]?.autoMerge;
  if (!arming) return undefined;
  if (arming.armedForPrNumber === undefined) return arming;
  return arming.armedForPrNumber === livePrNumber(state, sessionId) ? arming : undefined;
}

export function useActiveAutoMerge(
  sessionId: string,
): NonNullable<PrCardState["autoMerge"]> | undefined {
  return usePrStore((s) => selectActiveAutoMerge(s, sessionId));
}
