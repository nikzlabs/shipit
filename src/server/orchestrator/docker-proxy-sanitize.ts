import path from "node:path";
import type Docker from "dockerode";

import type { SessionInfo } from "./docker-proxy-helpers.js";
import { gpuRequestRefusal, noGpuWhy, type SessionGpu } from "./session-gpu.js";
import { PARENT_SESSION_LABEL, forwardToDocker } from "./docker-proxy-helpers.js";
import {
  resolveUnderWorkspace,
  volumeBelongsToSession,
  networkBelongsToSession,
  sessionOwnedNetwork,
  RESERVED_EGRESS_LABEL_PREFIX,
} from "./docker-proxy-auth.js";
import { findAmbiguousFieldCasing } from "./docker-proxy-field-casing.js";
import { egressNetworkAttachRefusal } from "./docker-proxy-egress.js";
import { SESSION_CPU_SHARES } from "./container-config-builder.js";
import { localBlockActive } from "./local-block.js";
import { findReservedImage, shipitImages } from "./reserved-images.js";

const BUILTIN_NETWORK_MODES = new Set(["", "default", "bridge", "host", "none"]);

function isNamedNetwork(mode: string | undefined): boolean {
  if (!mode) return false;
  if (BUILTIN_NETWORK_MODES.has(mode)) return false;
  if (mode.startsWith("container:")) return false;
  return true;
}

/**
 * Rewrite every bind source in `hostConfig` to its realpath, and reject the ones that resolve
 * outside the session workspace.
 *
 * Rewriting is the point, not a tidy-up: Docker resolves the string it is given when it mounts, so
 * forwarding the requested one let the session repoint a symlink after the check and have Docker
 * mount the group-writable overlay base instead (planning#601).
 *
 * `changed` reports a source that was not already its own realpath — what a re-check of an
 * existing container needs, since there the path is stored and can only be refused. `hasHostBind`
 * reports whether any host path is mounted at all, which is what the restart rules turn on.
 */
export async function pinMountPaths(
  hostConfig: Record<string, unknown>,
  workspaceDir: string,
): Promise<{ error?: string; changed: boolean; hasHostBind: boolean }> {
  let changed = false;
  let hasHostBind = false;

  if (Array.isArray(hostConfig.Binds)) {
    const binds = hostConfig.Binds as string[];
    for (let i = 0; i < binds.length; i++) {
      const bind = binds[i];
      const hostPath = bind.split(":")[0];
      const resolved = await resolveUnderWorkspace(hostPath, workspaceDir);
      if (!resolved) {
        return { error: `Bind mount path ${hostPath} is outside session workspace`, changed, hasHostBind };
      }
      // A bind with no container path is an anonymous volume: the one segment is a path inside
      // the container, so there is no host source to pin.
      if (hostPath.length === bind.length) continue;
      // The pinned path goes back into a colon-delimited string, so a colon in it would move the
      // boundary and hand Docker a different source than the one just checked.
      if (resolved.includes(":")) {
        return { error: `Bind mount path ${hostPath} resolves to a path containing ":"`, changed, hasHostBind };
      }
      hasHostBind = true;
      if (resolved !== path.resolve(hostPath)) changed = true;
      binds[i] = resolved + bind.slice(hostPath.length);
    }
  }

  if (Array.isArray(hostConfig.Mounts)) {
    for (const mount of hostConfig.Mounts as Record<string, unknown>[]) {
      if (mount.Type !== "bind") continue;
      const source = mount.Source as string;
      const resolved = await resolveUnderWorkspace(source, workspaceDir);
      if (!resolved) {
        return { error: `Bind mount source ${source} is outside session workspace`, changed, hasHostBind };
      }
      hasHostBind = true;
      if (resolved !== path.resolve(source)) changed = true;
      mount.Source = resolved;
    }
  }

  return { changed, hasHostBind };
}

/**
 * Re-check a container's stored bind sources before Docker mounts them.
 *
 * Create-time pinning fixes the string, not the objects it walks through: the session still owns
 * every directory under its workspace, and it chooses when to start. Without this, it could create
 * a container binding a checked path, replace a directory on that path with a symlink, and start
 * (planning#601). A stored source that is no longer its own realpath is exactly that swap.
 */
