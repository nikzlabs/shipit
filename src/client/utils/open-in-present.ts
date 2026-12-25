import { useFileStore } from "../stores/file-store.js";
import { usePresentStore, type Presentation } from "../stores/present-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { revealWorkspaceTab } from "./reveal-workspace-tab.js";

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
      body: JSON.stringify({ file: filePath }),
    });
    const body = (await res.json().catch(() => ({}))) as Partial<Presentation> & { error?: string };
    if (!res.ok || !body.presentId) throw new Error(body.error ?? `HTTP ${res.status}`);
    if (!stillWanted()) return null;
    // The WebSocket announces the same entry; whichever copy is second is a replay.
    const present = usePresentStore.getState();
    const entry = body as Presentation;
    const known = present.presentations.find((p) => p.presentId === entry.presentId);
    if (!known || known.createdAt < entry.createdAt) present.addOrReplace(entry);
    present.focusById(entry.presentId);
    present.setGalleryOpen(false);
    revealWorkspaceTab("present");
    useFileStore.getState().closePreview();
    return null;
  } catch (err) {
    if (!stillWanted()) return null;
    return `Could not open this in the Present tab: ${err instanceof Error ? err.message : String(err)}`;
  }
}
