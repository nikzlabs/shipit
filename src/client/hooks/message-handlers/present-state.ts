import type { WsPresentStateMessage } from "../../../server/shared/types.js";
import { recordPresentChange } from "../../stores/present-changes.js";
import { usePresentStore } from "../../stores/present-store.js";
import { isForeignSession } from "./session-scope.js";
import type { Handler } from "./types.js";

export const handlePresentState: Handler<WsPresentStateMessage> = (_ctx, data) => {
  if (isForeignSession(data.sessionId)) return;
  recordPresentChange(data.sessionId, () => data.presentations);
  usePresentStore.getState().hydrate(
    data.presentations.map((p) => ({
      presentId: p.presentId,
      mimeType: p.mimeType,
      createdAt: p.createdAt,
      filePath: p.filePath,
      ...(p.title !== undefined ? { title: p.title } : {}),
      ...(p.inline ? { inline: true } : {}),
    })),
  );
};
