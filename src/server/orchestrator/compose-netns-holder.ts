import { createHash } from "node:crypto";
import type Docker from "dockerode";
import { COMPOSE_PROJECT_LABEL, composeProjectName } from "./compose-stack-reaper.js";
import { NO_HOST_ADDRESS_OPTION } from "./egress-firewall.js";
import { EGRESS_RESOLVER_LABEL } from "./egress-dns-install.js";
import { netnsParentId, reapParentlessEgressSidecars } from "./egress-orphan-reaper.js";

/**
 * A container ShipIt owns that holds one service's network namespace (docs/263-compose-service-egress).
 * The `shipit-egress-` prefix makes the Docker proxy refuse it, as it refuses ShipIt's sidecars.
 */
export const COMPOSE_NETNS_HOLDER_LABEL = "shipit-egress-netns-holder";
const HOLDER_CONFIG_LABEL = "shipit-egress-netns-config";

const HOLDER_MEMORY_BYTES = 64 * 1024 * 1024;
const HOLDER_PIDS_LIMIT = 16;
const LISTEN_TIMEOUT_SECONDS = 10;

/** What a service declares about its network, which Docker accepts only on the namespace's owner. */
export interface ServiceNamespaceSpec {
  service: string;
  aliases: string[];
  hostname?: string;
  domainname?: string;
  extraHosts: string[];
  dns: string[];
  dnsSearch: string[];
  dnsOptions: string[];
  sysctls: Record<string, string>;
}

export interface ServiceNamespaceLease {
  /** The holder's container id, by service. */
  holders: ReadonlyMap<string, string>;
  settle(): Promise<void>;
}

type Definition = Record<string, unknown>;

function isMapping(value: unknown): value is Definition {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function pairs(value: unknown): [string, string][] {
  if (isMapping(value)) return Object.entries(value).map(([key, entry]) => [key, String(entry)]);
  return strings(value).map((entry) => {
    const at = entry.search(/[=:]/);
    return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
  });
}

function runsOneContainer(svc: Definition): boolean {
  const replicas = isMapping(svc.deploy) ? svc.deploy.replicas : undefined;
  return [svc.scale, replicas].every((count) => count === undefined || count === null || Number(count) === 1);
}

function linkTargets(svc: Definition): { service: string; alias: string }[] {
  // An interpolated link is in the resolved definition of its service.
  return strings(svc.links).filter((link) => !link.includes("$")).map((link) => {
    const [service, alias] = link.split(":", 2);
    return { service, alias: alias || service };
  });
}

/**
 * Takes the network fields out of each definition and returns them as holder specs. A service keeps
 * its own namespace, and is contained after it starts, when it runs several containers (they cannot
 * share ports) or names a `network_mode` of its own. `linking` is every service whose `links` can
 * name one of these: with the whole project, a holder does not depend on what else is starting.
 */
export function takeServiceNamespaces(
  definitions: ReadonlyMap<string, Definition>,
  linking: Iterable<unknown> = [],
): ServiceNamespaceSpec[] {
  const specs = new Map<string, ServiceNamespaceSpec>();
  const links = [...linking, ...definitions.values()].filter(isMapping).flatMap(linkTargets);
  for (const [service, svc] of definitions) {
    if (svc.network_mode !== undefined && svc.network_mode !== null) continue;
    if (!runsOneContainer(svc)) continue;
    const sysctls = pairs(svc.sysctls);
    const own = sysctls.filter(([key]) => !key.startsWith("net."));
    specs.set(service, {
      service,
      aliases: [service, ...strings(svc.container_name)],
      ...(typeof svc.hostname === "string" ? { hostname: svc.hostname } : {}),
      ...(typeof svc.domainname === "string" ? { domainname: svc.domainname } : {}),
      extraHosts: pairs(svc.extra_hosts).map(([host, address]) => `${host}:${address}`),
      dns: strings(svc.dns),
      dnsSearch: strings(svc.dns_search),
      dnsOptions: strings(svc.dns_opt),
      sysctls: Object.fromEntries(sysctls.filter(([key]) => key.startsWith("net."))),
    });
    for (const field of [
      "networks", "hostname", "domainname", "extra_hosts", "dns", "dns_search", "dns_opt", "links", "expose",
      "sysctls",
    ]) Reflect.deleteProperty(svc, field);
    if (own.length > 0) svc.sysctls = Object.fromEntries(own);
    // They differ only when the Docker daemon restarts: `always` then also starts a service the user stopped.
    if (svc.restart === "always" || svc.restart === "any") svc.restart = "unless-stopped";
  }
  for (const { service, alias } of links) specs.get(service)?.aliases.push(alias);
  return [...specs.values()].map((spec) => ({ ...spec, aliases: [...new Set(spec.aliases)].sort() }));
}

/** `names` and every service they depend on: what one `up` creates or recreates. */
export function startClosure(names: Iterable<string>, definitions: ReadonlyMap<string, Definition>): Set<string> {
  const reached = new Set<string>();
  const queue = [...names];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (reached.has(name)) continue;
    reached.add(name);
    const depends = definitions.get(name)?.depends_on;
    queue.push(...(isMapping(depends) ? Object.keys(depends) : strings(depends)));
  }
  return reached;
}

