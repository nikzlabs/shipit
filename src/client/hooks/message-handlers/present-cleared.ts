import type { WsPresentClearedMessage } from "../../../server/shared/types.js";
import { recordPresentChange } from "../../stores/present-changes.js";
import { usePresentStore } from "../../stores/present-store.js";
import { isForeignSession } from "./session-scope.js";
import type { Handler } from "./types.js";

export const handlePresentCleared: Handler<WsPresentClearedMessage> = (_ctx, data) => {
  if (isForeignSession(data.sessionId)) return;
  recordPresentChange(data.sessionId, (list) =>
    (data.presentId === undefined ? [] : list.filter((p) => p.presentId !== data.presentId)));
  usePresentStore.getState().clear(data.presentId);
};
