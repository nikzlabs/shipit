// eslint-disable-next-line no-restricted-imports -- useEffect: resume uploads when sessionId becomes available
import { useCallback, useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import type { UploadedFile, UploadRef, UploadItem } from "../../server/shared/types.js";
import {
  useFileStore,
  markUploadDeleted,
  clearUploadTombstone,
  retainUploadBytes,
  getUploadBytes,
  noteUploadDismissed,
  wasUploadDismissed,
  forgetUploadDismissal,
  pendingUploadBytes,
  releaseUploadBytes,
  markUploadActive,
  markUploadSettled,
  dropParkedUpload,
  rehydrateIfOwed,
  isUploadActive,
  noteUploadsChanged,
} from "../stores/file-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { addDraftUpload, removeDraftUploads } from "../utils/local-storage.js";

export type { UploadItem } from "../../server/shared/types.js";

interface UploadResponse {
  files: UploadedFile[];
}

let uploadIdCounter = 0;

/**
 * Best-effort DELETE of an uploaded file nothing on screen refers to any more.
 * Exported because the Uploads panel deletes files too, and docs/294 req 1 wants
 * every writer to invalidate an in-flight listing — a hand-rolled fetch at
 * another call site is exactly the writer that gets forgotten.
 */
export async function deleteUploadFromServer(
  sessionId: string,
  uploadPath: string,
  /** No message can name the file, so the server may use its name again. */
  opts: { unsent?: boolean } = {},
): Promise<void> {
  useSettingsStore.getState().forgetPendingFile(sessionId, uploadPath);
  const filename = uploadPath.replace(/^\/uploads\//, "");
  try {
    const res = await fetch(
      `/api/sessions/${sessionId}/files/uploads/${encodeURIComponent(filename)}${opts.unsent ? "?unsent=true" : ""}`,
      { method: "DELETE" },
    );
    if (!res.ok) {
      console.warn(`[upload] DELETE ${uploadPath} failed: ${res.status} ${res.statusText}`);
      // A refusal changed nothing, so it must not spend a listing's refetch budget.
      return;
    }

    // Again: a Stop during the delete can return the file to the composer.
    useSettingsStore.getState().forgetPendingFile(sessionId, uploadPath);
    noteUploadsChanged(sessionId);
  } catch (err: unknown) {

    console.warn("[upload] DELETE failed:", err);
    noteUploadsChanged(sessionId);
  }
}

export function useFileUpload(sessionId: string | undefined) {
  const pendingUploads = useFileStore(useShallow((s) => s.sessionUploads.filter((u) => u.pending)));

  const uploadToServer = useCallback(async (sid: string, files: File[], items: UploadItem[]) => {
    const formData = new FormData();
    for (const file of files) {
      formData.append("file", file);
    }
    for (const item of items) markUploadActive(item.id, sid);
    try {
      const res = await fetch(`/api/sessions/${sid}/files/uploads`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: res.statusText })) as { error?: string };
        const errorMsg = body.error ?? res.statusText;
        const st = useFileStore.getState();
        for (const item of items) {
          st.updateSessionUpload(item.id, { status: "error", error: errorMsg, progress: 0 });
        }
        return;
      }
      const data = (await res.json()) as UploadResponse;
      const st = useFileStore.getState();
      for (let i = 0; i < items.length; i++) {
        const uploaded = data.files[i];
        if (uploaded) {
          // A missing chip can also mean a session switch, so read the recorded dismissal
          // (docs/294-upload-hydration-races req 7).
          if (wasUploadDismissed(items[i].id)) {
            releaseUploadBytes(items[i].id);
            forgetUploadDismissal(items[i].id);
            markUploadDeleted(sid, uploaded.path);
            void deleteUploadFromServer(sid, uploaded.path, { unsent: true });
            continue;
          }
          if (!st.sessionUploads.some((u) => u.id === items[i].id)) {
            dropParkedUpload(sid, items[i].id);
            releaseUploadBytes(items[i].id);
            clearUploadTombstone(sid, uploaded.path);
            addDraftUpload(sid, uploaded.path);
            continue;
          }

          clearUploadTombstone(sid, uploaded.path);
          addDraftUpload(sid, uploaded.path);
          st.updateSessionUpload(items[i].id, {
            status: "ready",
            name: uploaded.name,
            path: uploaded.path,
            size: uploaded.size,
            progress: 100,
          });

          releaseUploadBytes(items[i].id);
        }
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : "Upload failed";
      const st = useFileStore.getState();
      for (const item of items) {
        st.updateSessionUpload(item.id, { status: "error", error: errorMsg, progress: 0 });
      }
    } finally {
      for (const item of items) markUploadSettled(item.id);

      noteUploadsChanged(sid);
      rehydrateIfOwed(sid);
    }
  }, []);

  const uploadFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;

      const store = useFileStore.getState();

      const items: UploadItem[] = files.map((f) => ({
        id: `upload-${++uploadIdCounter}`,
        name: f.name,
        status: "uploading" as const,
        size: f.size,
        progress: 0,
        previewUrl: f.type.startsWith("image/") ? URL.createObjectURL(f) : undefined,
        mimeType: f.type.startsWith("image/") ? f.type : undefined,
        pending: true,
      }));

      store.addSessionUploads(items);
      for (let i = 0; i < files.length; i++) {
        retainUploadBytes(items[i].id, files[i]);
      }

      for (let i = 0; i < files.length; i++) {
        if (files[i].type.startsWith("image/")) {
          const reader = new FileReader();
          const itemId = items[i].id;
          reader.onload = () => {
            useFileStore.getState().updateSessionUpload(itemId, { dataUrl: reader.result as string });
          };
          reader.readAsDataURL(files[i]);
        }
      }

      if (!sessionId) return;

      await uploadToServer(sessionId, files, items);
    },
    [sessionId, uploadToServer],
  );

  /**
   * Starts every chip still "uploading" with retained bytes: attached before the session
   * existed, or its hook was remounted before the POST. Unmounting does not cancel a running
   * fetch, so `isUploadActive` prevents a second upload; it also absorbs StrictMode's double
   * mount.
   */
  // eslint-disable-next-line no-restricted-syntax -- resumes uploads owned by a hook instance that no longer exists
  useEffect(() => {
    if (!sessionId) return;
    const all = useFileStore.getState().sessionUploads;
    const items: UploadItem[] = [];
    const files: File[] = [];
    for (const { id, file } of pendingUploadBytes()) {
      if (isUploadActive(id)) continue;
      const item = all.find((u) => u.id === id);
      if (item?.status !== "uploading") continue;
      items.push(item);
      files.push(file);
    }
    if (files.length > 0) {
      void uploadToServer(sessionId, files, items);
    }
  }, [sessionId, uploadToServer]);

  const removeUpload = useCallback((index: number) => {
    const item = pendingUploads[index];
    if (!item) return;
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);

    noteUploadDismissed(item.id);
    if (item.path && sessionId) {
      markUploadDeleted(sessionId, item.path);

      removeDraftUploads(sessionId, [item.path]);
      void deleteUploadFromServer(sessionId, item.path, { unsent: true });
      useFileStore.getState().removeSessionUpload(item.path);
    } else {
      useFileStore.getState().removeSessionUploadById(item.id);
    }
  }, [sessionId, pendingUploads]);

  const retryUpload = useCallback((index: number) => {
    const item = pendingUploads[index];
    if (item?.status !== "error") return;
    const file = getUploadBytes(item.id);
    if (!file) return;
    if (isUploadActive(item.id)) return;
    const retried: UploadItem = { ...item, status: "uploading", progress: 0 };
    useFileStore.getState().updateSessionUpload(item.id, {
      status: "uploading",
      progress: 0,
      error: undefined,
    });

    if (!sessionId) return;
    void uploadToServer(sessionId, [file], [retried]);
  }, [pendingUploads, sessionId, uploadToServer]);

  const getUploadRefs = useCallback((): UploadRef[] => {
    return pendingUploads
      .filter((u) => u.status === "ready" && u.path)
      .map((u) => ({ path: u.path!, type: "upload" as const }));
  }, [pendingUploads]);

  const clearUploads = useCallback(() => {
    const sentPaths = pendingUploads.map((u) => u.path).filter((p): p is string => Boolean(p));

    useFileStore.getState().markUploadsSent();

    if (sessionId) removeDraftUploads(sessionId, sentPaths);
  }, [pendingUploads, sessionId]);

  return {

    uploads: pendingUploads,
    uploadFiles,
    removeUpload,
    retryUpload,
    getUploadRefs,
    clearUploads,
  };
}
