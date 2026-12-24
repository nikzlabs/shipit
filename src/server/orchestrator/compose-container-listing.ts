import type Docker from "dockerode";

import type { PollerContainer, PollerInspection } from "./service-poller.js";
import { COMPOSE_PROJECT_LABEL, DOCKER_RESTARTS_LABEL } from "./compose-stack-reaper.js";
import { COMPOSE_NETNS_HOLDER_LABEL } from "./compose-netns-holder.js";
import { netnsParentId } from "./egress-orphan-reaper.js";

const COMPOSE_SERVICE_LABEL = "com.docker.compose.service";
const COMPOSE_ONEOFF_LABEL = "com.docker.compose.oneoff";
const NETWORK_ENDED = "The container that holds its network ended. Start the service again.";

/**
 * The Engine API source for {@link PollerContainer}, in place of spawning `docker compose ps` plus
 * one `docker inspect` per container (docs/332). A listing row carries the state, the Compose
 * labels and the per-network address, so a running container needs no inspect at all; it carries
 * no exit code, so an exited one still does.
 */
export function mapEngineContainer(
  ci: Docker.ContainerInfo,
  holders: ReadonlyMap<string, Docker.ContainerInfo> = new Map(),
): PollerContainer {
  const labels = ci.Labels ?? {};
  // A service on a namespace holder has no address of its own (docs/263-compose-service-egress).
  const holderId = netnsParentId(ci.HostConfig?.NetworkMode);
  const holder = holderId ? holders.get(holderId) : undefined;
  const nets = (holder ?? ci).NetworkSettings?.Networks ?? {};
  // Its process can outlive the holder, with no network that anything can repair: only a new start helps.
  const connected = ["running", "paused"].includes(holder?.State ?? "")
    && Object.keys(nets).some((name) => name.startsWith("shipit-session-"));
  const cutOff = holderId !== null && ["running", "restarting"].includes(ci.State ?? "") && !connected;
  const networks: Record<string, string | undefined> = {};
  for (const [name, settings] of Object.entries(nets)) networks[name] = settings?.IPAddress;
  return {
    ref: ci.Id,
    service: labels[COMPOSE_SERVICE_LABEL],
    state: cutOff ? "exited" : ci.State ?? "",
    ...(cutOff ? { exitCode: 1, failure: NETWORK_ENDED } : {}),
    oneOff: labels[COMPOSE_ONEOFF_LABEL] === "True",
    ...(labels[DOCKER_RESTARTS_LABEL] === "true" ? { restarts: true } : {}),
    networks,
  };
}

function mapServiceContainers(list: Docker.ContainerInfo[]): { ci: Docker.ContainerInfo; row: PollerContainer }[] {
  const isHolder = (ci: Docker.ContainerInfo): boolean => Boolean(ci.Labels?.[COMPOSE_NETNS_HOLDER_LABEL]);
  const holders = new Map(list.filter(isHolder).map((ci) => [ci.Id, ci]));
  return list.filter((ci) => !isHolder(ci)).map((ci) => ({ ci, row: mapEngineContainer(ci, holders) }));
}

export function containerProject(ci: Docker.ContainerInfo): string | undefined {
  return ci.Labels?.[COMPOSE_PROJECT_LABEL];
}

async function listByLabels(
  docker: Docker,
  labels: string[],
): Promise<Docker.ContainerInfo[]> {
  return docker.listContainers({ all: true, filters: { label: labels } });
}

export function listProjectContainers(
  docker: Docker,
  project: string,
  stackFilters: string[] = [],
): () => Promise<PollerContainer[]> {
  return async () => {
    const list = await listByLabels(docker, [`${COMPOSE_PROJECT_LABEL}=${project}`, ...stackFilters]);
    return mapServiceContainers(list).map(({ row }) => row);
  };
}

/** One listing for every Compose project on the host, grouped by project (the docs/332 backstop). */
export async function listAllComposeProjects(
  docker: Docker,
  stackFilters: string[] = [],
): Promise<Map<string, PollerContainer[]>> {
  const list = await listByLabels(docker, [COMPOSE_PROJECT_LABEL, ...stackFilters]);
  const byProject = new Map<string, PollerContainer[]>();
  for (const { ci, row } of mapServiceContainers(list)) {
    const project = containerProject(ci);
    if (!project) continue;
    const rows = byProject.get(project);
    if (rows) rows.push(row);
    else byProject.set(project, [row]);
  }
  return byProject;
}

function startFailure(error: string): string {
  // The last one is of a holder that ended while Docker started the service.
  return /network namespace of|network of a non running|\/ns\/net\b/.test(error) ? NETWORK_ENDED : `Docker could not start it: ${error}`;
}

export function inspectContainerViaApi(
  docker: Docker,
): (ref: string) => Promise<PollerInspection> {
  return async (ref) => {
    const info = await docker.getContainer(ref).inspect();
    const nets = info.NetworkSettings?.Networks ?? {};
    const networks: Record<string, string | undefined> = {};
    for (const [name, settings] of Object.entries(nets)) networks[name] = settings?.IPAddress;
    return {
      ...(typeof info.State?.OOMKilled === "boolean" ? { oomKilled: info.State.OOMKilled } : {}),
      ...(typeof info.State?.ExitCode === "number" ? { exitCode: info.State.ExitCode } : {}),
      ...(info.State?.Error ? { failure: startFailure(info.State.Error) } : {}),
      networks,
    };
  };
}

/** `onTopologyChange`: the container runs, so it can call ShipIt from its new address at once. */
export function connectContainerViaApi(
  docker: Docker,
  onTopologyChange?: () => () => void,
): (networkName: string, ref: string) => Promise<void> {
  return async (networkName, ref) => {
    const endTopologyChange = onTopologyChange?.();
    try {
      await docker.getNetwork(networkName).connect({ Container: ref });
    } finally {
      endTopologyChange?.();
    }
  };
}
