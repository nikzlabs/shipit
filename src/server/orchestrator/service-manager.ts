import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import type Docker from "dockerode";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { ComposeConfig } from "../shared/shipit-config.js";
import type { ComposeServiceOriginView } from "../shared/types/ws-server-messages/service.js";
import { killChild } from "../shared/kill-child.js";
import { tailLines, truncateTerminalBuffer } from "./terminal-buffer.js";
import type { LogStore } from "./log-store.js";
import {
  ALLOWED_DEVICE,
  classifyComposeFailure,
  composeBuildModel,
  ComposeValidationError,
  declaresHome,
  dockerDesktopRefusal,
  extractContainerPort,
  generateComposeOverride,
  mountProjectFileCopies,
  normalizedUser,
  parseComposeContent,
  pluginStubModel,
  resolvedPersistUse,
  requestsGpu,
  requestsKvm,
  rewriteResolvedModel,
  serializeComposeModel,
  unescapeComposeDollars,
  validateResolvedModel,
  writeRootOnlyFile,
  DEFAULT_STOP_GRACE_PERIOD_MS,
  type ComposeFailure,
  type ComposeOverrideOptions,
  type ComposeParseOptions,
  type ComposeService,
  type ComposeServiceOrigin,
  type DockerSocketGrant,
  type OverlayDepDirVolume,
  type PersistVolume,
  type ProjectFileCopy,
  type SnapshotRewrite,
} from "./compose-generator.js";
import { preparePersistDir } from "./compose-persist.js";
import { noGpuWhy, type SessionGpu } from "./session-gpu.js";
import { toComposeService, type PluginComposeService } from "./plugin-compose.js";
import { PLUGIN_PORT_ENV } from "../shared/plugin-contract.js";
import { pluginServiceMcpServers } from "./service-mcp.js";
import type { ServiceMcpServer } from "../shared/types/mcp-types.js";
import {
  COMPOSE_OVERRIDE_FILE,
  composeStateDirForWorkspace,
  SESSION_SCRATCH_SUBDIR,
  sessionScratchDirForWorkspace,
  sessionStateDirForWorkspace,
} from "./session-state-dir.js";
import { ComposeHelperError, ConfinedCompose, type ConfinedComposeApi } from "./compose-helper.js";
import { shipitImages } from "./reserved-images.js";
import { buildsOneOf, findBuilders, isolateSessionImages, type PublicImageUse, type SessionImageContext } from "./compose-images.js";
import type { SessionImages } from "./session-images.js";
import { ComposeStartRecord } from "./compose-start-record.js";
import {
  startClosure,
  takeServiceNamespaces,
  type ServiceNamespaceLease,
  type ServiceNamespaceSpec,
} from "./compose-netns-holder.js";
import { composeProjectName } from "./compose-stack-reaper.js";
import { stackLabelFilters } from "./stack-label.js";
import {
  ServiceSecretsResolver,
  type SecretsStatusInternalSnapshot,
  type DockerSecretsConfig,
} from "./service-secrets-resolver.js";
import type { PluginCredentialDeclaration } from "../shared/plugin-credentials.js";
import type { EgressPolicy } from "./egress-firewall-install.js";
import { ServicePoller, type ListedExit, type PollerContainer, type ServiceExit } from "./service-poller.js";
import { notePreviewRelayChange } from "./preview-relay-hooks.js";
import {
  connectContainerViaApi,
  inspectContainerViaApi,
  listProjectContainers,
} from "./compose-container-listing.js";
import { ServiceRetryManager } from "./service-retry-manager.js";
import { serializeStackOp } from "./stack-op-queue.js";
import { markStackUp, forgetStackUp } from "./preview-timing.js";
import { removeSessionServiceEnvDir, removeSessionSecretsDir } from "./secret-resolver.js";
import {
  ComposeCli,
  composeSpawnEnv,
  type ComposeBuild,
  type ComposeRunner,
  type ComposeQuery,
  type ComposeOutputSink,
  type ComposeStartModel,
} from "./compose-cli.js";

export type {
  SecretsStatusSnapshot,
  SecretsStatusInternalSnapshot,
} from "./service-secrets-resolver.js";

export type { ComposeRunner, ComposeQuery, ComposeOutputSink } from "./compose-cli.js";

export type ServiceStatus = "stopped" | "starting" | "running" | "error";

export interface ManagedService {
  name: string;
  /** Container port, also used in the preview subdomain. */
  port?: number;
  preview: "auto" | "manual";
  status: ServiceStatus;
  error?: string;
  origin?: ComposeServiceOrigin;
  /** Defaults to true for auto-preview services. */
  dependsOnInstall: boolean;
  stopGracePeriodMs?: number;
  containerIp?: string;
  /** Direct agent URL; a starting container can have an address before it is ready. */
  url?: string;
}

type PortHolder = Pick<ManagedService, "name" | "origin">;

export function originView(origin: ComposeServiceOrigin): ComposeServiceOriginView {
  return { kind: "plugin", repo: origin.repo, alias: origin.alias, plugin: origin.plugin };
}

/** How a stack's services were started: containment flags, and what the containment installs. */
export interface EgressContainment {
  isolated: boolean;
  dns: boolean;
  proxy: boolean;
  policy: EgressPolicy;
}

/** Whether services started under `a` must stop, and their network be reset, to run under `b`. */
export function egressContainmentDiffers(a: EgressContainment, b: EgressContainment): boolean {
  const contained = (c: EgressContainment) => c.isolated && c.policy === "contained";
  return a.isolated !== b.isolated || a.dns !== b.dns || a.proxy !== b.proxy
    || contained(a) !== contained(b);
}

export const INSTALL_FAILED_GATE_MESSAGE =
  "agent.install failed — dependent service not started";

export const COMPOSE_LOG_PREFIX = "[compose] ";

export const MAX_COMPOSE_LOG_LINE = 8_000;

export const PLUGIN_PORT_PROBE_DELAY_MS = 45_000;

// Retry because a running container may still be installing before it binds a port.
export const PLUGIN_PORT_PROBE_ATTEMPTS = 8;

export const PLUGIN_PORT_PROBE_TIMEOUT_MS = 2_000;

function tcpAccepts(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const settle = (accepted: boolean): void => {
      socket.destroy();
      resolve(accepted);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => settle(true));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
  });
}

export const NETWORK_JOIN_TIMEOUT_MS = 30_000;

// Independent of the poll loop, which can fail while a service remains "starting".
export const STARTING_WATCHDOG_MS = 120_000;

// Added to each service's declared stop grace period, not a fixed total timeout.
export const GATED_TEARDOWN_GRACE_MARGIN_MS = 60_000;

export const GATE_WATCHDOG_SETTLE_MS = 60_000;

// Long enough that a follower failing immediately cannot spin, short enough to keep logs flowing.
export const LOG_FOLLOWER_REARM_MS = 2_000;

// A follower that never attaches must not leave a timer running on an idle session.
export const MAX_LOG_FOLLOWER_REARMS = 5;

/** A timeout stops waiting without cancelling work; rejections still propagate. */
async function settleOrTimeout(work: Promise<void>, ms: number): Promise<"settled" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = async (): Promise<"settled"> => {
    await work;
    return "settled";
  };
  const expire = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([settle(), expire]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const STARTING_TIMEOUT_MESSAGE =
  `Stuck in "starting" for over ${Math.round(STARTING_WATCHDOG_MS / 1000)}s with no compose up ` +
  "in flight — readiness was never confirmed. The service may in fact be running, or its " +
  "container may be stuck in a restart loop: check `shipit service logs <name>`, then restart " +
  "the service to re-probe.";

// Bound silence, not total build time; a late successful build can still recover.
export const UP_SILENCE_TIMEOUT_MS = 300_000;

export const UP_STALLED_MESSAGE =
  `\`docker compose up\` has produced no output for over ${Math.round(UP_SILENCE_TIMEOUT_MS / 60_000)} minutes ` +
  "and has not returned — Docker may be unresponsive. The command has not been cancelled, so a build that is " +
  "merely slow will still finish and the service will recover on its own; check `shipit service logs <name>` " +
  "for build output, or restart the service to retry.";

/** Rejects on timeout without cancelling the underlying work. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export interface ServiceManagerOptions {
  sessionId: string;
  workspaceDir: string;
  composeConfig: ComposeConfig;
  composeRunner?: ComposeRunner;
  composeQuery?: ComposeQuery;
  /** Opens a topology-change bracket and returns its closing callback. */
  onTopologyChange?: () => () => void;
  /** See `ComposeCliOptions.releaseAgentAddress`. */
  releaseAgentAddress?: (networkName: string) => () => void;
  /**
   * A periodic per-session poll, which production does not use: service state is driven by Docker
   * events and a host-wide backstop instead (docs/332). Default 0, meaning no timer.
   */
  pollIntervalMs?: number;
  /** Enables the Engine API source for listings, in place of spawning `docker compose ps`. */
  docker?: Docker;
  gateWatchdogSettleMs?: number;
  workspaceVolume?: string;
  workspaceSubpath?: string;
  /** Daemon-side path of the workspace, which roots the volume its subdirectory mounts use. */
  resolveWorkspaceDevice?: () => Promise<string>;
  /** The daemon is Docker Desktop, which cannot use those daemon-side paths (`dockerDesktopCheck`). */
  isDockerDesktop?: () => Promise<boolean>;
  stackName?: string;
  /** No project compose file is declared; missing declared files still fail. */
  noProjectCompose?: boolean;
  /** Server-authoritative: the ops template's proxy may mount the socket read-only without the grant. */
  opsSession?: boolean;
  /** Read at each parse (docs/318 req 8); absent means not granted. */
  dockerSocketGrant?: () => DockerSocketGrant;
  /**
   * The agent container's GPU state, awaited at a start whose services ask for a GPU, since Compose
   * can start before the container decides it (docs/325-session-gpu-access req 3).
   */
  sessionGpu?: () => Promise<SessionGpu | undefined>;
  /** `networkExpected` is false for a join that follows no `up`: the network can be absent. */
  networkJoinFn?: (networkName: string, opts: { networkExpected: boolean }) => Promise<void>;
  /** Queues the removal of the session network after a `down`; not awaited (docs/091). */
  networkReleaseFn?: () => void;
  /** Whether a ServiceManager is registered for the session; read inside the stack queue (docs/091). */
  stackOwnedFn?: () => boolean;
  networkHealFn?: (networkName: string) => Promise<void>;
  containServicesFn?: (serviceNames: string[]) => Promise<void>;
  /** Resolves once no containment pass of this session, which pauses services, is running (#3419). */
  containmentSettledFn?: () => Promise<void>;
  /** What `containServicesFn` installs; omitted means contained. */
  firewallPolicy?: EgressPolicy;
  /** Use the containment sidecar's loopback DNS upstream. */
  containServiceDns?: boolean;
  containServiceProxy?: boolean;
  /**
   * Contained network namespaces, by service, made before `up` so that a service has its network
   * from its first instruction (docs/263-compose-service-egress req 2). Used while `containServicesFn` is set.
   */
  ensureNamespacesFn?: (
    specs: readonly ServiceNamespaceSpec[],
    serviceNames: string[],
  ) => Promise<ServiceNamespaceLease>;
  releaseNamespacesFn?: () => Promise<void>;
  prepareContainedStartFn?: (serviceNames: string[]) => Promise<void>;
  ensureSessionNetworkModeFn?: (internal: boolean) => Promise<void>;
  secretsLoader?: () => Promise<Record<string, string>>;
  accountAgentEnvLoader?: () => Record<string, string>;
  pluginCredentialsLoader?: () => PluginCredentialDeclaration[];
  dockerSecretsConfig?: DockerSecretsConfig;
  /** Must resolve outside the agent-readable workspace. */
  serviceEnvDir: string;
  overlayDepDirs?: OverlayDepDirVolume[];
  logStore?: LogStore;
  /** Maps the session's /persist directory to the daemon's path for it; identity when absent. */
  persistDevicePath?: (hostPath: string) => Promise<string>;
  /**
   * Runs the Compose commands that read project files, confined to this session
   * (docs/318-compose-remaining-escapes, Mechanism 1).
   */
  confinedCompose?: ConfinedComposeApi;
  /** Keeps this session's images apart from other sessions' (docs/352-session-image-isolation). */
  sessionImages?: SessionImages;
}

export interface ServiceManagerEvents {
  service_status: [service: ManagedService];
  service_log: [serviceName: string, text: string];
  stack_ready: [];
  stack_error: [error: Error];
  secrets_status: [snapshot: SecretsStatusInternalSnapshot];
}

/** One start's build output, until its containers are up. A failed start keeps it. */
interface StartOutput {
  marker: string;
  text: string;
  ended: boolean;
}

/** A `stop()` ran after the start began. The start ends without `up`, and reports nothing. */
class StartOvertakenByStop extends Error {}

const PAUSED_CONTAINER_START = "cannot start a paused container";
/** A hung containment pass must not hold a start forever; the retry runs after this either way. */
export const CONTAINMENT_SETTLE_TIMEOUT_MS = 120_000;

export class ServiceManager extends EventEmitter<ServiceManagerEvents> {
  private readonly sessionId: string;
  private readonly workspaceDir: string;
  private composeConfig: ComposeConfig;

  private static readonly MAX_LOG_BUFFER = 80_000;
  private static readonly MAX_LOG_SNAPSHOT = 500_000;

  private services = new Map<string, ManagedService>();
  private logProcesses = new Map<string, ChildProcess>();
  private logBuffers = new Map<string, string>();
  private startOutput = new Map<string, StartOutput>();
  private followerSince = new Map<string, string>();
  private followerRearmTimers = new Map<string, NodeJS.Timeout>();
  private followerRearmAttempts = new Map<string, number>();
  private readonly logStore?: LogStore;
  private readonly gateWatchdogSettleMs: number;
  private _started = false;
  private readonly compose: ComposeCli;
  private readonly workspaceVolume?: string;
  private readonly workspaceSubpath?: string;
  private readonly resolveWorkspaceDevice?: () => Promise<string>;
  private readonly isDockerDesktop?: () => Promise<boolean>;
  private overlayDepDirs: OverlayDepDirVolume[];
  private pluginServices: PluginComposeService[] = [];
  // The project parse the service-env files were last written for.
  private _syncedProjectServices: string | null = null;
  /** Kept apart from `services`, which a reconcile empties while the stack runs on. */
  private webrtcMarks: string[] = [];
  private readonly pendingNotes = new Map<string, string>();
  // Preserve start()'s admission decision for every later start.
  private _overrideAdmittedPlugins: PluginComposeService[] = [];
  private pendingPortRefusals: { service: string; message: string }[] = [];
  private portRefusals = new Map<string, string>();
  private portProbeTimers = new Map<string, NodeJS.Timeout>();
  // Both success and exhausted retries settle the probe; this is not a health check.
  private portProbeSettled = new Set<string>();
  private readonly stackName?: string;
  private readonly opsSession: boolean;
  private readonly dockerSocketGrant: () => DockerSocketGrant;
  private readonly sessionGpu: () => Promise<SessionGpu | undefined>;
  // The services the last snapshot started without the GPU they asked for, with why.
  private gpuRemovals = new Map<string, string>();
  private noProjectCompose: boolean;
  private readonly networkJoinFn?: (networkName: string, opts: { networkExpected: boolean }) => Promise<void>;
  private readonly networkReleaseFn?: () => void;
  private readonly stackOwnedFn?: () => boolean;
  private readonly networkHealFn?: (networkName: string) => Promise<void>;
  private containServicesFn?: (serviceNames: string[]) => Promise<void>;
  private readonly containmentSettledFn?: () => Promise<void>;
  private firewallPolicy: EgressPolicy;
  private containServiceDns: boolean;
  private containServiceProxy: boolean;
  private readonly ensureSessionNetworkModeFn?: (internal: boolean) => Promise<void>;
  private prepareContainedStartFn?: (serviceNames: string[]) => Promise<void>;
  private readonly ensureNamespacesFn?: ServiceManagerOptions["ensureNamespacesFn"];
  private readonly releaseNamespacesFn?: () => Promise<void>;
  private readonly serviceEnvDir: string;
  private readonly stateDir: string;
  private readonly composeStateDir: string;
  private readonly secretsInternalDir?: string;
  private readonly persistDevicePath: (hostPath: string) => Promise<string>;
  private readonly confined: ConfinedComposeApi;
  private readonly sessionImages?: SessionImages;
  private readonly startRecord: ComposeStartRecord;
  private legacyOverrideRemoved = false;

