import { resolveShipitConfig } from "../shared/shipit-config.js";
import type { WsServerMessage } from "../shared/types.js";
import type { RepoStore } from "./repo-store.js";
import type { SessionManager } from "./sessions.js";

/**
 * The hosted previews a viewer gets when it attaches (docs/356-hosted-previews). Null when
 * `shipit.yaml` is invalid, so the viewer keeps the list it has.
 */
export function hostedPreviewsMessage(
  runner: { sessionId: string; sessionDir: string },
  deps: { sessionManager: Pick<SessionManager, "get">; repoStore: Pick<RepoStore, "isTrusted"> },
): WsServerMessage | null {
  const { sessionId } = runner;
  const session = deps.sessionManager.get(sessionId);
  if (session?.remoteUrl && !deps.repoStore.isTrusted(session.remoteUrl)) {
    return { type: "hosted_previews", sessionId, previews: [] };
  }
  try {
    const { hostedPreviews } = resolveShipitConfig(session?.workspaceDir ?? runner.sessionDir);
    return { type: "hosted_previews", sessionId, previews: hostedPreviews };
  } catch {
    return null;
  }
}