export interface EnsureNetnsHoldersOptions {
  docker: Docker;
  sessionId: string;
  sidecarImage: string;
  specs: readonly ServiceNamespaceSpec[];
  /** The controlled resolver runs in the namespace. */
  dnsEnabled: boolean;
  /** The SNI proxy runs in the namespace. */
  proxyEnabled: boolean;
  /** Ownership labels (planning#584). */
  labels: Record<string, string>;
}

function statusCode(error: unknown): number {
  return error && typeof error === "object" && "statusCode" in error ? Number(error.statusCode) : 0;
}

/**
 * Compose creates this network with the first service; a holder needs it earlier. The labels are
 * Compose's own, so its `down` and the stack reaper still remove it.
 */
async function ensureSessionNetwork(opts: EnsureNetnsHoldersOptions, name: string): Promise<void> {
  try {
    await opts.docker.getNetwork(name).inspect();
    return;
  } catch (error) {
    if (statusCode(error) !== 404) throw error;
  }
  try {
    await opts.docker.createNetwork({
      Name: name,
      Driver: "bridge",
      Internal: true,
      EnableIPv6: false,
      Options: { ...NO_HOST_ADDRESS_OPTION },
      Labels: {
        ...opts.labels,
        [COMPOSE_PROJECT_LABEL]: composeProjectName(opts.sessionId),
        "com.docker.compose.network": "shipit-session",
      },
    });
  } catch (error) {
    if (statusCode(error) !== 409) throw error;
  }
}

function holderRequest(
  opts: EnsureNetnsHoldersOptions,
  spec: ServiceNamespaceSpec,
  network: string,
): Docker.ContainerCreateOptions {
  const { aliases, service: _service, ...config } = spec;
  const request = {
    Image: opts.sidecarImage,
    Entrypoint: ["/bin/sleep"],
    Cmd: ["infinity"],
    // PID 1 ignores SIGTERM, and each teardown would wait out its grace period.
    StopSignal: "SIGKILL",
    ...(config.hostname !== undefined ? { Hostname: config.hostname } : {}),
    ...(config.domainname !== undefined ? { Domainname: config.domainname } : {}),
    HostConfig: {
      NetworkMode: network,
      // Docker's DNS still forwards on an internal network; an unroutable upstream stops that.
      Dns: opts.dnsEnabled ? ["192.0.2.1"] : config.dns,
      DnsSearch: config.dnsSearch,
      DnsOptions: config.dnsOptions,
      ExtraHosts: config.extraHosts,
      Sysctls: {
        ...config.sysctls,
        ...(opts.proxyEnabled ? { "net.ipv4.conf.all.route_localnet": "1" } : {}),
      },
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      Memory: HOLDER_MEMORY_BYTES,
      PidsLimit: HOLDER_PIDS_LIMIT,
      ReadonlyRootfs: true,
    },
  };
  return {
    ...request,
    Labels: {
      ...opts.labels,
      "shipit-parent-session": opts.sessionId,
      // Without a config hash, Compose ignores the holder; with the project, ShipIt's own listings see it.
      [COMPOSE_PROJECT_LABEL]: composeProjectName(opts.sessionId),
      [COMPOSE_NETNS_HOLDER_LABEL]: spec.service,
      [HOLDER_CONFIG_LABEL]: createHash("sha256").update(JSON.stringify({ request, aliases })).digest("hex").slice(0, 16),
    },
    NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: aliases } } },
  };
}