  private readonly secrets: ServiceSecretsResolver;
  private readonly poller: ServicePoller;
  private readonly retry: ServiceRetryManager;

  private _startupComplete = false;
  startError: string | null = null;
  // Last parse/validation failure, separate from failures to run the stack.
  private _projectComposeFailure: ComposeFailure | null = null;
  private _disposed = false;

  // `start()` clears `_disposed`, so a start reads this count to learn that a stop overtook it.
  private _stops = 0;

  private readonly upsRunning = new Set<Promise<void>>();

  private _installRunning = false;

  private _installFailed = false;

  /** Check before skipping an install bracket: only a new bracket clears a failed gate. */
  get installGateFailed(): boolean {
    return this._installFailed;
  }

  // Polling and exit handling defer to the gate for these services.
  private gatedServices = new Set<string>();

  // Held services that an `up` started anyway: a failed install does not take them back.
  private startedPastGate = new Set<string>();

  private postGateServices = new Set<string>();

  // Count overlapping starts so one completion cannot remove another's poll exemption.
  private upInFlight = new Map<string, number>();

  private upLastOutputAt = new Map<string, number>();

  // Non-rejecting settlements let a stop follow every overlapping start.
  private upSettled = new Map<string, Set<Promise<void>>>();

  private stoppedByUser = new Set<string>();
  // Stopped services that a later `up` can bring back as a dependency: seen running, they are not stopped any more.
  private revivable = new Set<string>();
  private userStopCounts = new Map<string, number>();

  /** The start that last ran each service that has a `pre_stop` hook. */
  private readonly preStopHooks = new Map<string, string>();

  /** The exits, since the last start, of a container that Docker restarts by its policy. */
  private readonly policyExits = new Map<string, { containerId?: string; count: number; last: string }>();

  private readonly startingWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();

  private _gatedTeardown: Promise<void> | null = null;

  // An older teardown must not release a newer install gate.
  private _gateGeneration = 0;
  private _gatedTeardownGeneration = 0;

  private _gateHeldSince: number | null = null;

  // Releases clear _gatedTeardown before awaiting it; count all overlapping waits for the watchdog.
  private _gateReleasesInFlight = 0;

  private _gateWedgedSince: number | null = null;

  constructor(opts: ServiceManagerOptions) {
    super();
    this.sessionId = opts.sessionId;
    this.workspaceDir = opts.workspaceDir;
    this.composeConfig = opts.composeConfig;
    this.stateDir = sessionStateDirForWorkspace(opts.workspaceDir);
    this.composeStateDir = composeStateDirForWorkspace(opts.workspaceDir);
    this.confined = opts.confinedCompose ?? new ConfinedCompose({
      sessionId: opts.sessionId,
      workspaceDir: opts.workspaceDir,
      ...(opts.workspaceVolume ? { workspaceVolume: opts.workspaceVolume } : {}),
      daemonPath: (p) => Promise.resolve(p),
      ...(opts.stackName ? { stackName: opts.stackName } : {}),
    });
    this.sessionImages = opts.sessionImages;
    this.startRecord = new ComposeStartRecord(this.composeStateDir);
    this.compose = new ComposeCli({
      sessionId: opts.sessionId,
      workspaceDir: opts.workspaceDir,
      confined: this.confined,
      composeStateDir: this.composeStateDir,
      ...(opts.composeRunner ? { composeRunner: opts.composeRunner } : {}),
      ...(opts.composeQuery ? { composeQuery: opts.composeQuery } : {}),
      ...(opts.onTopologyChange ? { onTopologyChange: opts.onTopologyChange } : {}),
      ...(opts.releaseAgentAddress ? { releaseAgentAddress: opts.releaseAgentAddress } : {}),
      rejoinSessionNetwork: () => this.joinSessionNetwork(),
    });
    this.workspaceVolume = opts.workspaceVolume;
    this.workspaceSubpath = opts.workspaceSubpath;
    this.resolveWorkspaceDevice = opts.resolveWorkspaceDevice;
    this.isDockerDesktop = opts.isDockerDesktop;
    this.overlayDepDirs = opts.overlayDepDirs ?? [];
    this.stackName = opts.stackName;
    this.opsSession = opts.opsSession ?? false;
    this.dockerSocketGrant = opts.dockerSocketGrant ?? (() => "not_granted");
    this.sessionGpu = opts.sessionGpu ?? (() => Promise.resolve(undefined));
    this.noProjectCompose = opts.noProjectCompose ?? false;
    this.networkJoinFn = opts.networkJoinFn;
    this.networkReleaseFn = opts.networkReleaseFn;
    this.stackOwnedFn = opts.stackOwnedFn;
    this.networkHealFn = opts.networkHealFn;
    this.containServicesFn = opts.containServicesFn;
    this.containmentSettledFn = opts.containmentSettledFn;
    this.firewallPolicy = opts.firewallPolicy ?? "contained";
    this.containServiceDns = opts.containServiceDns ?? false;
    this.containServiceProxy = opts.containServiceProxy ?? false;
    this.ensureSessionNetworkModeFn = opts.ensureSessionNetworkModeFn;
    this.prepareContainedStartFn = opts.prepareContainedStartFn;
    this.ensureNamespacesFn = opts.ensureNamespacesFn;
    this.releaseNamespacesFn = opts.releaseNamespacesFn;
    this.serviceEnvDir = opts.serviceEnvDir;
    this.secretsInternalDir = opts.dockerSecretsConfig?.internalDir;
    this.persistDevicePath = opts.persistDevicePath ?? ((hostPath) => Promise.resolve(hostPath));
    this.logStore = opts.logStore;
    this.gateWatchdogSettleMs = opts.gateWatchdogSettleMs ?? GATE_WATCHDOG_SETTLE_MS;

    this.secrets = new ServiceSecretsResolver({
      sessionId: opts.sessionId,
      workspaceDir: opts.workspaceDir,
      ...(opts.secretsLoader ? { secretsLoader: opts.secretsLoader } : {}),
      ...(opts.accountAgentEnvLoader ? { accountAgentEnvLoader: opts.accountAgentEnvLoader } : {}),
      ...(opts.pluginCredentialsLoader ? { pluginCredentialsLoader: opts.pluginCredentialsLoader } : {}),
      ...(opts.dockerSecretsConfig ? { dockerSecretsConfig: opts.dockerSecretsConfig } : {}),
      serviceEnvDir: opts.serviceEnvDir,
      onSnapshot: (snapshot) => this.emit("secrets_status", snapshot),
      onServiceWarning: (serviceName, text) => this.appendShipitLog(serviceName, text),
    });

    this.retry = new ServiceRetryManager({
      sessionId: opts.sessionId,
      isDisposed: () => this._disposed,
      updateServiceStatus: (name, status, error) =>
        this.updateServiceStatus(name, status, error),
      runRetryNow: (name) => this.runRetryNow(name),
    });

    const stackFilters = stackLabelFilters(opts.stackName);
    this.poller = new ServicePoller({
      sessionId: opts.sessionId,
      workspaceDir: opts.workspaceDir,
      queryCwd: () => this.compose.modelFreeDir(),
      composeQuery: this.compose.query,
      pollIntervalMs: opts.pollIntervalMs ?? 0,
      composeArgs: (...extra) => this.compose.modelFreeArgs(...extra),
      ...(opts.docker
        ? {
            listContainers: listProjectContainers(
              opts.docker,
              composeProjectName(opts.sessionId),
              stackFilters,
            ),
            inspectContainer: inspectContainerViaApi(opts.docker),
            repairNetwork: connectContainerViaApi(opts.docker, opts.onTopologyChange),
          }
        : {}),
      isGated: (name) => this.gatedServices.has(name),
      getService: (name) => this.services.get(name),
      listServices: () => [...this.services.values()],
      isStartInFlight: (name) => this.upInFlight.has(name),
      setContainerIp: (name, ip) => {
        const svc = this.services.get(name);
        if (!svc) return;
        if (ip) svc.containerIp = ip;
        else delete svc.containerIp;
      },
      updateServiceStatus: (name, status, error) =>
        this.updateServiceStatus(name, status, error),
      onRunning: (name) => {
        // Check every poll: the old follower can exit after the running transition.
        this.ensureLogFollower(name);
        if (this.revivable.delete(name)) this.stoppedByUser.delete(name);
        this.retry.clearRetryState(name);
        // Require stable uptime before retiring recovery budgets, so flapping still reaches a cap.
        if (this.postGateServices.has(name)) {
          this.retry.armPostGateStableClear(name, () => {
            this.postGateServices.delete(name);
          });
        }
        this.retry.armOomStableResetIfNeeded(name);
        this.armPluginPortProbe(name);
      },
      onLeftRunning: (name) => {
        this.retry.cancelOomStableTimer(name);
        this.retry.cancelPostGateStableTimer(name);
        this.cancelPluginPortProbe(name);
      },
      onExitedCleanly: (name) => {
        this.retry.clearRetryState(name);
        this.retry.clearOomBudget(name);
        this.policyExits.delete(name);
      },
      onExitedWithError: (name, exitCode, oomKilled, listed) => {
        this.handleNonZeroExit(name, exitCode, oomKilled, listed);
      },
      takePolicyExit: (name, exit) => this.takePolicyExit(name, exit),
      restartNote: (name, ref, state) => this.restartNote(name, ref, state),
      isStoppedByUser: (name) => this.isStoppedByUser(name),
      // The network heal used to run here, on every tick. Docker `network` events drive it now
      // (docs/332), so a healthy refresh costs no network inspect per session.
      afterPoll: () => {
        this.checkInstallGateLiveness();
        this.armGateWatchdog();
      },
    });
  }

  /**
   * Reconcile this project against Docker: the entry point for a routed Docker event, the host-wide
   * backstop and the resync after the event stream reconnects (docs/332).
   */
  async refreshServices(listed?: PollerContainer[], takenAt?: number): Promise<void> {
    if (this._disposed) return;
    await this.poller.pollOnce(listed, takenAt);
  }

  /**
   * The host-wide listing failed, so this stack's state could not be confirmed. Reported rather
   * than relisted per session: the docker-unreachable grace still has to start, but a hundred
   * sessions each repeating a listing that can hang to its own timeout would take the better part
   * of an hour to reach the last of them (docs/332).
   */
  noteListingFailed(): void {
    if (this._disposed) return;
    this.poller.noteListingFailed();
  }

  /** A service container's exit, as the Docker event reported it (docs/332). */
  applyServiceExit(serviceName: string, info: ServiceExit): void {
    if (this._disposed) return;
    this.poller.applyServiceExit(serviceName, info);
  }

  /** The services the project marks as its WebRTC media servers (docs/352-preview-webrtc). */
  webrtcServices(): string[] {
    return this._disposed ? [] : this.webrtcMarks;
  }

  // At once: what loses the mark must not wait for the rest of a start, which can fail.
  private setWebrtcMarks(services: readonly ComposeService[]): void {
    const marks = services.filter((svc) => svc.webrtc).map((svc) => svc.name);
    if (marks.join("\n") === this.webrtcMarks.join("\n")) return;
    this.webrtcMarks = marks;
    notePreviewRelayChange();
  }

  /** A line of ShipIt's own in a service's log, once its follower has decided what to replay. */
  noteForService(name: string, text: string): void {
    if (this._disposed) return;
    if (this.logProcesses.has(name)) this.appendShipitLog(name, text);
    else this.pendingNotes.set(name, text);
  }

  /** The agent's attachment to the session network, after a network event touched it. */
  async healNetwork(): Promise<void> {
    if (this._disposed || !this.networkHealFn) return;
    const networkName = `shipit-session-${this.sessionId}`;
    try {
      await this.networkHealFn(networkName);
    } catch (err) {
      console.warn(`[compose:${this.sessionId}] network heal failed:`, (err as Error).message);
    }
  }

  /** Returns true when the caller must reconcile to apply changed mounts. */
  setOverlayDepDirs(overlayDepDirs: OverlayDepDirVolume[]): boolean {
    const changed = JSON.stringify(this.overlayDepDirs) !== JSON.stringify(overlayDepDirs);
    this.overlayDepDirs = overlayDepDirs;
    return changed;
  }

  /** Returns true when the caller must reconcile to apply changed services. */
  setPluginServices(services: PluginComposeService[]): boolean {
    const changed = JSON.stringify(this.pluginServices) !== JSON.stringify(services);
    this.pluginServices = services;
    return changed;
  }

  /** docs/327 — the MCP servers the resolved plugin services carry. */
  pluginMcpServers(): ServiceMcpServer[] {
    return pluginServiceMcpServers(this.pluginServices);
  }

  get composeFilePath(): string {
    return this.composeConfig.file;
  }

  // Warm adoption must reconcile because claiming the workspace can change its stack definition.
  preStartedWarm = false;

  updateEgressContainment(
    containServicesFn: ((serviceNames: string[]) => Promise<void>) | undefined,
    containServiceDns: boolean,
    containServiceProxy: boolean,
    prepareContainedStartFn?: (serviceNames: string[]) => Promise<void>,
    firewallPolicy: EgressPolicy = "contained",
  ): boolean {
    const before = this.egressContainment();
    this.containServicesFn = containServicesFn;
    this.firewallPolicy = firewallPolicy;
    this.containServiceDns = containServiceDns;
    this.containServiceProxy = containServiceProxy;
    this.prepareContainedStartFn = prepareContainedStartFn;
    return egressContainmentDiffers(before, this.egressContainment());
  }

