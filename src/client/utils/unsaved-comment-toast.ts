import { useUiStore } from "../stores/ui-store.js";
import { copyText } from "./copy-text.js";

const PREVIEW_CHARS = 120;
// The toast clears itself 200 ms after its action runs; re-show only after that.
const RESHOW_AFTER_MS = 300;

// Texts from saves that failed after their box closed. A text leaves only once copied,
// so dismissing the toast, or a newer failure, never loses one.
const unsaved: string[] = [];

function preview(text: string): string {
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

function show(message: string): void {
  const count = unsaved.length;
  useUiStore.getState().setToast({
    message,
    variant: "error",
    // Stays until dismissed: it may hold the only copy of the text.
    duration: Infinity,
    action: {
      label: "Copy text",
      onClick: () => {
        void (async () => {
          if (await copyText(unsaved.slice(0, count).join("\n\n"))) {
            unsaved.splice(0, count);
            return;
          }
          // Copying failed and the toast is closing: bring it back with the full text to select by hand.
          setTimeout(() => { show(`Couldn't copy. Your unsaved text: "${unsaved.join(" / ")}"`); }, RESHOW_AFTER_MS);
        })();
      },
    },
  });
}

// For a save that failed after its comment box was closed: the toast is the only place left to recover the text.
export function showUnsavedCommentToast(text: string): void {
  unsaved.push(text);
  show(unsaved.length === 1
    ? `Couldn't save your comment: "${preview(text)}"`
    : `Couldn't save ${unsaved.length} comments. Latest: "${preview(text)}"`);
}
