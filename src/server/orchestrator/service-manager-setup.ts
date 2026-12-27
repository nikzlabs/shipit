import { ContainerSessionRunner, type InstallCompletion } from "./container-session-runner.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import type { SessionContainerManager } from "./session-container.js";
import { ServiceManager } from "./service-manager.js";
import type { SessionManager } from "./sessions.js";
import type { RepoStore } from "./repo-store.js";
import type { SecretStore } from "./secret-store.js";
import type { CredentialStore } from "./credential-store.js";
import type { LogSource, SessionInfo } from "../shared/types.js";
import type { LogStore } from "./log-store.js";
import type { SessionImages } from "./session-images.js";
import { offeredHostedPreviews } from "./hosted-previews.js";
import { resolveShipitConfig, type ShipitConfig } from "../shared/shipit-config.js";
import { resolveDepsHashInputs } from "../shared/deps-hash.js";
import { evaluateContentKeyReport, type ContentKeyConfig } from "./install-content-key.js";
import { agentLogAppend, appendAgentLog } from "./log-emit.js";
import { collectAccountAgentEnv } from "./secret-resolver.js";
import { getErrorMessage } from "./validation.js";
import { formatOverlayMeasurement, type DepDirPublishOutcome } from "./overlay-publish.js";
import { isOverlayEligible } from "./overlay-session.js";
import { volumeExists } from "./overlay-volume.js";
import { clearActivationState } from "./services/plugin-activation.js";
import { collectPluginCredentialDeclarations } from "./plugin-credentials.js";
import type { PluginComposeService } from "./plugin-compose.js";
import { serializeStackOp } from "./stack-op-queue.js";
import { notePreviewRelayChange } from "./preview-relay-hooks.js";
import { releaseSessionNetworkQueued } from "./session-network-release.js";
import { dockerDesktopCheck, workspaceVolumeDaemonPath } from "./compose-persist.js";
import type { DockerSocketGrant } from "./compose-generator.js";
import type { EgressPolicy } from "./egress-firewall-install.js";
import { ConfinedCompose, composeHelperDaemonPath } from "./compose-helper.js";
import type { ProjectComposeAccess } from "./services/plugin-services.js";
import { readTreeFile } from "../shared/session-tree.js";

/**
 * Compose creates the session network with the first service, so a project whose services are all
 * manual has none until one starts. Docker answers the agent's join with a 404 that names either
 * the network or the container; only the network's absence is expected here.
 */
function sessionNetworkMissing(err: unknown, networkName: string): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes(`network ${networkName} not found`)
    || (/no such network/i.test(msg) && msg.includes(networkName));
}

export function handleStackError(
  runner: SessionRunnerInterface,
  err: Error,
  broadcastLog?: (sessionId: string, source: LogSource, text: string) => void,
): void {
  const text = `[compose] Stack error: ${err.message}`;
  if (broadcastLog) broadcastLog(runner.sessionId, "server", text);
  runner.emitMessage(agentLogAppend("server", text));
}

export async function applyOverlayDepDirs(
  runner: SessionRunnerInterface,
  mgr: ServiceManager,
  deps: {
    containerManager: SessionContainerManager | null;
    session?: SessionInfo;
    workspaceDir: string;
    broadcastLog?: (sessionId: string, source: LogSource, text: string) => void;
    onHoldersRemoved?: () => void;
  },
): Promise<boolean> {
  const { containerManager, session, workspaceDir, broadcastLog } = deps;
  if (!containerManager || !session || !isContainerRunner(runner) || !isOverlayEligible(session)) return false;

  // Volumes must exist first; disposal also resolves readiness.
  await runner.whenWorkerReady();
  if (runner.disposed) return false;

  return applyOverlayDepDirsForSession(runner.sessionId, mgr, {
    containerManager, session, workspaceDir,
    ...(broadcastLog ? { broadcastLog } : {}),
    ...(deps.onHoldersRemoved ? { onHoldersRemoved: deps.onHoldersRemoved } : {}),
  });
}

export async function applyOverlayDepDirsForSession(
  sessionId: string,
  mgr: ServiceManager,
  deps: {
    containerManager: SessionContainerManager;
    session: SessionInfo;
    workspaceDir: string;
    broadcastLog?: (sessionId: string, source: LogSource, text: string) => void;
    /** Set by a caller that starts again the manual services the rotation removed (adoption). */
    onHoldersRemoved?: () => void;
  },
): Promise<boolean> {
  const { containerManager, session, workspaceDir, broadcastLog } = deps;
  if (!isOverlayEligible(session)) return false;

  const warn = (text: string): void => {
    console.warn(`[overlay:${sessionId}] ${text}`);
    if (broadcastLog) broadcastLog(sessionId, "server", `[compose] ${text}`);
  };

  try {
    // Match the provisioned container; workspace configuration may have changed since creation.
    const provisioned = containerManager.provisionedOverlayDepDirs(sessionId);
    const pairs = provisioned ?? (await containerManager.prepareOverlaySpecs({
      sessionId,
      workspaceDir,
      session,
      requireProvisioned: true,
    })).map((s) => ({ depDir: s.depDir, volumeName: s.volumeName }));

    // An empty record is authoritative; an empty fallback must not replace a known set.
    if (pairs.length === 0) {
      if (provisioned) {
        // Clearing a set the services still hold is a change like any other: without reporting it,
        // a service preserved across the restart keeps mounting an overlay the agent no longer has.
        const cleared = mgr.setOverlayDepDirs([]);
        console.log(
          `[overlay:${sessionId}] agent container has no dependency overlay — ` +
          `compose services use the plain workspace directories`,
        );
        return cleared;
      }
      warn(
        `could not tell which dependency overlays the agent container has (no container ` +
        `record, and re-derivation found none) — compose services may see different ` +
        `dependency directories than the agent.`,
      );
      return false;
    }

    const docker = containerManager.dockerClient;
    const usable: { depDir: string; volumeName: string }[] = [];
    for (const pair of pairs) {
      if (await volumeExists(docker, pair.volumeName)) usable.push(pair);
      else {
        warn(
          `${pair.depDir} is overlay-mounted in the agent container but its volume ` +
          `(${pair.volumeName}) is gone, so compose services get the plain directory ` +
          `instead — they will not see the agent's installed dependencies there.`,
        );
      }
    }
    const changed = mgr.setOverlayDepDirs(usable);
    // Rotating a volume can remove service containers without changing volume names.
    const recreated = containerManager.consumeOverlayVolumesRecreated(sessionId);
    if (recreated) {
      deps.onHoldersRemoved?.();
      const manualServices = deps.onHoldersRemoved
        ? "manual services that were running are started again"
        : "a manually-started service needs starting again";
      warn(
        `the dependency overlay was recreated (its base advanced or its mount options ` +
        `changed), so the compose services holding the previous one were removed. ` +
        `Services set to start automatically come back on their own; ${manualServices}.`,
      );
    }
    return changed || recreated;
  } catch (err) {
    warn(
      `could not resolve the dependency overlay (${getErrorMessage(err)}) — compose ` +
      `services may see different dependency directories than the agent.`,
    );
    return false;
  }
}

