import os from "node:os";
import { createHash } from "node:crypto";
import type Docker from "dockerode";
import type { ResolvedEgressConfig } from "./egress-allowlist.js";
import {
  buildTierAEgressInputs,
  installEgressFirewall,
  allowEgressToSubnets,
  NO_TIER_A_INPUTS,
  type EgressPolicy,
} from "./egress-firewall-install.js";
import { extractNetworkGateways, extractNetworkSubnets } from "./egress-firewall.js";
import {
  buildResolverConfigB64,
  launchEgressResolver,
  EGRESS_RESOLVER_LABEL,
} from "./egress-dns-install.js";
import { avoidsClientPorts, EGRESS_RESOLVER_LISTEN, EGRESS_RESOLVER_UID } from "./egress-dns.js";
import { netnsParentId } from "./egress-orphan-reaper.js";
import { COMPOSE_NETNS_HOLDER_LABEL, waitForHolderListeners } from "./compose-netns-holder.js";
import {
  buildProxyAllowed,
  launchEgressProxy,
  EGRESS_PROXY_LABEL,
  EGRESS_PROXY_LISTEN,
  EGRESS_PROXY_PORT,
  EGRESS_PROXY_UID,
} from "./egress-proxy-install.js";

export const COMPOSE_EGRESS_NETWORK_PREFIX = "shipit-egress-";
export const COMPOSE_EGRESS_SIDECAR_LABEL = "shipit-egress-service-sidecar";
export const COMPOSE_EGRESS_POLICY_LABEL = "shipit-egress-policy-hash";
const containedServiceState = new Map<string, string>();

function containmentStateKey(sessionId: string, containerId: string): string {
  return `${sessionId}:${containerId}`;
}

/**
 * Takes each service container that does not run off the egress network. Docker keeps the attachment of a
 * stopped container, and Compose can start it again, in a new namespace that has no firewall
 * (docs/263-compose-service-egress, a service with several replicas).
 */
export async function detachStoppedServices(docker: Docker, sessionId: string, containerId?: string): Promise<void> {
  const containers = await docker.listContainers({
    all: true,
    filters: { label: [`shipit-parent-session=${sessionId}`], ...(containerId ? { id: [containerId] } : {}) },
  });
  const network = docker.getNetwork(egressNetworkName(sessionId));
  for (const entry of containers) {
    if (!entry.Labels?.["shipit-service-name"] || entry.State === "running" || entry.State === "paused") continue;
    if (netnsParentId(entry.HostConfig?.NetworkMode)) continue;
    containedServiceState.delete(containmentStateKey(sessionId, entry.Id));
    try {
      await network.disconnect({ Container: entry.Id, Force: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // One that is being removed does not start again.
      if (statusCodeOf(error) !== 404
        && !/not connected|no such network|marked for removal/i.test(message)) throw error;
    }
  }
}

export interface ContainComposeServicesOptions {
  docker: Docker;
  sessionId: string;
  sidecarImage: string;
  config: ResolvedEgressConfig;
  serviceNames: string[];
  /** Omitted follows `config.contained`. Open runs no resolver or proxy. */
  policy?: EgressPolicy;
  /** The Docker host's own addresses (`local-block.ts`). */
  hostAddresses?: readonly string[];
  dnsEnabled: boolean;
  proxyEnabled: boolean;
  labels?: Record<string, string>;
  orchestratorHost?: string;
  orchestratorPort?: string;
  refresh?: boolean;
}

/** Whether a running Compose service resolver of this session predates #3419's port range. */
export async function hasComposeResolverOnClientPorts(docker: Docker, sessionId: string): Promise<boolean> {
  const sidecars = await docker.listContainers({
    filters: { label: [`${EGRESS_RESOLVER_LABEL}=${sessionId}`, COMPOSE_EGRESS_SIDECAR_LABEL] },
  });
  for (const entry of sidecars) {
    const env = (await docker.getContainer(entry.Id).inspect()).Config?.Env ?? [];
    const key = "EGRESS_DNSMASQ_CONFIG_B64=";
    const b64 = env.find((e) => e.startsWith(key))?.slice(key.length) ?? "";
    if (!avoidsClientPorts(Buffer.from(b64, "base64").toString("utf-8"))) return true;
  }
  return false;
}

function egressNetworkName(sessionId: string): string {
  return `${COMPOSE_EGRESS_NETWORK_PREFIX}${sessionId}`;
}

function apiVersionAtLeast(actual: string, minimumMajor: number, minimumMinor: number): boolean {
  const [major, minor] = actual.split(".").map(Number);
  return Number.isFinite(major) && Number.isFinite(minor)
    && (major > minimumMajor || (major === minimumMajor && minor >= minimumMinor));
}

export async function ensureEgressNetwork(
  docker: Docker,
  sessionId: string,
  labels: Record<string, string>,
): Promise<ReturnType<Docker["getNetwork"]>> {
  const name = egressNetworkName(sessionId);
  const existing = await docker.listNetworks({ filters: { name: [name] } });
  if (existing.some((network) => network.Name === name)) return docker.getNetwork(name);
  try {
    await docker.createNetwork({
      Name: name,
      Driver: "bridge",
      Internal: false,
      // A daemon default must not add an IPv6 path next to the IPv4 one the firewall is built for.
      EnableIPv6: false,
      CheckDuplicate: true,
      Labels: { ...labels, "shipit-parent-session": sessionId },
    });
  } catch (error) {
    const code = error && typeof error === "object" && "statusCode" in error ? Number(error.statusCode) : 0;
    if (code !== 409) throw error;
  }
  return docker.getNetwork(name);
}

async function containerWasSuperseded(
  opts: ContainComposeServicesOptions,
  containerId: string,
): Promise<boolean> {
  try {
    const current = await opts.docker.listContainers({
      all: true,
      filters: { label: [`shipit-parent-session=${opts.sessionId}`] },
    });
    // Only absence proves replacement; a stopped container can restart without its firewall.
    return !current.some((entry) => entry.Id === containerId);
  } catch {
    return false;
  }
}

export function statusCodeOf(error: unknown): number {
  return error && typeof error === "object" && "statusCode" in error ? Number(error.statusCode) : 0;
}

/** Null when the container is gone; throws when Docker cannot say. */
async function stateOf(container: Docker.Container): Promise<Partial<Docker.ContainerInspectInfo["State"]> | null> {
  try {
    return (await container.inspect()).State;
  } catch (error) {
    if (statusCodeOf(error) === 404) return null;
    throw error;
  }
}

/** Freezes a service that shares a holder's namespace: one that runs on would lose its resolver. */
async function pauseMember(member: Docker.Container): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await member.pause();
      return;
    } catch (error) {
      // Stopped meanwhile, or left paused by an interrupted pass, or between two runs of its restart policy.
      const state = await stateOf(member);
      if (!state?.Running || state.Paused || state.Restarting) return;
      // Docker can have restarted it since it refused the pause.
      if (attempt === 3) throw error;
    }
  }
}