  egressContainment(): EgressContainment {
    return {
      isolated: Boolean(this.containServicesFn),
      dns: this.containServiceDns,
      proxy: this.containServiceProxy,
      policy: this.firewallPolicy,
    };
  }

  private egressContained(): boolean {
    return Boolean(this.containServicesFn) && this.firewallPolicy === "contained";
  }

  private isStoppedByUser(name: string): boolean {
    return this.stoppedByUser.has(name) && !this.revivable.has(name);
  }

  private takePolicyExit(name: string, exit: ServiceExit): boolean {
    if (this.isStoppedByUser(name)) return false;
    // It has run since the Stop, if too briefly for a listing to see.
    if (this.revivable.delete(name)) this.stoppedByUser.delete(name);
    // One can wait from before an edit gave the service its policy.
    this.retry.clearRetryState(name);
    const seen = this.policyExits.get(name);
    this.policyExits.set(name, {
      containerId: exit.containerId,
      count: (seen?.containerId === exit.containerId ? seen?.count ?? 0 : 0) + 1,
      last: describeExit(exit.exitCode, exit.oomKilled).replace("Exited", "exited"),
    });
    return true;
  }

  private restartNote(name: string, ref: string, state: "running" | "restarting"): string | undefined {
    const seen = this.policyExits.get(name);
    if (seen?.containerId !== ref) return undefined;
    const done = seen.count === 1 ? "Restarted once by its restart policy" : `Restarted ${seen.count} times by its restart policy`;
    return `${state === "running" ? done : `Restarting by its restart policy (restart ${seen.count})`}. Last: ${seen.last}.`;
  }

  private handleNonZeroExit(name: string, exitCode: number, oomKilled?: boolean, listed?: ListedExit): void {
    const svc = this.services.get(name);
    if (!svc) return;

    if (this.stoppedByUser.has(name)) {
      // Our stop can exit non-zero; also correct a running status written by a racing poll.
      // Requirement 3 outranks staying quiet.
      if (svc.status !== "stopped") this.updateServiceStatus(name, "stopped");
      return;
    }

    if (this.gatedServices.has(name)) {
      return;
    }

    if (listed?.restarts) {
      // Docker has given up, and ShipIt's retries would go past the limit that the project set.
      const seen = this.policyExits.get(name);
      const restarts = seen?.containerId === listed.ref ? seen.count - 1 : 0;
      const after = restarts > 0 ? `, after ${restarts} restart${restarts === 1 ? "" : "s"} by its restart policy` : "";
      this.updateServiceStatus(name, "error", listed.failure ?? `${describeExit(exitCode, oomKilled)}${after}`);
      return;
    }

    if (this._installRunning && svc.preview === "auto") {
      this.retry.scheduleRetryWhileInstalling(name, exitCode);
      return;
    }

    if (exitCode === 137 && oomKilled === true && svc.preview === "auto") {
      // Exit 137 alone is SIGKILL; our own teardown can cause it without an OOM.
      this.retry.scheduleOomRetry(name);
      return;
    }

    if (this.postGateServices.has(name) && svc.preview === "auto") {
      if (this.retry.schedulePostGateRetry(name)) return;
      this.postGateServices.delete(name);
    }

    this.updateServiceStatus(name, "error", listed?.failure ?? describeExit(exitCode, oomKilled));
  }

  setSecretsLoader(loader: () => Promise<Record<string, string>>): void {
    this.secrets.setSecretsLoader(loader);
  }

  /** Returns false for an unchanged state; that caller did not open a new bracket. */
  setInstallRunning(running: boolean, opts: { failed?: boolean } = {}): boolean {
    if (this._installRunning === running) return false;
    const wasRunning = this._installRunning;
    this._installRunning = running;

    if (!wasRunning && running) {
      this._installFailed = false;
      this.holdGatedServicesForReinstall();
      // A start still in flight can create its container after the teardown has looked for one.
      this.startedPastGate = new Set([...this.gatedServices].filter((name) => this.upSettled.has(name)));
      return true;
    }

    if (wasRunning && !running) {
      this._installFailed = opts.failed ?? false;
      this.releaseInstallGate();
      this.flushPostInstallRetries();
    }
    return true;
  }

  // Keep teardown exits gated and prevent the new start from racing the old stop.
  private releaseInstallGate(): void {
    const teardown = this._gatedTeardown;
    const generation = this._gatedTeardownGeneration;
    this._gatedTeardown = null;

    const open = (): void => {
      if (this._disposed) {
        console.log(
          `[compose:${this.sessionId}] install gate not opened — the manager was disposed while the teardown ran`,
        );
        return;
      }
      if (this._installRunning) {
        console.log(
          `[compose:${this.sessionId}] install gate not opened — a newer install is already running; its completion owns the next open`,
        );
        return;
      }
      if (this._installFailed) {
        this.latchGatedServicesToError();
      } else {
        this.startGatedServices();
      }
    };

    if (!teardown) {
      open();
      return;
    }
    this._gateReleasesInFlight++;
    void (async () => {
      try {
        await teardown;
        if (this._gateGeneration !== generation) {
          console.log(
            `[compose:${this.sessionId}] install gate not opened — this teardown belongs to gate ` +
            `generation ${generation}, superseded by ${this._gateGeneration}`,
          );
          return;
        }
        open();
      } finally {
        this._gateReleasesInFlight--;
      }
    })();
  }

  get installRunning(): boolean {
    return this._installRunning;
  }

  getDeclaredSecretNames(): string[] {
    return this.secrets.getDeclaredNames();
  }

  getMissingSecretsByService(): Record<string, string[]> {
    return this.secrets.getMissingByService();
  }

  getSecretsSnapshot(): SecretsStatusInternalSnapshot {
    return this.secrets.getSnapshot();
  }

  /** An empty snapshot means "nothing declared" only after the first sync. */
  get secretsSynced(): boolean {
    return this.secrets.hasSynced;
  }

  get started(): boolean {
    return this._started;
  }

  getServices(): ManagedService[] {
    return [...this.services.values()].map((svc) =>
      hasLiveAddress(svc)
        ? { ...svc, url: `http://${svc.containerIp}:${svc.port}/` }
        : { ...svc },
    );
  }

  get projectComposeFailure(): ComposeFailure | null {
    return this._projectComposeFailure;
  }

  /** Counts Stop requests for a service; unlike `stoppedByUser`, no start clears it. */
  userStopCount(name: string): number {
    return this.userStopCounts.get(name) ?? 0;
  }

  getService(name: string): ManagedService | undefined {
    return this.services.get(name);
  }

  getContainerIpForPort(port: number): string | undefined {
    return this.resolvePreviewTarget(port)?.containerIp;
  }

  resolvePreviewTarget(port: number): { containerIp: string; port: number } | undefined {
    for (const svc of this.services.values()) {
      if (svc.port === port && svc.containerIp) {
        return { containerIp: svc.containerIp, port };
      }
    }
    return undefined;
  }

  getLogBuffer(name: string): string {
    return this.logBuffers.get(name) ?? "";
  }