function isContainerRunner(
  runner: SessionRunnerInterface,
): runner is SessionRunnerInterface & ContainerSessionRunner {
  return runner instanceof ContainerSessionRunner;
}

type WorkerInstallDecision = "skipped" | "started";

/**
 * Whether `mgr` is still the session's registered manager. Read it in the stack queue, immediately
 * before a `start()` or `reconcile()` that waited: `start()` clears a manager's disposal, so one
 * that was taken out and stopped in the meantime would start a stack that nothing stops (docs/091).
 */
function ownsStack(
  serviceManagers: Map<string, ServiceManager>,
  sessionId: string,
  mgr: ServiceManager,
): boolean {
  if (serviceManagers.get(sessionId) === mgr) return true;
  console.log(`[compose:${sessionId}] its manager no longer has the session — not starting the stack`);
  return false;
}

export const CONTAINMENT_CHANGE_STOP_LINE =
  "[compose] Network mode changed since these services started — stopping them and recreating the session network.";

interface RunningService {
  name: string;
  userStops: number;
}

/**
 * Automatic services come back with the reconcile; a manual one that was running needs its own
 * start, unless the user stopped it since adoption.
 */
async function restartServicesStoppedByTransition(
  runner: SessionRunnerInterface,
  mgr: ServiceManager,
  wereRunning: readonly RunningService[],
  broadcastLog: ((sessionId: string, source: LogSource, text: string) => void) | undefined,
): Promise<void> {
  const stillWanted = ({ name, userStops }: RunningService): boolean => {
    const svc = mgr.getService(name);
    return svc?.preview === "manual" && svc.status === "stopped" && mgr.userStopCount(name) === userStops;
  };
  const manual = wereRunning.filter(stillWanted);
  let started = 0;
  for (const svc of manual) {
    // Each start awaits Docker, so a Stop can arrive while an earlier one runs.
    if (!stillWanted(svc)) continue;
    const { name } = svc;
    try {
      await mgr.startService(name);
      started++;
    } catch (err) {
      // startService records the failure on the service, where the panel shows it.
      console.warn(`[compose:${runner.sessionId}] could not start ${name} again after the network change:`, getErrorMessage(err));
    }
  }
  if (manual.length === 0) return;
  appendAgentLog(
    broadcastLog, runner.sessionId, runner, "server",
    `[compose] Started ${started} of ${manual.length} manual service(s) again that were running before the agent container was replaced.`,
  );
}