function isReusable(entry: Docker.ContainerInfo, request: Docker.ContainerCreateOptions, network: string): boolean {
  return entry.State === "running"
    && Boolean(entry.NetworkSettings?.Networks?.[network]?.IPAddress)
    && entry.Labels?.[HOLDER_CONFIG_LABEL] === request.Labels?.[HOLDER_CONFIG_LABEL];
}

async function removeHolder(docker: Docker, id: string): Promise<void> {
  try {
    await docker.getContainer(id).remove({ force: true, v: true });
  } catch (error) {
    if (statusCode(error) !== 404 && statusCode(error) !== 409) throw error;
  }
}

async function removeHolders(docker: Docker, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await Promise.all(ids.map((id) => removeHolder(docker, id)));
  await reapParentlessEgressSidecars(docker, { parentIds: ids });
}

function listSessionContainers(docker: Docker, sessionId: string): Promise<Docker.ContainerInfo[]> {
  return docker.listContainers({ all: true, filters: { label: [`shipit-parent-session=${sessionId}`] } });
}

function listHolders(docker: Docker, sessionId: string): Promise<Docker.ContainerInfo[]> {
  return docker.listContainers({
    all: true,
    filters: { label: [`shipit-parent-session=${sessionId}`, COMPOSE_NETNS_HOLDER_LABEL] },
  });
}

/**
 * A running holder for each spec, on the session network only; the caller contains them before any
 * service joins. A kept holder keeps its id, so Compose does not recreate the service on it. A
 * replaced one stays, for `retireNetnsHolders`: its service still runs, and the start can fail.
 */
export async function ensureNetnsHolders(
  opts: EnsureNetnsHoldersOptions,
): Promise<{ holders: Map<string, string>; replaced: string[] }> {
  const network = `shipit-session-${opts.sessionId}`;
  await ensureSessionNetwork(opts, network);
  const existing = await listHolders(opts.docker, opts.sessionId);
  const made = await Promise.allSettled(opts.specs.map(async (spec): Promise<[string, string]> => {
    const request = holderRequest(opts, spec, network);
    const kept = existing.find((entry) =>
      entry.Labels?.[COMPOSE_NETNS_HOLDER_LABEL] === spec.service && isReusable(entry, request, network));
    if (kept) return [spec.service, kept.Id];
    const holder = await opts.docker.createContainer(request);
    await holder.start();
    return [spec.service, holder.id];
  }));
  // Settled first: a holder still being made after a throw would outlive the caller's cleanup.
  const failed = made.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  const holders = new Map(made.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])));
  const replaced = existing
    .filter((entry) => {
      const holder = holders.get(entry.Labels?.[COMPOSE_NETNS_HOLDER_LABEL] ?? "");
      return holder !== undefined && holder !== entry.Id;
    })
    .map((entry) => entry.Id);
  return { holders, replaced };
}

function servicesOn(entries: Docker.ContainerInfo[], holderId: string): Docker.ContainerInfo[] {
  // The sidecars of a holder join it too.
  return entries.filter((entry) =>
    entry.Labels?.["shipit-service-name"] && netnsParentId(entry.HostConfig?.NetworkMode) === holderId);
}

/** Docker answers a wait each time the program ends, also when it will start it again by a restart policy. */
async function untilStopped(container: Docker.Container, signal: AbortSignal): Promise<void> {
  for (let running = true; running;) {
    await container.wait({ condition: "not-running", abortSignal: signal });
    try {
      running = (await container.inspect()).State.Running;
    } catch (error) {
      if (statusCode(error) !== 404) throw error;
      running = false;
    }
  }
}

