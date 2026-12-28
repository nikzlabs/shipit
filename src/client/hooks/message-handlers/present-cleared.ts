import type { WsPresentClearedMessage } from "../../../server/shared/types.js";
import { usePresentStore } from "../../stores/present-store.js";
import { isForeignSession } from "./session-scope.js";
import type { Handler } from "./types.js";

export const handlePresentCleared: Handler<WsPresentClearedMessage> = (_ctx, data) => {
  if (isForeignSession(data.sessionId)) return;
  usePresentStore.getState().clear(data.presentId);
};
