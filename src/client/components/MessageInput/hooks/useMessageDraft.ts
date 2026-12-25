// eslint-disable-next-line no-restricted-imports -- useEffect: mirror per-session draft into localStorage
import { useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { getSavedDraftMessage, saveDraftMessage } from "../../../utils/local-storage.js";

export function useMessageDraft({
  focusKey,
  persistDraft,
  text,
  setText,
}: {
  focusKey: string | undefined;
  persistDraft: boolean;
  text: string;
  setText: Dispatch<SetStateAction<string>>;
}) {
  // State, not a ref: an urgent update can discard the render of a navigation, and a ref would keep
  // the new key beside the old text, which would then be saved in the wrong draft.
  const [loadedKey, setLoadedKey] = useState<string | undefined>(undefined);
  if (persistDraft && focusKey !== loadedKey) {
    if (loadedKey) saveDraftMessage(loadedKey, text);
    setLoadedKey(focusKey);
    const loaded = focusKey ? getSavedDraftMessage(focusKey) ?? "" : "";
    if (loaded !== text) setText(loaded);
  }

  // eslint-disable-next-line no-restricted-syntax -- per-session draft persistence
  useEffect(() => {
    if (persistDraft && focusKey) saveDraftMessage(focusKey, text);
  }, [text, focusKey, persistDraft]);
}