export async function verifyContainerMountPaths(
  socketPath: string,
  containerId: string,
  session: SessionInfo,
): Promise<{ error?: string; hasHostBind: boolean }> {
  let hostConfig: Record<string, unknown>;
  try {
    const result = await forwardToDocker(socketPath, "GET", `/containers/${containerId}/json`, {});
    if (result.statusCode !== 200) {
      return { error: "Cannot inspect container to verify mount paths", hasHostBind: false };
    }
    const info = JSON.parse(result.body.toString()) as Record<string, unknown>;
    // Fail closed: an inspect without a HostConfig is not an inspect we can clear mounts from.
    if (!info.HostConfig || typeof info.HostConfig !== "object") {
      return { error: "Container inspect carries no HostConfig to verify", hasHostBind: false };
    }
    hostConfig = info.HostConfig as Record<string, unknown>;
  } catch {
    return { error: "Cannot inspect container to verify mount paths", hasHostBind: false };
  }

  // A copy: the rewrite is only a way to ask whether the stored paths still resolve to themselves.
  const pinned = await pinMountPaths(structuredClone(hostConfig), session.hostWorkspaceDir);
  if (pinned.error) return { error: pinned.error, hasHostBind: pinned.hasHostBind };
  if (pinned.changed) {
    return {
      error: "A bind mount source no longer resolves to the path that was checked",
      hasHostBind: pinned.hasHostBind,
    };
  }
  return { hasHostBind: pinned.hasHostBind };
}

/**
 * Go's FormValue lets form body values override the checked query. Go also trims and lowercases
 * Unicode that Node hands us as single bytes, so only an ASCII type reads the same on both sides.
 */
function contentTypeRefusal(contentType: string | undefined, instead: string): string | undefined {
  if (contentType === undefined) return undefined;
  if (/[^\t\x20-\x7e]/.test(contentType)) return "A Content-Type with non-ASCII characters is not allowed";
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  return mediaType === "application/x-www-form-urlencoded" || mediaType === "multipart/form-data"
    ? `Content-Type "${mediaType}" is not allowed ${instead}`
    : undefined;
}

/** `url` is rebuilt from the parameters read here, so Docker reads the same ones (Go before 1.17 also splits at `;`). */
function readQuery(url: string): { query: URLSearchParams; url: string } {
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return { query: new URLSearchParams(), url };
  const query = new URLSearchParams(url.slice(queryStart));
  return { query, url: `${url.slice(0, queryStart)}?${query.toString()}` };
}

function reservedImageRefusal(refs: string[]): string | undefined {
  const reserved = findReservedImage(refs, shipitImages());
  return reserved === undefined
    ? undefined
    : `Image "${reserved}" is reserved for one of ShipIt's own images. Use another image name`;
}

/** A pull or an import: both move the tag they name. */
export function sanitizeImageCreate(url: string, contentType: string | undefined): { error?: string; url: string } {
  const refusal = contentTypeRefusal(contentType, "here (send the parameters in the URL)");
  if (refusal) return { error: refusal, url };
  const { query, url: checkedUrl } = readQuery(url);
  const error = reservedImageRefusal([...query.getAll("fromImage"), ...query.getAll("repo")]);
  return { ...(error ? { error } : {}), url: checkedUrl };
}

/** Forward the returned `url`, not the one received. */
export async function sanitizeBuildRequest(
  url: string,
  contentType: string | undefined,
  session: SessionInfo,
  socketPath: string,
): Promise<{ error?: string; url: string }> {
  const refusal = contentTypeRefusal(contentType, "for a build (send the context as a tar)");
  if (refusal) return { error: refusal, url };

  const { query, url: checkedUrl } = readQuery(url);
  const reserved = reservedImageRefusal(query.getAll("t"));
  if (reserved) return { error: reserved, url };
  // BuildKit's exporter attributes can name the image too.
  if (query.getAll("outputs").some((value) => !["", "[]", "null"].includes(value.trim()))) {
    return { error: 'The build parameter "outputs" is not allowed. Name the image with a tag (`-t`) instead', url };
  }
  const networkMode = query.get("networkmode") ?? undefined;

  if (networkMode === "host" || networkMode?.startsWith("container:")) {
    return { error: "NetworkMode host/container is not allowed", url };
  }

  if (networkMode && isNamedNetwork(networkMode)) {
    if (!(await networkBelongsToSession(socketPath, networkMode, session.sessionId))) {
      return { error: `Network "${networkMode}" does not belong to this session`, url };
    }
  }

  return { url: checkedUrl };
}

