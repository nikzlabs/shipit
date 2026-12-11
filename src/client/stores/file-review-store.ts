

import { create, type StoreApi } from "zustand";
import type { FileReview, ReviewComment } from "../../server/shared/types.js";

function makeKey(sessionId: string, filePath: string): string {
  return `${sessionId}::${filePath}`;
}

export interface SentDraftPayload {
  prompt: string;
  filePath: string;
  commentCount: number;
}

class FileReviewApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      "Accept": "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let message = res.statusText;
    try {
      const data = await res.json() as { error?: string };
      if (data.error) message = data.error;
    } catch { /* ignore */ }
    throw new FileReviewApiError(res.status, message);
  }
  return res.json() as Promise<T>;
}

interface FileReviewState {

  draftByKey: Record<string, FileReview | null>;

  historyByKey: Record<string, FileReview[]>;

  loadingByKey: Record<string, boolean>;
  /**
   * True while an unsaved comment editor is open for the (session, file) —
   * the add-comment input or an in-place edit of an existing comment. Purely
   * client-side transient state (never round-trips to the server); it exists
   * so the footer can disable "Send comments" and the user can't submit the
   * review with a half-typed comment that would be silently dropped.
   *
   * The comment renderers own the flag and clear it on unmount, so closing the
   * viewer mid-compose can't strand it at `true`.
   *
   * Held per view (the owner ids with an editor open): one view closing its
   * editor must not re-enable Send while another view of the file has one open.
   */
  composingByKey: Record<string, string[]>;

  load: (sessionId: string, filePath: string) => Promise<FileReview | null>;

  setComposing: (sessionId: string, filePath: string, owner: string, composing: boolean) => void;

  addLineComment: (
    sessionId: string,
    filePath: string,
    line: number,
    text: string,
  ) => Promise<ReviewComment | null>;

  addSelectionComment: (
    sessionId: string,
    filePath: string,
    quotedText: string,
    contextBefore: string,
    contextAfter: string,
    text: string,
  ) => Promise<ReviewComment | null>;

  /** Resolves false when the edit was not saved. */
  editComment: (
    sessionId: string,
    filePath: string,
    commentId: string,
    text: string,
  ) => Promise<boolean>;

  deleteComment: (
    sessionId: string,
    filePath: string,
    commentId: string,
  ) => Promise<void>;

  sendDraft: (
    sessionId: string,
    filePath: string,

    note?: string,
  ) => Promise<SentDraftPayload | null>;

  discardEmptyDraft: (sessionId: string, filePath: string) => Promise<void>;

  getDraft: (sessionId: string, filePath: string) => FileReview | null;
  getHistory: (sessionId: string, filePath: string) => FileReview[];
  isComposing: (sessionId: string, filePath: string) => boolean;
}

type SetState = StoreApi<FileReviewState>["setState"];
type GetState = StoreApi<FileReviewState>["getState"];

// Counts local changes per file, so a fetch can tell whether its snapshot is older than the store.
const localChanges = new Map<string, number>();

function noteLocalChange(key: string): void {
  localChanges.set(key, (localChanges.get(key) ?? 0) + 1);
}

// Fetches are numbered as they start, so an older one finishing last cannot overwrite a newer one's result.
const fetchesStarted = new Map<string, number>();
const lastPublishedFetch = new Map<string, number>();

interface FetchStart { ticket: number; changes: number }

function startFetch(key: string): FetchStart {
  const ticket = (fetchesStarted.get(key) ?? 0) + 1;
  fetchesStarted.set(key, ticket);
  return { ticket, changes: localChanges.get(key) ?? 0 };
}

// Stale: a local change (add, edit, delete, send, discard) was made meanwhile, or a later fetch already published.
function isStale(key: string, start: FetchStart): boolean {
  return (localChanges.get(key) ?? 0) !== start.changes || (lastPublishedFetch.get(key) ?? 0) > start.ticket;
}

