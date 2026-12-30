import { create } from "zustand";
import type { FileTreeNode } from "../components/FileTree.js";
import type { DocEntry, SkillInfo, UploadedFile, UploadItem } from "../../server/shared/types.js";
import { detectFilePreviewType, type FilePreviewType } from "../utils/file-preview-type.js";
import { sessionFileUrlPath } from "../utils/session-file-path.js";
import type { FilePreviewAction } from "../components/FilePreviewModal.js";
import { getLocalStorageObject, getSavedDraftUploads, saveDraftUploads } from "../utils/local-storage.js";
import { useSessionStore } from "./session-store.js";

// Per session, because upload paths such as `/uploads/image.png` repeat across sessions.
const DELETED_UPLOADS_KEY_PREFIX = "shipit:deletedUploads:";
function getDeletedUploads(sessionId: string): Set<string> {
  return getLocalStorageObject<Set<string>>(DELETED_UPLOADS_KEY_PREFIX + sessionId, new Set(), (parsed) => new Set(parsed as string[]));
}
function saveDeletedUploads(sessionId: string, paths: Set<string>) {
  if (paths.size > 0) localStorage.setItem(DELETED_UPLOADS_KEY_PREFIX + sessionId, JSON.stringify([...paths]));
  else localStorage.removeItem(DELETED_UPLOADS_KEY_PREFIX + sessionId);
}
export function markUploadDeleted(sessionId: string, path: string) {
  const set = getDeletedUploads(sessionId);
  set.add(path);
  saveDeletedUploads(sessionId, set);
}
// A re-upload can reuse the path, so its old tombstone must go.
export function clearUploadTombstone(sessionId: string, path: string) {
  const set = getDeletedUploads(sessionId);
  if (set.delete(path)) saveDeletedUploads(sessionId, set);
}

interface FileState {
  tree: FileTreeNode[];
  /** The session's /persist files; node paths are absolute (`/persist/notes.md`). */
  persistTree: FileTreeNode[];
  docFiles: DocEntry[];

  skills: SkillInfo[];

  sessionUploads: UploadItem[];

  previewFile: string | null;
  previewContent: string | null;
  previewSize: number | null;
  previewType: FilePreviewType | null;
  previewLoading: boolean;
  previewActions: FilePreviewAction[];

  previewLine: number | null;
  /** The section of a markdown file to open at. */
  previewFragment: string | null;

  previewOnDisk: boolean;

  editFile: string | null;
  editContent: string;
  editOriginalContent: string;
  editType: FilePreviewType | null;
  editLoading: boolean;
  editSaving: boolean;
  editError: string | null;

  setTree: (tree: FileTreeNode[], persistTree?: FileTreeNode[]) => void;
  reset: () => void;

  addSessionUploads: (items: UploadItem[]) => void;
  removeSessionUpload: (path: string) => void;
  removeSessionUploadById: (id: string) => void;
  updateSessionUpload: (id: string, patch: Partial<UploadItem>) => void;
  markUploadsSent: () => void;
  hydrateUploads: (sessionId: string, attempt?: number) => Promise<void>;
  /** Shows a session's unsent attachments at once, before any request (docs/294-upload-hydration-races req 8). */
  restoreUploads: (sessionId: string) => void;

  openPreview: (sessionId: string, filePath: string, opts?: { actions?: FilePreviewAction[]; line?: number; fragment?: string }) => Promise<void>;
  openPreviewWithContent: (filePath: string, content: string, type: FilePreviewType, actions?: FilePreviewAction[]) => void;
  closePreview: () => void;

  openEditor: (sessionId: string, filePath: string) => Promise<void>;
  closeEditor: () => void;
  setEditContent: (content: string) => void;
  saveEditor: (sessionId: string) => Promise<void>;

  fetchTree: (sessionId: string) => Promise<void>;
  fetchDocs: (sessionId: string) => Promise<void>;
  fetchSkills: (sessionId: string, agentId?: string) => Promise<void>;
}

let uploadIdCounter = 0;

// Only the newest request of each kind may land. In the editor, a late answer would be
// saved as one file's text under another file's name.
let previewRequest = 0;
let editRequest = 0;
let docsRequest = 0;
let skillsRequest = 0;