  async snapshotLogs(name: string, lines?: number): Promise<string> {
    if (!this.services.has(name)) return "";
    const maxLines = lines !== undefined && Number.isFinite(lines) && lines >= 1
      ? Math.floor(lines)
      : undefined;

    // Prefer persisted history: Docker only retains logs for the current container.
    const channel = `service:${name}`;
    if (this.logStore?.hasChannel(this.sessionId, channel)) {
      const stored = this.withStartOutput(
        name,
        this.logStore.snapshotText(this.sessionId, channel, ServiceManager.MAX_LOG_SNAPSHOT),
      );
      // With no `lines`, the whole retained history is the answer: the Logs drawer reads it.
      return maxLines === undefined ? stored : tailLines(stored, maxLines);
    }

    const tail = String(maxLines ?? 2000);
    const args = this.compose.modelFreeArgs("logs", "--no-log-prefix", "--tail", tail, name);

    return new Promise<string>((resolve) => {
      let settled = false;
      const finish = (val: string) => {
        if (settled) return;
        settled = true;
        const text = this.withStartOutput(name, val) || this.getLogBuffer(name);
        resolve(maxLines === undefined ? text : tailLines(text, maxLines));
      };
      try {
        const proc = spawn("docker", args, {
          cwd: this.compose.modelFreeDir(),
          env: composeSpawnEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        const onData = (chunk: Buffer) => { out += chunk.toString(); };
        proc.stdout?.on("data", onData);
        proc.stderr?.on("data", onData);
        proc.on("error", () => finish(""));
        proc.on("close", () => finish(out));
      } catch {
        finish("");
      }
    });
  }

  private withStartOutput(name: string, history: string): string {
    const output = this.startOutput.get(name);
    const marker = output && !history.includes(output.marker) ? output.marker : "";
    return truncateTerminalBuffer(history + marker + (output?.text ?? ""), ServiceManager.MAX_LOG_SNAPSHOT);
  }

  private warnOnAmbiguousPreviewPorts(): void {
    const claimedBy = new Map<number, PortHolder>();
    for (const svc of this.services.values()) {
      if (svc.port === undefined) continue;
      const first = claimedBy.get(svc.port);
      if (first === undefined) {
        claimedBy.set(svc.port, svc);
        continue;
      }
      const message = `${this.describePortHolder(first)} and ${this.describePortHolder(svc)}`
        + ` both preview on port ${svc.port} — the preview pane can only reach ${first.name} there.`
        + ` Give one of them a different port: ${this.portChangeAdvice(svc)},`
        + ` or ${this.portChangeAdvice(first)}.`;
      this.reportPortConflict(svc.name, message);
    }
  }

  private describePortHolder(svc: PortHolder): string {
    if (!svc.origin) return `this project's own service \`${svc.name}\` (\`${this.composeConfig.file}\`)`;
    return `the plugin service \`${svc.name}\` (the \`plugins.use\` entry in \`shipit.yaml\``
      + ` whose alias is \`${svc.origin.alias}\`)`;
  }

  private portChangeAdvice(svc: PortHolder): string {
    if (!svc.origin) return `give \`${svc.name}\` a different port in \`${this.composeConfig.file}\``;
    return `change \`port:\` for \`${svc.origin.sourceName}\` under the \`plugins.use\` entry`
      + ` in \`shipit.yaml\` whose alias is \`${svc.origin.alias}\``;
  }

  // Keep refused services visible as manual/error rows, but exclude them from the override.
  private refusePluginPortCollision(svc: PluginComposeService, projectService: string): void {
    const origin: ComposeServiceOrigin = {
      kind: "plugin",
      repo: svc.repo,
      alias: svc.alias,
      plugin: svc.plugin,
      sourceName: svc.sourceName,
      self: svc.self,
    };
    const occupant: PortHolder = { name: projectService };
    const message = `${svc.name} is given port ${svc.port}. That port is already served by `
      + `${this.describePortHolder(occupant)}. Two services cannot preview on one port, so `
      + `${svc.name} was not started. Either ${this.portChangeAdvice({ name: svc.name, origin })}, `
      + `or ${this.portChangeAdvice(occupant)}.`;
    // Followers clear their ring buffers on attachment, so report these afterwards.
    this.pendingPortRefusals.push({ service: svc.name, message });
    this.portRefusals.set(svc.name, message);
    this.services.set(svc.name, {
      name: svc.name,
      preview: "manual",
      status: "error",
      error: message,
      dependsOnInstall: false,
      origin,
    });
  }

  private armPluginPortProbe(name: string, attempt = 1): void {
    const svc = this.services.get(name);
    if (!svc?.origin || svc.port === undefined) return;
    if (this.portProbeSettled.has(name) || this.portProbeTimers.has(name)) return;
    const timer = setTimeout(() => {
      this.portProbeTimers.delete(name);
      void this.probePluginPort(name, attempt);
    }, PLUGIN_PORT_PROBE_DELAY_MS);
    timer.unref();
    this.portProbeTimers.set(name, timer);
  }

  private cancelPluginPortProbe(name: string): void {
    const timer = this.portProbeTimers.get(name);
    if (!timer) return;
    clearTimeout(timer);
    this.portProbeTimers.delete(name);
  }

  private async probePluginPort(name: string, attempt: number): Promise<void> {
    const svc = this.services.get(name);
    if (!svc?.origin || svc.port === undefined || !svc.containerIp) return;
    if (svc.status !== "running" || this.portProbeSettled.has(name)) return;
    // Ignore results for an address replaced while the probe was pending.
    const { containerIp, port } = svc;
    const accepted = await tcpAccepts(containerIp, port, PLUGIN_PORT_PROBE_TIMEOUT_MS);
    if (this._disposed) return;
    const now = this.services.get(name);
    if (now?.containerIp !== containerIp || now.port !== port || now.status !== "running") return;
    if (accepted) {
      this.portProbeSettled.add(name);
      return;
    }
    if (attempt < PLUGIN_PORT_PROBE_ATTEMPTS) {
      this.armPluginPortProbe(name, attempt + 1);
      return;
    }
    this.portProbeSettled.add(name);
    this.reportPortConflict(
      name,
      `${name} is running but nothing is listening on port ${port}, so its preview will be `
      + `empty. That port is this project's to choose and ShipIt passes it to the container as `
      + `${PLUGIN_PORT_ENV}; a plugin whose server binds a port of its own instead will not be `
      + `reachable. Report it to the \`${svc.origin.repo}\` plugin's authors.`,
    );
  }

  // Preserve the actionable refusal instead of replacing it with Compose's "no such service".
  private refusePluginPortStart(name: string): void {
    const reason = this.portRefusals.get(name);
    if (reason) throw new Error(reason);
  }

  private reportPortRefusals(): void {
    const pending = this.pendingPortRefusals;
    this.pendingPortRefusals = [];
    for (const { service, message } of pending) this.reportPortConflict(service, message);
  }

  private reportGpuRemovals(started: string[]): void {
    for (const name of started) {
      const message = this.gpuRemovals.get(name);
      if (message) this.appendShipitLog(name, message);
    }
  }

  private reportPortConflict(service: string, message: string): void {
    console.warn(`[compose:${this.sessionId}] ${message}`);
    this.appendShipitLog(service, message);
  }

  // Persisted, so the line is still there when someone opens the log later.
  private appendShipitLog(service: string, message: string): void {
    const line = `[shipit] ${message}\n`;
    this.logStore?.append(this.sessionId, `service:${service}`, line);
    this.bufferServiceLog(service, line);
  }

  async start(opts: { sweepStaleContainers?: boolean; reconcile?: boolean } = {}): Promise<void> {
    this._disposed = false;
    const stops = this._stops;
    // Invalidate old gate releases before an await lets one act on partially rebuilt state.
    this._gateGeneration++;
    await this.ensureSessionNetworkModeFn?.(Boolean(this.containServicesFn));
    if (opts.sweepStaleContainers ?? true) {
      try {
        await this.compose.killStaleContainers();
      } catch {
        // Best-effort cleanup
      }
    }

    if (this.noProjectCompose) this._projectComposeFailure = null;

    if (this.noProjectCompose) this.setWebrtcMarks([]);
    if (this.noProjectCompose && this.pluginServices.length === 0) {
      console.log(`[compose:${this.sessionId}] no project compose file and no plugin services — nothing to start`);
      this.stoppedByUser.clear();
      this.startedPastGate.clear();
      if (opts.reconcile) await this.removeOrphans([]);
      this._startupComplete = true;
      return;
    }

    const parsedServices = this.noProjectCompose ? [] : await this.readProjectCompose();

    // Judge port collisions against this parse; the service map can still contain old rows.
    this.portRefusals.clear();
    const projectPorts = new Map<number, string>();
    for (const svc of parsedServices) {
      const preview = svc.shipitPreview ?? (svc.ports?.length ? "auto" : "manual");
      const port = svc.ports?.[0] ? extractContainerPort(svc.ports[0]) : undefined;
      if (port !== undefined && !projectPorts.has(port)) projectPorts.set(port, svc.name);
      this.services.set(svc.name, {
        name: svc.name,
        port,
        preview,
        status: "stopped",
        dependsOnInstall: svc.dependsOnInstall ?? (preview === "auto"),
        ...(svc.stopGracePeriodMs !== undefined ? { stopGracePeriodMs: svc.stopGracePeriodMs } : {}),
      });
    }
    const admittedPlugins = this.pluginServices.filter((svc) => {
      const clash = svc.port !== undefined ? projectPorts.get(svc.port) : undefined;
      if (clash === undefined) return true;
      this.refusePluginPortCollision(svc, clash);
      return false;
    });

    // Self plugins use agent.install's tree; external plugin generations are already installed.
    for (const svc of admittedPlugins) {
      this.services.set(svc.name, {
        name: svc.name,
        ...(svc.port !== undefined ? { port: svc.port } : {}),
        preview: svc.preview,
        status: "stopped",
        dependsOnInstall: svc.self,
        origin: {
          kind: "plugin",
          repo: svc.repo,
          alias: svc.alias,
          plugin: svc.plugin,
          sourceName: svc.sourceName,
          self: svc.self,
        },
      });
    }
    await this.syncSecrets(parsedServices, admittedPlugins);
    this._overrideAdmittedPlugins = admittedPlugins;

    for (const name of this.stoppedByUser) {
      if (!opts.reconcile || !this.services.has(name)) this.stoppedByUser.delete(name);
    }
    for (const name of this.startedPastGate) {
      if (!opts.reconcile || !this.services.has(name)) this.startedPastGate.delete(name);
    }
    // Not left to the `up`: a reconcile can have nothing to start, or only plugin services.
    if (opts.reconcile) await this.removeOrphans(this.services.keys());
    const autoServices = [...this.services.values()].filter(s => s.preview === "auto");
    for (const svc of autoServices) {
      if (!this.stoppedByUser.has(svc.name)) this.updateServiceStatus(svc.name, "starting");
    }

    this.gatedServices.clear();
    this.postGateServices.clear();
    this._gatedTeardown = null;
    const gateOpen = !this._installRunning && !this._installFailed;
    const startNow: ManagedService[] = [];
    for (const svc of autoServices) {
      const pastGate = this._installFailed && this.startedPastGate.has(svc.name);
      if (svc.dependsOnInstall && !gateOpen && !pastGate) {
        if (this._installFailed && !this.stoppedByUser.has(svc.name)) {
          this.updateServiceStatus(svc.name, "error", INSTALL_FAILED_GATE_MESSAGE);
        }
        this.gatedServices.add(svc.name);
      } else if (!this.stoppedByUser.has(svc.name)) {
        startNow.push(svc);
      }
    }
    this._gateHeldSince = this.gatedServices.size > 0 && !this._installFailed ? Date.now() : null;
    // The watchdog's clock starts when the gate starts being held, not at the next refresh: a gate
    // holds no containers, so it produces no Docker events of its own to ride (docs/332).
    this.armGateWatchdog();

    try {
      // Compose starts every service when given no names; skip an empty batch.
      const autoNames = startNow.map(s => s.name);
      let upRan = false;
      if (autoNames.length > 0) {
        upRan = await this.withUpInFlight(autoNames, async (start, names) => {
          await this.prepareContainedStartFn?.(names);
          this.armLogFollowerSince(names);
          await this.buildAndUp(start, names);
          markStackUp(this.sessionId, startNow.filter((svc) => names.includes(svc.name)));
          await this.containServicesFn?.([...this.services.keys()]);
        }, { removeOrphans: !opts.reconcile, stops });
      }
      // Also for a start that runs no `up`: every service at the install gate, or none automatic.
      if (stops !== this._stops) {
        // The stop set "stopped" before this start set "starting".
        if (this._disposed) for (const name of this.services.keys()) this.updateServiceStatus(name, "stopped");
        return;
      }
      this._started = true;

      // Still join when no `up` ran: a reconcile keeps the manual services that already run.
      await this.joinSessionNetwork({ networkExpected: upRan });

      await this.poller.pollOnce();

      this._startupComplete = true;
      for (const svc of this.services.values()) {
        this.emit("service_status", { ...svc });
      }

      // Keep followers the poll already attached; replacing them clears their buffers.
      for (const svc of this.services.values()) {
        this.ensureLogFollower(svc.name);
      }
      // Only its own: a manual start can be in its `up`.
      this.disarmLogFollowerSince(autoNames);

      // Persist refusals after followers decide whether to replay the container backlog.
      this.reportPortRefusals();
      this.reportGpuRemovals(autoNames);
      this.warnOnAmbiguousPreviewPorts();

      this.emit("stack_ready");
    } catch (err) {
      this._startupComplete = true;
      const error = err instanceof Error ? err : new Error(String(err));
      for (const svc of startNow) {
        this.updateServiceStatus(svc.name, "error", error.message);
      }
      this.reportPortRefusals();
      this.emit("stack_error", error);
      throw err;
    } finally {
      // Keep polling after a failed start so services can recover their status and address.
      if (!this._disposed) this.poller.start();
    }
  }

  async startService(name: string): Promise<void> {
    const svc = this.services.get(name);
    if (!svc) throw unknownServiceError(name, this._projectComposeFailure);
    this.refusePluginPortStart(name);

    this.retry.resetOomBudget(name);
    this.stoppedByUser.delete(name);
    this.passGate(name);
    this.updateServiceStatus(name, "starting");
    const stops = this._stops;
    try {
      await this.withUpInFlight([name], async (start, names) => {
        await this.prepareContainedStartFn?.(names);
        this.armLogFollowerSince(names);
        await this.buildAndUp(start, names);
        await this.containServicesFn?.([...this.services.keys()]);
      }, { stops });
      // A later Stop owns the result of this start.
      if (stops !== this._stops || this.stoppedByUser.has(name)) return;
      this.attachStartFollower(name);
      this.reportGpuRemovals([name]);
      await this.joinSessionNetwork();
      await this.poller.pollOnce();
    } catch (err) {
      this.updateServiceStatus(name, "error", (err as Error).message);
      throw err;
    }
  }

  async restartService(name: string): Promise<void> {
    const svc = this.services.get(name);
    if (!svc) throw unknownServiceError(name, this._projectComposeFailure);
    this.refusePluginPortStart(name);

    this.retry.resetOomBudget(name);
    this.stoppedByUser.delete(name);
    this.passGate(name);
    this.updateServiceStatus(name, "starting");
    const stops = this._stops;
    try {
      await this.stopContainer(name);
      // A Stop during the shutdown wait has no in-flight up to chase; check before starting one.
      if (this.stoppedByUser.has(name)) return;
      await this.withUpInFlight([name], async (start, names) => {
        await this.prepareContainedStartFn?.(names);
        this.armLogFollowerSince(names);
        await this.buildAndUp(start, names);
        await this.containServicesFn?.([...this.services.keys()]);
      }, { stops });
      if (stops !== this._stops || this.stoppedByUser.has(name)) return;
      this.attachStartFollower(name);
      this.reportGpuRemovals([name]);
      await this.joinSessionNetwork();
      await this.poller.pollOnce();
    } catch (err) {
      this.updateServiceStatus(name, "error", (err as Error).message);
      throw err;
    }
  }

  // Stop now, then stop anything a racing up creates after this call returns.
  async stopService(name: string): Promise<void> {
    const svc = this.services.get(name);
    if (!svc) throw unknownServiceError(name, this._projectComposeFailure);

    this.stoppedByUser.add(name);
    this.revivable.delete(name);
    this.policyExits.delete(name);
    this.userStopCounts.set(name, this.userStopCount(name) + 1);
    this.retry.clearRetryState(name);
    // Capture before awaiting stop; a start that settles during it removes its own entry.
    const pendingUps = [...(this.upSettled.get(name) ?? [])];
    try {
      await this.stopContainer(name);
      // The exit event reports the stop earlier, and a new start can follow it.
      if (this.stoppedByUser.has(name)) this.updateServiceStatus(name, "stopped");
    } catch (err) {
      this.updateServiceStatus(name, "error", (err as Error).message);
      throw err;
    }
    // Do not make Stop wait for a hung build.
    // Each on its own: one that hangs must not hold back the stop after another.
    for (const up of pendingUps) void this.stopAfterPendingUp(name, up);
  }

  private async stopAfterPendingUp(name: string, pendingUp: Promise<void>): Promise<void> {
    await pendingUp;
    if (this._disposed) return;
    if (!this.stoppedByUser.has(name)) return;
    try {
      await this.stopContainer(name);
      if (this.stoppedByUser.has(name)) this.updateServiceStatus(name, "stopped");
    } catch (err) {
      console.warn(
        `[compose:${this.sessionId}] follow-up stop for ${name} failed:`,
        (err as Error).message,
      );
    }
  }

  streamLogs(name: string): () => void {
    const existing = this.logProcesses.get(name);
    if (existing) {
      killChild(existing);
      this.logProcesses.delete(name);
    }

    this.logBuffers.delete(name);

    // Once history is persisted, replay only the gap since up began, or follow new lines.
    const channel = `service:${name}`;
    const seeded = this.logStore?.hasChannel(this.sessionId, channel) ?? false;
    const since = this.followerSince.get(name);
    const window = this.logStore && seeded
      ? (since ? ["--since", since, "--tail", "1000"] : ["--tail", "0"])
      : ["--tail", "1000"];

    const args = this.compose.modelFreeArgs("logs", "-f", ...window, "--no-log-prefix", name);
    let cwd: string;
    try {
      cwd = this.compose.modelFreeDir();
    } catch (err) {
      console.warn(`[compose:${this.sessionId}] log follower for ${name} not started:`, (err as Error).message);
      return () => {};
    }
    const proc = spawn("docker", args, {
      cwd,
      env: composeSpawnEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const handleData = (chunk: Buffer) => {
      const text = chunk.toString();
      this.logStore?.append(this.sessionId, channel, text);
      // A failed build must not stay below the newer lines of a container that still runs.
      if (this.startOutput.get(name)?.ended) this.startOutput.delete(name);
      // Used only now: a follower that ends without output leaves the replay to the next one.
      if (since && this.followerSince.get(name) === since) this.followerSince.delete(name);
      this.bufferServiceLog(name, text);
    };

    // Only container output proves the follower attached, and so restores its re-arm budget. A
    // `docker compose logs` that writes a diagnostic to stderr and exits proves the opposite, and
    // crediting it would make the bound meaningless — one spawn every two seconds, for ever.
    proc.stdout?.on("data", (chunk: Buffer) => {
      this.followerRearmAttempts.delete(name);
      handleData(chunk);
    });
    proc.stderr?.on("data", handleData);

    proc.on("error", (err: Error) => {
      console.warn(`[compose:${this.sessionId}] log follower for ${name} failed to start:`, err.message);
      // Leave the map entry for `close`, which follows a spawn failure and owns the re-arm.
    });

    proc.on("close", () => {
      if (this.logProcesses.get(name) !== proc) return;
      this.logProcesses.delete(name);
      this.scheduleFollowerRearm(name);
    });

    this.logProcesses.set(name, proc);
    const note = this.pendingNotes.get(name);
    this.pendingNotes.delete(name);
    if (note) this.appendShipitLog(name, note);

    return () => {
      killChild(proc);
      this.logProcesses.delete(name);
    };
  }

  private ensureLogFollower(name: string): void {
    if (this.logProcesses.has(name)) return;
    // The budget bounds EVERY attempt, not just the self-armed ones: `onRunning` runs on each
    // reconcile, so a follower that can never attach would otherwise spawn a process on every
    // backstop for ever — periodic per-session process work, which is what docs/332 removes.
    const attempt = (this.followerRearmAttempts.get(name) ?? 0) + 1;
    if (attempt > MAX_LOG_FOLLOWER_REARMS) return;
    this.followerRearmAttempts.set(name, attempt);
    this.streamLogs(name);
  }

  // Without the anchor, a follower that attached during the `up` already printed what the container
  // did; a new one would skip or repeat lines. Not in the re-arm budget: it runs once per start.
  private attachStartFollower(name: string): void {
    if (this._disposed || this.stoppedByUser.has(name)) return;
    if (this.followerSince.has(name) || !this.logProcesses.has(name)) this.streamLogs(name);
  }

  // Millisecond precision avoids replaying the outgoing container's final second of logs.
  private armLogFollowerSince(names: readonly string[]): void {
    const at = new Date().toISOString();
    for (const name of names) {
      this.followerSince.set(name, at);
      // A deliberate start is a new container to follow, so the re-arm budget starts over.
      this.followerRearmAttempts.delete(name);
    }
  }

  // Clear after polling gives replacement followers a chance to claim the anchor.
  private disarmLogFollowerSince(names: readonly string[]): void {
    for (const name of names) this.followerSince.delete(name);
  }

  /** Call before reconcile; returns whether the config changed. */
  updateComposeConfig(next: ComposeConfig, opts: { noProjectCompose?: boolean } = {}): boolean {
    const noProjectCompose = opts.noProjectCompose ?? false;
    const changed =
      next.file !== this.composeConfig.file ||
      next.dockerSocket !== this.composeConfig.dockerSocket ||
      noProjectCompose !== this.noProjectCompose;
    if (!changed) return false;
    this.composeConfig = next;
    this.noProjectCompose = noProjectCompose;
    // The old failure describes a different file or policy; clear it before queued reconciliation.
    this._projectComposeFailure = null;
    return true;
  }

  // Let Compose reconcile changed services; the cold-start sweep would kill healthy previews.
  async reconcile(): Promise<void> {
    this.cancelFollowerRearms();
    for (const [, proc] of this.logProcesses) killChild(proc);
    this.logProcesses.clear();
    this.poller.stop();
    this.retry.cancelAll();
    this.cancelStartingWatchdogs();
    this.cancelPluginPortProbes();
    // Old starts must not exempt same-named services in the new definition indefinitely.
    this.upInFlight.clear();
    this.upLastOutputAt.clear();

    this.services.clear();
    this.logBuffers.clear();
    this._started = false;
    this._startupComplete = false;
    this.startError = null;
    // Preserve projectComposeFailure until a new parse answers; start can fail before parsing.
    await this.start({ sweepStaleContainers: false, reconcile: true });
  }

  /** removeVolumes also deletes isolated secret files; use it only for permanent teardown. */
  async stop(opts: { removeVolumes?: boolean } = {}): Promise<void> {
    this._disposed = true;
    this._stops++;
    this.poller.stop();
    this.retry.cancelAll();
    this.cancelStartingWatchdogs();
    this.cancelPluginPortProbes();
    this.cancelFollowerRearms();
    this.postGateServices.clear();
    this._gatedTeardown = null;
    this._gateHeldSince = null;
    forgetStackUp(this.sessionId);

    for (const [name, proc] of this.logProcesses) {
      killChild(proc);
      this.logProcesses.delete(name);
    }

    await this.stopRunningServices();
    // An `up` that has not ended can create containers after the `down`. No older start adds one
    // to this set now: `buildAndUp` reads the count first.
    const lateUps = [...this.upsRunning];
    try {
      await this.down(opts);
      // The second teardown stops what a late `up` created from the files of that start.
      if (lateUps.length === 0) this.startRecord.clear();
    } catch {
      // Best-effort cleanup
    }
    if (lateUps.length > 0) void this.downAfterLateUps(lateUps, opts);

    if (opts.removeVolumes) {
      removeSessionServiceEnvDir({ rootDir: this.serviceEnvDir, sessionId: this.sessionId });
      fs.rmSync(this.projectFileCopiesDir(), { recursive: true, force: true });
    }

    if (opts.removeVolumes && this.secretsInternalDir) {
      removeSessionSecretsDir({ internalDir: this.secretsInternalDir, sessionId: this.sessionId });
    }

    for (const [name] of this.services) {
      this.updateServiceStatus(name, "stopped");
    }
    this.logBuffers.clear();
    this.startOutput.clear();
    this._started = false;
  }

  private async down(opts: { removeVolumes?: boolean }, compose = this.compose): Promise<void> {
    await this.releaseNamespaces();
    await compose.downModelFree({ removeVolumes: opts.removeVolumes ?? false });
    // `down` exits 0 and leaves a network that has an endpoint Compose does not own, and the
    // orchestrator's is one.
    this.networkReleaseFn?.();
  }

  // Not awaited, as `stopAfterPendingUp`: a stop does not wait for an `up` that hangs.
  private async downAfterLateUps(ups: Promise<void>[], opts: { removeVolumes?: boolean }): Promise<void> {
    await Promise.allSettled(ups);
    await serializeStackOp(this.sessionId, async () => {
      // A start since the stop, or another manager of the session, owns what the late `up` created.
      if (!this._disposed || this.stackOwnedFn?.()) return;
      // The stack queue has no timeout of its own, and a `pre_stop` hook is the project's command.
      const limitMs = Math.max(
        DEFAULT_STOP_GRACE_PERIOD_MS + GATED_TEARDOWN_GRACE_MARGIN_MS,
        ...[...this.services.keys()].map((name) => this.gatedTeardownTimeoutMs(name)),
      );
      const bounded = (): ComposeCli => this.compose.bounded(AbortSignal.timeout(limitMs));
      await this.stopRunningServices(bounded());
      try {
        await this.down(opts, bounded());
        this.startRecord.clear();
      } catch (err) {
        console.warn(`[compose:${this.sessionId}] down after a late up failed:`, (err as Error).message);
      }
    });
  }

  /** Refresh declarations and values without restarting containers. */
  async refreshSecretsStatus(): Promise<void> {
    let parsedServices: ComposeService[];
    try {
      parsedServices = this.noProjectCompose ? [] : await this.readProjectCompose();
    } catch {
      // An empty sync would delete env files belonging to services still running.
      return;
    }
    await this.syncSecrets(parsedServices, this.pluginServices);
  }

  async refreshSecrets(): Promise<void> {
    const stops = this._stops;
    let parsedServices: ComposeService[];
    try {
      parsedServices = this.noProjectCompose ? [] : await this.readProjectCompose();
    } catch {
      return;
    }
    // Each start writes its own override from the resolver's values.
    await this.syncSecrets(parsedServices, this.pluginServices);

    if (!this._started) return;
    // Manual services retain their old values until explicitly restarted.
    const autoNames = [...this.services.values()]
      .filter(s => s.preview === "auto")
      .map(s => s.name);
    if (autoNames.length === 0) return;
    try {
      await this.withUpInFlight(autoNames, async (start, names) => {
        await this.prepareContainedStartFn?.(names);
        this.armLogFollowerSince(names);
        await this.buildAndUp(start, names);
        await this.containServicesFn?.([...this.services.keys()]);
      }, { removeOrphans: true, stops });
      if (stops !== this._stops) return;
      await this.poller.pollOnce();
      for (const name of autoNames) this.ensureLogFollower(name);
      this.disarmLogFollowerSince(autoNames);
      this.reportGpuRemovals(autoNames);
    } catch (err) {
      console.warn(`[compose:${this.sessionId}] refreshSecrets compose up failed:`, (err as Error).message);
    }
  }

  // A failure matters only to a stack that mounts a workspace subdirectory, so the generator decides.
  private async workspaceDevice(): Promise<string | undefined> {
    if (!this.resolveWorkspaceDevice) return undefined;
    try {
      return await this.resolveWorkspaceDevice();
    } catch (err) {
      console.warn(
        `[compose:${this.sessionId}] could not resolve the workspace's path on the Docker host:`,
        (err as Error).message,
      );
      return undefined;
    }
  }

  // A host without KVM fails here too; the service's own start then reports it in Docker's words.
  private async kvmGid(): Promise<number | undefined> {
    try {
      return await this.confined.deviceGid(ALLOWED_DEVICE);
    } catch (err) {
      console.warn(`[compose:${this.sessionId}] could not read the group of ${ALLOWED_DEVICE}:`, (err as Error).message);
      return undefined;
    }
  }

  // Before anything is prepared or looked up; Docker is asked only for a stack that needs it.
  private async refuseOnDockerDesktop(model: Record<string, unknown>): Promise<void> {
    if (!this.workspaceVolume || !this.isDockerDesktop) return;
    const refusal = this.checked(() => dockerDesktopRefusal(model, this.workspaceDir));
    if (!refusal) return;
    let desktop: boolean;
    try {
      desktop = await this.isDockerDesktop();
    } catch (err) {
      // `refreshSecrets` only logs a failed start; the list must still say why.
      throw this.recordComposeFailure(err);
    }
    if (desktop) throw this.recordComposeFailure(refusal);
  }

  // All of /persist is mounted from the workspace volume; only a subdirectory needs the daemon-side path.
  private async persistVolume(scratchDir: string, subpaths: readonly string[]): Promise<PersistVolume> {
    if (!this.workspaceVolume || !this.workspaceSubpath) {
      return { device: await this.persistDevicePath(scratchDir) };
    }
    const volumeSubpath = path.posix.join(path.posix.dirname(this.workspaceSubpath), SESSION_SCRATCH_SUBDIR);
    if (subpaths.every((subpath) => subpath === "")) return { volumeSubpath };
    return { volumeSubpath, device: await this.persistDevicePath(scratchDir) };
  }

  // Share every override option across writers; resolver reads are not an atomic snapshot.
  private buildOverrideOptions(
    workspaceDevice: string | undefined,
    builtServices: readonly string[],
  ): ComposeOverrideOptions {
    const dockerSecretsBuild = this.secrets.getDockerSecretsBuild();
    const serviceEnvFiles = this.secrets.getServiceEnvFiles();
    const pluginServiceEnv = this.secrets.getPluginServiceEnv();
    return {
      sessionId: this.sessionId,
      composeConfig: this.composeConfig,
      workspaceVolume: this.workspaceVolume,
      workspaceSubpath: this.workspaceSubpath,
      ...(workspaceDevice ? { workspaceDevice } : {}),
      stackName: this.stackName,
      ...(this.egressContained() ? { containEgress: true } : {}),
      ...(this.containServicesFn ? { isolateNetwork: true } : {}),
      ...(this.containServiceDns ? { containDns: true } : {}),
      ...(this.containServiceProxy ? { containProxy: true } : {}),
      ...(builtServices.length > 0 ? { builtServices } : {}),
      ...(dockerSecretsBuild ? { dockerSecrets: dockerSecretsBuild } : {}),
      ...(serviceEnvFiles ? { serviceEnvFiles } : {}),
      ...(pluginServiceEnv ? { pluginServiceEnv } : {}),
      ...(this.overlayDepDirs.length > 0 ? { overlayDepDirs: this.overlayDepDirs } : {}),
    };
  }

  private parseOptions(): ComposeParseOptions {
    return {
      dockerSocket: this.composeConfig.dockerSocket,
      dockerSocketGrant: this.dockerSocketGrant(),
      containEgress: this.egressContained(),
      isolateNetwork: Boolean(this.containServicesFn),
      trustedOpsProxy: this.opsSession,
    };
  }

  // A fresh confined read for each operation: the agent can change the file at any time.
  private async readProjectCompose(): Promise<ComposeService[]> {
    let raw: Buffer;
    try {
      raw = await this.confined.readProjectFile(this.composeConfig.file);
    } catch (err) {
      throw this.recordComposeFailure(projectFileError(err));
    }
    return this.parseProjectCompose(raw, this.parseOptions());
  }

  private parseProjectCompose(raw: Buffer, opts: ComposeParseOptions): ComposeService[] {
    const parsed = this.checked(() => parseComposeContent(raw, opts));
    this._projectComposeFailure = null;
    this.setWebrtcMarks(parsed);
    return parsed;
  }

  // List readers need the reason too; throwing only informs the initiating caller.
  private recordComposeFailure(err: unknown): unknown {
    this._projectComposeFailure = classifyComposeFailure(err);
    // The file that cannot be read may be the one that takes the mark away.
    this.setWebrtcMarks([]);
    return err;
  }

  private checked<T>(check: () => T): T {
    try {
      return check();
    } catch (err) {
      throw this.recordComposeFailure(err);
    }
  }

  // Sync even with no secrets declared, to clear obsolete env files.
  private async syncSecrets(
    projectServices: ComposeService[],
    plugins: readonly PluginComposeService[],
  ): Promise<void> {
    await this.secrets.sync(projectServices, plugins);
    this._syncedProjectServices = JSON.stringify(projectServices);
  }

  /**
   * The before-`up` sequence (docs/318-compose-remaining-escapes, Mechanism 2): a confined `config`
   * of the named project services, the raw gate on the bytes it read, validation and rewrite of the
   * resolved model, and this start's snapshot and override. A start of plugin services only, and a
   * stack with no project file, start from the override alone.
   */
  private async prepareStart(names: string[], stops: number): Promise<PreparedStart> {
    const admitted = this._overrideAdmittedPlugins;
    const pluginNames = new Set(admitted.map((svc) => svc.name));
    const projectNames = names.filter((name) => !pluginNames.has(name));
    const files = this.startRecord.allocate();
    const earlierStops = new Map([...this.stoppedByUser].map((name) => [name, this.userStopCount(name)]));
    try {
      this.removeLegacyOverride();
      if (this.noProjectCompose || projectNames.length === 0) {
        const plugins = admitted.map(toComposeService);
        const publicImages = await this.isolateImages(names, {}, plugins, this.workspaceReader());
        const namespaces = takeServiceNamespaces(this.startedDefinitions(names, {}, plugins));
        return {
          id: files.id,
          stops,
          earlierStops,
          publicImages,
          definitions: allDefinitions({}, plugins),
          model: { overrideFile: files.overrideFile },
          namespaces,
          writeOverride: (holders) => this.writeStartOverride(files.overrideFile, plugins, [], holders),
          snapshotServices: [],
          ...(this.noProjectCompose ? { projectServiceNames: [] } : {}),
          ...this.serviceEnvMount(),
        };
      }

      const opts = this.parseOptions();
      const stubs = pluginStubModel(admitted);
      const readFile = this.workspaceReader();
      const resolveOpts: ProjectResolveOptions = {
        projectFile: this.composeConfig.file,
        parse: opts,
        pluginNames,
        ...(admitted.length > 0 ? { stdin: serializeComposeModel(stubs) } : {}),
      };
      const resolved = await this.resolveProject(projectNames, resolveOpts);
      const { model, services, projectServices, projectFile } = resolved;
      const closure = startClosure(names, allDefinitions(services, admitted.map(toComposeService)));
      const startedPlugins = Object.fromEntries(admitted.filter((svc) => closure.has(svc.name)).map((svc) => [svc.name, svc.definition]));
      const buildOnly = await this.addBuilders(resolved, startedPlugins, readFile, resolveOpts);
      const check = this.checked(() => validateResolvedModel(model, {
        ...opts,
        project: composeProjectName(this.sessionId),
        workspaceDir: this.workspaceDir,
        reservedImages: shipitImages(),
      }));

      const persistUse = this.checked(() => resolvedPersistUse(model));
      await this.refuseOnDockerDesktop(model);
      let persist: PersistVolume | undefined;
      if (persistUse.used) {
        // A volume subpath must exist when mounted, and the agent can delete one.
        const scratchDir = sessionScratchDirForWorkspace(this.workspaceDir);
        preparePersistDir(scratchDir, persistUse.subpaths);
        persist = await this.persistVolume(scratchDir, persistUse.subpaths);
      }
      const workspaceDevice = await this.workspaceDevice();
      const gpu = Object.values(services).some(requestsGpu) ? await this.sessionGpu() : undefined;
      const kvmGid = Object.values(services).some(requestsKvm) ? await this.kvmGid() : undefined;
      const rewrite = rewriteResolvedModel(model, {
        sessionId: this.sessionId,
        workspaceDir: this.workspaceDir,
        ...(this.workspaceVolume ? { workspaceVolume: this.workspaceVolume } : {}),
        ...(this.workspaceSubpath ? { workspaceSubpath: this.workspaceSubpath } : {}),
        ...(workspaceDevice ? { workspaceDevice } : {}),
        ...(persist ? { persist } : {}),
        ...(this.stackName ? { stackName: this.stackName } : {}),
        gpuGranted: gpu?.state === "granted",
        ...(kvmGid !== undefined ? { kvmGid } : {}),
      });
      this.gpuRemovals = new Map(rewrite.gpuRemoved.map((name) => [
        name,
        `${name} asks for a GPU. ShipIt started it without one, because ${noGpuWhy(gpu)}.`,
      ]));
      const plugins = admitted.map(toComposeService);
      const rewritten = rewrite.model.services as Record<string, Record<string, unknown>>;
      const publicImages = await this.isolateImages(
        names,
        // The override runs the pinned image, by digest, for the ops template's proxy.
        Object.fromEntries(Object.entries(rewritten).filter(([name]) => !check.trustedOpsProxies.has(name))),
        plugins,
        readFile,
      );
      const buildModel = serializeComposeModel(composeBuildModel(rewrite.model, rewrite.projectFiles, stubs));
      // No `up`, stop or later start may take these for services of this start.
      for (const name of buildOnly.services) {
        Reflect.deleteProperty(services, name);
        Reflect.deleteProperty(rewritten, name);
      }
      for (const { build } of Object.values(rewritten)) {
        const contexts = isMapping(build) && isMapping(build.additional_contexts) ? build.additional_contexts : {};
        for (const [key, value] of Object.entries(contexts)) {
          if ([...buildOnly.services].some((name) => value === `service:${name}`)) Reflect.deleteProperty(contexts, key);
        }
      }
      for (const name of buildOnly.secrets) Reflect.deleteProperty(rewrite.model.secrets as object, name);
      await this.copyProjectFiles({
        ...rewrite,
        projectFiles: rewrite.projectFiles.filter(({ kind, name }) => kind !== "secrets" || !buildOnly.secrets.has(name)),
      });
      const namespaces = takeServiceNamespaces(this.startedDefinitions(
        names, rewritten, plugins, check.trustedOpsProxies,
      ), Object.values(rawServices(projectFile)));
      writeRootOnlyFile(files.snapshotFile, serializeComposeModel(rewrite.model));

      if (JSON.stringify(projectServices) !== this._syncedProjectServices) {
        console.log(`[compose:${this.sessionId}] compose file changed since the last start — refreshing service secrets`);
        await this.syncSecrets(projectServices, admitted);
      }
      const snapshotServices = Object.keys(services);
      const overrideServices = snapshotServices.map((name) => {
        const raw = projectServices.find((svc) => svc.name === name) ?? { name };
        const { volumes: _volumes, persistSubpaths: _persistSubpaths, ...rest } = raw;
        const mounts = rewrite.workspaceMounts.get(name);
        return {
          ...rest,
          user: normalizedUser(services[name]?.user),
          restarts: hasRestartPolicy(services[name]),
          declaresHome: declaresHome(services[name]?.environment),
          trustedOpsProxy: check.trustedOpsProxies.has(name),
          ...(mounts ? { workspaceMounts: mounts } : {}),
        };
      });
      return {
        id: files.id,
        stops,
        earlierStops,
        publicImages,
        definitions: allDefinitions(rewritten, plugins),
        model: { snapshotFile: files.snapshotFile, overrideFile: files.overrideFile },
        namespaces,
        writeOverride: (holders) =>
          this.writeStartOverride(files.overrideFile, [...overrideServices, ...plugins], rewrite.builtServices, holders),
        ...(rewrite.builtServices.length > 0
          ? { build: { model: buildModel, services: rewrite.builtServices } }
          : {}),
        snapshotServices,
        projectServiceNames: projectServices.map((svc) => svc.name),
        ...this.serviceEnvMount(),
      };
    } catch (err) {
      this.startRecord.discard(files.id);
      throw err;
    }
  }

  /** The model of the named services and their dependencies, as Compose resolves it. */
  private async resolveProject(names: string[], opts: ProjectResolveOptions): Promise<ResolvedProject> {
    let resolved: { stdout: string; projectFile: Buffer };
    try {
      resolved = await this.confined.config({
        projectFile: opts.projectFile,
        services: names,
        ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      });
    } catch (err) {
      // The raw gate's refusal is clearer than Compose's failure on the same bytes.
      if (err instanceof ComposeHelperError && err.projectFile) this.parseProjectCompose(err.projectFile, opts.parse);
      throw this.recordComposeFailure(projectFileError(err));
    }
    const projectServices = this.parseProjectCompose(resolved.projectFile, opts.parse);
    const clash = projectServices.find((svc) => opts.pluginNames.has(svc.name));
    if (clash) {
      throw this.recordComposeFailure(new ComposeValidationError(
        `Service \`${clash.name}\` has the name of an imported plugin service. Rename the project's service.`,
      ));
    }
    const model = this.checked(() => parseResolvedModel(resolved.stdout));
    // `up` gets the real plugin services from the override.
    const services = Object.fromEntries(Object.entries(model.services as Record<string, Record<string, unknown>>)
      .filter(([name]) => !opts.pluginNames.has(name)));
    model.services = services;
    return { model, services, projectServices, projectFile: resolved.projectFile };
  }

  /**
   * Adds to `resolved` each service whose image this start needs and this session has not built yet,
   * with only what a build reads, and returns what it added. Each is resolved on its own, so nothing
   * else of it, or of what it depends on, gets into the start.
   */
  private async addBuilders(
    { model, services, projectFile }: ResolvedProject,
    pluginServices: Readonly<Record<string, Record<string, unknown>>>,
    readFile: SessionImageContext["readFile"],
    opts: ProjectResolveOptions,
  ): Promise<{ services: ReadonlySet<string>; secrets: ReadonlySet<string> }> {
    const images = this.sessionImages;
    if (!images) return { services: new Set(), secrets: new Set() };
    const context = this.imageContext(images, readFile);
    const started = { ...pluginServices, ...services };
    const builders = new Map<string, BuildDefinition>();
    // In file order, by the definition of the project file, or by the resolved one once it is known.
    const candidates = new Map(Object.entries(rawServices(projectFile)).filter(([name]) => !(name in started)));
    const resolved = new Map<string, BuildDefinition>();
    for (;;) {
      const definitions = Object.fromEntries([...builders].map(([name, builder]) => [name, builder.service]));
      const found = await findBuilders({ ...started, ...definitions }, new Set(Object.keys(started)), context);
      const builds = (name: string, svc: unknown): boolean | undefined =>
        found.services.has(name) || buildsOneOf(name, svc, found.images, context.project);
      const next = [...candidates.keys()].find((name) => {
        const answer = builds(name, candidates.get(name));
        return resolved.has(name) ? answer === true : answer !== false;
      });
      if (next === undefined) {
        const declared = isMapping(model.secrets) ? model.secrets : {};
        const secrets = Object.assign({}, ...[...found.buildOnly].map((name) => builders.get(name)!.secrets)) as Record<string, unknown>;
        for (const name of found.buildOnly) services[name] = builders.get(name)!.service;
        if (Object.keys(secrets).length > 0) model.secrets = { ...secrets, ...declared };
        return { services: found.buildOnly, secrets: new Set(Object.keys(secrets).filter((name) => !(name in declared))) };
      }
      const known = resolved.get(next);
      if (known) {
        builders.set(next, known);
        candidates.delete(next);
        continue;
      }
      // Only the resolved definition tells what an interpolated name or `extends` builds.
      const certain = builds(next, candidates.get(next)) === true;
      try {
        const definition = await this.resolveBuild(next, opts);
        if (certain && !builds(next, definition.service)) {
          throw new Error(`The Compose file changed while this start was being prepared: \`${next}\` no longer builds an image it needs. Start again.`);
        }
        resolved.set(next, definition);
        candidates.set(next, definition.service);
      } catch (err) {
        if (certain) throw this.recordComposeFailure(projectFileError(err));
        candidates.delete(next);
        // A service that may have nothing to do with this start must not fail it.
        console.warn(`[compose:${this.sessionId}] could not resolve ${next} to look for a base image:`, (err as Error).message);
      }
    }
  }

  private async resolveBuild(name: string, opts: ProjectResolveOptions): Promise<BuildDefinition> {
    const { stdout, projectFile } = await this.confined.config({
      projectFile: opts.projectFile,
      services: [name],
      // A build reads none, and a missing one must not fail it.
      envFiles: false,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
    });
    parseComposeContent(projectFile, opts.parse);
    const model = parseResolvedModel(stdout);
    const svc = (model.services as Record<string, unknown>)[name];
    if (!isMapping(svc)) throw new ComposeValidationError(`Service \`${name}\`: Compose returned no definition.`, "malformed");
    const grants = isMapping(svc.build) && Array.isArray(svc.build.secrets) ? svc.build.secrets as unknown[] : [];
    const used = new Set(grants.map((grant) => (isMapping(grant) ? grant.source : grant)));
    return {
      service: Object.fromEntries(["image", "build", "platform"].filter((key) => key in svc).map((key) => [key, svc[key]])),
      secrets: Object.fromEntries(Object.entries(isMapping(model.secrets) ? model.secrets : {}).filter(([key]) => used.has(key))),
    };
  }

  private imageContext(images: SessionImages, readFile: SessionImageContext["readFile"]): SessionImageContext {
    return { sessionId: this.sessionId, project: composeProjectName(this.sessionId), images, readFile };
  }

  /** Reads each file once, so that one start sees one version of it. */
  private workspaceReader(): SessionImageContext["readFile"] {
    const reads = new Map<string, Promise<Buffer>>();
    return (file) => {
      const read = reads.get(file) ?? this.confined.readWorkspaceFile(file);
      reads.set(file, read);
      return read;
    };
  }

  private async isolateImages(
    names: string[],
    services: Record<string, Record<string, unknown>>,
    plugins: ComposeService[],
    readFile: SessionImageContext["readFile"],
  ): Promise<PublicImageUse[]> {
    const images = this.sessionImages;
    if (!images) return [];
    for (const svc of plugins) svc.pluginDefinition = { ...svc.pluginDefinition };
    const started = startClosure(names, allDefinitions(services, plugins));
    try {
      return await isolateSessionImages(
        services,
        plugins.map((svc) => ({ name: svc.name, definition: svc.pluginDefinition ?? {}, started: started.has(svc.name) })),
        this.imageContext(images, readFile),
      );
    } catch (err) {
      throw err instanceof ComposeValidationError ? this.recordComposeFailure(err) : err;
    }
  }

  private async downloadPublicImages(uses: readonly PublicImageUse[], onOutput: ComposeOutputSink): Promise<void> {
    const images = this.sessionImages;
    if (!images) return;
    await Promise.all(uses.map((use) => images.ensurePublic(
      use.ref,
      (ref, platform) => this.confined.pull({ ref, ...(platform ? { platform } : {}), onOutput }),
      { ...(use.platform ? { platform: use.platform } : {}), whenAbsent: use.whenAbsent, ...(use.always ? { always: true } : {}) },
    )));
  }

  private async writeStartOverride(
    file: string,
    services: ComposeService[],
    builtServices: readonly string[],
    netnsHolders?: ReadonlyMap<string, string>,
  ): Promise<void> {
    const options = this.buildOverrideOptions(await this.workspaceDevice(), builtServices);
    writeRootOnlyFile(file, generateComposeOverride(services, { ...options, ...(netnsHolders ? { netnsHolders } : {}) }));
  }

  /** The definitions this `up` can start; the plugins' become private copies. Empty when services need no holder. */
  private startedDefinitions(
    names: string[],
    project: Record<string, Record<string, unknown>>,
    plugins: ComposeService[],
    exclude: ReadonlySet<string> = new Set(),
  ): Map<string, Record<string, unknown>> {
    if (!this.containServicesFn || !this.ensureNamespacesFn) return new Map();
    for (const svc of plugins) svc.pluginDefinition = structuredClone(svc.pluginDefinition ?? {});
    const all = allDefinitions(project, plugins);
    const started = startClosure(names, all);
    return new Map([...all].filter(([name]) => started.has(name) && !exclude.has(name)));
  }

  private async ensureNamespaces(specs: readonly ServiceNamespaceSpec[]): Promise<ServiceNamespaceLease | undefined> {
    if (!this.containServicesFn || !this.ensureNamespacesFn) return undefined;
    return this.ensureNamespacesFn(specs, [...this.services.keys()]);
  }

  private async releaseNamespaces(): Promise<void> {
    try {
      await this.releaseNamespacesFn?.();
    } catch (err) {
      console.warn(`[compose:${this.sessionId}] could not remove the services' network namespaces:`, (err as Error).message);
    }
  }

  private serviceEnvMount(): { serviceEnvDir?: string } {
    const files = this.secrets.getServiceEnvFiles();
    return files && Object.keys(files).length > 0
      ? { serviceEnvDir: path.join(this.serviceEnvDir, this.sessionId) }
      : {};
  }

  private projectFileCopiesDir(): string {
    return path.join(this.composeStateDir, "secrets");
  }

  // The daemon would bind a project secret or config from the workspace on the Docker host, where
  // it follows symlinks; it mounts ShipIt's copy instead, read through the confined helper. The
  // copy is in the workspace volume, so a service gets it from the volume and not by a host path.
  private async copyProjectFiles(rewrite: SnapshotRewrite): Promise<void> {
    if (rewrite.projectFiles.length === 0) return;
    const copies: ProjectFileCopy[] = [];
    const dir = this.projectFileCopiesDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    for (const ref of rewrite.projectFiles) {
      const kind = ref.kind === "secrets" ? "Secret" : "Config";
      if (!PROJECT_FILE_KEY.test(ref.name)) {
        throw this.recordComposeFailure(new ComposeValidationError(
          `${kind} \`${ref.name}\`: ShipIt copies a \`file:\` only for a name of letters, digits, \`.\`, \`_\`, and \`-\`. Rename it.`,
        ));
      }
      const bytes = await this.confined.readWorkspaceFile(ref.file);
      const copy = path.join(dir, `${ref.kind}-${ref.name}`);
      const tmp = `${copy}.${randomBytes(4).toString("hex")}`;
      // The directory is root-only; the file keeps a mode a service's own user can read.
      fs.writeFileSync(tmp, bytes, { mode: 0o644 });
      fs.renameSync(tmp, copy);
      const block = rewrite.model[ref.kind] as Record<string, Record<string, unknown>>;
      block[ref.name].file = copy;
      if (this.workspaceVolume) copies.push({ kind: ref.kind, name: ref.name, subpath: this.volumeSubpathOf(copy) });
    }
    if (this.workspaceVolume) mountProjectFileCopies(rewrite.model, copies, this.workspaceVolume);
  }

  // Never fall back to a host path: Docker mounts an empty directory for one it cannot find.
  private volumeSubpathOf(file: string): string {
    const subpath = this.workspaceSubpath
      ? path.posix.join(this.workspaceSubpath, path.posix.relative(this.workspaceDir, file))
      : "..";
    if (subpath.startsWith("..")) {
      throw this.recordComposeFailure(new ComposeValidationError(
        `ShipIt could not locate ${file} inside the workspace volume, so it cannot mount it into a service.`,
      ));
    }
    return subpath;
  }

  // The override lived in the state directory before each start wrote its own; it holds credentials.
  private removeLegacyOverride(): void {
    if (this.legacyOverrideRemoved) return;
    this.legacyOverrideRemoved = true;
    fs.rmSync(path.join(this.stateDir, COMPOSE_OVERRIDE_FILE), { force: true });
  }

  /**
   * Resolves the start before counting it as in flight, so a refused start gets no polling
   * exemption; registers it with `upSettled` first, so a Stop during the resolve follows it.
   * False when no `up` ran: such a Stop left nothing to start, or a `stop()` of the stack overtook
   * the start. `stops` is the count of `stop()` calls when the caller's start began; the caller
   * compares it again afterwards, and does nothing more when a `stop()` came.
   */
  private async withUpInFlight(
    names: string[],
    fn: (start: PreparedStart, names: string[]) => Promise<void>,
    opts: { stops: number; removeOrphans?: boolean },
  ): Promise<boolean> {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const registered = new Set<string>();
    const register = (name: string): void => {
      registered.add(name);
      const pending = this.upSettled.get(name) ?? new Set<Promise<void>>();
      pending.add(settled);
      this.upSettled.set(name, pending);
    };
    for (const name of names) register(name);
    let counted: string[] = [];
    let start: PreparedStart | null = null;
    try {
      start = await this.prepareStart(names, opts.stops);
      for (const name of startClosure(names, start.definitions)) {
        if (registered.has(name)) continue;
        register(name);
        // Stopped while this start resolved, before a Stop could find it here.
        if (this.stoppedByUser.has(name) && start.earlierStops.get(name) !== this.userStopCount(name)) {
          void this.stopAfterPendingUp(name, settled);
        }
      }
      const live = names.filter((name) => !this.stoppedByUser.has(name));
      if (live.length === 0) {
        console.log(`[compose:${this.sessionId}] ${names.join(", ")} stopped while the start resolved — not starting`);
        return false;
      }
      for (const name of live) {
        this.upInFlight.set(name, (this.upInFlight.get(name) ?? 0) + 1);
        // Do not publish the outgoing container's address while its replacement starts.
        this.clearContainerIp(name);
        this.upLastOutputAt.set(name, Date.now());
      }
      counted = live;
      if (opts.removeOrphans && start.projectServiceNames) {
        await this.removeOrphans([...start.projectServiceNames, ...this._overrideAdmittedPlugins.map((svc) => svc.name)]);
      }
      await fn(start, live);
      return true;
    } catch (err) {
      if (!(err instanceof StartOvertakenByStop)) {
        if (this.sessionImages && err instanceof Error) {
          err.message = this.sessionImages.withSessionNames(this.sessionId, err.message);
        }
        throw err;
      }
      console.log(`[compose:${this.sessionId}] the stack stopped while ${names.join(", ")} was starting — not starting`);
      return false;
    } finally {
      for (const name of counted) {
        const next = (this.upInFlight.get(name) ?? 1) - 1;
        if (next > 0) this.upInFlight.set(name, next);
        else {
          this.upInFlight.delete(name);
          this.upLastOutputAt.delete(name);
        }
      }
      for (const name of registered) {
        const pending = this.upSettled.get(name);
        if (!pending) continue;
        pending.delete(settled);
        if (pending.size === 0) this.upSettled.delete(name);
      }
      settle();
      if (start) {
        this.startRecord.release(start.id);
        this.startRecord.prune();
      }
      // Give the network join and first poll a full window after up settles.
      for (const name of counted) {
        if (!this.upInFlight.has(name) && this.services.get(name)?.status === "starting") {
          this.armStartingWatchdog(name);
        }
      }
    }
  }

  private async removeOrphans(keep: Iterable<string>): Promise<void> {
    try {
      await this.compose.removeOrphanContainers(new Set(keep));
    } catch (err) {
      console.warn(`[compose:${this.sessionId}] orphan removal failed:`, (err as Error).message);
    }
  }

  private async buildAndUp(start: PreparedStart, names: string[]): Promise<void> {
    if (start.stops !== this._stops) throw new StartOvertakenByStop();
    const output = this.beginStartOutput(names);
    try {
      await this.runBuildAndUp(start, names, output);
      for (const name of names) {
        if (this.startOutput.get(name) === output) this.startOutput.delete(name);
      }
    } finally {
      output.ended = true;
    }
  }

  private async runBuildAndUp(start: PreparedStart, names: string[], output: StartOutput): Promise<void> {
    const sink = this.composeLogSink(names, output);
    await this.downloadPublicImages(start.publicImages, sink);
    if (start.stops !== this._stops) throw new StartOvertakenByStop();
    await this.compose.build(start.build, sink);
    if (start.stops !== this._stops) throw new StartOvertakenByStop();
    // After the build: one that fails must leave the running services as they are.
    const namespaces = await this.ensureNamespaces(start.namespaces);
    try {
      await start.writeOverride(namespaces?.holders);
      await this.upTracked(start, names, sink, output.marker);
    } catch (err) {
      // It can have started some services, and no caller runs its pass after a failure.
      if (start.stops === this._stops) {
        await this.containAfterFailedUp();
        // A stop during that owns the status, which the caller would set to "error".
        if (start.stops !== this._stops) throw new StartOvertakenByStop();
      }
      throw err;
    } finally {
      await namespaces?.settle().catch((err: unknown) => {
        console.warn(`[compose:${this.sessionId}] could not remove unused network namespaces:`, (err as Error).message);
      });
      // A stop during this start kept the network, because these namespaces were still on it.
      if (namespaces && this._disposed) this.networkReleaseFn?.();
    }
  }

  private async containAfterFailedUp(): Promise<void> {
    try {
      await this.containServicesFn?.([...this.services.keys()]);
    } catch (err) {
      console.warn(`[compose:${this.sessionId}] containment after a failed up:`, (err as Error).message);
    }
  }

  private async upTracked(start: PreparedStart, names: string[], sink: ComposeOutputSink, marker: string): Promise<void> {
    // A build can outlast a stop, and an `up` after the stop's `down` makes a stack that nothing
    // owns. No await from here to the `up`: a stop finds it in `upsRunning`, or this finds the stop.
    if (start.stops !== this._stops) throw new StartOvertakenByStop();
    this.storeStartMarker(names, marker);
    // A follower that a reconcile attached during the build can have used the first anchor.
    this.armLogFollowerSince(names.filter((name) => !this.followerSince.has(name)));
    // Before `up`: a failed `up` can still have created containers, which `stop` must find.
    this.startRecord.record(
      [...new Set([...start.snapshotServices, ...names])],
      { id: start.id, snapshot: start.model.snapshotFile !== undefined },
    );
    for (const name of startClosure(names, start.definitions)) {
      if (start.earlierStops.get(name) === this.userStopCount(name)) this.revivable.add(name);
      this.passGate(name);
      const hooks = start.definitions.get(name)?.pre_stop;
      if (Array.isArray(hooks) && hooks.length > 0) this.preStopHooks.set(name, start.id);
      else this.preStopHooks.delete(name);
    }
    for (const name of names) this.policyExits.delete(name);
    const up = this.upPastContainment(start, names, sink);
    this.upsRunning.add(up);
    try {
      await up;
    } finally {
      this.upsRunning.delete(up);
    }
  }

  // `up` cannot start a container that a containment pass holds paused, the named one or a dependency.
  private async upPastContainment(start: PreparedStart, names: string[], sink: ComposeOutputSink): Promise<void> {
    try {
      await this.compose.up(names, start, sink);
    } catch (err) {
      if (!this.containmentSettledFn || !(err as Error).message.includes(PAUSED_CONTAINER_START)) throw err;
      console.log(`[compose:${this.sessionId}] ${names.join(", ")}: a container was paused for egress setup — retrying up after it`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.containmentSettledFn(),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, CONTAINMENT_SETTLE_TIMEOUT_MS); }),
      ]);
      clearTimeout(timer);
      if (start.stops !== this._stops) throw new StartOvertakenByStop();
      await this.compose.up(names, start, sink);
    }
  }

