import { useFileStore } from "../stores/file-store.js";
import { usePresentStore, type Presentation } from "../stores/present-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useFileReviewStore } from "../stores/file-review-store.js";
import { revealWorkspaceTab } from "./reveal-workspace-tab.js";

/** The viewer opens `/docs/plan.md` from the repository root; the worker would read it from the container's. */
function presentPath(filePath: string): string {
  return /^\/(persist|uploads)\//.test(filePath) ? filePath : filePath.replace(/^\//, "");
}

/**
 * Show the file open in the viewer dialog in the Present tab instead, so the chat is reachable beside it.
 * Resolves the reason it could not, for the dialog to show: the dialog covers a toast.
 */
export async function openInPresent(filePath: string): Promise<string | null> {
  const sessionId = useSessionStore.getState().sessionId;
  if (!sessionId) return null;
  // The container can take a while to answer; by then the user may have moved on.
  const stillWanted = () =>
    useSessionStore.getState().sessionId === sessionId && useFileStore.getState().previewFile === filePath;
  try {
    const res = await fetch(`/api/sessions/${sessionId}/present`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file: presentPath(filePath) }),
    });
    const body = (await res.json().catch(() => ({}))) as Partial<Presentation> & { error?: string };
    if (!res.ok || !body.presentId) throw new Error(body.error ?? `HTTP ${res.status}`);
    if (!stillWanted()) return null;
    // Closing the dialog now would discard a comment started during the request.
    if (useFileReviewStore.getState().composingByKey[`${sessionId}::${filePath}`]?.length) {
      return "Finish your comment, then press Present again.";
    }
    // The WebSocket announces the same entry; whichever copy is second is a replay.
    const present = usePresentStore.getState();
    present.addOrReplace(body as Presentation);
    present.focusById(body.presentId);
    present.setGalleryOpen(false);
    revealWorkspaceTab("present");
    useFileStore.getState().closePreview();
    return null;
  } catch (err) {
    if (!stillWanted()) return null;
    return `Could not open this in the Present tab: ${err instanceof Error ? err.message : String(err)}`;
  }
}
