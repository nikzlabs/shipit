import type Docker from "dockerode";
import { createDockerClient } from "./docker-client.js";
import { EventEmitter } from "node:events";
import {
  createContainer,
  destroyContainer,
  buildContainerConfig,
  cleanupSessionDockerResources,
  sshTargetKeys,
  type LifecycleDeps,
  type CreateContainerOpts,
} from "./container-lifecycle.js";
import {
  rediscoverContainers,
  adoptRunningContainer,
  isTrackedContainerRunning,
  cleanupOrphanContainers,
  reapStandbyContainers,
  getSessionByContainerIp,
  containerAddresses,
  type DiscoveryDeps,
} from "./container-discovery.js";
import { AgentAddressReleases } from "./agent-address-release.js";
import { reapSessionEgressSidecars } from "./egress-orphan-reaper.js";
import {
  ensureNetnsHolders,
  pruneNetnsHolders,
  releaseNetnsHolders,
  retireHolder,
  retireNetnsHolders,
  type ServiceNamespaceLease,
  type ServiceNamespaceSpec,
  forgetResolvedNames,
} from "./compose-netns-holder.js";
import {
  startHealthMonitor,
  stopHealthMonitor,
  createHealthMonitorState,
  type HealthDeps,
  type HealthMonitorState,
} from "./container-health.js";
import { type HostMount } from "../shared/shipit-config.js";
import {
  resolveAgentDockerLimits,
  readAgentConfig,
} from "./container-config-builder.js";
import {
  resolveWorkerImageId as resolveWorkerImageIdFn,
  resolveWorkerBaseDigest as resolveWorkerBaseDigestFn,
  resolveWorkerNodeVersion as resolveWorkerNodeVersionFn,
  prepareOverlaySpecs as prepareOverlaySpecsFn,
  resolveSiblingOverlayDepDirs as resolveSiblingOverlayDepDirsFn,
  preparePnpmStore as preparePnpmStoreFn,
  type OverlayProvisionerDeps,
} from "./container-overlay-provisioner.js";
import type { DepDirOverlaySpec } from "./overlay-session.js";
import {
  egressEnforceEnabled,
  allowEgressToSubnets,
  buildTierAEgressInputs,
  installEgressFirewall,
  LegacyEgressNamespaceError,
  NO_TIER_A_INPUTS,
  type EgressPolicy,
  type LocalTcpAccept,
} from "./egress-firewall-install.js";
import { localBlockActive, hostAddresses as readHostAddresses } from "./local-block.js";
import type { EgressContainment } from "./service-manager.js";
import { extractNetworkGateways, extractNetworkSubnets } from "./egress-firewall.js";
import {
  containComposeServices as applyComposeServiceEgress,
  detachStoppedServices,
  hasComposeResolverOnClientPorts,
} from "./compose-service-egress.js";
import { egressDnsEnabled, orchestratorCallbackHost, sessionInternalNames } from "./egress-dns-install.js";
import {
  agentEgressDecisionUrl,
  egressProxyEnabled,
  EGRESS_PROXY_UID,
  EGRESS_PROXY_PORT,
} from "./egress-proxy-install.js";
import { EGRESS_RESOLVER_UID } from "./egress-dns.js";
import {
  kernelRuntime,
  resolveSeccompSecurityOpt,
  readonlyRootfsEnabled,
} from "./container-hardening.js";
import { reloadEgressSidecars, staleEgressSidecars } from "./egress-reload.js";
import { listEgressAllowedHosts } from "./egress-policy.js";
import type { PluginEgressPolicy } from "./plugin-egress.js";
import { withoutPreviewRelay } from "./preview-relay-hooks.js";
import { STACK_LABEL } from "./stack-label.js";
import { EGRESS_DEFAULT_ALLOWLIST, type ResolvedEgressConfig } from "./egress-allowlist.js";
import type { SessionGpu } from "./session-gpu.js";
import type { SessionCapabilities, SessionInfo } from "../shared/types.js";

export {
  resolveAgentDockerLimits,
  readAgentConfig,
  deriveSessionMemorySizing,
  deriveSessionCpuSizing,
  SESSION_CPU_SHARES,
  type SessionMemorySizing,
} from "./container-config-builder.js";

export interface ContainerConfig {
  sessionId: string;
  sessionDir: string;
  /** Host clone path, mounted at /workspace; must be a child of sessionDir. */
  workspaceDir: string;
  depCacheDir?: string;
  /** Must share the workspace filesystem so pnpm can hardlink dependencies. */
  pnpmStoreDir?: string;
  uploadsDir?: string;
  /** Mounted at /persist, outside the clone. */
  scratchDir?: string;
  /** Mounted at /session-state; generated platform files must stay outside the clone. */
  sessionStateDir: string;
  /** A scheduled run's own notes folder, mounted at /schedule/notes (docs/324-scheduled-sessions req 13). */
  scheduleNotesDir?: string;
  credentialsDir: string;
  imageName: string;
  /** Bytes. */
  memoryLimit: number;
  /** Microseconds per 100ms period. */
  cpuQuota: number;
  pidsLimit: number;
  env?: Record<string, string>;
  extraLabels?: Record<string, string>;
  dockerAccess?: boolean;
  /** Derive from the server's session kind, never workspace files. */
  opsSession?: boolean;
  hostMounts?: HostMount[];
  overlaySpecs?: DepDirOverlaySpec[];
}

export interface SessionContainer {
  id: string;
  sessionId: string;
  containerIp: string;
  workerUrl: string;
  workerToken?: string;
  status: "starting" | "running" | "stopping" | "stopped";
  workerBuildId?: string;
  hostWorkspaceDir: string;
  dockerAccess: boolean;
  opsSession?: boolean;
  sessionNetworkName?: string;
  /** Child-container limits; bootedLimits describes the agent. */
  resourceLimits?: { memory: number; cpuQuota: number; pidsLimit: number };
  bootedLimits?: { memoryLimit: number; cpuQuota: number; pidsLimit: number };
  overlayVolumeNames?: string[];
  /** Actual container mounts; live workspace config may have changed since creation. */
  overlayDepDirs?: { depDir: string; volumeName: string }[];
  /** Removed Compose siblings need reconciliation even if dependency directory names stayed the same. */
  overlayVolumesRecreated?: boolean;
  /** Undefined means boot policy unknown, not uncontained. */
  egressContainedAtStart?: boolean;
  /**
   * Whether the applied egress policy shuts the user's hosts out (a network-off sandbox's lifeline).
   * Undefined means unknown. `reloadEgress` can change it without a restart. Record it from the
   * applied config at creation and on reload, never from the session's stored capabilities, which
   * `app-lifecycle.ts` snapshots before creation resolves egress.
   */
  egressUserHostsExcluded?: boolean;
  /** Separate from containment: both network-on and network-off sandboxes are contained. */
  capabilitiesAtStart?: SessionCapabilities;
  /** docs/325-session-gpu-access; undefined until the create decides it. */
  gpu?: SessionGpu;
  /**
   * Created as a standby and not claimed yet. Set at creation, so it holds in the window before
   * `createStandby` registers the standby, which a claim can fall into.
   */
  standbyUnclaimed?: boolean;
  /** Subnet rules must wait until installation finishes flushing OUTPUT. */
  egressFirewallReady?: Promise<void>;
  /**
   * docs/305 — the SSH CIDRs this container's firewall currently admits. Held
   * because `allowEgressToSubnets` only ever ADDS a rule: without knowing what
   * was applied, a revoked IP destination stays reachable until the namespace
   * is rebuilt.
   */
  appliedSshCidrs?: string[];
  /** docs/319 — the SSH destinations and ports in this firewall's SSH chain. */
  appliedSshTargets?: string[];
  /** The policy this container's firewall was installed with; absent means none or unknown. */
  firewallPolicy?: EgressPolicy;
  /** The agent's addresses other than `containerIp`, each with its network's name (planning#506). */
  otherAddresses?: Map<string, string>;
  joinedSessionNetworks?: Set<string>;
}

export interface SessionContainerManagerEvents {
  container_exited: [sessionId: string, exitCode: number, error?: string];
  container_started: [sessionId: string];
  /** Agent teardown does not necessarily stop previews. */
  container_destroyed: [sessionId: string, previewsStopped: boolean];
  service_exited: [sessionId: string, info: {
    serviceName: string;
    containerId: string;
    exitCode: number;
    oom: boolean;
    /** Docker restarts it by its policy, unless the policy gives up. */
    restarts?: boolean;
  }];
  /** Operator signal; platform sidecar and `docker compose run` exits are not project service failures. */
  session_child_exited: [sessionId: string, info: {
    containerId: string;
    exitCode: number;
    oom: boolean;
    egressSidecar: boolean;
  }];
  /** A Compose project's container appeared or went away; its status needs reconciling (docs/332). */
  compose_project_changed: [project: string];
  /** A `shipit-session-*` network lost an endpoint or was removed. */
  session_network_changed: [networkName: string];
  health_monitor_resumed: [info: { gapMs: number }];
}

export interface SessionContainerManagerOpts {
  socketPath?: string;
  docker?: Docker;
  imageName?: string;
  networkName?: string;
  memoryLimit?: number;
  cpuQuota?: number;
  pidsLimit?: number;
  workerPort?: number;
  skipHealthCheck?: boolean;
  workspaceVolume?: string;
  /** Orchestrator-visible root; overlay specs otherwise contain daemon-visible paths. */
  stateDir?: string;
  credentialsVolume?: string;
  stackName?: string;
  dockerImageName?: string;
  dockerProxyHost?: string;
  dockerProxyPort?: number;
  resolveEgressConfig?: (sessionId: string) => ResolvedEgressConfig;
  /** The GPU switch, read at each container create (docs/325-session-gpu-access req 5). */
  gpuAccess?: () => boolean;
  readOwnContainerId?: () => Promise<string>;
}