/**
 * Removes each replaced holder when the last service on it stops, which Compose does before it
 * starts the replacement: until then both answer to the service's name, and a dependent that gets
 * the old address is refused. `signal` ends the wait when the start has settled. `retire` runs long
 * after the call, when another start can have taken the holder.
 */
export async function retireNetnsHolders(
  docker: Docker,
  sessionId: string,
  replaced: readonly string[],
  signal: AbortSignal,
  retire: (id: string) => Promise<void> = (id) => retireHolder(docker, sessionId, id),
): Promise<void> {
  if (replaced.length === 0) return;
  const entries = await listSessionContainers(docker, sessionId);
  await Promise.all(replaced.map(async (id) => {
    const running = servicesOn(entries, id).filter((entry) => ["running", "paused", "restarting"].includes(entry.State));
    await Promise.all(running.map((entry) => untilStopped(docker.getContainer(entry.Id), signal)));
    if (!signal.aborted) await retire(id);
  }));
}

/** Removes holders and makes the session's resolvers, which outlive the start, forget their addresses. */
async function removeHoldersAndForget(docker: Docker, sessionId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await removeHolders(docker, ids);
  await forgetResolvedNames(docker, sessionId);
}

/** Docker's DNS lets a resolver keep an answer for 10 minutes. dnsmasq clears its cache on SIGHUP. */
export async function forgetResolvedNames(docker: Docker, sessionId: string): Promise<void> {
  const resolvers = await docker.listContainers({ filters: { label: [`${EGRESS_RESOLVER_LABEL}=${sessionId}`] } });
  await Promise.all(resolvers.map(async (entry) => {
    try {
      await docker.getContainer(entry.Id).kill({ signal: "SIGHUP" });
    } catch { /* it stopped meanwhile */ }
  }));
}

export async function retireHolder(docker: Docker, sessionId: string, id: string): Promise<void> {
  await removeHoldersAndForget(docker, sessionId, [id]);
}

/** Removes each holder that no service container joins, in any state, and that is not in `keep`. */
export async function pruneNetnsHolders(docker: Docker, sessionId: string, keep: ReadonlySet<string>): Promise<void> {
  const entries = await listSessionContainers(docker, sessionId);
  await removeHoldersAndForget(docker, sessionId, entries
    .filter((entry) => entry.Labels?.[COMPOSE_NETNS_HOLDER_LABEL]
      && servicesOn(entries, entry.Id).length === 0 && !keep.has(entry.Id))
    .map((entry) => entry.Id));
}

/** Before Compose's `down`, which keeps a network that still has a holder on it. */
export async function releaseNetnsHolders(
  docker: Docker,
  sessionId: string,
  keep: ReadonlySet<string> = new Set(),
): Promise<void> {
  const holders = await listHolders(docker, sessionId);
  await removeHolders(docker, holders.map((entry) => entry.Id).filter((id) => !keep.has(id)));
}

/** A sidecar's start returns before it listens, and the service's first instruction can be a lookup. */
export async function waitForHolderListeners(docker: Docker, holderId: string, addresses: string[]): Promise<void> {
  if (addresses.length === 0) return;
  const ready = addresses.map((address) => `netstat -lnt | grep -qF ' ${address} '`).join(" && ");
  const exec = await docker.getContainer(holderId).exec({
    Cmd: ["/bin/sh", "-c", `for i in $(seq ${LISTEN_TIMEOUT_SECONDS * 20}); do ${ready} && exit 0; sleep 0.05; done; exit 1`],
    AttachStdout: true,
  });
  const stream = await exec.start({});
  await new Promise<void>((resolve, reject) => {
    stream.on("end", resolve);
    stream.on("close", resolve);
    stream.on("error", reject);
    stream.resume();
  });
  const { ExitCode: exitCode } = await exec.inspect();
  if (exitCode !== 0) {
    throw new Error(`the egress sidecars did not listen on ${addresses.join(" and ")} within ${LISTEN_TIMEOUT_SECONDS}s`);
  }
}
