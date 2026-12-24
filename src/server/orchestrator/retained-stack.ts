import type { ServiceManager } from "./service-manager.js";
import type { SessionContainerManager } from "./session-container.js";
import { awaitComposeStop, trackComposeStop } from "./service-manager-setup.js";
import { releaseSessionNetworkQueued } from "./session-network-release.js";

export interface RetainedStackDeps {
  serviceManagers: Map<string, ServiceManager>;
  composeStopPromises: Map<string, Promise<void>>;
  containerManager: Pick<SessionContainerManager, "dockerClient" | "reapOrphans"> | null;
  onPreviewsStopped?: (sessionId: string) => void;
}

/** For permanent teardown: also removes the volumes. The stop is in `composeStopPromises` on return. */
export function stopRetainedManager(
  deps: Pick<RetainedStackDeps, "serviceManagers" | "composeStopPromises" | "onPreviewsStopped">,
  sessionId: string,
): void {
  const mgr = deps.serviceManagers.get(sessionId);
  if (!mgr) return;
  deps.serviceManagers.delete(sessionId);
  trackComposeStop(deps.composeStopPromises, sessionId, mgr, {
    removeVolumes: true,
    onStopped: () => deps.onPreviewsStopped?.(sessionId),
  });
}

/**
 * Permanent teardown for a session with no runner. The idle enforcer can take only the agent
 * container (docs/284), and with no container record `SessionContainerManager.destroy` returns
 * before it reaches the session's other containers.
 */
export async function stopRetainedStack(deps: RetainedStackDeps, sessionId: string): Promise<void> {
  stopRetainedManager(deps, sessionId);
  // Also a stop that the idle enforcer started.
  await awaitComposeStop(deps.composeStopPromises, sessionId);
  if (!deps.containerManager) return;
  // What a failed or late stop left, and what the agent started through the Docker proxy.
  await deps.containerManager.reapOrphans(sessionId);
  releaseSessionNetworkQueued(
    deps.containerManager.dockerClient, sessionId, () => deps.serviceManagers.has(sessionId),
  );
}