// The same request load() uses: returns the existing draft or creates one.
async function ensureDraft(set: SetState, sessionId: string, filePath: string): Promise<FileReview> {
  const key = makeKey(sessionId, filePath);
  const start = startFetch(key);
  const fetched = await request<FileReview>(
    "POST",
    `/api/sessions/${sessionId}/file-reviews/draft`,
    { filePath },
  );
  if (!isStale(key, start)) {
    lastPublishedFetch.set(key, start.ticket);
    set((s) => ({ draftByKey: { ...s.draftByKey, [key]: fetched } }));
  }
  // Still the draft to post to: the server returned it as the current one.
  return fetched;
}

// Another view of the file can discard the shared draft while this one is still commenting,
// so a missing or deleted (404) draft is recreated and the add retried once.
async function addComment(
  set: SetState,
  get: GetState,
  sessionId: string,
  filePath: string,
  body: Record<string, unknown>,
): Promise<ReviewComment | null> {
  const key = makeKey(sessionId, filePath);
  const post = (draftId: string) => request<ReviewComment>(
    "POST",
    `/api/sessions/${sessionId}/file-reviews/${draftId}/comments`,
    body,
  );
  try {
    let draft = get().draftByKey[key] ?? await ensureDraft(set, sessionId, filePath);
    let comment: ReviewComment;
    try {
      comment = await post(draft.id);
    } catch (err) {
      if (!(err instanceof FileReviewApiError) || err.status !== 404) throw err;
      draft = await ensureDraft(set, sessionId, filePath);
      comment = await post(draft.id);
    }
    const posted = draft;
    noteLocalChange(key);
    set((s) => {
      const current = s.draftByKey[key];
      // A newer draft (this one was sent meanwhile) stays as it is.
      if (current && current.id !== posted.id) return s;
      const base = current ?? posted;
      return { draftByKey: { ...s.draftByKey, [key]: { ...base, comments: [...base.comments, comment] } } };
    });
    return comment;
  } catch (err) {
    console.error("[file-review-store] add comment failed:", err);
    return null;
  }
}