  /** From the model the service was started from, so Compose runs its `pre_stop` hook. */
  private async stopContainer(name: string, compose = this.compose): Promise<void> {
    const recorded = this.startRecord.lookup(name);
    if (recorded.recorded) {
      const hooked = this.preStopHooks.get(name);
      await compose.stopFrom(name, recorded.model);
      // Compose returns without a stop when it cannot run the hook: between two runs of a restart
      // policy, or while a rule refresh holds the container frozen.
      if (recorded.model && hooked && (await compose.runningServices()).includes(name)) {
        // A newer start owns what runs now, here or in the manager that replaced this one. A stack
        // stop, which disposes this one too, removes the container next.
        if (!this._disposed && this.preStopHooks.get(name) === hooked) await compose.stopFrom(name, null);
      }
      return;
    }
    if (!(await compose.hasContainer(name))) {
      console.log(`[compose:${this.sessionId}] ${name} has no container — recorded the stop only`);
      return;
    }
    await compose.stopFrom(name, null);
  }

  private async stopRunningServices(compose = this.compose): Promise<void> {
    let running: string[];
    try {
      running = await compose.runningServices();
    } catch (err) {
      console.warn(`[compose:${this.sessionId}] could not list running services before down:`, (err as Error).message);
      return;
    }
    await Promise.all(running.map(async (name) => {
      try {
        await this.stopContainer(name, compose);
      } catch (err) {
        console.warn(`[compose:${this.sessionId}] stopping ${name} before down failed:`, (err as Error).message);
      }
    }));
  }