/**
 * An exec joins the container's namespaces but gets its own capability set, so `Privileged` here
 * re-grants at exec time exactly what `sanitizeContainerCreate` refuses at create time.
 */
export function sanitizeExecCreate(body: Record<string, unknown>): { error?: string } {
  const ambiguous = findAmbiguousFieldCasing(body);
  if (ambiguous) {
    return { error: ambiguous };
  }

  if (body.Privileged) {
    return { error: "Privileged mode is not allowed" };
  }

  return {};
}

/**
 * A GPU request widens the device cgroup to the GPU's own devices, which is the access the GPU
 * switch grants, so it is the one device field a child may carry (docs/325-session-gpu-access).
 * Each entry is rebuilt from the fields checked: Docker matches keys case-insensitively, so a
 * nested `driver` alias forwarded as received would be honoured unread.
 */
export function sanitizeDeviceRequests(
  value: unknown,
  gpu: SessionGpu | undefined,
): { error?: string; requests?: Docker.DeviceRequest[] } {
  if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) return {};
  if (!Array.isArray(value)) return { error: "DeviceRequests must be a list" };
  if (gpu?.state !== "granted") {
    return { error: `GPU requests are not allowed in this session, because ${noGpuWhy(gpu)}` };
  }
  const requests: Docker.DeviceRequest[] = [];
  for (const entry of value as unknown[]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { error: "A device request must be an object" };
    }
    const { Driver, Count, DeviceIDs, Capabilities, Options, ...rest } = entry as Record<string, unknown>;
    const extra = Object.keys(rest)[0];
    if (extra !== undefined) return { error: `Device request field "${extra}" is not allowed` };
    const refusal = gpuRequestRefusal({
      driver: Driver, capabilities: Capabilities, options: Options, capabilitiesRequired: true,
    });
    if (refusal) return { error: `Only NVIDIA GPU device requests are allowed: ${refusal}` };
    if (Count !== undefined && Count !== null && !Number.isInteger(Count)) {
      return { error: "Device request Count must be an integer" };
    }
    if (DeviceIDs !== undefined && DeviceIDs !== null
      && !(Array.isArray(DeviceIDs) && DeviceIDs.every((id) => typeof id === "string"))) {
      return { error: "Device request DeviceIDs must be a list of strings" };
    }
    requests.push({
      Driver: typeof Driver === "string" ? Driver : "",
      ...(typeof Count === "number" ? { Count } : {}),
      ...(Array.isArray(DeviceIDs) ? { DeviceIDs: [...DeviceIDs] } : {}),
      Capabilities: (Capabilities as string[][]).map((set) => [...set]),
    });
  }
  return { requests };
}

