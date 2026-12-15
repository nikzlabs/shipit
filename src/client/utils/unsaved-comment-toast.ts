import { useUiStore } from "../stores/ui-store.js";
import { copyText } from "./copy-text.js";
import { randomId } from "./random-id.js";

const STORAGE_KEY = "shipit:unsaved-comments";
const PREVIEW_CHARS = 120;
// The toast clears itself 200 ms after its action runs; re-show only after that.
const RESHOW_AFTER_MS = 300;

export interface UnsavedComment {
  id: string;
  sessionId: string;
  filePath: string;
  text: string;
}

// Used only when localStorage is unavailable (private mode, quota, disabled).
let memoryFallback: UnsavedComment[] | null = null;

function isEntry(value: unknown): value is UnsavedComment {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" && typeof v.sessionId === "string"
    && typeof v.filePath === "string" && typeof v.text === "string";
}

// Read from storage every time, so tabs of the same browser share one list.
function readEntries(): UnsavedComment[] {
  if (memoryFallback) return memoryFallback;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
  } catch {
    return [];
  }
}

function writeEntries(entries: UnsavedComment[]): void {
  if (memoryFallback) {
    memoryFallback = entries;
    return;
  }
  try {
    if (entries.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    memoryFallback = entries;
  }
}

function preview(text: string): string {
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

function messageFor(entries: UnsavedComment[]): string {
  const latest = entries[entries.length - 1];
  if (entries.length === 1) return `Couldn't save your comment on ${latest.filePath}: "${preview(latest.text)}"`;
  return `Couldn't save ${entries.length} comments. Latest, on ${latest.filePath}: "${preview(latest.text)}"`;
}

function show(message: string): void {
  const ids = new Set(readEntries().map((e) => e.id));
  useUiStore.getState().setToast({
    message,
    variant: "error",
    // Stays until dismissed; the text also stays stored until copied.
    duration: Infinity,
    action: {
      label: "Copy text",
      onClick: () => {
        void (async () => {
          const shown = readEntries().filter((e) => ids.has(e.id));
          if (await copyText(shown.map((e) => e.text).join("\n\n"))) {
            writeEntries(readEntries().filter((e) => !ids.has(e.id)));
            return;
          }
          // Copying failed and the toast is closing: bring it back with the full text to select by hand.
          setTimeout(() => {
            show(`Couldn't copy. Your unsaved text: "${readEntries().map((e) => e.text).join(" / ")}"`);
          }, RESHOW_AFTER_MS);
        })();
      },
    },
  });
}

// For a save that failed after its comment box was closed. The text is stored until copied,
// so dismissing the toast or reloading the page does not lose it.
export function showUnsavedCommentToast(comment: Omit<UnsavedComment, "id">): void {
  const entries = [...readEntries(), { ...comment, id: randomId() }];
  writeEntries(entries);
  show(messageFor(entries));
}

// On page load: bring back texts from failed saves that were never copied.
export function restoreUnsavedCommentToast(): void {
  const entries = readEntries();
  if (entries.length > 0) show(messageFor(entries));
}

export function resetUnsavedCommentsForTest(): void {
  memoryFallback = null;
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
}