async function isOffEgressNetwork(container: Docker.Container, sessionId: string): Promise<boolean> {
  try {
    const { Networks } = (await container.inspect()).NetworkSettings;
    return !(egressNetworkName(sessionId) in Networks);
  } catch {
    return false;
  }
}

async function reapServiceSidecars(
  opts: ContainComposeServicesOptions,
  containerId: string,
): Promise<void> {
  let current: Docker.ContainerInfo[];
  try {
    current = await opts.docker.listContainers({
      all: true,
      filters: { label: [`shipit-parent-session=${opts.sessionId}`] },
    });
  } catch {
    return;
  }
  for (const entry of current) {
    if (!entry.Labels?.[COMPOSE_EGRESS_SIDECAR_LABEL]
      || entry.Labels?.["shipit-egress-parent"] !== containerId) continue;
    try { await opts.docker.getContainer(entry.Id).remove({ force: true }); } catch { /* already gone */ }
  }
}

/** The service whose namespace this container owns; a service on a holder owns none. */
function namespaceService(entry: Docker.ContainerInfo): string | undefined {
  const holderOf = entry.Labels?.[COMPOSE_NETNS_HOLDER_LABEL];
  if (holderOf) return holderOf;
  return netnsParentId(entry.HostConfig?.NetworkMode) ? undefined : entry.Labels?.["shipit-service-name"];
}

export async function containComposeServices(opts: ContainComposeServicesOptions): Promise<void> {
  try {
    await containRunningServices(opts);
  } catch (error) {
    try { await detachStoppedServices(opts.docker, opts.sessionId); } catch { /* the pass has already failed */ }
    throw error;
  }
  // Last: one that ended during the pass must not keep its route into the `up` that follows.
  await detachStoppedServices(opts.docker, opts.sessionId);
}