export async function sanitizeContainerCreate(
  body: Record<string, unknown>,
  session: SessionInfo,
  socketPath: string,
): Promise<{ error?: string }> {
  // Before any check: a field the daemon reads under a spelling we do not is a check we never ran.
  const ambiguous = findAmbiguousFieldCasing(body);
  if (ambiguous) {
    return { error: ambiguous };
  }

  const hostConfig = (body.HostConfig ?? {}) as Record<string, unknown>;

  if (hostConfig.Privileged) {
    return { error: "Privileged mode is not allowed" };
  }

  if (Array.isArray(hostConfig.CapAdd) && hostConfig.CapAdd.length > 0) {
    return { error: "Adding capabilities is not allowed" };
  }

  const capDrop = Array.isArray(hostConfig.CapDrop) ? [...hostConfig.CapDrop as string[]] : [];
  if (!capDrop.includes("NET_RAW")) {
    capDrop.push("NET_RAW");
  }
  hostConfig.CapDrop = capDrop;

  const networkMode = hostConfig.NetworkMode as string | undefined;
  if (networkMode === "host" || (networkMode?.startsWith("container:"))) {
    return { error: "NetworkMode host/container is not allowed" };
  }

  // Foreign networks can give a child an IP the API guard treats as trusted.
  if (networkMode && isNamedNetwork(networkMode)) {
    const network = await sessionOwnedNetwork(socketPath, networkMode, session.sessionId);
    if (!network) {
      return { error: `Network "${networkMode}" does not belong to this session` };
    }
    const refusal = egressNetworkAttachRefusal(networkMode, network);
    if (refusal) return { error: refusal };
  }

  const networkingConfig = body.NetworkingConfig as Record<string, unknown> | undefined;
  const endpointsConfig = networkingConfig?.EndpointsConfig as Record<string, unknown> | undefined;
  if (endpointsConfig) {
    for (const netName of Object.keys(endpointsConfig)) {
      // The CLI's own entry for a run without --network; it follows the network mode below.
      if (netName === "default" && (!networkMode || networkMode === "default")) continue;
      if (!isNamedNetwork(netName)) {
        return { error: `Network "${netName}" is not allowed via NetworkingConfig` };
      }
      const network = await sessionOwnedNetwork(socketPath, netName, session.sessionId);
      if (!network) {
        return { error: `Network "${netName}" does not belong to this session` };
      }
      const refusal = egressNetworkAttachRefusal(netName, network);
      if (refusal) return { error: refusal };
    }
  }

  const pidMode = hostConfig.PidMode as string | undefined;
  if (pidMode && (pidMode === "host" || pidMode.startsWith("container:"))) {
    return { error: "PidMode host/container is not allowed" };
  }

  const ipcMode = hostConfig.IpcMode as string | undefined;
  if (ipcMode && (ipcMode === "host" || ipcMode.startsWith("container:"))) {
    return { error: "IpcMode host/container is not allowed" };
  }

  if (hostConfig.UTSMode === "host") {
    return { error: "UTSMode host is not allowed" };
  }

  // A child keeps Docker's default capability set, which includes CAP_MKNOD, so widening the
  // device cgroup is a device mapping the container makes for itself.
  for (const field of ["Devices", "DeviceCgroupRules"]) {
    const value = hostConfig[field];
    if (Array.isArray(value) && value.length > 0) {
      return { error: "Device mappings are not allowed" };
    }
  }
  const deviceRequests = sanitizeDeviceRequests(hostConfig.DeviceRequests, session.gpu);
  if (deviceRequests.error) return { error: deviceRequests.error };
  if (deviceRequests.requests) hostConfig.DeviceRequests = deviceRequests.requests;
  else delete hostConfig.DeviceRequests;

  const pinned = await pinMountPaths(hostConfig, session.hostWorkspaceDir);
  if (pinned.error) return { error: pinned.error };

  // Docker restarts a container itself when the policy says to, without a request the proxy sees —
  // and it resolves the bind sources again each time. A host bind is only as confined as the check
  // that precedes its mount, so it cannot be carried by a container Docker restarts on its own.
  const restartPolicy = (hostConfig.RestartPolicy as { Name?: string } | undefined)?.Name;
  if (pinned.hasHostBind && restartPolicy && restartPolicy !== "no") {
    return {
      error: `RestartPolicy "${restartPolicy}" is not allowed with a host bind mount ` +
        "(Docker's own restart would remount the path without a check); start the container again instead",
    };
  }
  // A restart runs the container in a new network namespace, which has no firewall (docs/319).
  if (localBlockActive() && restartPolicy && restartPolicy !== "no") {
    return {
      error: `RestartPolicy "${restartPolicy}" is not allowed: Docker would restart the container without ` +
        "the firewall that keeps it away from this machine and private networks; start the container again instead",
    };
  }

  if (Array.isArray(hostConfig.Mounts)) {
    for (const mount of hostConfig.Mounts as Record<string, unknown>[]) {
      if (mount.Type === "volume") {
        // Container create is a volume-create surface of its own, and a `local` volume with
        // `o=bind,device=…` is a host bind under another name — the same escape POST /volumes/create
        // refuses. It also reaches anonymous volumes, which carry no name to check ownership on.
        const driverConfig = (mount.VolumeOptions as Record<string, unknown> | undefined)
          ?.DriverConfig as { Name?: string; Options?: Record<string, string> } | undefined;
        if (driverConfig?.Name && driverConfig.Name !== "local") {
          return { error: `Volume driver "${driverConfig.Name}" is not allowed` };
        }
        if (driverConfig?.Options && Object.keys(driverConfig.Options).length > 0) {
          return { error: "Volume DriverConfig options are not allowed (host-path escape risk)" };
        }
        const volumeName = mount.Source as string;
        if (volumeName && !(await volumeBelongsToSession(socketPath, volumeName, session.sessionId))) {
          return { error: `Volume ${volumeName} does not belong to this session` };
        }
      } else if (mount.Type !== "bind" && mount.Type !== "tmpfs") {
        return { error: `Mount type "${String(mount.Type)}" is not allowed (only bind, volume, tmpfs)` };
      }
    }
  }

  if (Array.isArray(hostConfig.VolumesFrom) && hostConfig.VolumesFrom.length > 0) {
    return { error: "VolumesFrom is not allowed" };
  }

  delete hostConfig.SecurityOpt;
  delete hostConfig.CgroupParent;
  delete hostConfig.Sysctls;
  delete hostConfig.UsernsMode;
  delete hostConfig.CgroupnsMode;
  delete hostConfig.Runtime;
  delete hostConfig.ReadonlyPaths;
  delete hostConfig.MaskedPaths;
  delete hostConfig.GroupAdd;
  // Picks the driver for the image's own VOLUME directives, where no Mounts entry is checked.
  delete hostConfig.VolumeDriver;

  const labels = (body.Labels ?? {}) as Record<string, string>;
  const reserved = Object.keys(labels).find((key) => key.startsWith(RESERVED_EGRESS_LABEL_PREFIX));
  if (reserved) {
    return { error: `Label "${reserved}" uses ShipIt's reserved egress namespace` };
  }
  labels[PARENT_SESSION_LABEL] = session.sessionId;
  body.Labels = labels;

  // Docker treats nonpositive limits as unlimited.
  if (session.resourceLimits) {
    const limits = session.resourceLimits;
    const currentMemory = hostConfig.Memory as number | undefined;
    if (!currentMemory || currentMemory <= 0 || currentMemory > limits.memory) {
      hostConfig.Memory = limits.memory;
    }
    const currentCpuQuota = hostConfig.CpuQuota as number | undefined;
    const currentPeriod = hostConfig.CpuPeriod as number | undefined;
    const nanoCpus = hostConfig.NanoCpus as number | undefined;
    if (nanoCpus && nanoCpus > 0 && !currentCpuQuota && !currentPeriod) {
      // `--cpus`: Docker refuses it beside a quota or a period. The limit is a quota per 100 ms.
      hostConfig.NanoCpus = Math.min(nanoCpus, limits.cpuQuota * 10_000);
    } else {
      // Docker's longest period is 1 s. The quota below is capped for the period in use.
      const period = !currentPeriod || currentPeriod <= 0 || currentPeriod > 1_000_000 ? 100_000 : currentPeriod;
      const maxQuota = Math.floor(limits.cpuQuota * period / 100_000);
      hostConfig.CpuPeriod = period;
      if (!currentCpuQuota || currentCpuQuota <= 0 || currentCpuQuota > maxQuota) {
        hostConfig.CpuQuota = maxQuota;
      }
    }
    // A sibling of a docker-access session is scheduled against the orchestrator, so it inherits
    // the worker's low cgroup weight rather than Docker's default 1024.
    const currentShares = hostConfig.CpuShares as number | undefined;
    if (!currentShares || currentShares <= 0 || currentShares > SESSION_CPU_SHARES) {
      hostConfig.CpuShares = SESSION_CPU_SHARES;
    }
    const currentPids = hostConfig.PidsLimit as number | undefined;
    if (!currentPids || currentPids <= 0 || currentPids > limits.pidsLimit) {
      hostConfig.PidsLimit = limits.pidsLimit;
    }
  }

  if (session.sessionNetworkName) {
    if (!hostConfig.NetworkMode || hostConfig.NetworkMode === "default" || hostConfig.NetworkMode === "bridge") {
      hostConfig.NetworkMode = session.sessionNetworkName;
      if (endpointsConfig && "default" in endpointsConfig) {
        endpointsConfig[session.sessionNetworkName] = endpointsConfig.default;
        delete endpointsConfig.default;
      }
    }
  }

  body.HostConfig = hostConfig;

  return {};
}