export function adoptExistingServiceManager(
  runner: SessionRunnerInterface,
  mgr: ServiceManager,
  deps: {
    serviceManagers: Map<string, ServiceManager>;
    composeStopPromises: Map<string, Promise<void>>;
    containerManager: SessionContainerManager | null;
    broadcastLog?: (sessionId: string, source: LogSource, text: string) => void;
    installPromise: Promise<InstallCompletion> | null;
    onInstallDecision: (fn: (decision: WorkerInstallDecision) => void) => void;
    composeConfig?: { file: string; dockerSocket: boolean };
    noProjectCompose?: boolean;
    /** Set where the stack can run an older definition: runs before the reconcile that this then needs. */
    refreshDefinition?: () => Promise<void>;
    secretsLoader?: () => Promise<Record<string, string>>;
    containServicesFn?: (serviceNames: string[]) => Promise<void>;
    firewallPolicy?: EgressPolicy;
    containServiceDns?: boolean;
    containServiceProxy?: boolean;
    resetSessionNetwork?: () => Promise<void>;
    /** Gets the end of the stop for a changed network policy. It does not reject. */
    onPolicyStop?: (done: Promise<void>) => void;
    prepareContainedStartFn?: (serviceNames: string[]) => Promise<void>;
    session?: SessionInfo;
    workspaceDir?: string;
  },
): void {
  const { serviceManagers, composeStopPromises, containerManager, broadcastLog, installPromise, secretsLoader } = deps;

  if (runner.setServiceManager) {
    runner.setServiceManager(mgr);
  }

  if (secretsLoader) {
    mgr.setSecretsLoader(secretsLoader);
  }

  const stackErrorListener = (err: Error) => {
    handleStackError(runner, err, broadcastLog);
  };
  mgr.on("stack_error", stackErrorListener);

  // Claim refresh can change the warm stack's definition before its watcher starts.
  const definitionStale = mgr.preStartedWarm || deps.refreshDefinition !== undefined;
  mgr.preStartedWarm = false;
  if (definitionStale) {
    if (deps.composeConfig && typeof mgr.updateComposeConfig === "function") {
      mgr.updateComposeConfig(deps.composeConfig, { noProjectCompose: deps.noProjectCompose ?? false });
    }
  }

  const containmentChanged = typeof mgr.updateEgressContainment === "function"
    ? mgr.updateEgressContainment(
        deps.containServicesFn,
        deps.containServiceDns ?? false,
        deps.containServiceProxy ?? false,
        deps.prepareContainedStartFn,
        deps.firewallPolicy,
      )
    : false;
  // Read before the policy stop, or the new container's overlay rotation, removes services.
  const runningAtAdoption = mgr.getServices()
    .filter((s) => s.status === "running" || s.status === "starting")
    .map((s) => ({ name: s.name, userStops: mgr.userStopCount(s.name) }));
  if (containmentChanged) {
    console.log(
      `[compose:${runner.sessionId}] egress containment changed since the services started — ` +
      `stopping them (running: ${runningAtAdoption.map((s) => s.name).join(", ") || "none"}) ` +
      "and resetting the session network",
    );
    if (runningAtAdoption.length > 0) {
      appendAgentLog(broadcastLog, runner.sessionId, runner, "server", CONTAINMENT_CHANGE_STOP_LINE);
    }
  }
  const reconcileStack = async (restoreManual: boolean): Promise<void> => {
    await serializeStackOp(runner.sessionId, async () => {
      await deps.refreshDefinition?.();
      if (!ownsStack(serviceManagers, runner.sessionId, mgr)) return;
      try {
        await mgr.reconcile();
      } catch (err) {
        mgr.startError = getErrorMessage(err);
        throw err;
      } finally {
        // A failed automatic service must not keep the manual ones down.
        if (restoreManual) await restartServicesStoppedByTransition(runner, mgr, runningAtAdoption, broadcastLog);
      }
    });
  };
  // Stop old-policy services before waiting for the worker, then reset their network.
  const policyTransition = containmentChanged
    ? mgr.stop().catch((error: unknown) => {
        const normalized = error instanceof Error ? error : new Error(String(error));
        mgr.emit("stack_error", normalized);
        throw normalized;
      })
    : Promise.resolve();
  deps.onPolicyStop?.(policyTransition.catch(() => undefined));
  // The new container must exist before reconnecting it to the surviving network.
  if (containerManager && isContainerRunner(runner)) {
    const networkName = `shipit-session-${runner.sessionId}`;
    // eslint-disable-next-line no-restricted-syntax -- fire-and-forget after async readiness signal
    void runner
      .whenWorkerReady()
      .then(async () => {
        // Refresh mounts before reconcile writes the override.
        let overlayChanged = false;
        let overlayRemovedServices = false;
        if (deps.workspaceDir !== undefined) {
          overlayChanged = await applyOverlayDepDirs(runner, mgr, {
            containerManager,
            session: deps.session,
            workspaceDir: deps.workspaceDir,
            broadcastLog,
            onHoldersRemoved: () => { overlayRemovedServices = true; },
          });
          if (overlayChanged) {
            console.log(
              `[overlay:${runner.sessionId}] dependency overlay mounts changed for the new ` +
              `agent container — reconciling so compose services pick them up`,
            );
          }
        }
        if (containmentChanged) {
          await policyTransition;
          // Disposal resolves the readiness wait too, and another manager can have the network by now.
          if (serviceManagers.get(runner.sessionId) === mgr) await deps.resetSessionNetwork?.();
        }
        if (containmentChanged || overlayChanged || definitionStale) {
          await reconcileStack(containmentChanged || overlayRemovedServices);
        }
        try {
          await containerManager.connectToNetwork(runner.sessionId, networkName);
        } catch (err) {
          // The start of the first service joins again (`ServiceManager.joinSessionNetwork`), so a
          // network that no service has created yet is not a stack failure.
          if (!sessionNetworkMissing(err, networkName)) throw err;
          console.log(
            `[network:${runner.sessionId}] ${networkName} does not exist yet ` +
              "(no Compose service has started) — joining with the first service",
          );
        }
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("already exists")) return;
        const error = err instanceof Error ? err : new Error(msg);
        mgr.emit("stack_error", error);
      });
  } else if (containmentChanged || definitionStale) {
    void (async () => {
      await policyTransition;
      if (serviceManagers.get(runner.sessionId) === mgr) await deps.resetSessionNetwork?.();
      await reconcileStack(containmentChanged);
    })().catch((error: unknown) => {
      mgr.emit("stack_error", error instanceof Error ? error : new Error(getErrorMessage(error)));
    });
  }

  // A skipped install must not stop an already-running warm stack.
  if (installPromise) {
    const p = installPromise;
    // Close only a gate this call opened; another caller may already hold it.
    let opened = false;
    const openGate = (): void => {
      if (!opened) opened = mgr.setInstallRunning(true);
    };
    // Opening the gate clears this latch.
    const wasLatchedFailed = mgr.installGateFailed ?? false;
    deps.onInstallDecision((decision) => { if (decision === "started") openGate(); });
    void (async () => {
      const res = await p;
      // Latch failures; clear an earlier failure only with verified success.
      const provenGood = res.ok && !res.unverified;
      if (!res.ok || (wasLatchedFailed && provenGood)) openGate();
      if (opened) mgr.setInstallRunning(false, { failed: !res.ok });
    })();
  }

  runner.on("disposed", () => {
    if (isContainerRunner(runner) && runner.preserveComposeOnDispose) {
      mgr.off("stack_error", stackErrorListener);
      return;
    }
    mgr.off("stack_error", stackErrorListener);
    serviceManagers.delete(runner.sessionId);
    const removeVolumes = isContainerRunner(runner) && runner.removeVolumesOnDispose;
    trackComposeStop(composeStopPromises, runner.sessionId, mgr, { removeVolumes });
  });
}

const COMPOSE_STOP_WAIT_TIMEOUT_MS = 15_000;

// Placeholder only: noProjectCompose prevents loading an undeclared project file.
const DEFAULT_COMPOSE_CONFIG = { file: "docker-compose.yml", dockerSocket: false } as const;

export type ServiceManagerBuildDeps = Pick<
  ServiceSetupDeps,
  | "sessionManager"
  | "repoStore"
  | "containerManager"
  | "secretStore"
  | "credentialStore"
  | "dockerSecretsConfig"
  | "serviceEnvDir"
  | "composeHelperConfig"
  | "sessionImages"
  | "logStore"
> & Partial<Pick<ServiceSetupDeps, "serviceManagers">>;

/** Where the confined Compose containers find ShipIt's files on the Docker host (docs/318). */
export interface ComposeHelperConfig {
  /** Root-only, in the workspace volume and outside every session; see `composeRegistryLoginDir`. */
  registryLoginDir?: string;
  /** SHIPIT_SERVICE_ENV_HOST_DIR: the service-env directory's Docker-host path, when it is outside the workspace volume. */
  serviceEnvHostDir?: string;
}

type ConfinedComposeDeps = Pick<ServiceSetupDeps, "containerManager" | "serviceEnvDir" | "composeHelperConfig">;

/** The confined runner for one session's Compose commands, and the Docker-host path of its files outside the workspace volume. */
export function buildConfinedCompose(
  sessionId: string,
  workspaceDir: string,
  deps: ConfinedComposeDeps,
): { confined: ConfinedCompose; daemonPath: (orchestratorPath: string) => Promise<string> } {
  const workspaceVolume = process.env.WORKSPACE_VOLUME;
  const { serviceEnvHostDir, registryLoginDir } = deps.composeHelperConfig ?? {};
  const daemonPath = composeHelperDaemonPath({
    ...(workspaceVolume ? { workspaceVolume } : {}),
    serviceEnvDir: deps.serviceEnvDir,
    ...(serviceEnvHostDir ? { serviceEnvHostDir } : {}),
  });
  const confined = new ConfinedCompose({
    sessionId,
    workspaceDir,
    ...(workspaceVolume ? { workspaceVolume } : {}),
    daemonPath,
    ...(registryLoginDir ? { registryLoginDir } : {}),
    ...(process.env.DOCKER_STACK ? { stackName: process.env.DOCKER_STACK } : {}),
  });
  return { confined, daemonPath };
}

