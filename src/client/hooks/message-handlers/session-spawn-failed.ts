import type { WsSessionSpawnFailed } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleSessionSpawnFailed: Handler<WsSessionSpawnFailed> = (_ctx, data) => {
  appendCardOnce((m) => m.spawnFailed?.id === data.id, {
    spawnFailed: {
      id: data.id,
      message: data.message,
      statusCode: data.statusCode,
      reason: data.reason,
      ...(data.title ? { title: data.title } : {}),
      ...(data.promptPreview ? { promptPreview: data.promptPreview } : {}),
      ...(data.shipitSource ? { shipitSource: true } : {}),
      failedAt: data.failedAt,
    },
  });
};
