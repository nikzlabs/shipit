import type { ServiceManager } from "./service-manager.js";
import type { SessionContainerManager } from "./session-container.js";
import { downComposeStackByProject } from "./compose-stack-reaper.js";
import { awaitComposeStop, trackComposeStop } from "./service-manager-setup.js";
import { serializeStackOp } from "./stack-op-queue.js";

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
  const { containerManager } = deps;
  if (!containerManager) return;
  try {
    // `ServiceManager.stop` swallows a failed `down`.
    await serializeStackOp(sessionId, () => downComposeStackByProject(containerManager.dockerClient, sessionId));
  } finally {
    // Containers the agent started through the Docker proxy are in no Compose project.
    await containerManager.reapOrphans(sessionId);
  }
}
