import type { WsSessionSpawned } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleSessionSpawned: Handler<WsSessionSpawned> = (_ctx, data) => {
  appendCardOnce((m) => m.spawnedSession?.childSessionId === data.childSessionId, {
    spawnedSession: {
      childSessionId: data.childSessionId,
      title: data.title,
      ...(data.branch ? { branch: data.branch } : {}),
      spawnedAt: data.spawnedAt,
      ...(data.shipitFix ? { shipitFix: data.shipitFix } : {}),
    },
  });
};