const closedPreview = {
  previewFile: null as string | null,
  previewContent: null as string | null,
  previewSize: null as number | null,
  previewType: null as FilePreviewType | null,
  previewLoading: false,
  previewActions: [] as FilePreviewAction[],
  previewLine: null as number | null,
  previewFragment: null as string | null,
  previewOnDisk: false,
};

const closedEditor = {
  editFile: null as string | null,
  editContent: "",
  editOriginalContent: "",
  editType: null as FilePreviewType | null,
  editLoading: false,
  editSaving: false,
  editError: null as string | null,
};

const initialState = {
  tree: [] as FileTreeNode[],
  persistTree: [] as FileTreeNode[],
  docFiles: [] as DocEntry[],
  skills: [] as SkillInfo[],
  sessionUploads: [] as UploadItem[],
  ...closedPreview,
  ...closedEditor,
};

/**
 * docs/293-send-with-attachments req 3: the bytes of each upload that has not landed, by
 * upload-item id. Kept here, not in `useFileUpload`: the hook remounts at the mobile breakpoint
 * and the chips do not.
 */
const uploadBytes = new Map<string, { file: File; sessionId?: string }>();

export function retainUploadBytes(id: string, file: File): void {
  uploadBytes.set(id, { file });
}

export function getUploadBytes(id: string): File | undefined {
  return uploadBytes.get(id)?.file;
}

export function pendingUploadBytes(): { id: string; file: File }[] {
  return [...uploadBytes].map(([id, { file }]) => ({ id, file }));
}

export function releaseUploadBytes(id: string): void {
  uploadBytes.delete(id);
}

/** Upload id to session, because an upload of a session the user left keeps running. */
const activeUploads = new Map<string, string>();

export function markUploadActive(id: string, sessionId: string): void {
  activeUploads.set(id, sessionId);
  const bytes = uploadBytes.get(id);
  if (bytes) bytes.sessionId = sessionId;
}

export function markUploadSettled(id: string): void {
  activeUploads.delete(id);
}

export function isUploadActive(id: string): boolean {
  return activeUploads.has(id);
}

function hasActiveUploads(sessionId: string): boolean {
  return [...activeUploads.values()].includes(sessionId);
}

/** Uploading and failed chips of the sessions that are not on screen, by session. */
const parkedUploads = new Map<string, UploadItem[]>();

/** Keeps the unfinished chips for their session's return, and frees the bytes of all others. */
function parkUnfinishedUploads(items: UploadItem[]): void {
  for (const item of items) {
    const sessionId = uploadBytes.get(item.id)?.sessionId;
    if (!sessionId || !item.pending || item.status === "ready") continue;
    parkedUploads.set(sessionId, [...(parkedUploads.get(sessionId) ?? []), item]);
  }
  const parked = new Set([...parkedUploads.values()].flat().map((u) => u.id));
  for (const id of uploadBytes.keys()) {
    if (!parked.has(id)) uploadBytes.delete(id);
  }
}

/** The file is saved and in the draft list, which is what brings its chip back from now on. */
export function dropParkedUpload(sessionId: string, id: string): void {
  const left = (parkedUploads.get(sessionId) ?? []).filter((u) => u.id !== id);
  if (left.length > 0) parkedUploads.set(sessionId, left);
  else parkedUploads.delete(sessionId);
}

/**
 * docs/294-upload-hydration-races req 7: a missing chip can mean that the user removed it or
 * that they switched away, so record the removal by upload id. Not cleared on a session switch.
 */
const dismissedUploads = new Set<string>();

export function noteUploadDismissed(id: string): void {
  dismissedUploads.add(id);
}

export function wasUploadDismissed(id: string): boolean {
  return dismissedUploads.has(id);
}

export function forgetUploadDismissal(id: string): void {
  dismissedUploads.delete(id);
}

/**
 * `uploadsChangeSeq` moves when this client changes the files on the server, so an older
 * listing is stale. Keyed by session, because uploads of a session the user left must not
 * invalidate the current listing (docs/294-upload-hydration-races).
 * Only the hydration that holds the newest `hydrateSeq` may apply its answer or refetch.
 */
const uploadsChangeSeq = new Map<string, number>();
let hydrateSeq = 0;

const MAX_HYDRATE_REFETCHES = 3;

/** Sessions whose hydration gave up because uploads were still running. */
const hydrationsOwed = new Set<string>();

