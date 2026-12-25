import type { WsSessionForked } from "../../../server/shared/types.js";
import { resumeSessionInternal } from "../../stores/actions/session-actions.js";
import type { Handler } from "./types.js";

export const handleSessionForked: Handler<WsSessionForked> = (_ctx, data) => {
  const childSessionId = data.childSessionId ?? data.sessionId;
  if (!childSessionId) return;

  // Not a bare `setSessionId`: `useSessionActivation` would then skip the reset, and the child
  // would keep the parent's UI state.
  resumeSessionInternal(childSessionId);
  window.history.pushState({}, "", `/session/${childSessionId}`);
  window.dispatchEvent(new PopStateEvent("popstate"));
};
