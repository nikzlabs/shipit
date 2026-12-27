import type { WsSecretsStatus } from "../../../server/shared/types.js";
import { usePreviewStore } from "../../stores/preview-store.js";
import { isForeignSession } from "./session-scope.js";
import type { Handler } from "./types.js";

export const handleSecretsStatus: Handler<WsSecretsStatus> = (_ctx, data) => {
  if (isForeignSession(data.sessionId)) return;
  usePreviewStore.getState().setSecrets({
    declared: data.declared,
    missingByService: data.missingByService,
    missingRequired: data.missingRequired,
    // An older server sends no plugin groups.
    plugins: data.plugins ?? [],
  });
};
