/**
 * The WebRTC relay for previews (docs/352-preview-webrtc): one container for every session whose
 * Compose file marks a media server. This module decides who may use it and builds the walls
 * around it; the program is docker/egress-sidecar/preview-relay.
 */
import os from "node:os";
import { PassThrough, type Duplex } from "node:stream";
import readline from "node:readline";
import type Docker from "dockerode";
import type { WebrtcRelayForPage } from "../shared/preview-webrtc/bootstrap.js";
import { getErrorMessage } from "../shared/utils.js";
import { registerUntrustedContainerNetwork, unregisterUntrustedContainerNetwork } from "./api-container-guard.js";
import { COMPOSE_NETNS_HOLDER_LABEL } from "./compose-netns-holder.js";
import { COMPOSE_PROJECT_LABEL, composeProjectName } from "./compose-stack-reaper.js";
import { isValidIp } from "./egress-firewall.js";
import { netnsParentId } from "./egress-orphan-reaper.js";
import { localBlockActive } from "./local-block.js";
import { attachStdio } from "./plugin-cli-run.js";
import { isRelayNetworkHeld, registerPreviewRelay } from "./preview-relay-hooks.js";
import { stackLabel, stackLabelFilters } from "./stack-label.js";

export const DEFAULT_PREVIEW_RELAY_PORT = 4125;

/** The `shipit-egress-` prefix is one the Docker proxy refuses from sessions. */
export const PREVIEW_RELAY_LABEL = "shipit-egress-preview-relay";

const GUARD_OWNER = "preview-relay";
const RELAY_USER = "913:913";
/** Match mediaPortMin in preview-relay/main.go: the relay's own port stays below it. */
const MEDIA_PORT_MIN = 49152;

const COALESCE_MS = 250;
const RETRY_MIN_MS = 10_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Lost events, and a tailnet address that changed: neither announces itself. */
const BACKSTOP_MS = 5 * 60_000;
const ANSWER_TIMEOUT_MS = 15_000;
/** Together shorter than the time the hook gives the relay (preview-relay-hooks.ts). */
const LEAVE_TIMEOUT_MS = 12_000;
const END_TIMEOUT_MS = 6_000;
const HELPER_TIMEOUT_MS = 60_000;
/** A Docker that never answers must not hold every later pass. */
const DOCKER_TIMEOUT_MS = 30_000;
/** A relay that ran this long and then ended is not one that keeps ending. */
const STABLE_MS = 5 * 60_000;

const PARENT_SESSION_LABEL = "shipit-parent-session";
const SERVICE_NAME_LABEL = "shipit-service-name";
const ONE_OFF_LABEL = "com.docker.compose.oneoff";

export interface PreviewRelaySession {
  /** The services the project marks with `x-shipit-webrtc: true`. */
  webrtcServices(): string[];
  noteForService(name: string, text: string): void;
}

export interface PreviewRelayDeps {
  docker: Docker;
  serviceManagers: ReadonlyMap<string, PreviewRelaySession>;
  password: (sessionId: string) => string;
  /** ShipIt's own port inside its container: the relay is published where that port is. */
  ownPort: number;
  /** The Tailscale forwarder's `100-x-y-z.sslip.io[:port]`, when the installation has one. */
  tailnetHost: () => Promise<string | undefined>;
  /** The sidecar image's id (`pinPreviewRelayImage`). */
  image: string | undefined;
  /** Null when the installation's setting is not a port the relay can use. */
  port: number | null;
  stackName?: string;
  /** Test seams. */
  firewallAvailable?: () => boolean;
  selfId?: () => string;
  coalesceMs?: number;
  retryMinMs?: number;
}

/** One session as Docker shows it now. */
interface SessionNetwork {
  sessionId: string;
  networkId: string;
  networkName: string;
  shipitAddress: string;
  servers: string[];
  relayAddress?: string;
}

interface RunningRelay {
  id: string;
  startedAt: number;
  publishedAddress: string;
  bindings: string;
  stdin: Duplex;
  ended: boolean;
  listening: boolean;
  revision: number;
  answers: Map<number, { resolve: () => void; reject: (err: Error) => void }>;
  firewall: string;
  list: string;
  /** The networks ShipIt attached it to, by session. */
  attached: Map<string, SessionNetwork>;
  /** The servers of the last list, by session. */
  open: Map<string, string[]>;
}

