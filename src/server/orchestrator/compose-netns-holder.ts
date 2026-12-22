import { createHash } from "node:crypto";
import type Docker from "dockerode";
import { COMPOSE_PROJECT_LABEL, composeProjectName } from "./compose-stack-reaper.js";
import { NO_HOST_ADDRESS_OPTION } from "./egress-firewall.js";
import { reapParentlessEgressSidecars } from "./egress-orphan-reaper.js";

/**
 * A container ShipIt owns that holds one service's network namespace (docs/263-compose-service-egress).
 * The `shipit-egress-` prefix makes the Docker proxy refuse it: an exec there as a sidecar's UID
 * would pass the firewall.
 */
export const COMPOSE_NETNS_HOLDER_LABEL = "shipit-egress-netns-holder";
const HOLDER_CONFIG_LABEL = "shipit-egress-netns-config";
const HOLDER_ALIASES_LABEL = "shipit-egress-netns-aliases";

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
  return strings(svc.links).map((link) => {
    const [service, alias] = link.split(":", 2);
    return { service, alias: alias || service };
  });
}

/**
 * Takes the network fields out of each definition and returns them as holder specs. A service keeps
 * its own namespace, and is contained after it starts, when it runs several containers (they cannot
 * share ports) or names a `network_mode` of its own.
 */
export function takeServiceNamespaces(definitions: ReadonlyMap<string, Definition>): ServiceNamespaceSpec[] {
  const specs = new Map<string, ServiceNamespaceSpec>();
  const links: { service: string; alias: string }[] = [];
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
    links.push(...linkTargets(svc));
    for (const field of [
      "networks", "hostname", "domainname", "extra_hosts", "dns", "dns_search", "dns_opt", "links", "expose",
      "sysctls",
    ]) Reflect.deleteProperty(svc, field);
    if (own.length > 0) svc.sysctls = Object.fromEntries(own);
  }
  for (const { service, alias } of links) specs.get(service)?.aliases.push(alias);
  return [...specs.values()].map((spec) => ({ ...spec, aliases: [...new Set(spec.aliases)] }));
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
      // With only the project label, Compose ignores the holder and ShipIt's own listings see it.
      [COMPOSE_PROJECT_LABEL]: composeProjectName(opts.sessionId),
      [COMPOSE_NETNS_HOLDER_LABEL]: spec.service,
      [HOLDER_CONFIG_LABEL]: createHash("sha256").update(JSON.stringify(request)).digest("hex").slice(0, 16),
      [HOLDER_ALIASES_LABEL]: JSON.stringify(aliases),
    },
    NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: aliases } } },
  };
}

function isReusable(entry: Docker.ContainerInfo, request: Docker.ContainerCreateOptions, network: string): boolean {
  if (entry.State !== "running" || !entry.NetworkSettings?.Networks?.[network]?.IPAddress) return false;
  if (entry.Labels?.[HOLDER_CONFIG_LABEL] !== request.Labels?.[HOLDER_CONFIG_LABEL]) return false;
  const held = parseAliases(entry.Labels?.[HOLDER_ALIASES_LABEL]);
  return parseAliases(request.Labels?.[HOLDER_ALIASES_LABEL]).every((alias) => held.includes(alias));
}

function parseAliases(label: string | undefined): string[] {
  try {
    return strings(JSON.parse(label ?? "[]"));
  } catch {
    return [];
  }
}

async function removeHolder(docker: Docker, id: string): Promise<void> {
  try {
    await docker.getContainer(id).remove({ force: true, v: true });
  } catch (error) {
    if (statusCode(error) !== 404 && statusCode(error) !== 409) throw error;
  }
}

function listHolders(docker: Docker, sessionId: string): Promise<Docker.ContainerInfo[]> {
  return docker.listContainers({
    all: true,
    filters: { label: [`shipit-parent-session=${sessionId}`, COMPOSE_NETNS_HOLDER_LABEL] },
  });
}

/**
 * A running holder for each spec, on the session network only; the caller contains them before any
 * service joins. A kept holder keeps its id, so Compose does not recreate the service on it.
 */
export async function ensureNetnsHolders(opts: EnsureNetnsHoldersOptions): Promise<Map<string, string>> {
  const network = `shipit-session-${opts.sessionId}`;
  await ensureSessionNetwork(opts, network);
  const existing = await listHolders(opts.docker, opts.sessionId);
  const held = await Promise.all(opts.specs.map(async (spec): Promise<[string, string]> => {
    const request = holderRequest(opts, spec, network);
    const mine = existing.filter((entry) => entry.Labels?.[COMPOSE_NETNS_HOLDER_LABEL] === spec.service);
    const kept = mine.find((entry) => isReusable(entry, request, network));
    for (const entry of mine) {
      if (entry !== kept) await removeHolder(opts.docker, entry.Id);
    }
    if (kept) return [spec.service, kept.Id];
    const holder = await opts.docker.createContainer(request);
    try {
      await holder.start();
    } catch (error) {
      await removeHolder(opts.docker, holder.id);
      throw error;
    }
    return [spec.service, holder.id];
  }));
  return new Map(held);
}

/** Before Compose's `down`, which keeps a network that still has a holder on it. */
export async function releaseNetnsHolders(docker: Docker, sessionId: string): Promise<void> {
  const holders = await listHolders(docker, sessionId);
  if (holders.length === 0) return;
  await Promise.all(holders.map((entry) => removeHolder(docker, entry.Id)));
  await reapParentlessEgressSidecars(docker, { parentIds: holders.map((entry) => entry.Id) });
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