/** Plugin readers' access to the project compose file: a confined read per call. */
export function projectComposeAccessFor(
  sessionId: string,
  workspaceDir: string,
  deps: ConfinedComposeDeps & Pick<ServiceSetupDeps, "sessionManager" | "repoStore">,
): ProjectComposeAccess {
  return {
    // Built per read: the state directory is resolved only when a reader needs the file.
    readProjectFile: async (file) =>
      buildConfinedCompose(sessionId, workspaceDir, deps).confined.readProjectFile(file),
    dockerSocketGrant: () => dockerSocketGrantFor(deps.sessionManager.get(sessionId), deps.repoStore),
    opsSession: deps.sessionManager.get(sessionId)?.kind === "ops",
  };
}

function createSecretsLoader(
  sessionId: string,
  deps: Pick<ServiceManagerBuildDeps, "sessionManager" | "secretStore">,
): (() => Promise<Record<string, string>>) | undefined {
  const { sessionManager, secretStore } = deps;
  if (!secretStore) return undefined;
  return async () => {
    const remoteUrl = sessionManager.get(sessionId)?.remoteUrl;
    if (!remoteUrl) return {};
    return secretStore.loadSecrets(remoteUrl);
  };
}

export interface SessionNetworkJoiner {
  connectToNetwork(sessionId: string, networkName: string): Promise<void>;
  dockerClient: {
    getNetwork(name: string): { connect(options: { Container: string }): Promise<unknown> };
  };
}

/**
 * Attach both endpoints ShipIt owns on a session network. They are joined independently on
 * purpose: a failed agent join must not cost the orchestrator its own, or the session runs
 * healthy services behind a preview nothing can route to — and only the agent's attachment is
 * repaired afterwards, by the poller's heal.
 *
 * `networkExpected: false` is a join that follows no `up`. Compose creates the network with the
 * first service, so its absence is not reported there; every other error is.
 */
export async function joinSessionNetworkEndpoints(
  containerManager: SessionNetworkJoiner,
  sessionId: string,
  networkName: string,
  opts: { networkExpected: boolean } = { networkExpected: true },
): Promise<void> {
  const notCreatedYet = (err: unknown): boolean =>
    !opts.networkExpected && sessionNetworkMissing(err, networkName);
  const [agentJoin] = await Promise.allSettled([
    containerManager.connectToNetwork(sessionId, networkName),
    // The preview proxy needs the orchestrator on this network too.
    (async () => {
      try {
        const orchestratorId = (await import("node:os")).hostname();
        const docker = containerManager.dockerClient;
        await docker.getNetwork(networkName).connect({ Container: orchestratorId });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("already exists") && !notCreatedYet(err)) {
          console.warn(`[compose] Failed to connect orchestrator to ${networkName}:`, msg);
        }
      }
    })(),
  ]);
  notePreviewRelayChange();
  if (agentJoin.status === "rejected") {
    const reason: unknown = agentJoin.reason;
    if (notCreatedYet(reason)) return;
    throw reason instanceof Error ? reason : new Error(String(reason));
  }
}

/** A sandbox has no repository to hold the grant, whatever address its workspace names (planning#623). */
export function dockerSocketGrantFor(
  session: SessionInfo | undefined,
  repoStore: Pick<RepoStore, "allowsDockerSocket">,
): DockerSocketGrant {
  if (!session || session.kind === "sandbox" || !session.remoteUrl) return "no_repository";
  return repoStore.allowsDockerSocket(session.remoteUrl) ? "granted" : "not_granted";
}