export function rehydrateIfOwed(sessionId: string): void {
  // Hydrating a session that is off screen would supersede the listing of the one that is on it.
  if (useSessionStore.getState().sessionId !== sessionId) return;
  if (hydrationsOwed.delete(sessionId)) void useFileStore.getState().hydrateUploads(sessionId);
}

export function noteUploadsChanged(sessionId: string): void {
  uploadsChangeSeq.set(sessionId, (uploadsChangeSeq.get(sessionId) ?? 0) + 1);
}

/** For a full reset: no session is left to return to. */
export function forgetPendingUploads(): void {
  uploadBytes.clear();
  activeUploads.clear();
  parkedUploads.clear();
  hydrationsOwed.clear();
}

const IMAGE_EXTS = /\.(png|jpe?g|gif|webp|svg)$/i;

function savedUploadItem(sessionId: string, path: string): UploadItem {
  const name = path.replace(/^\/uploads\//, "");
  return {
    id: `hydrated-${++uploadIdCounter}`,
    name,
    status: "ready",
    path,
    progress: 100,
    previewUrl: IMAGE_EXTS.test(name) ? `/api/sessions/${sessionId}/files/${sessionFileUrlPath(path)}?raw=true` : undefined,
  };
}

function errorMessageFromResponse(status: number, fallback: string, body: unknown): string {
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
    return body.error;
  }
  return `${fallback}: ${status}`;
}