const DEFAULT_IMAGE = process.env.SESSION_WORKER_IMAGE;
const DEFAULT_NETWORK = process.env.DOCKER_NETWORK;
const DEFAULT_MEMORY_LIMIT = 1536 * 1024 * 1024;
const DEFAULT_CPU_QUOTA = 50_000;
const DEFAULT_PIDS_LIMIT = 4096;
const DEFAULT_WORKER_PORT = 9100;
/** A cold container start, with room for a first image pull. */
const GPU_DECISION_TIMEOUT_MS = 120_000;

export const CONTAINER_LABEL_KEY = "shipit-session";
export const CONTAINER_LABEL_VALUE = "true";
export const CONTAINER_SESSION_ID_LABEL = "shipit-session-id";
export const CONTAINER_STACK_LABEL = STACK_LABEL;
export const CONTAINER_STANDBY_LABEL = "shipit-standby";
export const CONTAINER_BUILD_ID_LABEL = "shipit-build-id";

// An unknown origin receives browser trust; topology changes must invalidate cached absence.
const ORIGIN_INDEX_REFRESH_MS = 5_000;
const ORIGIN_INDEX_FRESH_MS = 15_000;
const ORIGIN_INDEX_TIMEOUT_MS = 8_000;
const ORIGIN_LOOKUP_DEADLINE_MS = 1_500;
const ORIGIN_INDEX_IDLE_STOP_MS = 60_000;
const SESSION_RANGE_REFRESH_MS = 30_000;
const SESSION_RANGE_TIMEOUT_MS = 10_000;

interface StaleSidecarDecision {
  stale?: { resolver: boolean; proxy: boolean };
}

function toIpv4(value: string): number | null {
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts.reduce((result, part) => (result * 256) + part, 0) >>> 0;
}

