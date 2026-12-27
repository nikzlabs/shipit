import type { WsComposeNotConfigured } from "../../../server/shared/types.js";
import { usePreviewStore } from "../../stores/preview-store.js";
import { isForeignSession } from "./session-scope.js";
import type { Handler } from "./types.js";

export const handleComposeNotConfigured: Handler<WsComposeNotConfigured> = (_ctx, data) => {
  if (isForeignSession(data.sessionId)) return;
  usePreviewStore.getState().setComposeNotConfigured(true);
};