  private bufferServiceLog(name: string, text: string): void {
    let buf = (this.logBuffers.get(name) ?? "") + text;
    if (buf.length > ServiceManager.MAX_LOG_BUFFER) {
      buf = truncateTerminalBuffer(buf, ServiceManager.MAX_LOG_BUFFER);
    }
    this.logBuffers.set(name, buf);
    this.emit("service_log", name, text);
  }

  private beginStartOutput(names: string[]): StartOutput {
    const at = new Date().toISOString().slice(0, 23).replace("T", " ");
    // The line before it can be unfinished.
    const marker = `\n[shipit] ---- Start requested, ${at} UTC ----\n`;
    const output: StartOutput = { marker, text: "", ended: false };
    for (const name of names) {
      this.startOutput.set(name, output);
      this.bufferServiceLog(name, marker);
    }
    return output;
  }

  // After the build, so that what the old container printed during it stays above the marker. Never
  // in an empty channel: that would suppress the first container backlog.
  private storeStartMarker(names: string[], marker: string): void {
    for (const name of names) {
      const channel = `service:${name}`;
      if (this.logStore?.hasChannel(this.sessionId, channel)) this.logStore.append(this.sessionId, channel, marker);
    }
  }

  // Do not seed durable history with build output: it would suppress the first container backlog.
  // Compose output is stack-wide, so each named service receives every line.
  private composeLogSink(names: string[], output: StartOutput): ComposeOutputSink {
    let pending = "";
    const emit = (line: string): void => {
      if (!line.trim()) return;
      const text = `${COMPOSE_LOG_PREFIX}${this.sessionImages?.withSessionNames(this.sessionId, line) ?? line}\n`;
      output.text = truncateTerminalBuffer(output.text + text, ServiceManager.MAX_LOG_BUFFER);
      for (const name of names) this.bufferServiceLog(name, text);
    };
    const sink: ComposeOutputSink = (chunk: string) => {
      // Count partial lines as progress too.
      const now = Date.now();
      for (const name of names) this.upLastOutputAt.set(name, now);
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) emit(line);
      if (pending.length > MAX_COMPOSE_LOG_LINE) {
        emit(pending);
        pending = "";
      }
    };
    sink.flush = () => {
      const rest = pending;
      pending = "";
      emit(rest);
    };
    return sink;
  }

  private async runRetryNow(name: string): Promise<void> {
    if (this._disposed) return;
    const svc = this.services.get(name);
    if (!svc) return;
    if (this.stoppedByUser.has(name)) return;
    const stops = this._stops;
    try {
      const upRan = await this.withUpInFlight([name], async (start, names) => {
        await this.prepareContainedStartFn?.(names);
        this.armLogFollowerSince(names);
        await this.buildAndUp(start, names);
        await this.containServicesFn?.([...this.services.keys()]);
      }, { stops });
      if (stops !== this._stops) return;
      await this.joinSessionNetwork({ networkExpected: upRan });
      await this.poller.pollOnce();
      // The poll attaches only to a running container, and this one can have crashed already.
      if (this.followerSince.has(name)) this.attachStartFollower(name);
      this.disarmLogFollowerSince([name]);
      this.reportGpuRemovals([name]);
    } catch (err) {
      const msg = (err as Error).message;
      if (this._installRunning) {
        this.retry.scheduleRetryWhileInstalling(name, -1);
      } else {
        this.updateServiceStatus(name, "error", msg);
      }
    }
  }

  private flushPostInstallRetries(): void {
    if (this._disposed) return;

    const errorServices: string[] = [];
    for (const svc of this.services.values()) {
      if (this.gatedServices.has(svc.name)) continue;
      if (svc.preview === "auto" && svc.status === "error") {
        errorServices.push(svc.name);
      }
    }
    const targets = this.retry.collectPostInstallRetryTargets(errorServices);

    if (targets.size === 0) return;
    console.log(
      `[compose:${this.sessionId}] install finished — restarting ${targets.size} service(s): ${[...targets].join(", ")}`,
    );

    for (const name of targets) {
      this.retry.resetInstallAttempts(name);
      this.updateServiceStatus(name, "starting");
      void this.runRetryNow(name);
    }
  }

  /**
   * Ask for one look a settle window out, while the gate is one the watchdog could still reopen.
   * A FAILED install holds its services indefinitely by design, so asking there would refresh an
   * otherwise idle session for ever.
   */
  private armGateWatchdog(): void {
    if (this.gateWatchdogCanAct()) this.poller.requestFollowUp(this.gateWatchdogSettleMs);
  }

  /**
   * Whether a held gate is one this watchdog could still reopen. A failed install holds its
   * services indefinitely on purpose, so it must not keep asking for another look (docs/332).
   */
  private gateWatchdogCanAct(): boolean {
    return !this._disposed && this.gatedServices.size > 0 && !this._installFailed;
  }

  // Recover a lost release, never an unfinished or failed install or a pending teardown.
  private checkInstallGateLiveness(now = Date.now()): void {
    const wedged =
      this.gateWatchdogCanAct() &&
      !this._installRunning &&
      this._gateReleasesInFlight === 0;

    if (!wedged) {
      this._gateWedgedSince = null;
      return;
    }

    if (this._gateWedgedSince === null) {
      this._gateWedgedSince = now;
      return;
    }

    const heldMs = now - this._gateWedgedSince;
    if (heldMs < this.gateWatchdogSettleMs) return;

    this._gateWedgedSince = null;
    console.warn(
      `[compose:${this.sessionId}] install gate watchdog: ${this.gatedServices.size} service(s) ` +
      `(${[...this.gatedServices].join(", ")}) have been held for ${Math.round(heldMs / 1000)}s with no ` +
      `install running, no failed install, and no teardown pending — the gate's release was lost, and no ` +
      `gate event will arrive to open it. Reopening it.`,
    );
    this.startGatedServices();
  }

  private startGatedServices(): void {
    if (this._disposed) return;
    if (this.gatedServices.size === 0) {
      if (this._started) {
        console.log(
          `[compose:${this.sessionId}] install gate open skipped — no services are held`,
        );
      }
      return;
    }
    const names = [...this.gatedServices].filter(n => !this.stoppedByUser.has(n));
    const held = this.gatedServices.size - names.length;
    this.gatedServices.clear();
    if (names.length === 0) {
      console.log(
        `[compose:${this.sessionId}] install finished — all ${held} gated service(s) were stopped by the user; ` +
        `clearing the gate and starting nothing`,
      );
      this._gateHeldSince = null;
      return;
    }
    const heldNote = held > 0 ? ` (${held} left stopped at the user's request)` : "";
    console.log(
      `[compose:${this.sessionId}] install finished — starting ${names.length} gated service(s): ${names.join(", ")}${heldNote}`,
    );
    this.reportGateHeld("started", names.length);
    for (const name of names) {
      this.updateServiceStatus(name, "starting");
      this.postGateServices.add(name);
    }
    // Serialize against reconciliation and carry the generation across the queue wait.
    const generation = this._gateGeneration;
    void serializeStackOp(this.sessionId, () => this.startGatedBatch(names, generation));
  }

  private async startGatedBatch(requested: string[], generation: number): Promise<void> {
    if (this._disposed) return;
    if (this._gateGeneration !== generation) {
      console.log(
        `[compose:${this.sessionId}] dropping stale gated start for ${requested.join(", ")} — ` +
        `a newer install gate cycle owns them`,
      );
      return;
    }
    // A service can be removed or stopped while this batch waits in the queue.
    const names = requested.filter(n => this.services.has(n) && !this.stoppedByUser.has(n));
    if (names.length === 0) return;
    const stops = this._stops;
    try {
      const upRan = await this.withUpInFlight(names, async (start, live) => {
        await this.prepareContainedStartFn?.(live);
        this.armLogFollowerSince(live);
        await this.buildAndUp(start, live);
        markStackUp(this.sessionId, live.flatMap(n => this.services.get(n) ?? []));
        await this.containServicesFn?.([...this.services.keys()]);
      }, { removeOrphans: true, stops });
      if (stops !== this._stops) return;
      await this.joinSessionNetwork({ networkExpected: upRan });
      await this.poller.pollOnce();
      for (const name of names) if (this.followerSince.has(name)) this.attachStartFollower(name);
      this.disarmLogFollowerSince(names);
      this.reportGpuRemovals(names);
    } catch (err) {
      const msg = (err as Error).message;
      for (const name of names) {
        this.updateServiceStatus(name, "error", msg);
      }
    }
  }

  private passGate(name: string): void {
    if (!this.gatedServices.has(name)) return;
    this.startedPastGate.add(name);
    // Nothing opens a failed install's gate, so the poller and the watchdogs take the status over.
    if (this._installFailed) this.gatedServices.delete(name);
  }

  private latchGatedServicesToError(): void {
    let released = false;
    for (const name of this.startedPastGate) released = this.gatedServices.delete(name) || released;
    if (released) this.poller.requestFollowUp(0);
    if (this.gatedServices.size === 0) return;
    console.log(
      `[compose:${this.sessionId}] install failed — ${this.gatedServices.size} gated service(s) not started`,
    );
    this.reportGateHeld("install-failed", this.gatedServices.size);
    for (const name of this.gatedServices) {
      if (!this.stoppedByUser.has(name)) this.updateServiceStatus(name, "error", INSTALL_FAILED_GATE_MESSAGE);
    }
  }

  private reportGateHeld(outcome: "started" | "install-failed", services: number): void {
    const since = this._gateHeldSince;
    this._gateHeldSince = null;
    if (since === null) return;
    console.log(
      `[timing] install-gate for ${this.sessionId} held=${Date.now() - since}ms ` +
        `services=${services} outcome=${outcome}`,
    );
  }

  private holdGatedServicesForReinstall(): void {
    if (this._disposed) return;
    const gated = [...this.services.values()].filter(
      s => s.preview === "auto" && s.dependsOnInstall,
    );
    if (gated.length === 0) return;
    this.gatedServices = new Set(gated.map(s => s.name));
    this._gateHeldSince = Date.now();
    console.log(
      `[compose:${this.sessionId}] install re-running — holding ${gated.length} gated service(s): ${gated.map(s => s.name).join(", ")}`,
    );
    for (const svc of gated) {
      if (!this.stoppedByUser.has(svc.name)) this.updateServiceStatus(svc.name, "starting");
      // Its container stops below, and no poll reports on a held service.
      this.clearContainerIp(svc.name);
      this.postGateServices.delete(svc.name);
      // The gate starts it; a retry from before would do so during the install.
      this.retry.clearRetryState(svc.name);
      this.retry.clearPostGateState(svc.name);
      this.retry.cancelPostGateStableTimer(svc.name);
      // Reinstall can interrupt the stable-uptime reset, so grant a fresh OOM budget here.
      this.retry.resetOomBudget(svc.name);
    }
    this._gatedTeardownGeneration = ++this._gateGeneration;
    this.armGateWatchdog();
    this._gatedTeardown = this.stopGatedForReinstall([...this.gatedServices]);
  }

  private gatedTeardownTimeoutMs(name: string): number {
    const declared = this.services.get(name)?.stopGracePeriodMs;
    return (declared ?? DEFAULT_STOP_GRACE_PERIOD_MS) + GATED_TEARDOWN_GRACE_MARGIN_MS;
  }

  // Bound parallel stops so a hung daemon cannot hold the install gate forever.
  private async stopGatedForReinstall(names: string[]): Promise<void> {
    await Promise.all(names.map(async (name) => {
      if (this._disposed) return;
      const timeoutMs = this.gatedTeardownTimeoutMs(name);
      try {
        const outcome = await settleOrTimeout(this.stopContainer(name), timeoutMs);
        if (outcome === "timeout") {
          console.warn(
            `[compose:${this.sessionId}] gated teardown: 'compose stop ${name}' still running after ` +
            `${Math.round(timeoutMs / 1000)}s (grace period + margin) — abandoning the wait so the ` +
            `install gate can reopen`,
          );
        }
      } catch (err) {
        console.warn(
          `[compose:${this.sessionId}] failed to stop gated service ${name} for re-install:`,
          (err as Error).message,
        );
      }
    }));
  }

  // Retry after each up: an all-manual stack has no network until its first service starts.
  // Bound the wait so a hung join does not block status and address polling.
  private async joinSessionNetwork(
    opts: { networkExpected: boolean } = { networkExpected: true },
  ): Promise<void> {
    if (!this.networkJoinFn) return;
    const networkName = `shipit-session-${this.sessionId}`;
    try {
      await withTimeout(
        this.networkJoinFn(networkName, opts),
        NETWORK_JOIN_TIMEOUT_MS,
        `network join for ${networkName} did not complete within ${NETWORK_JOIN_TIMEOUT_MS}ms`,
      );
    } catch (err) {
      console.warn(
        `[compose:${this.sessionId}] joinSessionNetwork failed:`,
        (err as Error).message,
      );
    }
  }

  private armStartingWatchdog(name: string): void {
    this.clearStartingWatchdog(name);
    if (this._disposed) return;
    const timer = setTimeout(() => {
      this.startingWatchdogs.delete(name);
      this.onStartingWatchdogFired(name);
    }, STARTING_WATCHDOG_MS);
    timer.unref?.();
    this.startingWatchdogs.set(name, timer);
  }

  private clearStartingWatchdog(name: string): void {
    const timer = this.startingWatchdogs.get(name);
    if (!timer) return;
    clearTimeout(timer);
    this.startingWatchdogs.delete(name);
  }

  private cancelPluginPortProbes(): void {
    for (const timer of this.portProbeTimers.values()) clearTimeout(timer);
    this.portProbeTimers.clear();
    // Keep settled verdicts to avoid repeating diagnostics after each reconcile.
  }

  /**
   * No poll re-attaches a follower now, so one that died under a still-running container re-arms
   * itself (docs/332). Bounded on purpose: a follower that cannot attach at all — docker gone, the
   * container removed while the status still reads running — must not become a permanent timer on
   * an otherwise idle session. Any byte of output proves attachment and restores the budget.
   */
  private scheduleFollowerRearm(name: string): void {
    if (this._disposed) return;
    if (this.services.get(name)?.status !== "running") return;
    if (this.followerRearmTimers.has(name)) return;
    if ((this.followerRearmAttempts.get(name) ?? 0) >= MAX_LOG_FOLLOWER_REARMS) {
      console.warn(
        `[compose:${this.sessionId}] log follower for ${name} failed ${MAX_LOG_FOLLOWER_REARMS} times ` +
        "in a row — giving up until the service is started again",
      );
      return;
    }
    const timer = setTimeout(() => {
      this.followerRearmTimers.delete(name);
      if (this._disposed) return;
      if (this.services.get(name)?.status !== "running") return;
      this.ensureLogFollower(name);
    }, LOG_FOLLOWER_REARM_MS);
    timer.unref?.();
    this.followerRearmTimers.set(name, timer);
  }

  private cancelFollowerRearms(): void {
    for (const timer of this.followerRearmTimers.values()) clearTimeout(timer);
    this.followerRearmTimers.clear();
    this.followerRearmAttempts.clear();
  }

  private cancelStartingWatchdogs(): void {
    for (const timer of this.startingWatchdogs.values()) clearTimeout(timer);
    this.startingWatchdogs.clear();
  }

  private onStartingWatchdogFired(name: string): void {
    if (this._disposed) return;
    const svc = this.services.get(name);
    if (svc?.status !== "starting") return;
    if (this.upInFlight.has(name)) {
      const silentFor = Date.now() - (this.upLastOutputAt.get(name) ?? 0);
      if (silentFor < UP_SILENCE_TIMEOUT_MS) {
        this.armStartingWatchdog(name);
        return;
      }
      console.warn(
        `[compose:${this.sessionId}] compose up for "${name}" has produced no output for ` +
        `${Math.round(silentFor / 1000)}s and has not returned — marking error`,
      );
      this.updateServiceStatus(name, "error", UP_STALLED_MESSAGE);
      return;
    }
    if (this.gatedServices.has(name)) {
      this.armStartingWatchdog(name);
      return;
    }
    console.warn(
      `[compose:${this.sessionId}] service "${name}" has been starting for ` +
      `${Math.round(STARTING_WATCHDOG_MS / 1000)}s with no compose up in flight — marking error`,
    );
    this.updateServiceStatus(name, "error", STARTING_TIMEOUT_MESSAGE);
  }

  private clearContainerIp(name: string): void {
    const svc = this.services.get(name);
    if (svc) delete svc.containerIp;
  }

  private updateServiceStatus(name: string, status: ServiceStatus, error?: string): void {
    const svc = this.services.get(name);
    if (!svc) return;
    svc.status = status;
    svc.error = error;
    // Keep addresses during starting: the poller may have just resolved a restarting container.
    if (status === "stopped" || status === "error") delete svc.containerIp;
    if (status === "starting") {
      this.armStartingWatchdog(name);
    } else {
      this.clearStartingWatchdog(name);
    }
    if (this._startupComplete) {
      this.emit("service_status", { ...svc });
    }
  }

}

