import type { WsModelInfo } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import type { Handler } from "./types.js";

export const handleModelInfo: Handler<WsModelInfo> = (_ctx, data) => {
  // `modelInfo` is one global for the session on screen. Socket teardown is not enough: a
  // drained batch can move the active session (`session_forked`) and then deliver the parent's
  // `model_info`.
  if (data.sessionId !== useSessionStore.getState().sessionId) return;
  useUiStore.getState().setModelInfo({ model: data.model, contextWindowTokens: data.contextWindowTokens });
};