export const useFileReviewStore = create<FileReviewState>((set, get) => ({
  draftByKey: {},
  historyByKey: {},
  loadingByKey: {},
  composingByKey: {},

  setComposing: (sessionId, filePath, owner, composing) => {
    const key = makeKey(sessionId, filePath);
    const owners = get().composingByKey[key] ?? [];
    if (owners.includes(owner) === composing) return;
    const next = composing ? [...owners, owner] : owners.filter((o) => o !== owner);
    set((s) => ({ composingByKey: { ...s.composingByKey, [key]: next } }));
  },

  load: async (sessionId, filePath) => {
    const key = makeKey(sessionId, filePath);
    set((s) => ({ loadingByKey: { ...s.loadingByKey, [key]: true } }));
    const start = startFetch(key);
    try {
      const list = await request<{ reviews: FileReview[] }>(
        "GET",
        `/api/sessions/${sessionId}/file-reviews?filePath=${encodeURIComponent(filePath)}`,
      );
      const fetched = await request<FileReview>(
        "POST",
        `/api/sessions/${sessionId}/file-reviews/draft`,
        { filePath },
      );
      const fetchedHistory = list.reviews.filter((r) => r.status === "sent");
      const stale = isStale(key, start);
      if (!stale) lastPublishedFetch.set(key, start.ticket);
      set((s) => {
        // A review sent while this was in flight is not in the fetched history yet; keep it.
        const fetchedIds = new Set(fetchedHistory.map((r) => r.id));
        const sentMeanwhile = (s.historyByKey[key] ?? []).filter((r) => !fetchedIds.has(r.id));
        return {
          ...(stale ? {} : { draftByKey: { ...s.draftByKey, [key]: fetched } }),
          historyByKey: { ...s.historyByKey, [key]: [...sentMeanwhile, ...fetchedHistory] },
        };
      });
      return stale ? get().draftByKey[key] ?? null : fetched;
    } catch (err) {
      console.error("[file-review-store] load failed:", err);
      return null;
    } finally {
      set((s) => ({ loadingByKey: { ...s.loadingByKey, [key]: false } }));
    }
  },

  addLineComment: (sessionId, filePath, line, text) =>
    addComment(set, get, sessionId, filePath, { kind: "line", line, text }),

  addSelectionComment: (sessionId, filePath, quotedText, contextBefore, contextAfter, text) =>
    addComment(set, get, sessionId, filePath, { kind: "selection", quotedText, contextBefore, contextAfter, text }),

  editComment: async (sessionId, filePath, commentId, text) => {
    const key = makeKey(sessionId, filePath);
    const draft = get().draftByKey[key];
    if (!draft) return false;
    try {
      await request<{ ok: true }>(
        "PATCH",
        `/api/sessions/${sessionId}/file-reviews/${draft.id}/comments/${commentId}`,
        { text },
      );
      // Apply to the current copy: another view may have added a comment meanwhile.
      noteLocalChange(key);
      set((s) => {
        const current = s.draftByKey[key];
        if (current?.id !== draft.id) return s;
        return {
          draftByKey: {
            ...s.draftByKey,
            [key]: { ...current, comments: current.comments.map((c) => (c.id === commentId ? { ...c, text } : c)) },
          },
        };
      });
      return true;
    } catch (err) {
      console.error("[file-review-store] editComment failed:", err);
      return false;
    }
  },

  deleteComment: async (sessionId, filePath, commentId) => {
    const key = makeKey(sessionId, filePath);
    const draft = get().draftByKey[key];
    if (!draft) return;
    try {
      await request<{ ok: true }>(
        "DELETE",
        `/api/sessions/${sessionId}/file-reviews/${draft.id}/comments/${commentId}`,
      );
      noteLocalChange(key);
      set((s) => {
        const current = s.draftByKey[key];
        if (current?.id !== draft.id) return s;
        return {
          draftByKey: {
            ...s.draftByKey,
            [key]: { ...current, comments: current.comments.filter((c) => c.id !== commentId) },
          },
        };
      });
    } catch (err) {
      console.error("[file-review-store] deleteComment failed:", err);
    }
  },

  sendDraft: async (sessionId, filePath, note) => {
    const key = makeKey(sessionId, filePath);
    const draft = get().draftByKey[key];
    if (!draft || draft.comments.length === 0) return null;
    try {
      const { prompt, review } = await request<{ prompt: string; review: FileReview }>(
        "POST",
        `/api/sessions/${sessionId}/file-reviews/${draft.id}/send`,
        { note: note?.trim() ?? "" },
      );
      noteLocalChange(key);
      set((s) => ({
        // Another view may already hold a newer draft for this file.
        draftByKey: s.draftByKey[key]?.id === draft.id ? { ...s.draftByKey, [key]: null } : s.draftByKey,
        historyByKey: {
          ...s.historyByKey,
          [key]: [review, ...(s.historyByKey[key] ?? [])],
        },
      }));
      return { prompt, filePath: review.filePath, commentCount: review.comments.length };
    } catch (err) {
      console.error("[file-review-store] sendDraft failed:", err);
      return null;
    }
  },

  discardEmptyDraft: async (sessionId, filePath) => {
    const key = makeKey(sessionId, filePath);
    const draft = get().draftByKey[key];
    if (!draft || draft.comments.length > 0) return;
    try {
      await request<{ ok: true }>(
        "DELETE",
        `/api/sessions/${sessionId}/file-reviews/${draft.id}`,
      );
    } catch (err) {
      // 409: another view added comments since this copy was loaded.
      if (err instanceof FileReviewApiError && err.status === 409) {
        await get().load(sessionId, filePath);
      }
      // On any failure the draft may still exist, possibly with comments: keep the local copy.
      return;
    }
    noteLocalChange(key);
    // Another view may have recreated the draft meanwhile; clear only the one deleted.
    set((s) => (s.draftByKey[key]?.id === draft.id ? { draftByKey: { ...s.draftByKey, [key]: null } } : s));
  },

  getDraft: (sessionId, filePath) => {
    return get().draftByKey[makeKey(sessionId, filePath)] ?? null;
  },

  getHistory: (sessionId, filePath) => {
    return get().historyByKey[makeKey(sessionId, filePath)] ?? [];
  },

  isComposing: (sessionId, filePath) => {
    return (get().composingByKey[makeKey(sessionId, filePath)]?.length ?? 0) > 0;
  },
}));