export function buildServiceManager(args: {
  sessionId: string;
  workspaceDir: string;
  session: SessionInfo | undefined;
  shipitConfig: ShipitConfig;
  deps: ServiceManagerBuildDeps;
}): ServiceManager {
  const { sessionId, workspaceDir, session, shipitConfig, deps } = args;
  const { containerManager, credentialStore, dockerSecretsConfig, serviceEnvDir, logStore } = deps;

  const wsVolume = process.env.WORKSPACE_VOLUME;
  const wsSubpath = wsVolume ? workspaceDir.replace(/^\/workspace\//, "") : undefined;
  const daemonPath = wsVolume && containerManager
    ? workspaceVolumeDaemonPath(containerManager.dockerClient, wsVolume)
    : undefined;

  const accountAgentEnvLoader = credentialStore
    ? () => collectAccountAgentEnv(credentialStore)
    : undefined;
  const helper = buildConfinedCompose(sessionId, workspaceDir, deps);

  return new ServiceManager({
    sessionId,
    workspaceDir,
    composeConfig: shipitConfig.compose ?? DEFAULT_COMPOSE_CONFIG,
    ...(shipitConfig.compose ? {} : { noProjectCompose: true }),
    workspaceVolume: wsVolume,
    workspaceSubpath: wsSubpath,
    ...(daemonPath && containerManager
      ? {
          persistDevicePath: daemonPath,
          resolveWorkspaceDevice: () => daemonPath(workspaceDir),
          isDockerDesktop: dockerDesktopCheck(containerManager.dockerClient),
        }
      : {}),
    stackName: process.env.DOCKER_STACK,
    // The Engine API source for status, in place of spawned Compose CLI queries (docs/332).
    ...(containerManager ? { docker: containerManager.dockerClient } : {}),
    opsSession: session?.kind === "ops",
    dockerSocketGrant: () => dockerSocketGrantFor(deps.sessionManager.get(sessionId), deps.repoStore),
    ...(containerManager ? { sessionGpu: () => containerManager.gpuDecision(sessionId) } : {}),
    secretsLoader: createSecretsLoader(sessionId, deps),
    accountAgentEnvLoader,
    pluginCredentialsLoader: () => collectPluginCredentialDeclarations(workspaceDir),
    ...(dockerSecretsConfig ? { dockerSecretsConfig } : {}),
    serviceEnvDir,
    confinedCompose: helper.confined,
    ...(deps.sessionImages ? { sessionImages: deps.sessionImages } : {}),
    ...(logStore ? { logStore } : {}),
    networkJoinFn: containerManager
      ? (networkName: string, opts: { networkExpected: boolean }) =>
          joinSessionNetworkEndpoints(containerManager, sessionId, networkName, opts)
      : undefined,
    networkReleaseFn: containerManager
      ? () => releaseSessionNetworkQueued(
          containerManager.dockerClient, sessionId, () => deps.serviceManagers?.has(sessionId) ?? false,
        )
      : undefined,
    stackOwnedFn: () => deps.serviceManagers?.has(sessionId) ?? false,
    networkHealFn: containerManager
      ? async (networkName: string) => {
          await containerManager.ensureConnectedToSessionNetwork(sessionId, networkName);
        }
      : undefined,
    containServicesFn: containerManager?.isNetworkIsolated(sessionId)
      ? async (serviceNames: string[]) => {
          await containerManager.containComposeServices(sessionId, serviceNames);
        }
      : undefined,
    ...(containerManager ? { containmentSettledFn: () => containerManager.composeEgressSettled(sessionId) } : {}),
    firewallPolicy: containerManager?.isEgressContained(sessionId) ? "contained" : "open",
    containServiceDns: containerManager?.isEgressDnsContained(sessionId) ?? false,
    containServiceProxy: containerManager?.isEgressProxyContained(sessionId) ?? false,
    ensureSessionNetworkModeFn: containerManager
      ? async (internal: boolean) => containerManager.ensureSessionNetworkMode(sessionId, internal)
      : undefined,
    prepareContainedStartFn: containerManager?.isNetworkIsolated(sessionId)
      ? async () => containerManager.prepareComposeServiceStart(sessionId)
      : undefined,
    ...(containerManager
      ? {
          ensureNamespacesFn: (specs, serviceNames) =>
            containerManager.ensureServiceNamespaces(sessionId, specs, serviceNames),
          releaseNamespacesFn: () => containerManager.releaseServiceNamespaces(sessionId),
        }
      : {}),
    // API trust must track new containers even when egress is unrestricted.
    ...(containerManager
      ? {
          onTopologyChange: () => containerManager.beginContainerTopologyChange(),
          releaseAgentAddress: (networkName: string) => containerManager.releaseAgentAddress(sessionId, networkName),
        }
      : {}),
  });
}

/** Order stops before new starts: both operate on the same Compose project. */
export function trackComposeStop(
  composeStopPromises: Map<string, Promise<void>>,
  sessionId: string,
  mgr: { stop: (opts?: { removeVolumes?: boolean }) => Promise<void> },
  opts: {
    removeVolumes?: boolean;
    onStopped?: () => void;
  } = {},
): void {
  // eslint-disable-next-line no-restricted-syntax -- Promise two-arg form: the success and failure arms must stay separate, so `onStopped` cannot run on a failed stop and a throw inside it cannot be logged as one
  const stopPromise = mgr.stop(opts)
    .then(
      () => {
        try {
          opts.onStopped?.();
        } catch (err: unknown) {
          console.error(`[compose:${sessionId}] onStopped callback threw:`, err);
        }
      },
      (err: unknown) => {
        console.error(`[compose:${sessionId}] Failed to stop compose stack:`, err);
      },
    )
    .finally(() => {
      // Only clear our entry — a fresh stop may have replaced it.
      if (composeStopPromises.get(sessionId) === stopPromise) {
        composeStopPromises.delete(sessionId);
      }
    });
  composeStopPromises.set(sessionId, stopPromise);
}

export async function awaitComposeStop(
  composeStopPromises: Map<string, Promise<void>>,
  sessionId: string,
): Promise<void> {
  const pending = composeStopPromises.get(sessionId);
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn(
        `[compose:${sessionId}] Prior stop did not complete within ${COMPOSE_STOP_WAIT_TIMEOUT_MS}ms — proceeding anyway`,
      );
      resolve();
    }, COMPOSE_STOP_WAIT_TIMEOUT_MS);
    timer.unref?.();
  });
  await Promise.race([pending, timeout]);
  if (timer) clearTimeout(timer);
}

export interface ServiceSetupDeps {
  sessionManager: SessionManager;
  repoStore: RepoStore;
  serviceManagers: Map<string, ServiceManager>;
  composeStopPromises: Map<string, Promise<void>>;
  composeWarnings: Map<string, string>;
  composeNotConfigured: Set<string>;
  containerManager: SessionContainerManager | null;
  secretStore?: SecretStore;
  dockerSecretsConfig?: { internalDir: string; hostDir?: string; entrypointSourcePath: string };
  serviceEnvDir: string;
  composeHelperConfig?: ComposeHelperConfig;
  sessionImages?: SessionImages;
  logStore?: LogStore;
  activatePluginRepos?: (
    sessionId: string,
    workspaceDir: string,
    onSettled?: (sessionId: string) => void,
  ) => void;
  resolvePluginServices?: (
    sessionId: string,
    workspaceDir: string,
  ) => Promise<PluginComposeService[]>;
  broadcastLog?: (sessionId: string, source: LogSource, text: string) => void;
  credentialStore?: CredentialStore;
  publishOverlayBases?: (args: {
    runner: ContainerSessionRunner;
    session: SessionInfo;
    installOk: boolean;
    installCommands?: string[];
  }) => Promise<DepDirPublishOutcome[]>;
}

/** Runners whose setup met an invalid shipit.yaml: a stack retained for the session is not adopted yet. */
const setupRefused = new WeakSet<SessionRunnerInterface>();
/** The stacks they did not adopt. A later runner can be the one that applies the corrected file. */
const unadoptedStacks = new WeakSet<ServiceManager>();

