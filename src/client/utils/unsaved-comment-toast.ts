import { useUiStore } from "../stores/ui-store.js";
import { copyText } from "./copy-text.js";

const PREVIEW_CHARS = 120;

// For a save that failed after its comment box was closed: the toast is the only place left to recover the text.
export function showUnsavedCommentToast(text: string): void {
  const preview = text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
  useUiStore.getState().setToast({
    message: `Couldn't save your comment: "${preview}"`,
    variant: "error",
    duration: 60_000,
    action: { label: "Copy text", onClick: () => { void copyText(text); } },
  });
}