/** By id: a name can be given to another image while ShipIt runs. */
let pinnedImage: string | undefined;

/** Once, before a session can reach Docker; without the image there is no relay until the next start. */
export async function pinPreviewRelayImage(docker: Docker, name: string | undefined): Promise<void> {
  pinnedImage = undefined;
  if (!name) return;
  try {
    pinnedImage = (await within(docker.getImage(name).inspect(), DOCKER_TIMEOUT_MS, "reading the relay's image")).Id;
  } catch (err) {
    console.warn(`[preview-relay] no image ${name}:`, getErrorMessage(err));
  }
}

export function previewRelayImage(): string | undefined {
  return pinnedImage;
}

export function previewRelayPort(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.SHIPIT_PREVIEW_RELAY_PORT?.trim();
  if (!raw) return DEFAULT_PREVIEW_RELAY_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1024 && port < MEDIA_PORT_MIN ? port : null;
}

/**
 * The addresses ShipIt itself is published on, so the relay is reachable exactly where ShipIt is.
 * IPv4 only: the relay has no IPv6, and every address ShipIt documents is IPv4.
 */
export function publishedAddresses(inspect: unknown, ownPort: number): string[] {
  const ports = (inspect as {
    NetworkSettings?: { Ports?: Record<string, { HostIp?: string }[] | null> };
  }).NetworkSettings?.Ports ?? {};
  const out = new Set<string>();
  for (const { HostIp } of ports[`${ownPort}/tcp`] ?? []) {
    const ip = HostIp?.trim() ?? "";
    if (ip === "" || ip === "0.0.0.0") return ["0.0.0.0"];
    if (isValidIp(ip) && !ip.includes(":")) out.add(ip);
  }
  return [...out].sort();
}

/** `100-1-2-3.sslip.io:4123` names the address in its first label. */
function tailnetAddress(host: string): string | undefined {
  const address = host.split(".")[0]?.replaceAll("-", ".") ?? "";
  return isValidIp(address) ? address : undefined;
}

export class PreviewRelay {
  /** Of the container and of the network its port is published from. */
  private readonly name: string;
  private relay: RunningRelay | null = null;
  private removing: RunningRelay | null = null;
  /** True until Docker has confirmed that no relay is left, also one of an earlier ShipIt. */
  private mayExist = true;
  /** Refused at ShipIt's API until the relay's container is gone. */
  private readonly refused = new Set<string>();
  private tailnetName: string | undefined;
  private started = false;
  private running: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private backstop: ReturnType<typeof setInterval> | null = null;
  private unregisterHolder: (() => void) | null = null;
  private failures = 0;
  private failedUntil = 0;
  /** By manager: a session that starts again has a new one, and an empty log. */
  private readonly lastNote = new WeakMap<PreviewRelaySession, Map<string, string>>();
  private leaving: { sessionId: string; resolve: () => void }[] = [];
  private joining: string | null = null;

  constructor(private readonly deps: PreviewRelayDeps) {
    this.name = relayName(deps.stackName);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.unregisterHolder = registerPreviewRelay(async (sessionId) => this.leaveNetworkOf(sessionId), () => this.request());
    this.backstop = setInterval(() => {
      void this.readTailnetName();
      this.request();
    }, BACKSTOP_MS);
    this.backstop.unref?.();
    // Not with the first relay: a page can be opened before that runs.
    await this.readTailnetName();
    this.request();
  }

  /** A relay that cannot leave in time is ended: its rules must not outlive the network. */
  private async leaveNetworkOf(sessionId: string): Promise<void> {
    if (this.isOff(sessionId)) return;
    const left = new Promise<void>((resolve) => { this.leaving.push({ sessionId, resolve }); });
    void this.settle();
    try {
      await within(left, LEAVE_TIMEOUT_MS, "leaving a session network");
    } catch (err) {
      const relay = this.relay;
      relay?.stdin.destroy();
      if (relay) await within(this.deps.docker.getContainer(relay.id).remove({ force: true }), END_TIMEOUT_MS, "ending the relay");
      throw err;
    }
  }

