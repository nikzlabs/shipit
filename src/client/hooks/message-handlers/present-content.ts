import type { WsPresentContentMessage } from "../../../server/shared/types.js";
import { recordPresentChange, withPresented } from "../../stores/present-changes.js";
import { usePresentStore } from "../../stores/present-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { isForeignSession } from "./session-scope.js";
import type { Handler } from "./types.js";

/**
 * Switches the tab here, not in an effect on the list length: the `present_state` replay also
 * grows the list and must not move the user.
 */
export const handlePresentContent: Handler<WsPresentContentMessage> = (_ctx, data) => {
  if (isForeignSession(data.sessionId)) return;
  recordPresentChange(data.sessionId, (list) => withPresented(list, data));
  const before = usePresentStore.getState().presentations.length;
  usePresentStore.getState().addOrReplace({
    presentId: data.presentId,
    mimeType: data.mimeType,
    createdAt: data.createdAt,
    filePath: data.filePath,
    ...(data.title !== undefined ? { title: data.title } : {}),
    ...(data.inline ? { inline: true } : {}),
  });
  const after = usePresentStore.getState().presentations.length;

  if (!data.inline && before === 0 && after === 1 && useUiStore.getState().rightTab !== "present") {
    useUiStore.getState().setRightTab("present");
    usePresentStore.getState().markSeen();
  }
};
