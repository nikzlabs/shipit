import type { WsPluginReposUpdated } from "../../../server/shared/types.js";
import { usePluginReposStore } from "../../stores/plugin-repos-store.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { Handler } from "./types.js";

/**
 * docs/262-plugins: the plugin state changed, for example because an activation settled after
 * the store's polling gave up. No payload, so `GET /api/plugin-repos` stays the only shape; the
 * store holds one session's snapshot.
 */
export const handlePluginReposUpdated: Handler<WsPluginReposUpdated> = (_ctx, data) => {
  const active = useSessionStore.getState().sessionId;
  if (!active || active !== data.sessionId) return;
  void usePluginReposStore.getState().fetchSnapshot(active);
};