export const useFileStore = create<FileState>((set, get) => ({
  ...initialState,

  setTree: (tree, persistTree) => set(persistTree ? { tree, persistTree } : { tree }),

  reset: () => {
    parkUnfinishedUploads(get().sessionUploads);
    // A listing asked for before the switch must not judge the drafts restored after it.
    hydrateSeq += 1;
    set(initialState);
  },

  addSessionUploads: (items) =>
    set((state) => ({ sessionUploads: [...state.sessionUploads, ...items] })),

  removeSessionUpload: (path) =>
    set((state) => {
      for (const u of state.sessionUploads) {
        if (u.path === path) releaseUploadBytes(u.id);
      }
      return { sessionUploads: state.sessionUploads.filter((u) => u.path !== path) };
    }),

  removeSessionUploadById: (id) => {
    releaseUploadBytes(id);
    set((state) => ({ sessionUploads: state.sessionUploads.filter((u) => u.id !== id) }));
  },

  updateSessionUpload: (id, patch) => {
    const apply = (items: UploadItem[]) => items.map((u) => (u.id === id ? { ...u, ...patch } : u));
    for (const [sessionId, items] of parkedUploads) parkedUploads.set(sessionId, apply(items));
    set((state) => ({ sessionUploads: apply(state.sessionUploads) }));
  },

  restoreUploads: (sessionId) => {
    const unfinished = parkedUploads.get(sessionId) ?? [];
    parkedUploads.delete(sessionId);
    const shown = new Set(get().sessionUploads.map((u) => u.path));
    const drafts = getSavedDraftUploads(sessionId)
      .filter((path) => !shown.has(path))
      .map((path) => ({ ...savedUploadItem(sessionId, path), pending: true, restored: true }));
    if (drafts.length + unfinished.length > 0) get().addSessionUploads([...drafts, ...unfinished]);
  },

  markUploadsSent: () => {

    set((state) => ({
      sessionUploads: state.sessionUploads.map((u) => {
        if (!u.pending) return u;
        if (u.previewUrl) URL.revokeObjectURL(u.previewUrl);
        return { ...u, pending: false, previewUrl: undefined };
      }),
    }));
  },

  hydrateUploads: async (sessionId, attempt = 0) => {
    const seq = ++hydrateSeq;
    const changeAtStart = uploadsChangeSeq.get(sessionId) ?? 0;
    // docs/294-upload-hydration-races req 1: an upload still in flight has not bumped the
    // counter yet.
    const mutatingAtStart = hasActiveUploads(sessionId);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/files/uploads`);
      if (!res.ok) return;
      const data = (await res.json()) as { files: UploadedFile[] };

      // A newer hydration owns the store: do not apply, and do not refetch.
      if (seq !== hydrateSeq) return;

      if (useSessionStore.getState().sessionId !== sessionId) return;
      // The listing may predate a change by this client. The refetches are bounded, so constant
      // uploads cannot spin the loop.
      if (
        (uploadsChangeSeq.get(sessionId) ?? 0) !== changeAtStart
        || mutatingAtStart
        || hasActiveUploads(sessionId)
      ) {
        const uploadJustEnded = mutatingAtStart && !hasActiveUploads(sessionId);
        if (attempt < MAX_HYDRATE_REFETCHES || uploadJustEnded) {
          void get().hydrateUploads(sessionId, attempt + 1);
        } else if (hasActiveUploads(sessionId)) {
          hydrationsOwed.add(sessionId);
        }
        return;
      }
      hydrationsOwed.delete(sessionId);
      const deletedPaths = getDeletedUploads(sessionId);

      const serverPaths = new Set(data.files.map((f) => f.path));
      let deletedChanged = false;
      for (const dp of deletedPaths) {
        if (!serverPaths.has(dp)) { deletedPaths.delete(dp); deletedChanged = true; }
      }
      if (deletedChanged) saveDeletedUploads(sessionId, deletedPaths);
      // docs/294-upload-hydration-races req 4: do not prune a draft path only because the
      // listing lacks it, since another tab may have added it.
      const sentPaths = new Set<string>();
      for (const msg of useSessionStore.getState().messages) {
        if (msg.role !== "user") continue;
        for (const f of msg.files ?? []) {
          if (f.path.startsWith("/uploads/")) sentPaths.add(f.path);
        }
        for (const p of msg.uploadPaths ?? []) sentPaths.add(p);
      }
      const draftSet = new Set(getSavedDraftUploads(sessionId));
      let draftChanged = false;
      // A restored chip was saved before this listing, so a file it lacks is gone for good.
      const goneDrafts = new Set(
        get().sessionUploads.filter((u) => u.restored && u.path && !serverPaths.has(u.path)).map((u) => u.path),
      );
      for (const p of [...draftSet]) {
        if (sentPaths.has(p) || goneDrafts.has(p)) { draftSet.delete(p); draftChanged = true; }
      }
      if (draftChanged) saveDraftUploads(sessionId, [...draftSet]);

      set((state) => {
        // A pending upload may not be on disk yet, so keep it; the rest is rebuilt from the
        // listing. A restored chip is rebuilt too: its file can be sent or gone by now.
        const pendingInMemory = state.sessionUploads.filter((u) => u.pending && !u.restored);
        const pendingPaths = new Set(
          pendingInMemory.map((u) => u.path).filter((p): p is string => Boolean(p)),
        );
        const hydrated = data.files
          .filter((f) => !deletedPaths.has(f.path) && !pendingPaths.has(f.path))
          .map((f) => ({
            ...savedUploadItem(sessionId, f.path),
            name: f.name,
            size: f.size,
            pending: draftSet.has(f.path),
          }));
        return { sessionUploads: [...pendingInMemory, ...hydrated] };
      });
    } catch {
      // Hydration failure is non-critical
    }
  },

  openPreview: async (sessionId, filePath, opts) => {
    const detectedType = detectFilePreviewType(filePath);
    const request = ++previewRequest;
    const isStale = () => request !== previewRequest || get().previewFile === null;
    set({
      previewFile: filePath,
      previewContent: null,
      previewSize: null,
      previewType: detectedType,
      previewLoading: true,
      previewActions: opts?.actions ?? [],
      previewLine: opts?.line ?? null,
      previewFragment: opts?.fragment ?? null,
      previewOnDisk: true,
    });

    const urlPath = sessionFileUrlPath(filePath);

    if (detectedType === "markdown") {

      try {
        const res = await fetch(`/api/sessions/${sessionId}/docs/${urlPath}`);
        if (!res.ok) throw new Error(`Failed to fetch doc: ${res.status}`);
        const { content } = await res.json() as { content: string };
        if (isStale()) return;
        set({
          previewContent: content,
          previewSize: new TextEncoder().encode(content).byteLength,
          previewLoading: false,
        });
      } catch {
        if (isStale()) return;
        set({ previewContent: "_Failed to load document._", previewFragment: null, previewLoading: false });
      }
    } else {

      try {
        const res = await fetch(`/api/sessions/${sessionId}/files/${urlPath}`);
        if (!res.ok) throw new Error(`Failed to fetch file: ${res.status}`);
        const data = await res.json() as { content: string | null; size?: number; isBinary?: boolean; isImage?: boolean };
        if (isStale()) return;
        const previewSize = data.size ?? null;
        if (data.isImage) {
          set({ previewContent: data.content, previewSize, previewType: "image", previewLoading: false });
        } else if (data.isBinary) {
          set({ previewContent: data.content, previewSize, previewType: "binary", previewLoading: false });
        } else {
          set({ previewContent: data.content, previewSize, previewLoading: false });
        }
      } catch {
        if (isStale()) return;
        set({ previewContent: "Failed to load file.", previewType: "binary", previewLoading: false });
      }
    }
  },

  openPreviewWithContent: (filePath, content, type, actions) => {
    previewRequest++;
    set({
      previewFile: filePath,
      previewContent: content,
      previewSize: null,
      previewType: type,
      previewLoading: false,
      previewActions: actions ?? [],
      previewLine: null,
      previewFragment: null,
      previewOnDisk: false,
    });
  },

  closePreview: () => set(closedPreview),

  openEditor: async (sessionId, filePath) => {
    const detectedType = detectFilePreviewType(filePath);
    const request = ++editRequest;
    const isStale = () => request !== editRequest || get().editFile === null;
    set({
      ...closedPreview,
      ...closedEditor,
      editFile: filePath,
      editType: detectedType,
      editLoading: true,
    });

    const urlPath = sessionFileUrlPath(filePath);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/files/${urlPath}`);
      const data = await res.json().catch(() => null) as { content?: string | null; isBinary?: boolean; isImage?: boolean; error?: string } | null;
      if (!res.ok) {
        throw new Error(errorMessageFromResponse(res.status, "Failed to load file", data));
      }
      if (!data || typeof data.content !== "string" || data.isBinary || data.isImage) {
        throw new Error("This file cannot be edited as text.");
      }
      if (isStale()) return;
      set({
        editContent: data.content,
        editOriginalContent: data.content,
        editType: detectedType,
        editLoading: false,
        editError: null,
      });
    } catch (err) {
      if (isStale()) return;
      set({
        editLoading: false,
        editError: err instanceof Error ? err.message : "Failed to load file",
      });
    }
  },

  closeEditor: () => set(closedEditor),

  setEditContent: (content) => set({ editContent: content, editError: null }),

  saveEditor: async (sessionId) => {
    const { editFile, editContent } = get();
    if (!editFile) return;
    const request = editRequest;
    const isStale = () => request !== editRequest || get().editFile === null;
    set({ editSaving: true, editError: null });
    const urlPath = sessionFileUrlPath(editFile);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/files/${urlPath}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: editContent }),
      });
      const data = await res.json().catch(() => null) as { error?: string } | null;
      if (!res.ok) {
        throw new Error(errorMessageFromResponse(res.status, "Failed to save file", data));
      }
      if (!isStale()) {
        set({
          editOriginalContent: editContent,
          editSaving: false,
          editError: null,
        });
      }
      await get().fetchTree(sessionId).catch(() => {});
    } catch (err) {
      if (!isStale()) {
        set({
          editSaving: false,
          editError: err instanceof Error ? err.message : "Failed to save file",
        });
      }
      throw err;
    }
  },

  fetchTree: async (sessionId) => {
    const res = await fetch(`/api/sessions/${sessionId}/files`);
    if (!res.ok) {
      throw new Error(`Failed to fetch file tree: ${res.status}`);
    }
    const { tree, persist } = await res.json() as { tree: FileTreeNode[]; persist?: FileTreeNode[] };
    if (useSessionStore.getState().sessionId !== sessionId) return;
    set({ tree, persistTree: persist ?? [] });
  },

  fetchDocs: async (sessionId) => {
    const request = ++docsRequest;
    const res = await fetch(`/api/sessions/${sessionId}/docs`);
    if (!res.ok) {
      throw new Error(`Failed to fetch docs: ${res.status}`);
    }
    const { docs } = await res.json() as { docs: DocEntry[] };
    if (request !== docsRequest || useSessionStore.getState().sessionId !== sessionId) return;
    set({ docFiles: docs });
  },

  fetchSkills: async (sessionId, agentId) => {
    const request = ++skillsRequest;
    const query = agentId ? `?agent=${encodeURIComponent(agentId)}` : "";
    const res = await fetch(`/api/sessions/${sessionId}/skills${query}`);
    if (!res.ok) {
      throw new Error(`Failed to fetch skills: ${res.status}`);
    }
    const { skills } = await res.json() as { skills: SkillInfo[] };
    if (request !== skillsRequest || useSessionStore.getState().sessionId !== sessionId) return;
    set({ skills });
  },
}));