function hasLiveAddress(svc: ManagedService): svc is ManagedService & { containerIp: string; port: number } {
  return (
    !!svc.containerIp &&
    !!svc.port &&
    (svc.status === "running" || svc.status === "starting")
  );
}

interface ProjectResolveOptions {
  /** One file for the whole start: an edit of `shipit.yaml` can name another meanwhile. */
  projectFile: string;
  parse: ComposeParseOptions;
  pluginNames: ReadonlySet<string>;
  /** The plugin services' stubs, as a second model file. */
  stdin?: string;
}

interface BuildDefinition {
  service: Record<string, unknown>;
  /** The declarations of the secrets that its build reads. */
  secrets: Record<string, unknown>;
}

interface ResolvedProject {
  model: Record<string, unknown>;
  /** `model.services`. */
  services: Record<string, Record<string, unknown>>;
  projectServices: ComposeService[];
  projectFile: Buffer;
}

/** One start's files, from the before-`up` sequence (docs/318-compose-remaining-escapes, Mechanism 2). */
interface PreparedStart {
  id: string;
  /** The count of `stop()` calls when the start began. */
  stops: number;
  /** The services the user had stopped when the start began, with their `userStopCount`. */
  earlierStops: ReadonlyMap<string, number>;
  /** Every service this start knows, for what its `up` starts as a dependency. */
  definitions: ReadonlyMap<string, Record<string, unknown>>;
  model: ComposeStartModel;
  publicImages: readonly PublicImageUse[];
  namespaces: readonly ServiceNamespaceSpec[];
  /** Writes `model.overrideFile`, which names the namespaces' holders. */
  writeOverride: (holders?: ReadonlyMap<string, string>) => Promise<void>;
  build?: ComposeBuild;
  /** The services the snapshot holds: the named project services and their dependencies. */
  snapshotServices: string[];
  /** Every service of the project file, for orphan removal; absent when this start did not read it. */
  projectServiceNames?: string[];
  serviceEnvDir?: string;
}