async function containRunningServices(opts: ContainComposeServicesOptions): Promise<void> {
  const policy = opts.policy ?? (opts.config.contained ? "contained" : "open");
  const contained = policy === "contained";
  const dnsEnabled = contained && opts.dnsEnabled;
  const proxyEnabled = contained && opts.proxyEnabled;
  const parentLabel = `shipit-parent-session=${opts.sessionId}`;
  const containers = await opts.docker.listContainers({ all: true, filters: { label: [parentLabel] } });
  const allServiceContainers = containers.filter((entry) =>
    (entry.State === "running" || entry.State === "paused") && Boolean(namespaceService(entry))
      && !entry.Labels?.[EGRESS_RESOLVER_LABEL] && !entry.Labels?.[EGRESS_PROXY_LABEL]
  );
  const serviceContainers = allServiceContainers.filter((entry) =>
    entry.Labels?.["shipit-trusted-ops-proxy"] !== "true"
  );
  const liveServiceIds = new Set(serviceContainers.map((entry) => entry.Id));
  const statePrefix = `${opts.sessionId}:`;
  for (const stateKey of containedServiceState.keys()) {
    if (!stateKey.startsWith(statePrefix)) continue;
    const containerId = stateKey.slice(statePrefix.length);
    if (!liveServiceIds.has(containerId)) containedServiceState.delete(stateKey);
  }
  for (const entry of containers) {
    if (!entry.Labels?.[COMPOSE_EGRESS_SIDECAR_LABEL]) continue;
    const parent = entry.Labels?.["shipit-egress-parent"];
    if (!parent || liveServiceIds.has(parent)) continue;
    try { await opts.docker.getContainer(entry.Id).remove({ force: true }); } catch { /* best-effort reap */ }
  }
  if (serviceContainers.length === 0) return;

  const engineVersion = await opts.docker.version();
  if (!apiVersionAtLeast(engineVersion.ApiVersion, 1, 48)) {
    throw new Error(
      `Compose service egress containment requires Docker Engine API 1.48 or newer; found ${engineVersion.ApiVersion}`,
    );
  }

  const labels = { ...(opts.labels ?? {}), "shipit-parent-session": opts.sessionId };
  const sessionNetwork = opts.docker.getNetwork(`shipit-session-${opts.sessionId}`);
  const sessionNetworkInfo = await sessionNetwork.inspect();
  if (!sessionNetworkInfo.Internal) {
    const remediationFailures: Error[] = [];
    for (const info of allServiceContainers) {
      const container = opts.docker.getContainer(info.Id);
      try {
        await container.stop({ t: 0 });
      } catch (stopError) {
        try {
          await sessionNetwork.disconnect({ Container: info.Id, Force: true });
        } catch (disconnectError) {
          try {
            await container.remove({ force: true });
          } catch (removeError) {
            remediationFailures.push(new AggregateError(
              [stopError, disconnectError, removeError],
              `could not stop or isolate Compose service ${info.Id}`,
            ));
          }
        }
      }
    }
    if (remediationFailures.length > 0) {
      throw new AggregateError(remediationFailures, `session network shipit-session-${opts.sessionId} is not internal`);
    }
    throw new Error(`session network shipit-session-${opts.sessionId} is not internal`);
  }
  const network = await ensureEgressNetwork(opts.docker, opts.sessionId, labels);
  const egressNetworkInfo = await network.inspect();
  const allowedLocalSubnets = [
    ...new Set([...extractNetworkSubnets(sessionNetworkInfo), ...extractNetworkSubnets(egressNetworkInfo)]),
  ];
  const localGateways = [
    ...new Set([...extractNetworkGateways(sessionNetworkInfo), ...extractNetworkGateways(egressNetworkInfo)]),
  ];
  const inputs = contained ? await buildTierAEgressInputs() : NO_TIER_A_INPUTS;
  const discoveredServiceNames = serviceContainers
    .map(namespaceService)
    .filter((name): name is string => Boolean(name));
  const serviceNames = [...new Set([...opts.serviceNames, ...discoveredServiceNames])];
  const trustedInternalDomains = [opts.orchestratorHost ?? os.hostname()];
  const policyHash = createHash("sha256").update(JSON.stringify({
    policy,
    // Not the names: one service less must not replace the resolver of the others.
    unqualifiedInternalNames: serviceNames.length > 0,
    trustedInternalDomains: [...trustedInternalDomains].sort(),
    extraHosts: [...opts.config.extraHosts].sort(),
    base: opts.config.base,
    identityRules: opts.config.identityRules,
    dns: dnsEnabled,
    proxy: proxyEnabled,
  })).digest("hex").slice(0, 16);

  const failures: Error[] = [];
  const contain = async (info: Docker.ContainerInfo): Promise<void> => {
    const container = opts.docker.getContainer(info.Id);
    const stateKey = containmentStateKey(opts.sessionId, info.Id);
    const sidecarLabels = {
      ...labels,
      "shipit-egress-parent": info.Id,
      [COMPOSE_EGRESS_SIDECAR_LABEL]: "true",
      [COMPOSE_EGRESS_POLICY_LABEL]: policyHash,
    };
    // The process that uses a holder's namespace is in the service's container, not in the holder.
    const members = containers
      .filter((entry) => ["running", "paused", "restarting"].includes(entry.State) && Boolean(entry.Labels?.["shipit-service-name"])
        && netnsParentId(entry.HostConfig?.NetworkMode) === info.Id)
      .map((entry) => opts.docker.getContainer(entry.Id));
    const resumeMembers = async (): Promise<void> => {
      for (const member of [...members]) {
        try {
          await member.unpause();
        } catch (error) {
          // One that stopped meanwhile needs nothing; one still frozen must fail the pass, so the next retries.
          if ((await stateOf(member))?.Paused) throw error;
        }
        members.splice(members.indexOf(member), 1);
      }
    };
    let paused = false;
    let finished = false;
    try {
      const inspected = await container.inspect();
      if (inspected.State?.Paused) {
        // Recover an interrupted setup without deleting anonymous volumes.
        await container.unpause();
        await container.stop({ t: 0 });
        throw new Error(`service ${namespaceService(info) ?? info.Id} was left paused during egress setup`);
      }
      const startedAt = inspected.State?.StartedAt ?? "";
      const serviceStartedAt = Math.floor(Date.parse(startedAt) / 1000);
      const currentSidecars = containers.filter((entry) =>
        entry.State === "running"
          && entry.Labels?.[COMPOSE_EGRESS_SIDECAR_LABEL]
          && entry.Labels?.["shipit-egress-parent"] === info.Id
          && entry.Labels?.[COMPOSE_EGRESS_POLICY_LABEL] === policyHash
          && (entry.Created ?? 0) >= serviceStartedAt
      );
      const hasCurrentResolver = !dnsEnabled
        || currentSidecars.some((entry) => Boolean(entry.Labels?.[EGRESS_RESOLVER_LABEL]));
      const hasCurrentProxy = !proxyEnabled
        || currentSidecars.some((entry) => Boolean(entry.Labels?.[EGRESS_PROXY_LABEL]));
      // A holder is kept from start to start, so it can have lost its route since.
      const hasCurrentRoute = !info.Labels?.[COMPOSE_NETNS_HOLDER_LABEL]
        || Boolean(info.NetworkSettings?.Networks?.[egressNetworkName(opts.sessionId)]);
      const hasCurrentFirewall = hasCurrentRoute
        && containedServiceState.get(stateKey) === `${startedAt}:${policyHash}`;
      if (!opts.refresh && Number.isFinite(serviceStartedAt) && hasCurrentFirewall
        && hasCurrentResolver && hasCurrentProxy) {
        return;
      }
      for (const member of members) await pauseMember(member);
      try {
        await container.pause();
      } catch (error) {
        // A holder must not end: the service on it needs its network.
        const state = info.Labels?.[COMPOSE_NETNS_HOLDER_LABEL] ? null : await stateOf(container);
        finished = state?.Running === false && state.Restarting === false;
        throw error;
      }
      paused = true;
      for (const sidecar of containers.filter((entry) =>
        entry.Labels?.[COMPOSE_EGRESS_SIDECAR_LABEL]
          && entry.Labels?.["shipit-egress-parent"] === info.Id
      )) {
        try {
          await opts.docker.getContainer(sidecar.Id).remove({ force: true });
        } catch (error) {
          // One that stays would keep its port, and with it the old allowlist.
          if (![404, 409].includes(statusCodeOf(error))) throw error;
        }
      }
      try {
        await network.connect({
          Container: info.Id,
          EndpointConfig: { GwPriority: 1 },
        } as Docker.NetworkConnectOptions);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/already exists|already connected/i.test(message)) {
          throw error;
        }
      }

      await installEgressFirewall(opts.docker, {
        agentContainerId: info.Id,
        sidecarImage: opts.sidecarImage,
        // Nothing answers a lookup here before the resolver, which admits each name as it is asked for.
        inputs: dnsEnabled ? { ...inputs, hosts: [] } : inputs,
        policy,
        hostAddresses: opts.hostAddresses,
        resolverUid: dnsEnabled ? EGRESS_RESOLVER_UID : undefined,
        proxyUid: proxyEnabled ? EGRESS_PROXY_UID : undefined,
        proxyPort: proxyEnabled ? EGRESS_PROXY_PORT : undefined,
        labels: sidecarLabels,
      });
      // The installer accepts nothing local; open only this session's own networks.
      await allowEgressToSubnets(opts.docker, {
        agentContainerId: info.Id,
        sidecarImage: opts.sidecarImage,
        subnets: allowedLocalSubnets,
        gateways: localGateways,
        labels: sidecarLabels,
      });
      if (dnsEnabled) {
        await launchEgressResolver(opts.docker, {
          agentContainerId: info.Id,
          sidecarImage: opts.sidecarImage,
          configB64: buildResolverConfigB64({
            internalDomains: trustedInternalDomains,
            unqualifiedInternalNames: serviceNames.length > 0,
            extraDomains: opts.config.extraHosts,
            ...(opts.config.base ? { base: opts.config.base } : {}),
          }),
          labels: { ...sidecarLabels, [EGRESS_RESOLVER_LABEL]: opts.sessionId },
        });
      }
      if (proxyEnabled) {
        const host = opts.orchestratorHost ?? os.hostname();
        const port = opts.orchestratorPort ?? process.env.PORT ?? "3000";
        await launchEgressProxy(opts.docker, {
          agentContainerId: info.Id,
          sidecarImage: opts.sidecarImage,
          allowed: buildProxyAllowed({
            extraHosts: opts.config.extraHosts,
            ...(opts.config.base ? { base: opts.config.base } : {}),
          }),
          sessionId: opts.sessionId,
          decisionUrl: `http://${host}:${port}/api/egress/decision`,
          ...(opts.config.identityRules ? { identityRules: opts.config.identityRules } : {}),
          labels: { ...sidecarLabels, [EGRESS_PROXY_LABEL]: opts.sessionId },
        });
      }
      await container.unpause();
      paused = false;
      if (info.Labels?.[COMPOSE_NETNS_HOLDER_LABEL]) {
        await waitForHolderListeners(opts.docker, info.Id, [
          ...(dnsEnabled ? [`${EGRESS_RESOLVER_LISTEN}:53`] : []),
          ...(proxyEnabled ? [EGRESS_PROXY_LISTEN] : []),
        ]);
      }
      await resumeMembers();
      containedServiceState.set(stateKey, `${startedAt}:${policyHash}`);
    } catch (error) {
      // A concurrent replacement has its own containment pass; clean up only this old container.
      if (await containerWasSuperseded(opts, info.Id)) {
        containedServiceState.delete(stateKey);
        await reapServiceSidecars(opts, info.Id);
        return;
      }
      // Detach the internet route before unpausing to stop the failed workload.
      let routeDetached: boolean;
      try {
        await network.disconnect({ Container: info.Id, Force: true });
        routeDetached = true;
      } catch (disconnectError) {
        const code = disconnectError && typeof disconnectError === "object" && "statusCode" in disconnectError
          ? Number(disconnectError.statusCode)
          : 0;
        const message = disconnectError instanceof Error ? disconnectError.message : String(disconnectError);
        routeDetached = code === 404 || /not connected|no such network|not found/i.test(message);
      }
      if (finished && await isOffEgressNetwork(container, opts.sessionId)) {
        // The service ended after the listing. Without a route it is safe until the pass of its next start.
        containedServiceState.delete(stateKey);
        return;
      }
      if (!routeDetached) {
        try {
          await container.remove({ force: true });
          paused = false;
        } catch { /* leave the workload paused when Docker rejects both actions */ }
      } else if (paused) {
        try { await container.unpause(); paused = false; } catch { /* remain frozen and closed */ }
        if (!paused) {
          try { await container.stop({ t: 0 }); } catch {
            try { await container.remove({ force: true }); } catch { /* route is detached and closed */ }
          }
        }
      }
      const cutOff = [...members];
      try { await resumeMembers(); } catch { /* stopped below */ }
      for (const member of cutOff) {
        try { await member.stop({ t: 0 }); } catch { /* it stopped meanwhile */ }
      }
      containedServiceState.delete(stateKey);
      failures.push(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (paused) {
        try { await container.remove({ force: true }); } catch { /* fail closed */ }
      }
      try { await resumeMembers(); } catch { /* the pass has already failed */ }
    }
  };
  // Together: no service of a start begins before all its namespaces are ready.
  await Promise.all(serviceContainers.map(contain));
  if (failures.length > 0) {
    throw new AggregateError(failures, `egress containment failed for ${failures.length} Compose service(s)`);
  }
}