  private isOff(sessionId: string): boolean {
    return this.joining !== sessionId
      && !this.relay?.attached.has(sessionId) && !this.removing?.attached.has(sessionId);
  }

  private notifyLeaving(): void {
    this.leaving = this.leaving.filter(({ sessionId, resolve }) => {
      if (!this.isOff(sessionId)) return true;
      resolve();
      return false;
    });
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.backstop) clearInterval(this.backstop);
    this.unregisterHolder?.();
    this.again = false;
    await this.running;
    try {
      await this.tearDown();
    } catch (err) {
      console.warn("[preview-relay] could not remove the relay:", getErrorMessage(err));
    }
  }

  /** Something changed that can matter: compare with Docker soon. Free when no project has a mark. */
  request(): void {
    if (!this.started) return;
    if (this.running) {
      this.again = true;
      return;
    }
    if (!this.relay && !this.mayExist && !this.anyMark()) return;
    if (this.timer) return;
    const wait = Math.max(this.deps.coalesceMs ?? COALESCE_MS, this.failedUntil - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.settle();
    }, wait);
    this.timer.unref?.();
  }

  /** What the script in the session's preview pages needs. */
  forPage(sessionId: string): WebrtcRelayForPage | undefined {
    const { port } = this.deps;
    if (!this.started || port === null || this.unavailable()) return undefined;
    if (!this.deps.serviceManagers.get(sessionId)?.webrtcServices().length) return undefined;
    let credential: string;
    try {
      credential = this.deps.password(sessionId);
    } catch (err) {
      // The page itself must still open.
      this.note([sessionId], `Live video does not work: ShipIt could not read its key (${getErrorMessage(err)}).`);
      return undefined;
    }
    return { port, hosts: this.tailnetName ? [this.tailnetName] : [], username: sessionId, credential };
  }

  private anyMark(): boolean {
    for (const mgr of this.deps.serviceManagers.values()) if (mgr.webrtcServices().length > 0) return true;
    return false;
  }

  private unavailable(): string | undefined {
    if (this.deps.port === null) return `SHIPIT_PREVIEW_RELAY_PORT must be a port from 1024 to ${MEDIA_PORT_MIN - 1}`;
    if (!this.deps.image) return "ShipIt's egress sidecar image was not on this machine when ShipIt started";
    if (!(this.deps.firewallAvailable ?? localBlockActive)()) return "this machine cannot run ShipIt's firewall";
    return undefined;
  }

  /** Runs passes until Docker and the relay agree with a state read after this call. */
  private async settle(): Promise<void> {
    this.again = true;
    this.running ??= (async () => {
      try {
        while (this.again) {
          this.again = false;
          await this.pass();
          if (this.again && Date.now() < this.failedUntil) break;
        }
      } finally {
        this.running = null;
        // After a failure the rest waits, as `request` does.
        if (this.again) {
          this.again = false;
          this.request();
        }
      }
    })();
    await this.running;
  }

  private async pass(): Promise<void> {
    try {
      const reason = this.unavailable();
      if (reason) {
        this.note(null, `Live video is not available: ${reason}.`);
        await this.tearDown();
        return;
      }
      const wanted = await this.readSessions();
      if (wanted.length === 0) {
        await this.tearDown();
        return;
      }
      const served = await this.converge(wanted);
      if (this.relay && Date.now() - this.relay.startedAt > STABLE_MS) this.failures = 0;
      this.note(served.map((s) => s.sessionId), `Live video: the relay is ready on port ${this.deps.port} (UDP and TCP).`);
    } catch (err) {
      // Closed is the safe state: a half-built relay is removed and built again.
      try {
        await this.tearDown();
      } catch (removal) {
        console.warn("[preview-relay] could not remove the relay:", getErrorMessage(removal));
      }
      this.failed(err);
    }
  }

  /** Sets the time before which no relay is built; `settle` and `request` keep to it. */
  private pauseAfterFailure(): number {
    // A relay that ends and the pass that meets this are one failure.
    if (Date.now() < this.failedUntil) return this.failedUntil - Date.now();
    const wait = Math.min(RETRY_MAX_MS, (this.deps.retryMinMs ?? RETRY_MIN_MS) * 2 ** Math.min(this.failures, 10));
    this.failures++;
    this.failedUntil = Date.now() + wait;
    return wait;
  }

  private failed(err: unknown): void {
    const message = getErrorMessage(err);
    const wait = this.pauseAfterFailure();
    console.warn(`[preview-relay] not running, next attempt in ${Math.round(wait / 1000)}s: ${message}`);
    // The error itself stays in ShipIt's log: it can name another session.
    let reason = "the relay could not start. ShipIt tries again; its own log has the reason";
    if (/already allocated|address already in use/i.test(message)) {
      reason = `port ${this.deps.port} on this machine is in use by another program. `
        + "Set SHIPIT_PREVIEW_RELAY_PORT to a free port in ShipIt's environment. The rest of the preview is not affected";
    } else if (/cannot assign requested address/i.test(message)) {
      reason = "an address ShipIt opens the relay on is not there, for example because Tailscale is not connected. ShipIt tries again";
    }
    this.note(null, `Live video does not work: ${reason}.`);
    this.again = true;
  }

  /** Once per service and text; null means every session with a mark. */
  private note(sessionIds: string[] | null, text: string): void {
    for (const [sessionId, mgr] of this.deps.serviceManagers) {
      if (sessionIds && !sessionIds.includes(sessionId)) continue;
      const last = this.lastNote.get(mgr) ?? new Map<string, string>();
      this.lastNote.set(mgr, last);
      for (const name of mgr.webrtcServices()) {
        if (last.get(name) === text) continue;
        last.set(name, text);
        mgr.noteForService(name, text);
      }
    }
  }

  // --- What Docker shows --------------------------------------------------

  /** The sessions whose marked services run now. One that is not in the right state is left out. */
  private async readSessions(): Promise<SessionNetwork[]> {
    const marked = [...this.deps.serviceManagers]
      .map(([sessionId, mgr]) => ({ sessionId, services: new Set(mgr.webrtcServices()) }))
      .filter((s) => s.services.size > 0 && !isRelayNetworkHeld(s.sessionId));
    if (marked.length === 0) return [];
    const { Id: selfId } = await this.inspectSelf();
    const sessions = await Promise.all(marked.map(async ({ sessionId, services }) =>
      this.readSession(sessionId, services, selfId)));
    return sessions.filter((s): s is SessionNetwork => s !== undefined)
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  }

  private async readSession(
    sessionId: string,
    services: ReadonlySet<string>,
    selfId: string,
  ): Promise<SessionNetwork | undefined> {
    const networkName = `shipit-session-${sessionId}`;
    // Listed first: an address that goes in between is missing from the network's members.
    const containers = await within(this.deps.docker.listContainers({
      filters: {
        label: [`${PARENT_SESSION_LABEL}=${sessionId}`, `${COMPOSE_PROJECT_LABEL}=${composeProjectName(sessionId)}`],
      },
    }), DOCKER_TIMEOUT_MS, "listing a session's services");
    let info: Docker.NetworkInspectInfo;
    try {
      info = await this.inspectNetwork(networkName);
    } catch (err) {
      if (statusCode(err) === 404) return undefined;
      throw err;
    }
    const closed = info.Internal && !info.EnableIPv6
      && info.Options?.["com.docker.network.bridge.inhibit_ipv4"] === "true";
    if (!closed) {
      this.note([sessionId], "Live video does not work: this session's network has a way out, so the relay does not join it.");
      return undefined;
    }
    const members = info.Containers ?? {};
    const addressOf = (id: string | undefined): string | undefined => {
      const address = id ? members[id]?.IPv4Address?.split("/")[0] : undefined;
      return address && isValidIp(address) ? address : undefined;
    };
    // Without it the relay's rule against ShipIt's own address could not be written.
    const shipitAddress = addressOf(selfId);
    if (!shipitAddress) return undefined;
    const holders = new Map(containers.map((c) => [c.Id, c.Labels?.[COMPOSE_NETNS_HOLDER_LABEL]]));
    // In an isolated session the address is that of the service's namespace holder
    // (docs/263-compose-service-egress), which stays when the service stops.
    const networkOwner = (c: Docker.ContainerInfo): string | undefined => {
      const parent = netnsParentId(c.HostConfig?.NetworkMode);
      if (!parent) return c.Id;
      return holders.get(parent) === c.Labels?.[SERVICE_NAME_LABEL] ? parent : undefined;
    };
    const servers = containers
      // `docker compose run` gives a helper container its service's labels.
      .filter((c) => services.has(c.Labels?.[SERVICE_NAME_LABEL] ?? "") && c.Labels?.[ONE_OFF_LABEL] !== "True")
      .map((c) => addressOf(networkOwner(c)))
      .filter((a): a is string => a !== undefined)
      .sort();
    if (servers.length === 0) return undefined;
    const relayAddress = addressOf(this.relay?.id);
    return {
      sessionId, networkId: info.Id, networkName, shipitAddress, servers,
      ...(relayAddress ? { relayAddress } : {}),
    };
  }

  private async inspectSelf(): Promise<Docker.ContainerInspectInfo> {
    const self = this.deps.docker.getContainer((this.deps.selfId ?? os.hostname)());
    return within(self.inspect(), DOCKER_TIMEOUT_MS, "reading ShipIt's own container");
  }

  private async inspectNetwork(idOrName: string): Promise<Docker.NetworkInspectInfo> {
    return within(this.deps.docker.getNetwork(idOrName).inspect(), DOCKER_TIMEOUT_MS, "reading a network");
  }

  private async readTailnetName(): Promise<string | undefined> {
    const host = await this.deps.tailnetHost();
    this.tailnetName = host?.split(":")[0];
    return host;
  }

  private async readBindings(): Promise<string[]> {
    const addresses = new Set(publishedAddresses(await this.inspectSelf(), this.deps.ownPort));
    const host = await this.readTailnetName();
    const tailnet = host ? tailnetAddress(host) : undefined;
    if (tailnet && !addresses.has("0.0.0.0")) addresses.add(tailnet);
    if (addresses.size === 0) throw new Error("ShipIt is not published on an IPv4 address of this machine");
    return [...addresses].sort();
  }

  // --- Building it --------------------------------------------------------

  /** Returns the sessions the relay serves afterwards. */
  private async converge(wanted: SessionNetwork[]): Promise<SessionNetwork[]> {
    const bindings = await this.readBindings();
    if (this.relay && (this.relay.ended || this.relay.bindings !== bindings.join(" "))) await this.tearDown();
    if (!this.relay && Date.now() < this.failedUntil) {
      // It ended a moment ago, during this pass.
      this.again = true;
      return [];
    }
    this.relay ??= await this.launch(bindings);
    const relay = this.relay;

    // Leaving comes first and is complete, rules included, before anything joins: Docker reuses
    // both the interface's name and the network's range.
    const isSame = (s: SessionNetwork): boolean => relay.attached.get(s.sessionId)?.networkId === s.networkId
      && s.relayAddress !== undefined && relay.attached.get(s.sessionId)?.relayAddress === s.relayAddress;
    const staying = wanted.filter(isSame);
    const leaving = [...relay.attached.values()].filter((a) => !staying.some((s) => s.sessionId === a.sessionId));
    const joining = wanted.filter((s) => !isSame(s));
    // Only closes: a leave or a join can take long, and what is new waits for the second reading.
    const changes = leaving.length + joining.length > 0;
    if (relay.listening && changes) {
      const stillOpen = (s: SessionNetwork): string[] =>
        s.servers.filter((server) => relay.open.get(s.sessionId)?.includes(server));
      await this.apply(relay, staying.map((s) => ({ ...s, servers: stillOpen(s) })).filter((s) => s.servers.length > 0));
    }
    for (const session of leaving) await this.leave(relay, session);

    for (const session of joining) {
      if (!isRelayNetworkHeld(session.sessionId)) await this.join(relay, session);
    }
    // Read again: a server can have moved, or lost its mark, meanwhile.
    const served = !changes ? staying : (await this.readSessions()).filter(isSame);
    await this.apply(relay, served);
    if (served.length < relay.attached.size) this.again = true;
    return served;
  }

  /** The relay's address there is refused at ShipIt's API before the firewall opens anything to it. */
  private async join(relay: RunningRelay, session: SessionNetwork): Promise<void> {
    const network = this.deps.docker.getNetwork(session.networkId);
    this.joining = session.sessionId;
    try {
      await within(network.connect({ Container: relay.id }), DOCKER_TIMEOUT_MS, "joining a session network");
      relay.attached.set(session.sessionId, session);
    } finally {
      this.joining = null;
      this.notifyLeaving();
    }
    const members = (await this.inspectNetwork(session.networkId)).Containers ?? {};
    const relayAddress = members[relay.id]?.IPv4Address?.split("/")[0];
    if (!relayAddress) throw new Error(`the relay got no address on ${session.networkName}`);
    this.refuse(`${relayAddress}/32`);
    relay.attached.set(session.sessionId, { ...session, relayAddress });
  }

  private async leave(relay: RunningRelay, session: SessionNetwork): Promise<void> {
    const network = this.deps.docker.getNetwork(session.networkId);
    try {
      await within(network.disconnect({ Container: relay.id, Force: true }), DOCKER_TIMEOUT_MS, "leaving a session network");
    } catch (err) {
      if (await this.isMember(relay, session)) throw err;
    }
    relay.attached.delete(session.sessionId);
    this.notifyLeaving();
    if (session.relayAddress) this.stopRefusing(`${session.relayAddress}/32`);
  }

  private async isMember(relay: RunningRelay, session: SessionNetwork): Promise<boolean> {
    try {
      return relay.id in ((await this.inspectNetwork(session.networkId)).Containers ?? {});
    } catch (err) {
      if (statusCode(err) === 404) return false;
      throw err;
    }
  }

  private refuse(cidr: string): void {
    if (!registerUntrustedContainerNetwork(cidr, GUARD_OWNER)) throw new Error(`ShipIt cannot refuse ${cidr} at its own API`);
    this.refused.add(cidr);
  }

  private stopRefusing(cidr: string): void {
    unregisterUntrustedContainerNetwork(cidr, GUARD_OWNER);
    this.refused.delete(cidr);
  }

  private async launch(bindings: string[]): Promise<RunningRelay> {
    const { docker, port } = this.deps;
    await this.remove();
    this.mayExist = true;
    await within(
      docker.createNetwork({ Name: this.name, Driver: "bridge", EnableIPv6: false, Labels: this.labels() }),
      DOCKER_TIMEOUT_MS, "creating the relay's network",
    );
    const network = await this.inspectNetwork(this.name);
    const subnets = (network.IPAM?.Config ?? []).map((c) => c.Subnet).filter((s): s is string => Boolean(s));
    if (subnets.length === 0) throw new Error("the relay's network has no address range");
    for (const subnet of subnets) this.refuse(subnet);

    const ports = [`${port}/tcp`, `${port}/udp`];
    const container = await within(docker.createContainer({
      name: this.name,
      Image: this.deps.image,
      Entrypoint: ["/usr/local/bin/preview-relay"],
      User: RELAY_USER,
      Env: [`PREVIEW_RELAY_PORT=${port}`],
      Labels: this.labels(),
      // The list of sessions goes in here, and the relay ends when ShipIt's end closes.
      OpenStdin: true,
      StdinOnce: true,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      ExposedPorts: Object.fromEntries(ports.map((p) => [p, {}])),
      HostConfig: {
        NetworkMode: this.name,
        PortBindings: Object.fromEntries(ports.map((p) => [p, bindings.map((HostIp) => ({ HostIp, HostPort: String(port) }))])),
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        ReadonlyRootfs: true,
        Sysctls: { "net.ipv4.ip_forward": "0" },
        // Go starts threads by the number of cores.
        PidsLimit: 512,
        Memory: 256 * 1024 * 1024,
        MemorySwap: 256 * 1024 * 1024,
        // A restart by Docker would come up in a new namespace, without the firewall.
        RestartPolicy: { Name: "no" },
        LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } },
      },
    }), DOCKER_TIMEOUT_MS, "creating the relay");
    const stdin = await within(attachStdio(docker, container.id), DOCKER_TIMEOUT_MS, "attaching to the relay");
    const relay: RunningRelay = {
      id: container.id, startedAt: Date.now(), publishedAddress: "", bindings: bindings.join(" "), stdin,
      ended: false, listening: false, revision: 0, answers: new Map(), firewall: "", list: "", attached: new Map(), open: new Map(),
    };
    this.follow(relay);
    try {
      await within(container.start(), DOCKER_TIMEOUT_MS, "starting the relay");
      const info = await within(container.inspect(), DOCKER_TIMEOUT_MS, "reading the relay's address");
      const address = info.NetworkSettings.Networks[this.name]?.IPAddress ?? "";
      if (!isValidIp(address)) throw new Error("the relay got no address on its own network");
      relay.publishedAddress = address;
      // Everything is closed before the first session network is attached.
      await this.applyFirewall(relay, []);
    } catch (err) {
      stdin.destroy();
      throw err;
    }
    return relay;
  }

  private labels(): Record<string, string> {
    return { ...stackLabel(this.deps.stackName), [PREVIEW_RELAY_LABEL]: "true" };
  }

  private follow(relay: RunningRelay): void {
    const out = new PassThrough();
    const err = new PassThrough();
    this.deps.docker.modem.demuxStream(relay.stdin, out, err);
    readline.createInterface({ input: out }).on("line", (line) => {
      const revision = Number(/^applied (\d+)$/.exec(line)?.[1] ?? Number.NaN);
      relay.answers.get(revision)?.resolve();
      relay.answers.delete(revision);
    });
    readline.createInterface({ input: err }).on("line", (line) => console.log(line));
    const ended = (): void => {
      if (relay.ended) return;
      relay.ended = true;
      for (const answer of relay.answers.values()) answer.reject(new Error("the relay ended"));
      out.end();
      err.end();
      if (this.relay !== relay || !this.started) return;
      if (Date.now() - relay.startedAt > STABLE_MS) this.failures = 0;
      console.warn(`[preview-relay] the relay ended; a new one in ${Math.round(this.pauseAfterFailure() / 1000)}s at the earliest`);
      this.request();
    };
    relay.stdin.on("end", ended);
    relay.stdin.on("close", ended);
    relay.stdin.on("error", ended);
  }

  /**
   * Before the relay listens, the firewall comes first. After that the relay's own list does:
   * what it no longer allows is closed before the rules change.
   */
  private async apply(relay: RunningRelay, sessions: SessionNetwork[]): Promise<void> {
    if (relay.listening) {
      await this.applyList(relay, sessions);
      await this.applyFirewall(relay, sessions);
    } else {
      await this.applyFirewall(relay, sessions);
      await this.applyList(relay, sessions);
      relay.listening = true;
    }
  }

  private async applyList(relay: RunningRelay, sessions: SessionNetwork[]): Promise<void> {
    const entries = JSON.stringify(sessions.map((s) => ({
      id: s.sessionId, password: this.deps.password(s.sessionId), relayAddress: s.relayAddress, servers: s.servers,
    })));
    if (relay.listening && relay.list === entries) return;
    const revision = ++relay.revision;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = new Promise<void>((resolve, reject) => {
      relay.answers.set(revision, { resolve, reject });
      timer = setTimeout(() => reject(new Error("the relay did not take the list of sessions")), ANSWER_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      if (relay.ended) throw new Error("the relay ended");
      relay.stdin.write(`{"rev":${revision},"sessions":${entries}}\n`);
      await answered;
    } finally {
      if (timer) clearTimeout(timer);
      relay.answers.delete(revision);
    }
    relay.list = entries;
    relay.open = new Map(sessions.map((s) => [s.sessionId, s.servers]));
  }

  private async applyFirewall(relay: RunningRelay, sessions: SessionNetwork[]): Promise<void> {
    const rules = sessions.map((s) => `${s.relayAddress}|${s.shipitAddress}|${s.servers.join(",")}`).join(" ");
    if (relay.firewall === `rules:${rules}`) return;
    const helper = await within(this.deps.docker.createContainer({
      Image: this.deps.image,
      Entrypoint: ["/usr/local/bin/relay-firewall.sh"],
      Labels: this.labels(),
      Env: [`RELAY_PORT=${this.deps.port}`, `RELAY_PUBLISHED=${relay.publishedAddress}`, `RELAY_SESSIONS=${rules}`],
      HostConfig: { NetworkMode: `container:${relay.id}`, CapAdd: ["NET_ADMIN"], AutoRemove: false },
    }), DOCKER_TIMEOUT_MS, "creating the relay's firewall helper");
    try {
      await within(helper.start(), DOCKER_TIMEOUT_MS, "starting the relay's firewall helper");
      const { StatusCode } = await within(
        helper.wait() as Promise<{ StatusCode: number }>, HELPER_TIMEOUT_MS, "installing the relay's firewall",
      );
      if (StatusCode !== 0) {
        const logs = await within(helper.logs({ stdout: true, stderr: true, tail: 20 }), DOCKER_TIMEOUT_MS, "reading the helper's log");
        const text = logs.toString("utf-8").replace(/[^\x20-\x7e\n]/g, "").trim();
        throw new Error(`the relay's firewall helper exited ${StatusCode}: ${text}`);
      }
    } finally {
      // One that stays is removed with the relay, by its label.
      await within(helper.remove({ force: true }), DOCKER_TIMEOUT_MS, "removing the helper").catch(() => undefined);
    }
    relay.firewall = `rules:${rules}`;
  }

  // --- Taking it away -----------------------------------------------------

  private async tearDown(): Promise<void> {
    // The relay ends with its stdin, so it is closed even when Docker does not remove it.
    this.removing = this.relay;
    this.relay = null;
    this.removing?.stdin.destroy();
    try {
      if (this.mayExist) await this.remove();
    } finally {
      this.removing = null;
      this.notifyLeaving();
    }
  }

  private async remove(): Promise<void> {
    await removePreviewRelay(this.deps.docker, this.deps.stackName);
    // What Docker creates after we stopped waiting for it is removed by a later pass.
    this.mayExist = lateDockerWork.size > 0;
    // Only now: until the container is gone it still holds these addresses.
    for (const cidr of this.refused) this.stopRefusing(cidr);
  }
}

function relayName(stackName: string | undefined): string {
  return stackName ? `shipit-preview-relay-${stackName}` : "shipit-preview-relay";
}

/**
 * Removes the relay, its helpers and its network, which carry ShipIt's own label. Also for ShipIt's
 * start, before the sweeps: a relay of an earlier process holds session networks.
 */
export async function removePreviewRelay(docker: Docker, stackName: string | undefined): Promise<void> {
  const filters = { label: [`${PREVIEW_RELAY_LABEL}=true`, ...stackLabelFilters(stackName)] };
  const gone = async (removal: Promise<unknown>): Promise<void> => {
    try {
      await within(removal, DOCKER_TIMEOUT_MS, "removing the relay");
    } catch (err) {
      if (statusCode(err) !== 404) throw err;
    }
  };
  const containers = await within(docker.listContainers({ all: true, filters }), DOCKER_TIMEOUT_MS, "looking for a relay");
  for (const { Id, Labels } of containers) {
    if (!Labels?.[PARENT_SESSION_LABEL]) await gone(docker.getContainer(Id).remove({ force: true }));
  }
  const networks = await within(docker.listNetworks({ filters }), DOCKER_TIMEOUT_MS, "looking for the relay's network");
  for (const { Id, Name } of networks) {
    if (Name === relayName(stackName)) await gone(docker.getNetwork(Id).remove());
  }
}

/** Requests that Docker has not answered although nobody waits for them any more. */
const lateDockerWork = new Set<Promise<unknown>>();

async function rememberLateWork(work: Promise<unknown>): Promise<void> {
  lateDockerWork.add(work);
  await Promise.allSettled([work]);
  lateDockerWork.delete(work);
}

async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void rememberLateWork(work);
          reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} seconds`));
        }, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function statusCode(err: unknown): number {
  return err && typeof err === "object" && "statusCode" in err ? Number(err.statusCode) : 0;
}