function ipInSubnet(ip: string, subnet: string): boolean {
  const target = toIpv4(ip);
  const [baseText, prefixText] = subnet.split("/");
  const base = baseText ? toIpv4(baseText) : null;
  const prefix = Number(prefixText);
  if (target === null || base === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (target & mask) === (base & mask);
}

export class SessionContainerManager extends EventEmitter<SessionContainerManagerEvents> {
  private docker: Docker;
  /** The orchestrator's own container id; Docker writes it as the hostname. */
  private readOwnContainerId: () => Promise<string> = async () =>
    (await (await import("node:fs/promises")).readFile("/etc/hostname", "utf-8")).trim();
  private containers = new Map<string, SessionContainer>();
  private composeEgressRuns = new Map<string, Promise<void>>();
  private composeNamespaceRuns = new Map<string, Promise<unknown>>();
  /** The namespaces of starts whose `up` has not settled. */
  private composeNamespaceLeases = new Map<string, Set<ReadonlyMap<string, string>>>();
  private composeServiceNames = new Map<string, string[]>();
  private readonly addressReleases = new AgentAddressReleases();
  private containerOriginSessions = new Map<string, string>();
  private containerOriginRefresh?: Promise<void>;
  private containerOriginRefreshedAt = 0;
  /** `performance.now()` at the start of the last listing that succeeded. */
  private containerOriginListedFrom = -Infinity;
  private containerOriginRefreshBackoffUntil = 0;
  private containerOriginRefreshFailed = false;
  /** By session, then by network name. `read` orders the inspections, which can end in any order. */
  private sessionNetworkRanges = new Map<string, Map<string, {
    read: number;
    ranges: { subnet: string; gateway?: string }[];
  }>>();
  private sessionNetworkRangeReads = 0;
  private sessionNetworkRangeRefresh?: Promise<void>;
  private sessionNetworkRangeRefreshBackoffUntil = 0;
  private originIndexTimer?: NodeJS.Timeout;
  private originIndexLastUsedAt = 0;
  private originRangeRefreshedAt = 0;
  // A generation avoids same-millisecond ties when invalidating snapshots.
  private containerTopologyGeneration = 0;
  private containerTopologyMutations = 0;
  private imageName: string;
  private networkName: string;
  private defaultMemoryLimit: number;
  private defaultCpuQuota: number;
  private defaultPidsLimit: number;
  private workerPort: number;
  private skipHealthCheck: boolean;
  private workspaceVolume?: string;
  private stateDir?: string;
  private credentialsVolume?: string;
  private stackName?: string;
  private dockerImageName?: string;
  private dockerProxyHost?: string;
  private dockerProxyPort?: number;
  private resolveEgressConfig?: (sessionId: string) => ResolvedEgressConfig;
  private gpuAccess?: () => boolean;
  private workerImageId?: string;
  private workerBaseDigest?: string;
  private workerNodeVersion?: string;
  private standbySessionIds = new Set<string>();
  // Create and destroy must share this map across rebuilt dependency bundles.
  private destroyEpochs = new Map<string, number>();
  // One teardown at a time per session: a restart's destroy that overlapped an
  // earlier one let that earlier one remove the replacement's volumes and record.
  private teardowns = new Map<string, Promise<void>>();
  private healthMonitorState: HealthMonitorState = createHealthMonitorState();
  private _disposed = false;
  private lastCreateErrors = new Map<string, { error: string; at: number }>();

  constructor(opts: SessionContainerManagerOpts = {}) {
    super();
    this.docker = opts.docker ?? createDockerClient({ socketPath: opts.socketPath ?? "/var/run/docker.sock" });
    const imageName = opts.imageName ?? DEFAULT_IMAGE;
    if (!imageName) throw new Error("SESSION_WORKER_IMAGE env var is required when no imageName option is provided");
    this.imageName = imageName;

    const networkName = opts.networkName ?? DEFAULT_NETWORK;
    if (!networkName) throw new Error("DOCKER_NETWORK env var is required when no networkName option is provided");
    this.networkName = networkName;
    this.defaultMemoryLimit = opts.memoryLimit ?? DEFAULT_MEMORY_LIMIT;
    this.defaultCpuQuota = opts.cpuQuota ?? DEFAULT_CPU_QUOTA;
    this.defaultPidsLimit = opts.pidsLimit ?? DEFAULT_PIDS_LIMIT;
    this.workerPort = opts.workerPort ?? DEFAULT_WORKER_PORT;
    this.skipHealthCheck = opts.skipHealthCheck ?? false;
    this.workspaceVolume = opts.workspaceVolume;
    this.stateDir = opts.stateDir;
    this.credentialsVolume = opts.credentialsVolume;
    this.stackName = opts.stackName;
    this.dockerImageName = opts.dockerImageName;
    this.dockerProxyHost = opts.dockerProxyHost;
    this.dockerProxyPort = opts.dockerProxyPort;
    this.resolveEgressConfig = opts.resolveEgressConfig;
    this.gpuAccess = opts.gpuAccess;
    if (opts.readOwnContainerId) this.readOwnContainerId = opts.readOwnContainerId;
    // Starts and exits during the gap are lost; a listing shows both.
    this.on("health_monitor_resumed", () => { void this.listAfterEventGap(); });
    this.on("service_exited", (sessionId, { containerId }) => { void this.detachExitedService(sessionId, containerId); });
  }

  /** An unclaimed standby that asked for the GPU under the other switch value; a new session must not take it. */
  standbyGpuOutOfDate(sessionId: string): boolean {
    const sc = this.containers.get(sessionId);
    if (!sc?.standbyUnclaimed || !sc.gpu) return false;
    return (sc.gpu.state !== "off") !== (this.gpuAccess?.() ?? false);
  }

  /** The GPU state of this session's container once its create has decided it; undefined if none starts in time. */
  async gpuDecision(sessionId: string, timeoutMs = GPU_DECISION_TIMEOUT_MS): Promise<SessionGpu | undefined> {
    const known = this.containers.get(sessionId)?.gpu;
    if (known) return known;
    return new Promise((resolve) => {
      const settle = (): void => {
        clearTimeout(timer);
        this.off("container_started", onStarted);
        resolve(this.containers.get(sessionId)?.gpu);
      };
      const onStarted = (startedId: string): void => {
        if (startedId === sessionId) settle();
      };
      const timer = setTimeout(settle, timeoutMs);
      timer.unref();
      this.on("container_started", onStarted);
    });
  }

  get dockerClient(): Docker {
    return this.docker;
  }

  /** Null means unknown; an empty array means no overlay mounts. */
  provisionedOverlayDepDirs(sessionId: string): { depDir: string; volumeName: string }[] | null {
    const sc = this.containers.get(sessionId);
    if (!sc) return null;
    return sc.overlayDepDirs ?? [];
  }

  consumeOverlayVolumesRecreated(sessionId: string): boolean {
    const sc = this.containers.get(sessionId);
    if (!sc?.overlayVolumesRecreated) return false;
    sc.overlayVolumesRecreated = false;
    return true;
  }

  recordCapabilitiesAtStart(sessionId: string, capabilities: SessionCapabilities): void {
    const sc = this.containers.get(sessionId);
    if (sc) sc.capabilitiesAtStart = capabilities;
  }

  capabilitiesAtStart(sessionId: string): SessionCapabilities | null {
    const sc = this.containers.get(sessionId);
    if (sc?.status !== "running") return null;
    return sc.capabilitiesAtStart ?? null;
  }

  isEgressContained(sessionId: string): boolean {
    if (!egressEnforceEnabled()) return false;
    const sc = this.containers.get(sessionId);
    return sc?.egressContainedAtStart ?? this.resolveEgressConfig?.(sessionId)?.contained ?? true;
  }

  /**
   * Whether this session's containers start with no route out and get a
   * firewall before they get one: contained egress, or the local block in open
   * mode (docs/319-api-reach-through-host).
   */
  isNetworkIsolated(sessionId: string): boolean {
    return this.isEgressContained(sessionId) || localBlockActive();
  }

  resolveEgress(sessionId: string): ResolvedEgressConfig | undefined {
    return this.resolveEgressConfig?.(sessionId);
  }

  pluginEgressPolicy(sessionId: string): PluginEgressPolicy {
    const contained = this.isEgressContained(sessionId);
    const config = this.resolveEgressConfig?.(sessionId);
    return {
      contained,
      config,
      // A sealed sandbox must not gain user hosts through a plugin.
      allowOnceHosts: contained && !config?.userHostsExcluded ? listEgressAllowedHosts(sessionId) : [],
      sidecarImage: process.env.SESSION_EGRESS_SIDECAR_IMAGE,
      dnsEnabled: this.isEgressDnsContained(sessionId),
      proxyEnabled: this.isEgressProxyContained(sessionId),
      blockLocal: localBlockActive(),
      ...(localBlockActive() ? { hostAddresses: () => this.hostAddresses() } : {}),
    };
  }

  /** The Docker host's own addresses, for the local block (docs/319). */
  async hostAddresses(opts: { fresh?: boolean } = {}): Promise<string[]> {
    const image = process.env.SESSION_EGRESS_SIDECAR_IMAGE;
    if (!image) return [];
    return readHostAddresses(this.docker, image, opts);
  }

  private orchestratorAddress?: string;

  /**
   * TCP an agent may use on the orchestrator network: the orchestrator's own
   * address and ports only, because every session's agent shares that network.
   */
  async orchestratorTcp(): Promise<LocalTcpAccept[]> {
    if (!this.orchestratorAddress) {
      const info = await this.docker.getContainer(await this.readOwnContainerId()).inspect();
      const address = info.NetworkSettings?.Networks?.[this.networkName]?.IPAddress;
      // Without it the agent's firewall would shut it out of ShipIt itself.
      if (!address) throw new Error(`ShipIt has no address on network ${this.networkName}`);
      this.orchestratorAddress = address;
    }
    const ports = [Number(process.env.PORT || "3000"), ...(this.dockerProxyPort ? [this.dockerProxyPort] : [])];
    return ports.map((port) => ({ subnet: `${this.orchestratorAddress}/32`, port }));
  }

  /**
   * After a restart: ShipIt may hold a new address, so every adopted agent's
   * accept for it is replaced — only that chain, because a reinstall would drop
   * the resolver's pinned addresses. A namespace from before docs/319 has no
   * such chain and is reinstalled whole, and Compose services still on an old
   * session network, or with a resolver from before #3419, are contained again
   * (their start stops them if the network cannot hold them). A contained agent's resolver and proxy are replaced where
   * they name a previous ShipIt host. Runs in the background; each step is retried.
   */
  async reconcileAdoptedFirewalls(opts: { attempts?: number; retryDelayMs?: number } = {}): Promise<void> {
    const sidecarImage = process.env.SESSION_EGRESS_SIDECAR_IMAGE;
    if (!sidecarImage) return;
    // Before the first await: a revoke made meanwhile must find what the firewalls still admit.
    for (const sc of this.containers.values()) this.recordAdoptedSshGrants(sc);
    const attempts = opts.attempts ?? 3;
    const retry = async (label: string, step: () => Promise<void>): Promise<void> => {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          await step();
          return;
        } catch (err) {
          if (attempt === attempts) {
            console.warn(`[egress] ${label} failed after ${attempts} attempts; the container keeps its old rules:`, err);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, opts.retryDelayMs ?? 5_000));
        }
      }
    };
    for (const sc of [...this.containers.values()]) {
      if (sc.status !== "running" || !sc.id) continue;
      // A kept resolver can still answer with a previous ShipIt's address. The saved mode does not say
      // whether there is one: a change of mode waits for the container's restart.
      await retry(`[${sc.sessionId}] resolver cache`, () => forgetResolvedNames(this.docker, sc.sessionId));
      const cfg = this.resolveEgressConfig?.(sc.sessionId) ?? { contained: true, extraHosts: [] };
      const contained = egressEnforceEnabled() && cfg.contained;
      const policy: EgressPolicy | null = contained ? "contained" : localBlockActive() ? "open" : null;
      if (!policy) continue;
      await retry(`[${sc.sessionId}] agent firewall`, async () => {
        const localTcp = await this.orchestratorTcp();
        const labels = { ...this.baseLabels(), "shipit-parent-session": sc.sessionId };
        try {
          await allowEgressToSubnets(this.docker, { agentContainerId: sc.id, sidecarImage, subnets: [], localTcp, labels });
          return;
        } catch (err) {
          if (!(err instanceof LegacyEgressNamespaceError)) throw err;
        }
        await installEgressFirewall(this.docker, {
          agentContainerId: sc.id,
          sidecarImage,
          inputs: contained ? await buildTierAEgressInputs(cfg.extraCidrs ? { extraCidrs: cfg.extraCidrs } : {}) : NO_TIER_A_INPUTS,
          policy,
          hostAddresses: await this.hostAddresses(),
          localTcp,
          sshTargets: cfg.sshTargets ?? [],
          ...(contained && egressDnsEnabled() ? { resolverUid: EGRESS_RESOLVER_UID } : {}),
          ...(contained && egressProxyEnabled() ? { proxyUid: EGRESS_PROXY_UID, proxyPort: EGRESS_PROXY_PORT } : {}),
          labels,
        });
        sc.firewallPolicy = policy;
        sc.appliedSshCidrs = contained ? [...(cfg.extraCidrs ?? [])] : [];
        sc.appliedSshTargets = sshTargetKeys(cfg.sshTargets);
        await this.reopenJoinedSessionEgress(sc.sessionId);
        console.log(`[egress:${sc.sessionId}] reinstalled a firewall from before docs/319 (${policy})`);
      });
      if (contained && (egressDnsEnabled() || egressProxyEnabled())) {
        const decided: StaleSidecarDecision = {};
        await retry(`[${sc.sessionId}] egress sidecars`, () => this.refreshStaleEgressSidecars(sc, sidecarImage, decided));
      }
    }
    if (!egressEnforceEnabled() && !localBlockActive()) return;
    const running = await this.docker.listContainers({ filters: { label: ["shipit-parent-session", "shipit-service-name"] } });
    const sessions = new Set(running.map((entry) => entry.Labels?.["shipit-parent-session"]).filter((id): id is string => Boolean(id)));
    for (const sessionId of sessions) {
      let info: Docker.NetworkInspectInfo;
      try {
        info = await this.docker.getNetwork(`shipit-session-${sessionId}`).inspect();
      } catch { /* no session network: nothing ShipIt contains */ continue; }
      const current = info.Internal && info.Options?.["com.docker.network.bridge.inhibit_ipv4"] === "true";
      // Decided once: a failed refresh has already removed the old resolvers.
      let stale: boolean | undefined = current ? undefined : true;
      await retry(`[${sessionId}] Compose services`, async () => {
        stale ??= await hasComposeResolverOnClientPorts(this.docker, sessionId);
        if (stale) await this.containComposeServices(sessionId, [], true);
      });
    }
  }

  /** SSH grants are applied live, so an adopted firewall admits the ones saved at adoption. */
  private recordAdoptedSshGrants(sc: SessionContainer): void {
    if (sc.appliedSshCidrs) return;
    const cfg = this.resolveEgressConfig?.(sc.sessionId) ?? { contained: true, extraHosts: [] };
    const contained = egressEnforceEnabled() && cfg.contained;
    sc.appliedSshCidrs = contained ? [...(cfg.extraCidrs ?? [])] : [];
    sc.appliedSshTargets = sshTargetKeys(cfg.sshTargets);
  }

  /**
   * A recreated ShipIt has a new hostname, and a kept agent's resolver and proxy
   * still name the old one, so its worker could not find ShipIt by name
   * (planning#626). Replace the ones that differ from what this process starts.
   * `decided` outlives a retry: a failed replacement has already removed the old
   * sidecar, and inspecting again would find nothing stale and leave DNS down.
   */
  private async refreshStaleEgressSidecars(
    sc: SessionContainer,
    sidecarImage: string,
    decided: StaleSidecarDecision,
  ): Promise<void> {
    const current = this.resolveEgressConfig?.(sc.sessionId) ?? { contained: true, extraHosts: [] };
    decided.stale ??= await staleEgressSidecars(this.docker, {
      sessionId: sc.sessionId,
      agentContainerId: sc.id,
      ...(egressDnsEnabled()
        ? {
          internalNames: sessionInternalNames({ opsSession: sc.opsSession }),
          allowlist: [...(current.base ?? EGRESS_DEFAULT_ALLOWLIST), ...current.extraHosts],
        }
        : {}),
      ...(egressProxyEnabled() ? { decisionUrl: agentEgressDecisionUrl() } : {}),
    });
    const stale = decided.stale;
    if (!stale.resolver && !stale.proxy) return;
    // Read after the inspection, so an allowlist change made meanwhile is not undone.
    const cfg = this.resolveEgressConfig?.(sc.sessionId) ?? { contained: true, extraHosts: [] };
    await reloadEgressSidecars({
      docker: this.docker,
      agentContainerId: sc.id,
      sessionId: sc.sessionId,
      sidecarImage,
      opsSession: sc.opsSession ?? false,
      extraHosts: cfg.extraHosts,
      ...(cfg.base ? { base: cfg.base } : {}),
      ...(cfg.identityRules ? { identityRules: cfg.identityRules } : {}),
      baseLabels: this.baseLabels(),
      reloadResolver: stale.resolver,
      reloadProxy: stale.proxy,
    });
    console.log(
      `[egress:${sc.sessionId}] replaced stale egress sidecars (resolver: ${stale.resolver}, proxy: ${stale.proxy})`,
    );
  }

  isEgressDnsContained(sessionId: string): boolean {
    return this.isEgressContained(sessionId) && egressDnsEnabled();
  }

  isEgressProxyContained(sessionId: string): boolean {
    return this.isEgressContained(sessionId) && egressProxyEnabled();
  }

  /** The containment a replacement container would start its services under, from current policy. */
  replacementEgressContainment(sessionId: string): EgressContainment {
    const contained = egressEnforceEnabled() && (this.resolveEgressConfig?.(sessionId)?.contained ?? true);
    return {
      isolated: contained || localBlockActive(),
      dns: contained && egressDnsEnabled(),
      proxy: contained && egressProxyEnabled(),
      policy: contained ? "contained" : "open",
    };
  }

  async resetSessionNetwork(sessionId: string): Promise<void> {
    await withoutPreviewRelay(sessionId, async () => this.removeSessionNetwork(sessionId));
  }

  private async removeSessionNetwork(sessionId: string): Promise<void> {
    const network = this.docker.getNetwork(`shipit-session-${sessionId}`);
    let info: Docker.NetworkInspectInfo;
    try { info = await network.inspect(); } catch { return; }
    const endRelease = this.releaseAgentAddress(sessionId, `shipit-session-${sessionId}`);
    try {
      for (const containerId of Object.keys(info.Containers ?? {})) {
        try { await network.disconnect({ Container: containerId, Force: true }); } catch { /* already detached */ }
      }
      try { await network.remove(); } catch (error) {
        const code = error && typeof error === "object" && "statusCode" in error ? Number(error.statusCode) : 0;
        if (code !== 404) throw error;
      }
    } finally {
      endRelease();
    }
  }

  /** Call before the agent leaves this network, and the returned function after it. */
  releaseAgentAddress(sessionId: string, networkName: string): () => void {
    const sc = this.containers.get(sessionId);
    return sc ? this.addressReleases.release(sc, networkName) : () => {};
  }

  async ensureSessionNetworkMode(sessionId: string, internal: boolean): Promise<void> {
    const network = this.docker.getNetwork(`shipit-session-${sessionId}`);
    let info: Docker.NetworkInspectInfo;
    try { info = await network.inspect(); } catch { return; }
    const noHostAddress = info.Options?.["com.docker.network.bridge.inhibit_ipv4"] === "true";
    if ((info.Internal ?? false) === internal && noHostAddress === internal) return;
    await this.resetSessionNetwork(sessionId);
  }

  async prepareComposeServiceStart(sessionId: string): Promise<void> {
    if (!this.isNetworkIsolated(sessionId)) return;
    // Learn subnets before services can send requests to the API guard.
    await this.recordSessionNetworkRanges(sessionId);
    // Queued: another start can run one of these again, and its pass must come after this.
    await this.queueComposeEgressRun(sessionId, () => detachStoppedServices(this.docker, sessionId));
  }

  /** So that an `up` already in progress cannot start the container again with a route and no firewall. */
  private async detachExitedService(sessionId: string, containerId: string): Promise<void> {
    if (!containerId || !this.isNetworkIsolated(sessionId)) return;
    try {
      // Queued: a pass that contains a new run of this container must come after this.
      await this.queueComposeEgressRun(sessionId, () => detachStoppedServices(this.docker, sessionId, containerId));
    } catch (err) {
      console.warn(`[egress:${sessionId}] could not take the route from the ended service ${containerId.slice(0, 12)}:`, err);
    }
  }

  /**
   * Contained namespaces for services that have not started yet (docs/263-compose-service-egress).
   * Throws, and so stops the start, when one cannot be contained. The caller settles the lease after
   * its `up`, which removes each namespace that no service joined.
   */
  async ensureServiceNamespaces(
    sessionId: string,
    specs: readonly ServiceNamespaceSpec[],
    serviceNames: string[],
  ): Promise<ServiceNamespaceLease> {
    return this.queueNamespaceRun(sessionId, async () => {
      const sidecarImage = process.env.SESSION_EGRESS_SIDECAR_IMAGE;
      if (!sidecarImage) {
        throw new Error("Compose egress containment is on but SESSION_EGRESS_SIDECAR_IMAGE is not set");
      }
      const leases = this.composeNamespaceLeases.get(sessionId) ?? new Set();
      this.composeNamespaceLeases.set(sessionId, leases);
      const endTopologyChange = this.beginContainerTopologyChange();
      try {
        const { holders, replaced } = await ensureNetnsHolders({
          docker: this.docker,
          sessionId,
          sidecarImage,
          specs,
          dnsEnabled: this.isEgressDnsContained(sessionId),
          proxyEnabled: this.isEgressProxyContained(sessionId),
          labels: this.baseLabels(),
        });
        await this.containComposeServices(sessionId, serviceNames);
        // A first start makes the networks above, and the services can call ShipIt from `up` on.
        await this.recordSessionNetworkRanges(sessionId);
        leases.add(holders);
        const settled = new AbortController();
        const retire = (id: string) => this.queueNamespaceRun(sessionId, async () => {
          if (!this.leasedNamespaces(sessionId).has(id)) await retireHolder(this.docker, sessionId, id);
        });
        void retireNetnsHolders(this.docker, sessionId, replaced, settled.signal, retire)
          .catch((err: unknown) => {
            if (!settled.signal.aborted) console.warn(`[compose:${sessionId}] could not remove a replaced namespace:`, err);
          });
        return {
          holders,
          settle: () => {
            settled.abort();
            return this.queueNamespaceRun(sessionId, async () => {
              leases.delete(holders);
              await this.pruneServiceNamespaces(sessionId);
            });
          },
        };
      } catch (error) {
        await this.pruneServiceNamespaces(sessionId).catch((err: unknown) => {
          console.warn(`[compose:${sessionId}] could not remove the namespaces of a failed start:`, err);
        });
        throw error;
      } finally {
        endTopologyChange();
      }
    });
  }

  async releaseServiceNamespaces(sessionId: string): Promise<void> {
    // A stop that outlasts its wait must not take the namespaces of the start that followed it.
    await this.queueNamespaceRun(sessionId, () =>
      releaseNetnsHolders(this.docker, sessionId, this.leasedNamespaces(sessionId)));
  }

  private leasedNamespaces(sessionId: string): Set<string> {
    return new Set([...(this.composeNamespaceLeases.get(sessionId) ?? [])].flatMap((holders) => [...holders.values()]));
  }

  private async pruneServiceNamespaces(sessionId: string): Promise<void> {
    const leases = this.composeNamespaceLeases.get(sessionId);
    if (leases?.size === 0) this.composeNamespaceLeases.delete(sessionId);
    await pruneNetnsHolders(this.docker, sessionId, this.leasedNamespaces(sessionId));
  }

  private async queueNamespaceRun<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const prior = this.composeNamespaceRuns.get(sessionId) ?? Promise.resolve();
    const run = (async () => {
      try { await prior; } catch { /* a failed predecessor must not poison the queue */ }
      return work();
    })();
    this.composeNamespaceRuns.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (this.composeNamespaceRuns.get(sessionId) === run) this.composeNamespaceRuns.delete(sessionId);
    }
  }

  async containComposeServices(sessionId: string, serviceNames: string[], refresh = false): Promise<void> {
    // Attaching a running service creates a new address after Compose's own bracket closes.
    const endTopologyChange = this.beginContainerTopologyChange();
    try {
      await this.containComposeServicesInner(sessionId, serviceNames, refresh);
    } finally {
      endTopologyChange();
    }
  }

  private async containComposeServicesInner(
    sessionId: string,
    serviceNames: string[],
    refresh: boolean,
  ): Promise<void> {
    const sidecarImage = process.env.SESSION_EGRESS_SIDECAR_IMAGE;
    const sc = this.containers.get(sessionId);
    const config = this.resolveEgressConfig?.(sessionId) ?? { contained: true, extraHosts: [] };
    const contained = egressEnforceEnabled() && (sc?.egressContainedAtStart ?? config.contained);
    const policy: EgressPolicy | null = contained ? "contained" : localBlockActive() ? "open" : null;
    if (!policy) return;
    if (serviceNames.length > 0) this.composeServiceNames.set(sessionId, [...serviceNames]);
    if (!sidecarImage) {
      throw new Error(
        "Compose egress containment is on but SESSION_EGRESS_SIDECAR_IMAGE is not set",
      );
    }
    await this.queueComposeEgressRun(sessionId, async () => {
      await applyComposeServiceEgress({
        docker: this.docker,
        sessionId,
        sidecarImage,
        config: { ...config, contained },
        policy,
        // Fresh: the session network may hold a range whose gateway the cached read still lists.
        hostAddresses: await readHostAddresses(this.docker, sidecarImage, { fresh: true }),
        serviceNames,
        dnsEnabled: contained && egressDnsEnabled(),
        proxyEnabled: contained && egressProxyEnabled(),
        labels: this.baseLabels(),
        orchestratorHost: orchestratorCallbackHost(),
        refresh,
      });
    });
  }

  private async queueComposeEgressRun(sessionId: string, work: () => Promise<void>): Promise<void> {
    const prior = this.composeEgressRuns.get(sessionId) ?? Promise.resolve();
    const run = (async () => {
      try { await prior; } catch { /* a failed predecessor must not poison the queue */ }
      await work();
    })();
    this.composeEgressRuns.set(sessionId, run);
    try {
      await run;
    } finally {
      if (this.composeEgressRuns.get(sessionId) === run) this.composeEgressRuns.delete(sessionId);
    }
  }

  /** Resolves once no Compose containment pass of this session is queued or running. */
  async composeEgressSettled(sessionId: string): Promise<void> {
    let seen: Promise<void> | undefined;
    for (let run = this.composeEgressRuns.get(sessionId); run && run !== seen; run = this.composeEgressRuns.get(sessionId)) {
      seen = run;
      try { await run; } catch { /* the pass reports its own failure */ }
    }
  }

  get workerImageName(): string {
    return this.imageName;
  }

  get workspaceVolumeName(): string | undefined {
    return this.workspaceVolume;
  }

  /** Returns whether the agent was reloaded. Throws if any sidecar replacement fails. */
  async reloadEgress(sessionId: string): Promise<boolean> {
    const sidecarImage = process.env.SESSION_EGRESS_SIDECAR_IMAGE;
    if (!sidecarImage) return false;
    const sc = this.containers.get(sessionId);
    const cfg = this.resolveEgressConfig?.(sessionId) ?? { contained: true, extraHosts: [] };
    const agentRunning = sc?.status === "running" && Boolean(sc.id);
    const containedNow = egressEnforceEnabled() && cfg.contained;
    const policy: EgressPolicy | null = sc?.firewallPolicy ?? (containedNow ? "contained" : localBlockActive() ? "open" : null);
    if (!policy) return false;

    // docs/305, docs/319 req 5 — SSH destinations live in the firewall itself,
    // so no resolver or proxy reload can admit or withdraw them.
    let sshChanged = false;
    if (agentRunning && sc?.id) {
      sshChanged = await this.applySshChanges(sc, sessionId, sidecarImage, policy, cfg);
    }
    if (policy !== "contained" || !containedNow) return sshChanged;
    const reloadResolver = egressDnsEnabled();
    const reloadProxy = egressProxyEnabled();

    if (!reloadResolver && !reloadProxy) return sshChanged;
    let agentFailure: { error: unknown } | undefined;
    if (agentRunning && sc?.id) {
      // The replacement is destructive and sequential — resolver, then proxy —
      // so from here until it returns the container enforces neither policy
      // whole. A definite record through that window is a confident wrong
      // answer in `services/settings-read.ts`.
      delete sc.egressUserHostsExcluded;
      try {
        await reloadEgressSidecars({
          docker: this.docker,
          agentContainerId: sc.id,
          sessionId,
          sidecarImage,
          opsSession: sc.opsSession ?? false,
          extraHosts: cfg.extraHosts,
          ...(cfg.base ? { base: cfg.base } : {}),
          ...(cfg.identityRules ? { identityRules: cfg.identityRules } : {}),
          baseLabels: this.baseLabels(),
          reloadResolver,
          reloadProxy,
        });
        // The redirect to the sidecars is installed at creation, so on a container that started open
        // they seal nothing. Unknown boot containment stays unrecorded too.
        if (sc.egressContainedAtStart === true) {
          sc.egressUserHostsExcluded = cfg.userHostsExcluded === true;
        }
      } catch (error) {
        // The services still need the new policy. Logged here, as their own failure would replace it.
        console.error(`[egress:${sessionId}] agent allowlist refresh failed:`, error);
        agentFailure = { error };
      }
    }
    try {
      await this.containComposeServices(sessionId, this.composeServiceNames.get(sessionId) ?? [], true);
    } catch (error) {
      console.error(`[egress:${sessionId}] service allowlist refresh failed closed:`, error);
      throw error;
    }
    if (agentFailure) throw agentFailure.error;
    return agentRunning;
  }

  /**
   * Bring the live namespace's SSH destinations to the current grants, and
   * report whether anything moved.
   *
   * Adding a CIDR alone is cheap — `allowEgressToSubnets` appends an ACCEPT
   * rule. Anything else reinstalls the firewall, which rebuilds the SSH chain
   * and the ipsets (`init-firewall.sh`), and then reopens the joined networks
   * the reinstall's flush dropped — the same sequence container creation runs.
   */
  private async applySshChanges(
    sc: SessionContainer,
    sessionId: string,
    sidecarImage: string,
    policy: EgressPolicy,
    cfg: ResolvedEgressConfig,
  ): Promise<boolean> {
    const contained = policy === "contained";
    const next = contained ? cfg.extraCidrs ?? [] : [];
    const previous = sc.appliedSshCidrs ?? [];
    const nextSet = new Set(next);
    const removed = previous.filter((c) => !nextSet.has(c));
    const added = next.filter((c) => !previous.includes(c));
    const nextTargets = sshTargetKeys(cfg.sshTargets);
    const targetsChanged = nextTargets.join(",") !== [...(sc.appliedSshTargets ?? [])].sort().join(",");
    if (removed.length === 0 && added.length === 0 && !targetsChanged) return false;

    const labels = { ...this.baseLabels(), "shipit-parent-session": sessionId };
    if (removed.length > 0 || targetsChanged) {
      await installEgressFirewall(this.docker, {
        agentContainerId: sc.id,
        sidecarImage,
        inputs: contained ? await buildTierAEgressInputs({ extraCidrs: next }) : NO_TIER_A_INPUTS,
        policy,
        hostAddresses: await this.hostAddresses(),
        localTcp: await this.orchestratorTcp(),
        sshTargets: cfg.sshTargets ?? [],
        ...(contained && egressDnsEnabled() ? { resolverUid: EGRESS_RESOLVER_UID } : {}),
        ...(contained && egressProxyEnabled()
          ? { proxyUid: EGRESS_PROXY_UID, proxyPort: EGRESS_PROXY_PORT }
          : {}),
        labels,
      });
      await this.reopenJoinedSessionEgress(sessionId);
    } else {
      await allowEgressToSubnets(this.docker, {
        agentContainerId: sc.id,
        sidecarImage,
        subnets: added,
        labels,
      });
    }
    sc.appliedSshCidrs = [...next];
    sc.appliedSshTargets = nextTargets;
    sc.firewallPolicy = policy;
    return true;
  }

  private baseLabels(): Record<string, string> {
    const labels: Record<string, string> = {
      [CONTAINER_LABEL_KEY]: CONTAINER_LABEL_VALUE,
    };
    if (this.stackName) {
      labels[CONTAINER_STACK_LABEL] = this.stackName;
    }
    return labels;
  }

  private labelFilters(): string[] {
    const filters = [`${CONTAINER_LABEL_KEY}=${CONTAINER_LABEL_VALUE}`];
    if (this.stackName) {
      filters.push(`${CONTAINER_STACK_LABEL}=${this.stackName}`);
    }
    return filters;
  }

  private lifecycleDeps(): LifecycleDeps {
    return {
      docker: this.docker,
      containers: this.containers,
      standbySessionIds: this.standbySessionIds,
      destroyEpochs: this.destroyEpochs,
      networkName: this.networkName,
      workerPort: this.workerPort,
      skipHealthCheck: this.skipHealthCheck,
      workspaceVolume: this.workspaceVolume,
      credentialsVolume: this.credentialsVolume,
      imageName: this.imageName,
      defaultMemoryLimit: this.defaultMemoryLimit,
      defaultCpuQuota: this.defaultCpuQuota,
      defaultPidsLimit: this.defaultPidsLimit,
      stackName: this.stackName,
      dockerImageName: this.dockerImageName,
      dockerProxyHost: this.dockerProxyHost,
      dockerProxyPort: this.dockerProxyPort,
      egressEnforce: egressEnforceEnabled(),
      egressSidecarImage: process.env.SESSION_EGRESS_SIDECAR_IMAGE,
      egressDns: egressDnsEnabled(),
      egressProxy: egressProxyEnabled(),
      ...(this.resolveEgressConfig ? { resolveEgressConfig: this.resolveEgressConfig } : {}),
      reopenJoinedEgress: (sessionId: string) => this.reopenJoinedSessionEgress(sessionId),
      localBlock: localBlockActive(),
      hostAddresses: () => this.hostAddresses(),
      orchestratorTcp: () => this.orchestratorTcp(),
      connectSessionNetwork: (sessionId: string, networkName: string) => this.connectToNetwork(sessionId, networkName),
      releaseAgentAddresses: (sc) => this.addressReleases.release(sc),
      kernelRuntime: kernelRuntime(),
      seccompSecurityOpt: resolveSeccompSecurityOpt(),
      readonlyRootfs: readonlyRootfsEnabled(),
      ...(this.gpuAccess ? { gpuAccess: this.gpuAccess } : {}),
      stateDir: this.stateDir,
      emitter: this,
      baseLabels: () => this.baseLabels(),
    };
  }

  private discoveryDeps(): DiscoveryDeps {
    return {
      docker: this.docker,
      containers: this.containers,
      standbySessionIds: this.standbySessionIds,
      networkName: this.networkName,
      workerPort: this.workerPort,
      labelFilters: () => this.labelFilters(),
      releaseAgentAddresses: (sc) => this.addressReleases.release(sc),
    };
  }

  private healthDeps(): HealthDeps {
    return {
      docker: this.docker,
      containers: this.containers,
      standbySessionIds: this.standbySessionIds,
      emitter: this,
      labelFilters: () => this.labelFilters(),
      onLabelledContainerStarted: () => this.noteContainerTopologyChanged(),
      releaseAgentAddresses: (sc) => this.addressReleases.release(sc),
    };
  }

  private overlayDeps(): OverlayProvisionerDeps {
    return {
      docker: this.docker,
      workspaceVolume: this.workspaceVolume,
      stateDir: this.stateDir,
    };
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.docker.ping();
      return true;
    } catch {
      return false;
    }
  }

  async ensureNetwork(): Promise<void> {
    try {
      const network = this.docker.getNetwork(this.networkName);
      await network.inspect();
    } catch {
      await this.docker.createNetwork({
        Name: this.networkName,
        Driver: "bridge",
        Labels: this.baseLabels(),
      });
    }
  }

  async connectToNetwork(sessionId: string, networkName: string): Promise<void> {
    const sc = this.containers.get(sessionId);
    if (!sc?.id) throw new Error(`No container found for session ${sessionId}`);

    // The agent can send from the new address before it is recorded.
    const endTopologyChange = this.beginContainerTopologyChange();
    try {
      const network = this.docker.getNetwork(networkName);
      try {
        await network.connect({ Container: sc.id });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("already exists")) throw err;
      }

      // Firewall rebuilds flush OUTPUT; retain attachments so their rules can be restored.
      (sc.joinedSessionNetworks ??= new Set()).add(networkName);
      await this.recordAgentAddresses(sc);
    } finally {
      endTopologyChange();
    }

    await this.allowEgressToSessionNetwork(sc.id, sessionId, networkName);
  }

  // The guard must resolve the agent's second address as the agent (planning#506).
  private async recordAgentAddresses(sc: SessionContainer): Promise<void> {
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const record = this.addressReleases.observe(sc);
        const info = await this.docker.getContainer(sc.id).inspect();
        if (record(info.NetworkSettings?.Networks)) return;
      }
    } catch { /* the origin index refresh records them too */ }
  }

  async ensureConnectedToSessionNetwork(sessionId: string, networkName: string): Promise<boolean> {
    const sc = this.containers.get(sessionId);
    if (!sc?.id) return false;

    let info: Docker.NetworkInspectInfo;
    try {
      info = await this.docker.getNetwork(networkName).inspect();
    } catch {
      return false;
    }

    const members = info.Containers ?? {};
    if (Object.prototype.hasOwnProperty.call(members, sc.id)) {
      return false;
    }

    console.warn(
      `[network:${sessionId}] agent container not attached to live network ${networkName} ` +
        "(likely a proxy/network recreate) — reconnecting",
    );
    const endRelease = this.releaseAgentAddress(sessionId, networkName);
    try {
      await this.docker.getNetwork(networkName).disconnect({ Container: sc.id, Force: true });
    } catch {
      // No stale endpoint to clear.
    } finally {
      endRelease();
    }
    try {
      await this.connectToNetwork(sessionId, networkName);
      return true;
    } catch (err) {
      console.warn(
        `[network:${sessionId}] reconnect to ${networkName} failed:`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }

  private async allowEgressToSessionNetwork(
    agentContainerId: string,
    sessionId: string,
    networkName: string,
  ): Promise<void> {
    const sc = this.containers.get(sessionId);
    const sidecarImage = process.env.SESSION_EGRESS_SIDECAR_IMAGE;
    if (!sidecarImage) {
      return;
    }
    // Do not overwrite unknown boot policy with the current policy used as a fallback.
    const contained = egressEnforceEnabled()
      && (sc?.egressContainedAtStart ?? this.resolveEgressConfig?.(sessionId)?.contained ?? true);
    if (!contained && !sc?.firewallPolicy && !localBlockActive()) {
      return;
    }
    if (sc?.egressContainedAtStart === undefined) {
      console.log(
        `[egress:${sessionId}] boot containment unknown (rediscovered container); derived contained=${contained} from resolved policy — re-opening preview egress`,
      );
    }
    // Install subnet rules after the firewall's OUTPUT flush.
    if (sc?.egressFirewallReady) {
      try {
        await sc.egressFirewallReady;
      } catch {
        /* install failed; the create() catch reaps the container */
      }
    }
    try {
      const info = await this.docker.getNetwork(networkName).inspect();
      const subnets = extractNetworkSubnets(info);
      if (subnets.length === 0) {
        console.warn(`[egress:${sessionId}] no IPAM subnet found for ${networkName}; preview may be unreachable from the agent browser`);
        return;
      }
      const hostAddresses = localBlockActive() ? await this.currentHostAddresses(sessionId) : undefined;
      const allowed = await allowEgressToSubnets(this.docker, {
        agentContainerId,
        sidecarImage,
        subnets,
        gateways: extractNetworkGateways(info),
        ...(hostAddresses ? { hostAddresses } : {}),
        labels: { ...this.baseLabels(), "shipit-parent-session": sessionId },
      });
      console.log(`[egress:${sessionId}] opened agent egress to session subnet(s) ${allowed.join(", ")} (${networkName})`);
    } catch (err) {
      console.warn(
        `[egress:${sessionId}] failed to open egress to ${networkName} (preview may be unreachable from the agent browser):`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * The agent's host drops date from its firewall install; a session network
   * can reuse a range whose gateway was the host's then, and its first address
   * is a service. Undefined when unreadable: every drop then stays.
   */
  private async currentHostAddresses(sessionId: string): Promise<string[] | undefined> {
    try {
      return await this.hostAddresses({ fresh: true });
    } catch (err) {
      console.warn(
        `[egress:${sessionId}] could not read the host's addresses; stale host drops stay in place:`,
        err instanceof Error ? err.message : String(err),
      );
      return undefined;
    }
  }

  async reopenJoinedSessionEgress(sessionId: string): Promise<void> {
    const sc = this.containers.get(sessionId);
    if (!sc?.id || !sc.joinedSessionNetworks?.size) return;
    for (const networkName of sc.joinedSessionNetworks) {
      await this.allowEgressToSessionNetwork(sc.id, sessionId, networkName);
    }
  }

  // Agent addresses use the container map, not the child-origin index's topology brackets.
  async create(config: ContainerConfig, opts?: CreateContainerOpts): Promise<SessionContainer> {
    return createContainer(this.lifecycleDeps(), config, opts);
  }

  /** Capture before preflight awaits so intervening teardown cancels creation. */
  teardownEpoch(sessionId: string): number {
    return this.destroyEpochs.get(sessionId) ?? 0;
  }

  /** replacementFollows keeps viewers from discarding previews during a rebuild. */
  async destroy(sessionId: string, opts: { replacementFollows?: boolean } = {}): Promise<void> {
    this.lastCreateErrors.delete(sessionId);
    return this.serializeTeardown(sessionId, async () => {
      await destroyContainer(this.lifecycleDeps(), sessionId, opts);
      // Docker reuses subnets, so a range must not outlive its network.
      await this.recordSessionNetworkRanges(sessionId);
    });
  }

  async destroyAgentContainer(sessionId: string): Promise<void> {
    this.lastCreateErrors.delete(sessionId);
    return this.serializeTeardown(
      sessionId,
      () => destroyContainer(this.lifecycleDeps(), sessionId, { preserveChildResources: true }),
    );
  }

  private serializeTeardown(sessionId: string, run: () => Promise<void>): Promise<void> {
    // Cancel an in-progress create now, not after the earlier teardown ends.
    this.destroyEpochs.set(sessionId, (this.destroyEpochs.get(sessionId) ?? 0) + 1);
    const previous = this.teardowns.get(sessionId);
    const next = (async () => {
      try {
        await previous;
      } catch {
        // The earlier teardown reported its own failure.
      }
      await run();
    })();
    this.teardowns.set(sessionId, next);
    void (async () => {
      try {
        await next;
      } catch {
        // The caller of this teardown handles its failure.
      } finally {
        if (this.teardowns.get(sessionId) === next) this.teardowns.delete(sessionId);
      }
    })();
    return next;
  }

  async reapOrphans(sessionId: string): Promise<void> {
    await cleanupSessionDockerResources(this.docker, sessionId);
  }

  async resolveWorkerImageId(): Promise<string | undefined> {
    if (this.workerImageId !== undefined) return this.workerImageId || undefined;
    // Empty strings cache misses, avoiding repeated Docker calls.
    this.workerImageId = await resolveWorkerImageIdFn(this.docker, this.imageName);
    return this.workerImageId || undefined;
  }

  async resolveWorkerBaseDigest(): Promise<string | undefined> {
    if (this.workerBaseDigest !== undefined) return this.workerBaseDigest || undefined;
    this.workerBaseDigest = await resolveWorkerBaseDigestFn(this.docker, this.imageName);
    return this.workerBaseDigest || undefined;
  }

  async resolveWorkerNodeVersion(): Promise<string | undefined> {
    if (this.workerNodeVersion !== undefined) return this.workerNodeVersion || undefined;
    this.workerNodeVersion = await resolveWorkerNodeVersionFn(this.docker, this.imageName);
    return this.workerNodeVersion || undefined;
  }

  get(sessionId: string): SessionContainer | undefined {
    return this.containers.get(sessionId);
  }

  getAll(): SessionContainer[] {
    return [...this.containers.values()];
  }

  get size(): number {
    return this.containers.size;
  }

  recordCreateError(sessionId: string, error: string): void {
    this.lastCreateErrors.set(sessionId, { error, at: Date.now() });
  }

  getLastCreateError(sessionId: string): { error: string; at: number } | undefined {
    return this.lastCreateErrors.get(sessionId);
  }

  clearCreateError(sessionId: string): void {
    this.lastCreateErrors.delete(sessionId);
  }

  setDockerProxy(host: string, port: number, dockerImageName?: string): void {
    this.dockerProxyHost = host;
    this.dockerProxyPort = port;
    if (dockerImageName) {
      this.dockerImageName = dockerImageName;
    }
  }

  getSessionByContainerIp(ip: string): SessionContainer | undefined {
    return getSessionByContainerIp(this.containers, ip);
  }

  /** `uncertain`: a session container held this address at the last listing, and Docker cannot say who holds it now. */
  async getSessionByAnyContainerIp(ip: string): Promise<{ sessionId: string; uncertain?: true } | undefined> {
    const agent = this.getSessionByContainerIp(ip);
    if (agent) return { sessionId: agent.sessionId };
    const former = this.addressReleases.formerHolder(ip);
    const inRangeOf = this.sessionOfNetworkRange(ip);
    const arrivedAt = Date.now();
    // Read before the loop starts a snapshot of its own.
    const joinsOlderRefresh = this.containerOriginRefresh !== undefined;
    this.ensureOriginIndexLoop();

    // A fresh miss is trustworthy only outside session subnets and topology changes.
    const known = this.containerOriginSessions.get(ip);
    if (!former && arrivedAt - this.containerOriginRefreshedAt <= ORIGIN_INDEX_FRESH_MS) {
      if (known && !this.containerOriginRefreshFailed) return { sessionId: known };
      if (!known && !inRangeOf) return undefined;
    }

    const deadline = arrivedAt + ORIGIN_LOOKUP_DEADLINE_MS;
    let timedOut = !(await this.awaitOriginIndexRefresh(deadline));
    // Snapshot after arrival to see the requesting container.
    if (!timedOut && joinsOlderRefresh && Date.now() >= this.containerOriginRefreshBackoffUntil) {
      timedOut = !(await this.awaitOriginIndexRefresh(deadline));
    }
    const listed = this.containerOriginSessions.get(ip);
    const confirmed = !timedOut && !this.containerOriginRefreshFailed;
    // The former agent can have sent this before the address went to the one listed now.
    const ambiguous = former?.leaving && listed !== former.sessionId;
    if (confirmed && listed && !ambiguous) return { sessionId: listed };
    // A container can end after it sent the request, and its network can go too: it is still not the browser.
    const last = (confirmed ? undefined : listed ?? known)
      ?? (former?.recent ? former.sessionId : this.addressReleases.formerHolder(ip)?.sessionId)
      ?? inRangeOf ?? this.sessionOfNetworkRange(ip);
    // The range can be left from a network that is gone, and refuse the browser: check it for the next request.
    if (confirmed && inRangeOf) void this.recordSessionNetworkRanges(inRangeOf);
    if (last) return { sessionId: last, uncertain: true };
    if (confirmed) return undefined;
    // The API guard uses known session ranges when this lookup fails.
    void this.refreshSessionNetworkRanges();
    throw new Error("container-origin index is unavailable");
  }

  // The request deadline does not cancel the shared refresh.
  private async awaitOriginIndexRefresh(deadline: number): Promise<boolean> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const refreshed = async (): Promise<boolean> => {
      await this.refreshContainerOriginIndex();
      return true;
    };
    return Promise.race([
      refreshed(),
      new Promise<false>((resolve) => { setTimeout(() => resolve(false), remaining).unref(); }),
    ]);
  }

  private async refreshContainerOriginIndex(): Promise<void> {
    if (this._disposed) return;
    if (Date.now() < this.containerOriginRefreshBackoffUntil) return;
    if (!this.containerOriginRefresh) {
      const generation = this.containerTopologyGeneration;
      const bracketedAtStart = this.containerTopologyMutations > 0;
      const beganAt = performance.now();
      const observed = new Map([...this.containers.values()].map((sc) =>
        [sc, { id: sc.id, record: this.addressReleases.observe(sc) }]));
      this.containerOriginRefresh = (async () => {
        try {
          const [entries, agents] = await Promise.race([
            Promise.all([
              this.docker.listContainers({ filters: { label: ["shipit-parent-session"] } }),
              this.docker.listContainers({ filters: { label: [CONTAINER_SESSION_ID_LABEL] } }),
            ]),
            new Promise<never>((_, reject) => {
              setTimeout(() => reject(new Error("container-origin lookup timed out")),
                ORIGIN_INDEX_TIMEOUT_MS).unref();
            }),
          ]);
          const next = new Map<string, string>();
          for (const entry of entries) {
            const sessionId = entry.Labels?.["shipit-parent-session"];
            if (!sessionId) continue;
            for (const addr of containerAddresses(entry.NetworkSettings?.Networks).keys()) next.set(addr, sessionId);
          }
          // An agent address not yet recorded as the agent is still a session container, never the user.
          for (const entry of agents) {
            // A repository can put an agent's label on its own service, which has the parent label too.
            const sessionId = entry.Labels?.["shipit-parent-session"] ?? entry.Labels?.[CONTAINER_SESSION_ID_LABEL];
            if (!sessionId) continue;
            const networks = entry.NetworkSettings?.Networks;
            for (const addr of containerAddresses(networks).keys()) if (!next.has(addr)) next.set(addr, sessionId);
            const sc = this.containers.get(sessionId);
            if (sc?.id === entry.Id) observed.get(sc)?.record(networks);
          }
          // Docker lists every running container: one that it omits ended, and ShipIt missed the event.
          const running = new Set(agents.map((entry) => entry.Id));
          for (const { id, record } of observed.values()) if (id && !running.has(id)) record(null);
          this.containerOriginSessions = next;
          this.addressReleases.forgetBefore(beganAt);
          this.containerOriginListedFrom = beganAt;
          // Keep known addresses, but withhold cached absence if topology changed during the query.
          const authoritative = !bracketedAtStart
            && this.containerTopologyMutations === 0
            && this.containerTopologyGeneration === generation;
          this.containerOriginRefreshedAt = authoritative ? Date.now() : 0;
          this.containerOriginRefreshBackoffUntil = 0;
          this.containerOriginRefreshFailed = false;
        } catch (error) {
          console.warn("[container-guard] could not refresh container IP index:", error);
          this.containerOriginRefreshBackoffUntil = Date.now() + 5_000;
          this.containerOriginRefreshFailed = true;
        } finally {
          this.containerOriginRefresh = undefined;
        }
      })();
    }
    await this.containerOriginRefresh;
  }

  /** Call before Docker can start a child, and close in finally; its first packet can beat Docker's reply. */
  beginContainerTopologyChange(): () => void {
    this.containerTopologyMutations++;
    this.containerTopologyGeneration++;
    this.containerOriginRefreshedAt = 0;
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      this.containerTopologyMutations--;
      this.noteContainerTopologyChanged();
    };
  }

  /** For changes learned after the fact; planned changes need beginContainerTopologyChange. */
  noteContainerTopologyChanged(): void {
    this.containerTopologyGeneration++;
    this.containerOriginRefreshedAt = 0;
    if (this._disposed) return;
    if (!this.containerOriginRefresh) void this.refreshContainerOriginIndex();
  }

  private ensureOriginIndexLoop(): void {
    this.originIndexLastUsedAt = Date.now();
    if (this.originIndexTimer || this._disposed) return;
    this.originIndexTimer = setInterval(() => {
      if (Date.now() - this.originIndexLastUsedAt > ORIGIN_INDEX_IDLE_STOP_MS) {
        this.stopOriginIndexLoop();
        return;
      }
      void this.refreshContainerOriginIndex();
      if (Date.now() - this.originRangeRefreshedAt >= SESSION_RANGE_REFRESH_MS) {
        this.originRangeRefreshedAt = Date.now();
        void this.refreshSessionNetworkRanges();
      }
    }, ORIGIN_INDEX_REFRESH_MS);
    this.originIndexTimer.unref();
    void this.refreshContainerOriginIndex();
    this.originRangeRefreshedAt = Date.now();
    void this.refreshSessionNetworkRanges();
  }

  private stopOriginIndexLoop(): void {
    if (!this.originIndexTimer) return;
    clearInterval(this.originIndexTimer);
    this.originIndexTimer = undefined;
  }

  private async refreshSessionNetworkRanges(): Promise<void> {
    if (Date.now() < this.sessionNetworkRangeRefreshBackoffUntil) return;
    this.sessionNetworkRangeRefresh ??= (async () => {
        try {
          await Promise.race([
            Promise.all([...new Set([...this.containers.keys(), ...this.sessionNetworkRanges.keys()])].map(
              async (sessionId) => this.recordSessionNetworkRanges(sessionId),
            )),
            new Promise<never>((_, reject) => {
              setTimeout(() => reject(new Error("session-network range lookup timed out")),
                SESSION_RANGE_TIMEOUT_MS).unref();
            }),
          ]);
          this.sessionNetworkRangeRefreshBackoffUntil = Date.now() + 1_000;
        } catch (error) {
          console.warn("[container-guard] could not refresh session network ranges:", error);
          this.sessionNetworkRangeRefreshBackoffUntil = Date.now() + 5_000;
        } finally {
          this.sessionNetworkRangeRefresh = undefined;
        }
      })();
    await this.sessionNetworkRangeRefresh;
  }

  private async recordSessionNetworkRanges(sessionId: string): Promise<void> {
    const read = ++this.sessionNetworkRangeReads;
    // Docker-access bridges use the short ID; Compose and egress networks use the full ID.
    await Promise.all([
      `shipit-session-${sessionId}`, `shipit-egress-${sessionId}`, `shipit-session-${sessionId.slice(0, 12)}`,
    ].map(async (name) => {
      const newerKnown = () => (this.sessionNetworkRanges.get(sessionId)?.get(name)?.read ?? 0) > read;
      try {
        const info = await this.docker.getNetwork(name).inspect();
        if (newerKnown()) return;
        const ranges = (info.IPAM?.Config ?? [])
          .filter((entry): entry is { Subnet: string; Gateway?: string } => Boolean(entry.Subnet))
          .map((entry) => ({ subnet: entry.Subnet, ...(entry.Gateway ? { gateway: entry.Gateway } : {}) }));
        const known = this.sessionNetworkRanges.get(sessionId) ?? new Map<string, { read: number; ranges: typeof ranges }>();
        this.sessionNetworkRanges.set(sessionId, known.set(name, { read, ranges }));
      } catch (error) {
        // Through a Docker outage the guard must still know the range.
        if ((error as { statusCode?: number } | undefined)?.statusCode !== 404 || newerKnown()) return;
        const known = this.sessionNetworkRanges.get(sessionId);
        known?.delete(name);
        if (known?.size === 0) this.sessionNetworkRanges.delete(sessionId);
      }
    }));
  }

  isLikelySessionContainerIp(ip: string): boolean {
    return this.sessionOfNetworkRange(ip) !== undefined;
  }

  private sessionOfNetworkRange(ip: string): string | undefined {
    for (const [sessionId, networks] of this.sessionNetworkRanges) {
      for (const range of [...networks.values()].flatMap(({ ranges }) => ranges)) {
        if (range.gateway === ip) continue;
        if (ipInSubnet(ip, range.subnet)) return sessionId;
      }
    }
    return undefined;
  }

  async createStandby(config: ContainerConfig, opts?: CreateContainerOpts): Promise<SessionContainer> {
    const sc = await this.create({
      ...config,
      extraLabels: { ...config.extraLabels, [CONTAINER_STANDBY_LABEL]: "true" },
    }, opts);
    this.standbySessionIds.add(config.sessionId);
    return sc;
  }

  isStandby(sessionId: string): boolean {
    return this.standbySessionIds.has(sessionId);
  }

  claimStandby(sessionId: string): SessionContainer | undefined {
    const sc = this.containers.get(sessionId);
    if (sc) sc.standbyUnclaimed = false;
    if (!this.standbySessionIds.has(sessionId)) return undefined;
    this.standbySessionIds.delete(sessionId);
    return this.containers.get(sessionId);
  }

  get standbyCount(): number {
    return this.standbySessionIds.size;
  }

  async cleanupOrphans(activeSessionIds: Set<string>): Promise<number> {
    return cleanupOrphanContainers(this.discoveryDeps(), activeSessionIds);
  }

  // Claimed containers retain the immutable standby label; active IDs protect them.
  async reapStandbyContainers(activeSessionIds: Set<string>): Promise<number> {
    return reapStandbyContainers(this.discoveryDeps(), activeSessionIds);
  }

  async rediscover(
    activeSessionIds: Set<string>,
    sessionInfoResolver?: (sessionId: string) => {
      workspaceDir: string;
      dockerAccess: boolean;
      resourceLimits?: { memory: number; cpuQuota: number; pidsLimit: number };
    } | undefined,
  ): Promise<number> {
    return rediscoverContainers(this.discoveryDeps(), activeSessionIds, sessionInfoResolver);
  }

  async adoptRunningContainer(
    sessionId: string,
    sessionInfoResolver?: (sessionId: string) => {
      workspaceDir: string;
      dockerAccess: boolean;
      resourceLimits?: { memory: number; cpuQuota: number; pidsLimit: number };
    } | undefined,
  ): Promise<boolean> {
    const adopted = await adoptRunningContainer(this.discoveryDeps(), sessionId, sessionInfoResolver);
    const sc = this.containers.get(sessionId);
    if (adopted && sc) this.recordAdoptedSshGrants(sc);
    return adopted;
  }

  /** Undefined means Docker could not answer, not that the container stopped. */
  async isTrackedContainerRunning(sessionId: string): Promise<boolean | undefined> {
    return isTrackedContainerRunning(this.discoveryDeps(), sessionId);
  }

  async markContainerGone(sessionId: string, expectedContainerId: string): Promise<boolean> {
    const sc = this.containers.get(sessionId);
    if (!sc) return false;
    // An awaited probe of the old container must not remove its replacement.
    if (sc.id !== expectedContainerId) {
      console.warn(
        `[container] markContainerGone(${sessionId}) ignored — tracked ${sc.id.slice(0, 12)} != probed ${expectedContainerId.slice(0, 12)} (container was replaced)`,
      );
      return false;
    }
    this.addressReleases.release(sc)();
    // Reap before forgetting the entry; later teardown cannot find these sidecars.
    await reapSessionEgressSidecars(this.docker, sessionId, sc.id);
    // A replacement can be created while that await runs, so the check above is
    // not enough on its own to keep a second probe off it.
    if (this.containers.get(sessionId)?.id !== expectedContainerId) return false;
    sc.status = "stopped";
    this.containers.delete(sessionId);
    this.standbySessionIds.delete(sessionId);
    return true;
  }

  async startHealthMonitor(): Promise<void> {
    await startHealthMonitor(this.healthDeps(), this.healthMonitorState);
    // An adopted agent can have ended before the event stream was open.
    void this.listAfterEventGap();
  }

  /** Until one listing that began after the gap succeeds: an agent that ended in it has no other sign. */
  private async listAfterEventGap(): Promise<void> {
    const gapEndedAt = performance.now();
    this.noteContainerTopologyChanged();
    while (!this._disposed && this.containerOriginListedFrom < gapEndedAt) {
      await this.refreshContainerOriginIndex();
      if (this.containerOriginRefreshFailed) {
        await new Promise<void>((resolve) => { setTimeout(resolve, 1_000).unref(); });
      }
    }
  }

  stopHealthMonitor(): void {
    stopHealthMonitor(this.healthMonitorState);
  }

  buildConfig(opts: {
    sessionId: string;
    sessionDir: string;
    workspaceDir: string;
    credentialsDir: string;
    depCacheDir?: string;
    pnpmStoreDir?: string;
    env?: Record<string, string>;
    memoryLimit?: number;
    cpuQuota?: number;
    pidsLimit?: number;
    dockerAccess?: boolean;
    opsSession?: boolean;
    hostMounts?: HostMount[];
    overlaySpecs?: DepDirOverlaySpec[];
    scheduleNotesDir?: string;
  }): ContainerConfig {
    return buildContainerConfig({
      imageName: this.imageName,
      defaultMemoryLimit: this.defaultMemoryLimit,
      defaultCpuQuota: this.defaultCpuQuota,
      defaultPidsLimit: this.defaultPidsLimit,
    }, opts);
  }

  buildConfigForWorkspace(opts: {
    sessionId: string;
    sessionDir: string;
    workspaceDir: string;
    credentialsDir: string;
    depCacheDir?: string;
    pnpmStoreDir?: string;
    env?: Record<string, string>;
    opsSession?: boolean;
    dockerAccess?: boolean;
    overlaySpecs?: DepDirOverlaySpec[];
    scheduleNotesDir?: string;
  }): ContainerConfig {
    const cfg = readAgentConfig(opts.workspaceDir);
    const limits = resolveAgentDockerLimits(opts.workspaceDir);
    return this.buildConfig({
      sessionId: opts.sessionId,
      sessionDir: opts.sessionDir,
      workspaceDir: opts.workspaceDir,
      credentialsDir: opts.credentialsDir,
      depCacheDir: opts.depCacheDir,
      pnpmStoreDir: opts.pnpmStoreDir,
      env: opts.env,
      memoryLimit: limits.memoryLimit,
      cpuQuota: limits.cpuQuota,
      pidsLimit: limits.pidsLimit,
      // Sandboxes use explicit capability grants because their workspace has no root config.
      dockerAccess: opts.dockerAccess ?? limits.dockerAccess,
      opsSession: opts.opsSession,
      hostMounts: opts.opsSession ? cfg.hostMounts : undefined,
      overlaySpecs: opts.overlaySpecs,
      ...(opts.scheduleNotesDir ? { scheduleNotesDir: opts.scheduleNotesDir } : {}),
    });
  }

  async prepareOverlaySpecs(opts: {
    sessionId: string;
    workspaceDir: string;
    session: Pick<SessionInfo, "remoteUrl" | "kind">;
    /** Compose external-volume references must already exist; creation paths omit this. */
    requireProvisioned?: boolean;
    /** Pins the selected generations until this operation releases the token; see overlay-base-claims. */
    claimToken?: string;
  }): Promise<DepDirOverlaySpec[]> {
    return prepareOverlaySpecsFn(this.overlayDeps(), opts);
  }

  async resolveSiblingOverlayDepDirs(opts: {
    sessionId: string;
    workspaceDir: string;
    session: Pick<SessionInfo, "remoteUrl" | "kind">;
  }): Promise<{ depDir: string; volumeName: string }[]> {
    return resolveSiblingOverlayDepDirsFn(this.overlayDeps(), {
      ...opts,
      provisioned: this.provisionedOverlayDepDirs(opts.sessionId),
    });
  }

  preparePnpmStore(opts: {
    sessionId: string;
    workspaceDir: string;
    session: Pick<SessionInfo, "remoteUrl" | "kind">;
  }): string | undefined {
    return preparePnpmStoreFn(this.overlayDeps(), opts);
  }

  // Leave containers alive for adoption after an orchestrator update.
  async dispose(): Promise<void> {
    if (this._disposed) return;
    this._disposed = true;
    this.stopHealthMonitor();
    this.stopOriginIndexLoop();
    this.removeAllListeners();
  }
}