function allDefinitions(
  project: Record<string, Record<string, unknown>>,
  plugins: readonly ComposeService[],
): Map<string, Record<string, unknown>> {
  return new Map([
    ...Object.entries(project),
    ...plugins.map((svc): [string, Record<string, unknown>] => [svc.name, svc.pluginDefinition ?? {}]),
  ]);
}

function hasRestartPolicy(svc: Record<string, unknown> | undefined): boolean {
  const deployed = isMapping(svc?.deploy) ? svc.deploy.restart_policy : undefined;
  if (isMapping(deployed)) return deployed.condition !== "none";
  return typeof svc?.restart === "string" && !["", "no", "none"].includes(svc.restart);
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Compose's own rule for a secret or config key; the copy is named after it.
const PROJECT_FILE_KEY = /^[A-Za-z0-9._-]+$/;

/** A failed read of the project file leaves its services unregistered; name that failure, not the name. */
export function unknownServiceError(name: string, failure: ComposeFailure | null): Error {
  if (!failure) return new Error(`Unknown service: ${name}`);
  return new Error(
    `ShipIt has no service "${name}", and its last read of this session's Compose file failed: ${failure.message}`,
  );
}

// Compose could not read or resolve the project file: the start is refused with its message (req 6).
function projectFileError(err: unknown): unknown {
  if (err instanceof ComposeHelperError && err.kind === "failed") {
    return new ComposeValidationError(err.message, "malformed");
  }
  return err;
}

/** The services as the project file has them, once `parseComposeContent` accepted it. */
function rawServices(projectFile: Buffer): Record<string, unknown> {
  const doc: unknown = parseYaml(projectFile.toString("utf-8"), { merge: true });
  return isMapping(doc) && isMapping(doc.services) ? doc.services : {};
}

function parseResolvedModel(stdout: string): Record<string, unknown> {
  let model: unknown;
  try {
    model = parseYaml(stdout);
  } catch (err) {
    throw new ComposeValidationError(
      `ShipIt could not read the model Compose resolved: ${(err as Error).message}`,
      "malformed",
    );
  }
  if (!isMapping(model) || !isMapping(model.services)) {
    throw new ComposeValidationError("Compose's resolved model has no `services` section.", "malformed");
  }
  return unescapeComposeDollars(model) as Record<string, unknown>;
}

function describeExit(exitCode: number, oomKilled?: boolean): string {
  if (exitCode !== 137) return `Exited with code ${exitCode}`;
  if (oomKilled === true) return "Exited with code 137 (OOMKilled)";
  if (oomKilled === false) return "Exited with code 137 (SIGKILL — not an OOM kill)";
  return "Exited with code 137 (likely OOMKilled)";
}