export function setupServiceManager(
  runner: SessionRunnerInterface,
  deps: ServiceSetupDeps,
  parsedConfig?: ShipitConfig,
): void {
  const {
    sessionManager,
    repoStore,
    serviceManagers,
    composeStopPromises,
    composeWarnings,
    composeNotConfigured,
    containerManager,
    broadcastLog,
    credentialStore,
    publishOverlayBases,
  } = deps;
  const session = sessionManager.get(runner.sessionId);
  const workspaceDir = session?.workspaceDir ?? runner.sessionDir;

  const remoteUrl = session?.remoteUrl;
  if (remoteUrl && !repoStore.isTrusted(remoteUrl)) {
    console.log(`[trust] Deferring install + compose for untrusted remote ${remoteUrl} (session ${runner.sessionId})`);
    return;
  }

  let shipitConfig;
  try {
    shipitConfig = parsedConfig ?? resolveShipitConfig(workspaceDir);
  } catch (err) {
    console.warn(`[compose:${runner.sessionId}] shipit.yaml is invalid — install and Compose setup skipped`);
    const message = `shipit.yaml is invalid — no install or service was started:\n${getErrorMessage(err)}`;
    composeWarnings.set(runner.sessionId, message);
    runner.emitMessage({ type: "compose_error", sessionId: runner.sessionId, message });
    const retained = serviceManagers.get(runner.sessionId);
    // A viewer that attaches gets the newest reason, not an earlier Compose failure.
    if (retained) {
      retained.startError = null;
      unadoptedStacks.add(retained);
    }
    if (setupRefused.has(runner)) return;
    setupRefused.add(runner);
    runner.on("disposed", () => {
      composeWarnings.delete(runner.sessionId);
      if (!setupRefused.has(runner)) return;
      const mgr = serviceManagers.get(runner.sessionId);
      if (!mgr || (isContainerRunner(runner) && runner.preserveComposeOnDispose)) return;
      serviceManagers.delete(runner.sessionId);
      const removeVolumes = isContainerRunner(runner) && runner.removeVolumesOnDispose;
      trackComposeStop(composeStopPromises, runner.sessionId, mgr, { removeVolumes });
    });
    return;
  }

  setupRefused.delete(runner);
  runner.emitMessage({
    type: "hosted_previews",
    sessionId: runner.sessionId,
    previews: offeredHostedPreviews(session, shipitConfig.hostedPreviews),
  });

  // Store warnings for viewers that attach after setup emits them.
  if (shipitConfig.warnings.length > 0) {
    const text = `shipit.yaml needs migration:\n${shipitConfig.warnings.map(w => `• ${w}`).join("\n")}`;
    composeWarnings.set(runner.sessionId, text);
    runner.emitMessage({ type: "compose_error", sessionId: runner.sessionId, message: text });
    runner.on("disposed", () => composeWarnings.delete(runner.sessionId));
  } else if (composeWarnings.has(runner.sessionId)) {
    composeWarnings.delete(runner.sessionId);
    runner.emitMessage({ type: "compose_error", sessionId: runner.sessionId, message: "" });
  }

  // Queued before anything below can reconcile: adoption can stop the stack first.
  let adoptionStop: Promise<void> = Promise.resolve();
  if (serviceManagers.has(runner.sessionId)) void serializeStackOp(runner.sessionId, async () => adoptionStop);

  deps.activatePluginRepos?.(runner.sessionId, workspaceDir, emitPluginReposUpdated(runner, deps));
  runner.on("disposed", () => clearActivationState(runner.sessionId));

  const installCommands = shipitConfig.agent.install;
  let installPromise: Promise<InstallCompletion> | null = null;
  const installStartedAt = Date.now();
  if (runner instanceof ContainerSessionRunner) {
    runner.setDepReinstallInputs(
      installCommands,
      resolveDepsHashInputs(installCommands, shipitConfig.agent.installInputs, workspaceDir) ?? [],
    );
    reportContentKeyState(runner.sessionId, workspaceDir, shipitConfig.agent);
  }
  // Adoption subscribes synchronously; replay the worker's decision if it arrived first.
  const decisionListeners: ((d: WorkerInstallDecision) => void)[] = [];
  let observedDecision: WorkerInstallDecision | undefined;
  const onInstallDecision = (fn: (d: WorkerInstallDecision) => void): void => {
    if (observedDecision) fn(observedDecision);
    else decisionListeners.push(fn);
  };
  if (installCommands.length > 0 && runner instanceof ContainerSessionRunner) {
    // Read before adoption clears it: "started" on a warm stack means the gate stops its services.
    const warmStack = serviceManagers.get(runner.sessionId)?.preStartedWarm === true;
    installPromise = runner.runInstall(installCommands, {
      onWorkerDecision: (decision) => {
        console.log(
          `[timing] install-decision for ${runner.sessionId} decision=${decision} ` +
            `warm-stack=${warmStack ? "yes" : "no"} took=${Date.now() - installStartedAt}ms`,
        );
        observedDecision = decision;
        for (const fn of decisionListeners) fn(decision);
      },
    }).catch((err: unknown) => {
      console.error(`[install:${runner.sessionId}] Install failed:`, getErrorMessage(err));
      return { ok: false };
    });
  }

  if (installPromise && publishOverlayBases && session && runner instanceof ContainerSessionRunner) {
    const p = installPromise;
    const r = runner;
    const s = session;
    void (async () => {
      const res = await p;
      // Read the clock before the publish: for pnpm the publish builds a base, and that time is not
      // install time.
      const installDurationMs = Date.now() - installStartedAt;
      // Unverified completion cannot certify a shared dependency base.
      if (res.unverified) return;
      try {
        const outcomes = await publishOverlayBases({
          runner: r,
          session: s,
          installOk: res.ok,
          installCommands,
        });
        if (outcomes.length > 0 && s.remoteUrl) {
          console.log(formatOverlayMeasurement({
            sessionId: r.sessionId,
            repoUrl: s.remoteUrl,
            installOk: res.ok,
            installDurationMs,
            outcomes,
          }));
        }
        // Counts keep repo-declared path names out of the ops-readable log.
        const failed = outcomes.filter(
          (o) => o.outcome === "error" || o.outcome === "build-failed",
        ).length;
        if (failed > 0) {
          appendAgentLog(
            broadcastLog,
            r.sessionId,
            r,
            "server",
            `Dependency cache: ${failed} of ${outcomes.length} dependency directories could not be snapshotted as a shared base. Later sessions of this repository reinstall instead of reusing it.`,
          );
        }
      } catch (err) {
        console.error(`[overlay-publish:${r.sessionId}] publish failed:`, getErrorMessage(err));
      }
    })();
  }

  if (credentialStore && runner instanceof ContainerSessionRunner) {
    const mcpPackages = Object.values(credentialStore.getAllMcpServers())
      .filter((s) => s.enabled && s.type === "stdio" && s.npmPackage)
      .map((s) => (s as { npmPackage?: string }).npmPackage)
      .filter((p): p is string => !!p);
    if (mcpPackages.length > 0) {
      void runner.installMcpPackages(mcpPackages).catch((err: unknown) => {
        console.error(`[mcp-install:${runner.sessionId}] failed:`, getErrorMessage(err));
      });
    }
  }

  const pluginsMayProvideServices = shipitConfig.plugins.uses.length > 0;
  if (!shipitConfig.compose && !pluginsMayProvideServices) {
    const removed = serviceManagers.get(runner.sessionId);
    if (removed && unadoptedStacks.has(removed) && composeRemovalIsTrustworthy(workspaceDir)) {
      serviceManagers.delete(runner.sessionId);
      trackComposeStop(composeStopPromises, runner.sessionId, removed);
    }
    composeNotConfigured.add(runner.sessionId);
    runner.emitMessage({ type: "compose_not_configured", sessionId: runner.sessionId });
    runner.on("disposed", () => composeNotConfigured.delete(runner.sessionId));
    return;
  }
  // Clears the viewer's "not configured" before a start that can fail without a service list.
  if (composeNotConfigured.delete(runner.sessionId)) {
    runner.emitMessage({ type: "service_list", sessionId: runner.sessionId, services: [] });
  }

  const existing = serviceManagers.get(runner.sessionId);
  if (existing) {
    const containServicesFn = containerManager?.isNetworkIsolated(runner.sessionId)
      ? async (serviceNames: string[]) => containerManager.containComposeServices(runner.sessionId, serviceNames)
      : undefined;
    adoptExistingServiceManager(runner, existing, {
      serviceManagers,
      composeStopPromises,
      containerManager,
      broadcastLog,
      installPromise,
      onInstallDecision,
      secretsLoader: createSecretsLoader(runner.sessionId, deps),
      containServicesFn,
      firewallPolicy: containerManager?.isEgressContained(runner.sessionId) ? "contained" : "open",
      containServiceDns: containerManager?.isEgressDnsContained(runner.sessionId) ?? false,
      containServiceProxy: containerManager?.isEgressProxyContained(runner.sessionId) ?? false,
      resetSessionNetwork: containerManager
        ? async () => containerManager.resetSessionNetwork(runner.sessionId)
        : undefined,
      prepareContainedStartFn: containerManager?.isNetworkIsolated(runner.sessionId)
        ? async () => containerManager.prepareComposeServiceStart(runner.sessionId)
        : undefined,
      session,
      workspaceDir,
      composeConfig: shipitConfig.compose ?? DEFAULT_COMPOSE_CONFIG,
      noProjectCompose: !shipitConfig.compose,
      refreshDefinition: unadoptedStacks.delete(existing)
        ? async () => {
            if ((await resolvePluginServicesInto(runner, workspaceDir, existing, deps)).changed) {
              runner.emitMessage({ type: "plugin_repos_updated", sessionId: runner.sessionId });
            }
          }
        : undefined,
      onPolicyStop: (done) => { adoptionStop = done; },
    });
    // The next edit clears the migration warning of this one, so it must find it.
    if (!parsedConfig) composeWarnings.delete(runner.sessionId);
    return;
  }

  const mgr = buildServiceManager({
    sessionId: runner.sessionId,
    workspaceDir,
    session,
    shipitConfig,
    deps,
  });

  serviceManagers.set(runner.sessionId, mgr);
  composeWarnings.delete(runner.sessionId);

  if (runner.setServiceManager) {
    runner.setServiceManager(mgr);
  }

  const stackErrorListener = (err: Error) => {
    handleStackError(runner, err, broadcastLog);
  };
  mgr.on("stack_error", stackErrorListener);

  if (installPromise) {
    mgr.setInstallRunning(true);
    const p = installPromise;
    void (async () => {
      const res = await p;
      mgr.setInstallRunning(false, { failed: !res.ok });
    })();
  }

  runner.on("disposed", () => {
    if (isContainerRunner(runner) && runner.preserveComposeOnDispose) {
      mgr.off("stack_error", stackErrorListener);
      return;
    }
    serviceManagers.delete(runner.sessionId);
    const removeVolumes = isContainerRunner(runner) && runner.removeVolumesOnDispose;
    trackComposeStop(composeStopPromises, runner.sessionId, mgr, { removeVolumes });
  });

  void (async () => {
    await awaitComposeStop(composeStopPromises, runner.sessionId);
    await applyOverlayDepDirs(runner, mgr, { containerManager, session, workspaceDir, broadcastLog });
    // Resolve and start under one stack operation so activation cannot reconcile between them.
    await serializeStackOp(runner.sessionId, async () => {
      await resolvePluginServicesInto(runner, workspaceDir, mgr, deps);
      // Readiness waits can outlive the runner; start() would revive an orphaned manager.
      if (runner instanceof ContainerSessionRunner && runner.disposed) {
        console.log(`[compose:${runner.sessionId}] runner disposed before compose start — skipping`);
        return;
      }
      if (!ownsStack(serviceManagers, runner.sessionId, mgr)) return;
      try {
        await mgr.start();
        console.log(`[compose:${runner.sessionId}] Compose stack started`);
      } catch (err) {
        const errMsg = getErrorMessage(err);
        console.error(`[compose:${runner.sessionId}] Failed to start compose stack:`, errMsg);
        mgr.startError = errMsg;
        runner.emitMessage({
          type: "compose_error",
          sessionId: runner.sessionId,
          message: errMsg,
        });
        if (broadcastLog) {
          broadcastLog(runner.sessionId, "server", `[compose] Failed to start: ${errMsg}`);
        }
      }
    });
  })();
}

