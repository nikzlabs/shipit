import type { WsPermissionRequestCard } from "../../../server/shared/types.js";
import { usePermissionStore } from "../../stores/permission-store.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handlePermissionRequestCard: Handler<WsPermissionRequestCard> = (_ctx, data) => {
  usePermissionStore.getState().upsertCard({
    requestId: data.requestId,
    toolName: data.toolName,
    ...(data.path ? { path: data.path } : {}),
    ...(data.summary ? { summary: data.summary } : {}),
    ...(data.details ? { details: data.details } : {}),
    ...(data.agentId ? { agentId: data.agentId } : {}),
    ...(data.createdAt ? { createdAt: data.createdAt } : {}),
  });

  appendCardOnce((m) => m.permissionPrompt?.requestId === data.requestId, { permissionPrompt: { requestId: data.requestId } });
};
