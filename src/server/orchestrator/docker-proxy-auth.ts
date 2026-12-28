import fs from "node:fs/promises";
import path from "node:path";

import { forwardToDocker, PARENT_SESSION_LABEL } from "./docker-proxy-helpers.js";
import { isIsolatedNetwork } from "./egress-firewall.js";

export const RESERVED_EGRESS_LABEL_PREFIX = "shipit-egress-";

/** Undefined when Docker gives no readable answer, so each caller refuses. */
async function inspectJson(socketPath: string, apiPath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const result = await forwardToDocker(socketPath, "GET", apiPath, {});
    if (result.statusCode !== 200) return undefined;
    return (JSON.parse(result.body.toString()) as Record<string, unknown> | null) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function containerBelongsToSession(
  socketPath: string,
  containerId: string,
  sessionId: string,
): Promise<boolean> {
  const info = await inspectJson(socketPath, `/containers/${containerId}/json`);
  if (!info) return false;
  const labels = (info.Config as Record<string, unknown> | undefined)?.Labels as Record<string, string> | undefined;
  if (labels?.[PARENT_SESSION_LABEL] !== sessionId) return false;
  // ShipIt's firewall sidecars carry the session label and hold NET_ADMIN in its namespace (docs/319).
  return !Object.keys(labels).some((key) => key.startsWith(RESERVED_EGRESS_LABEL_PREFIX));
}

/**
 * The network when it belongs to the session, else undefined. `name` is what Docker holds, so an
 * id or an id prefix yields the same name as the name itself.
 */
export async function sessionOwnedNetwork(
  socketPath: string,
  networkId: string,
  sessionId: string,
): Promise<{ name?: string; isolated?: boolean } | undefined> {
  const info = await inspectJson(socketPath, `/networks/${networkId}`);
  if (!info) return undefined;
  if ((info.Labels as Record<string, string> | undefined)?.[PARENT_SESSION_LABEL] !== sessionId) return undefined;
  return { ...(typeof info.Name === "string" ? { name: info.Name } : {}), isolated: isIsolatedNetwork(info) };
}

export async function networkBelongsToSession(
  socketPath: string,
  networkId: string,
  sessionId: string,
): Promise<boolean> {
  return (await sessionOwnedNetwork(socketPath, networkId, sessionId)) !== undefined;
}

export async function volumeBelongsToSession(
  socketPath: string,
  volumeName: string,
  sessionId: string,
): Promise<boolean> {
  const info = await inspectJson(socketPath, `/volumes/${volumeName}`);
  if (!info) return false;
  return (info.Labels as Record<string, string> | undefined)?.[PARENT_SESSION_LABEL] === sessionId;
}

export async function getExecParentContainerId(
  socketPath: string,
  execId: string,
): Promise<string | undefined> {
  const info = await inspectJson(socketPath, `/exec/${execId}/json`);
  if (!info) return undefined;
  return info.ContainerID as string | undefined;
}

/**
 * The realpath of `hostPath` when it lands inside the session workspace, else undefined.
 *
 * Callers MUST forward the returned path rather than what the caller asked for: the two name the
 * same object only while no symlink on the way in changes, and the session owns every component
 * under its workspace (planning#601).
 */
export async function resolveUnderWorkspace(
  hostPath: string,
  workspaceDir: string,
): Promise<string | undefined> {
  try {
    const resolved = await fs.realpath(hostPath);
    const resolvedWorkspace = await fs.realpath(workspaceDir);
    if (resolved === resolvedWorkspace) return resolved;
    return resolved.startsWith(resolvedWorkspace + path.sep) ? resolved : undefined;
  } catch {
    return undefined;
  }
}