function sameCommands(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((cmd, i) => cmd === b[i]);
}

/** Config resolution defaults on read errors; those must not trigger stack removal. */
function composeRemovalIsTrustworthy(workspaceDir: string): boolean {
  try {
    readTreeFile(workspaceDir, "shipit.yaml");
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

type PluginServiceRefreshDeps = Pick<
  ServiceSetupDeps,
  "sessionManager" | "serviceManagers" | "resolvePluginServices"
>;

export function emitPluginReposUpdated(
  runner: SessionRunnerInterface,
  deps: PluginServiceRefreshDeps,
): (sessionId: string) => void {
  return (sessionId: string) => {
    runner.emitMessage({ type: "plugin_repos_updated", sessionId });
    void deps.serviceManagers.get(sessionId)?.refreshSecretsStatus().catch((err: unknown) => {
      console.warn(`[plugins:${sessionId}] secrets status resync failed:`, getErrorMessage(err));
    });
    const container = runner as SessionRunnerInterface & { preparePlugins?: () => Promise<void> };
    void container.preparePlugins?.();
    void refreshPluginServices(runner, deps);
  };
}

async function refreshPluginServices(
  runner: SessionRunnerInterface,
  deps: PluginServiceRefreshDeps,
): Promise<void> {
  const mgr = deps.serviceManagers.get(runner.sessionId);
  if (!mgr || !deps.resolvePluginServices) return;
  const session = deps.sessionManager.get(runner.sessionId);
  const workspaceDir = session?.workspaceDir ?? runner.sessionDir;
  try {
    await serializeStackOp(runner.sessionId, async () => {
      const { changed, count } = await resolvePluginServicesInto(
        runner, workspaceDir, mgr, deps,
      );
      if (!changed) return;
      if (!ownsStack(deps.serviceManagers, runner.sessionId, mgr)) return;
      console.log(
        `[plugins:${runner.sessionId}] plugin services changed (${count}) — reconciling`,
      );
      await mgr.reconcile();
    });
  } catch (err) {
    console.error(`[plugins:${runner.sessionId}] plugin service reconcile failed:`, getErrorMessage(err));
  }
}

/** Caller must hold the non-reentrant stack operation through resolution and start/reconcile. */
async function resolvePluginServicesInto(
  runner: SessionRunnerInterface,
  workspaceDir: string,
  mgr: ServiceManager,
  deps: Pick<ServiceSetupDeps, "resolvePluginServices">,
): Promise<{ changed: boolean; count: number }> {
  const { sessionId } = runner;
  if (!deps.resolvePluginServices) return { changed: false, count: 0 };
  try {
    const services = await deps.resolvePluginServices(sessionId, workspaceDir);
    const changed = mgr.setPluginServices(services);
    // docs/327 — also after a shipit.yaml edit, which reaches here with the plugins unchanged.
    void runner.syncServiceMcp?.();
    return { changed, count: services.length };
  } catch (err) {
    console.error(`[plugins:${sessionId}] service resolution failed:`, getErrorMessage(err));
    return { changed: false, count: 0 };
  }
}

function reportContentKeyState(
  sessionId: string,
  workspaceDir: string,
  agent: ContentKeyConfig,
): void {
  if (!evaluateContentKeyReport(workspaceDir, agent)) return;
  console.warn(
    `[install:${sessionId}] agent.install is not content-keyable and agent.install-inputs is ` +
      "not declared — the cross-commit install skip and the post-rewrite dependency re-check " +
      "are both off for this session (see session diagnostics)",
  );
}

export function applyShipitConfigChange(
  runner: SessionRunnerInterface,
  deps: ServiceSetupDeps,
): void {
  const {
    sessionManager,
    serviceManagers,
    composeStopPromises,
    composeWarnings,
    composeNotConfigured,
  } = deps;

  const session = sessionManager.get(runner.sessionId);
  const workspaceDir = session?.workspaceDir ?? runner.sessionDir;
  // Unreadable reads as empty, which is no correction.
  if (setupRefused.has(runner) && !composeRemovalIsTrustworthy(workspaceDir)) return;

  const mgr = serviceManagers.get(runner.sessionId);
  if (!mgr) {
    setupServiceManager(runner, deps);
    return;
  }

  let shipitConfig;
  try {
    shipitConfig = resolveShipitConfig(workspaceDir);
  } catch (err) {
    const message = `shipit.yaml is invalid — keeping the previous configuration:\n${getErrorMessage(err)}`;
    composeWarnings.set(runner.sessionId, message);
    runner.emitMessage({ type: "compose_error", sessionId: runner.sessionId, message });
    return;
  }

  if (setupRefused.has(runner)) {
    setupServiceManager(runner, deps, shipitConfig);
    return;
  }
  runner.emitMessage({
    type: "hosted_previews",
    sessionId: runner.sessionId,
    previews: offeredHostedPreviews(session, shipitConfig.hostedPreviews),
  });

  if (shipitConfig.warnings.length > 0) {
    const text = `shipit.yaml needs migration:\n${shipitConfig.warnings.map(w => `• ${w}`).join("\n")}`;
    composeWarnings.set(runner.sessionId, text);
    runner.emitMessage({ type: "compose_error", sessionId: runner.sessionId, message: text });
  } else if (composeWarnings.has(runner.sessionId)) {
    composeWarnings.delete(runner.sessionId);
    runner.emitMessage({ type: "compose_error", sessionId: runner.sessionId, message: "" });
  }

  deps.activatePluginRepos?.(runner.sessionId, workspaceDir, emitPluginReposUpdated(runner, deps));

  if (runner instanceof ContainerSessionRunner) {
    const nextCommands = shipitConfig.agent.install;
    // install-inputs can change without changing the commands.
    reportContentKeyState(runner.sessionId, workspaceDir, shipitConfig.agent);
    if (!sameCommands(runner.appliedInstallCommands, nextCommands)) {
      console.log(
        `[install:${runner.sessionId}] agent.install changed — re-running (${nextCommands.length} command(s))`,
      );
      runner.setDepReinstallInputs(
        nextCommands,
        resolveDepsHashInputs(nextCommands, shipitConfig.agent.installInputs, workspaceDir) ?? [],
      );
      runner.requestDepReinstall();
    }
  }

  if (!shipitConfig.compose && shipitConfig.plugins.uses.length === 0) {
    if (!composeRemovalIsTrustworthy(workspaceDir)) {
      console.warn(
        `[compose:${runner.sessionId}] shipit.yaml unreadable — keeping the running stack`,
      );
      return;
    }
    console.log(`[compose:${runner.sessionId}] compose config removed — stopping stack`);
    serviceManagers.delete(runner.sessionId);
    runner.setServiceManager?.(null);
    trackComposeStop(composeStopPromises, runner.sessionId, mgr);
    composeNotConfigured.add(runner.sessionId);
    runner.emitMessage({ type: "compose_not_configured", sessionId: runner.sessionId });
    return;
  }

  composeNotConfigured.delete(runner.sessionId);
  const nextComposeConfig = shipitConfig.compose ?? DEFAULT_COMPOSE_CONFIG;
  if (mgr.updateComposeConfig(nextComposeConfig, { noProjectCompose: !shipitConfig.compose })) {
    console.log(
      `[compose:${runner.sessionId}] compose config changed — reconciling against ${nextComposeConfig.file}`,
    );
  }
  void serializeStackOp(runner.sessionId, async () => {
    // Recheck name collisions against the edited project file before generating its override.
    if ((await resolvePluginServicesInto(runner, workspaceDir, mgr, deps)).changed) {
      runner.emitMessage({ type: "plugin_repos_updated", sessionId: runner.sessionId });
    }
    if (ownsStack(serviceManagers, runner.sessionId, mgr)) await mgr.reconcile();
  }).catch((err: unknown) => {
    const errMsg = getErrorMessage(err);
    console.error(`[compose:${runner.sessionId}] Reconcile after config change failed:`, errMsg);
    mgr.startError = errMsg;
    runner.emitMessage({ type: "compose_error", sessionId: runner.sessionId, message: errMsg });
    deps.broadcastLog?.(runner.sessionId, "server", `[compose] Reconcile failed: ${errMsg}`);
  });
}
