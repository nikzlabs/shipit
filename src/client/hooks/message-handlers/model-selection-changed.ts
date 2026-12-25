import type { WsModelSelectionChanged } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import { useFileStore } from "../../stores/file-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { saveRoleName } from "../../utils/local-storage.js";
import type { Handler } from "./types.js";

/**
 * The server's authoritative answer to `set_model` or `set_agent` (docs/252). Applied by
 * session id. The toast is only for the session on screen, and is not transcript content
 * because the row carries the state.
 */
export const handleModelSelectionChanged: Handler<WsModelSelectionChanged> = (_ctx, data) => {
  const session = useSessionStore.getState();
  session.setSessions((prev) =>
    prev.map((s) =>
      s.id === data.sessionId
        ? {
            ...s,
            agentId: data.agentId,
            ...(data.modelId ? { model: data.modelId } : { model: undefined }),
            ...(data.selection
              ? { serviceId: data.selection.serviceId, billingMode: data.selection.billingMode }
              : { serviceId: undefined, billingMode: undefined }),
            ...(data.reasoningEffort
              ? { reasoningEffort: data.reasoningEffort }
              : { reasoningEffort: undefined }),
            // The server response must also clear a role that no longer applies.
            ...(data.roleName ? { roleName: data.roleName } : { roleName: undefined }),
          }
        : s,
    ),
  );

  // A clear ShipIt decided (`roleAutoCleared`) is not the user's choice, so it must not change
  // the new-session default.
  const started = !!useSessionStore
    .getState()
    .sessions.find((s) => s.id === data.sessionId)?.agentPinned;
  if (session.sessionId === data.sessionId && !started && !data.roleAutoCleared) {
    saveRoleName(data.roleName ?? undefined);
  }
  // docs/272 — on `/{repo}/new` the warm session has no row, so the pickers read
  // `activeAgentId`, which `useConnectionSync` only syncs FROM a row. Not
  // persisted: an internal sync must not move the new-session default. Skills are
  // per-backend, so a harness that moved invalidates them.
  if (session.sessionId === data.sessionId) {
    const ui = useUiStore.getState();
    if (ui.activeAgentId !== data.agentId) {
      ui.setActiveAgentId(data.agentId);
      void useFileStore
        .getState()
        .fetchSkills(data.sessionId, data.agentId)
        .catch(() => {});
    }
  }
  // The server has answered. Say so unconditionally — the composer's optimistic
  // pick has to be dropped whether the answer was "yes" or "no", and a REFUSED
  // pick leaves the session row exactly as it was, so "the row now matches"
  // cannot be the signal.
  session.bumpModelSelectionEcho(data.sessionId);
  if (data.notice && session.sessionId === data.sessionId) {
    useUiStore.getState().setToast({ message: data.notice, duration: 6000 });
  }
};
