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
import { COMPOSE_PROJECT_LABEL, composeProjectName } from "./compose-stack-reaper.js";
import { isValidIp } from "./egress-firewall.js";
import { EGRESS_SIDECAR_MARKER_LABEL } from "./egress-firewall-install.js";
import { localBlockActive } from "./local-block.js";
import { attachStdio } from "./plugin-cli-run.js";
import { isRelayNetworkHeld, registerPreviewRelay } from "./preview-relay-hooks.js";
import { stackLabel } from "./stack-label.js";

export const DEFAULT_PREVIEW_RELAY_PORT = 4125;

/** The `shipit-egress-` prefix is one the Docker proxy refuses from sessions. */
export const PREVIEW_RELAY_LABEL = "shipit-egress-preview-relay";

const RELAY_USER = "913:913";
/** Match mediaPortMin in preview-relay/main.go: the relay's own port stays below it. */
const MEDIA_PORT_MIN = 49152;

const COALESCE_MS = 250;
const RETRY_MIN_MS = 10_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Lost events, and a tailnet address that changed: neither announces itself. */
const BACKSTOP_MS = 5 * 60_000;
const ANSWER_TIMEOUT_MS = 15_000;
const HELPER_TIMEOUT_MS = 60_000;

const PARENT_SESSION_LABEL = "shipit-parent-session";
const SERVICE_NAME_LABEL = "shipit-service-name";

export interface PreviewRelaySession {
  /** The services the project marks with `x-shipit-webrtc: true`. */
  webrtcServices(): string[];
  noteForService(name: string, text: string): void;
}

export interface PreviewRelayDeps {
  docker: Docker;
  serviceManagers: ReadonlyMap<string, PreviewRelaySession>;
  password: (sessionId: string) => string;
  /** The Tailscale forwarder's `100-x-y-z.sslip.io[:port]`, when the installation has one. */
  tailnetHost: () => Promise<string | undefined>;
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
  container: Docker.Container;
  id: string;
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
export function publishedAddresses(inspect: unknown): string[] {
  const ports = (inspect as {
    NetworkSettings?: { Ports?: Record<string, { HostIp?: string }[] | null> };
  }).NetworkSettings?.Ports ?? {};
  const out = new Set<string>();
  for (const bindings of Object.values(ports)) {
    for (const { HostIp } of bindings ?? []) {
      const ip = HostIp?.trim() ?? "";
      if (ip === "" || ip === "0.0.0.0") return ["0.0.0.0"];
      if (isValidIp(ip) && !ip.includes(":")) out.add(ip);
    }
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
  private readonly lastNote = new Map<string, string>();

  constructor(private readonly deps: PreviewRelayDeps) {
    this.name = relayName(deps.stackName);
  }

  /** A relay from an earlier ShipIt has no list it can trust, and its rules name old addresses. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.unregisterHolder = registerPreviewRelay(
      async (sessionId) => {
        if (this.relay?.attached.has(sessionId) || this.running) await this.settle();
      },
      () => this.request(),
    );
    this.backstop = setInterval(() => this.request(), BACKSTOP_MS);
    this.backstop.unref?.();
    this.running = (async () => {
      try {
        await this.removeLeftovers();
      } catch (err) {
        console.warn("[preview-relay] could not remove an earlier relay:", getErrorMessage(err));
      }
    })();
    await this.running;
    this.running = null;
    this.request();
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.backstop) clearInterval(this.backstop);
    this.unregisterHolder?.();
    await this.running;
    await this.tearDown();
  }

  /** Something changed that can matter: compare with Docker soon. Free when no project has a mark. */
  request(): void {
    if (!this.started) return;
    if (this.running) {
      this.again = true;
      return;
    }
    if (!this.relay && !this.anyMark()) return;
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
    return {
      port,
      hosts: this.tailnetName ? [this.tailnetName] : [],
      username: sessionId,
      credential: this.deps.password(sessionId),
    };
  }

  private anyMark(): boolean {
    for (const mgr of this.deps.serviceManagers.values()) if (mgr.webrtcServices().length > 0) return true;
    return false;
  }

  private unavailable(): string | undefined {
    if (this.deps.port === null) return `SHIPIT_PREVIEW_RELAY_PORT must be a port from 1024 to ${MEDIA_PORT_MIN - 1}`;
    if (!this.deps.image) return "this installation has no egress sidecar image";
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
        }
      } finally {
        this.running = null;
      }
    })();
    await this.running;
  }

  private async pass(): Promise<void> {
    try {
      const reason = this.unavailable();
      if (reason) {
        this.noteAll(`Live video is not available: ${reason}.`);
        await this.tearDown();
        return;
      }
      const wanted = await this.readSessions();
      for (const sessionId of this.lastNote.keys()) {
        if (!wanted.some((s) => s.sessionId === sessionId)) this.lastNote.delete(sessionId);
      }
      if (wanted.length === 0) {
        await this.tearDown();
        return;
      }
      await this.converge(wanted);
      this.failures = 0;
      this.failedUntil = 0;
      this.noteAll(`Live video: the relay is ready on port ${this.deps.port} (UDP and TCP).`, wanted.map((s) => s.sessionId));
    } catch (err) {
      // Closed is the safe state: a half-built relay is removed and built again.
      await this.tearDown();
      this.retryLater(err);
    }
  }

  private retryLater(err: unknown): void {
    const message = getErrorMessage(err);
    const min = this.deps.retryMinMs ?? RETRY_MIN_MS;
    const wait = Math.min(RETRY_MAX_MS, min * 2 ** Math.min(this.failures, 10));
    this.failures++;
    this.failedUntil = Date.now() + wait;
    console.warn(`[preview-relay] not running, next attempt in ${Math.round(wait / 1000)}s: ${message}`);
    this.noteAll(/already allocated|address already in use/i.test(message)
      ? `Live video does not work: port ${this.deps.port} on this machine is in use by another program. `
        + "Set SHIPIT_PREVIEW_RELAY_PORT to a free port in ShipIt's environment. The rest of the preview is not affected."
      : `Live video does not work: the relay could not start (${message.split("\n")[0]}). ShipIt tries again.`);
    this.again = false;
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.settle();
    }, wait);
    this.timer.unref?.();
  }

  private noteAll(text: string, sessionIds?: string[]): void {
    for (const [sessionId, mgr] of this.deps.serviceManagers) {
      if (sessionIds && !sessionIds.includes(sessionId)) continue;
      const services = mgr.webrtcServices();
      if (services.length === 0 || this.lastNote.get(sessionId) === text) continue;
      this.lastNote.set(sessionId, text);
      for (const name of services) mgr.noteForService(name, text);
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
    // Listed first: a server that leaves in between is missing from the network's members.
    const containers = await this.deps.docker.listContainers({
      filters: {
        label: [`${PARENT_SESSION_LABEL}=${sessionId}`, `${COMPOSE_PROJECT_LABEL}=${composeProjectName(sessionId)}`],
      },
    });
    let info: Docker.NetworkInspectInfo;
    try {
      info = await this.deps.docker.getNetwork(networkName).inspect();
    } catch (err) {
      if (statusCode(err) === 404) return undefined;
      throw err;
    }
    const closed = info.Internal === true && info.EnableIPv6 !== true
      && info.Options?.["com.docker.network.bridge.inhibit_ipv4"] === "true";
    if (!closed) {
      console.warn(`[preview-relay] ${networkName} is not an internal network without a host address; left out`);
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
    const servers = containers
      .filter((c) => services.has(c.Labels?.[SERVICE_NAME_LABEL] ?? ""))
      .map((c) => addressOf(c.Id))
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
    return this.deps.docker.getContainer((this.deps.selfId ?? os.hostname)()).inspect();
  }

  private async readBindings(): Promise<string[]> {
    const addresses = new Set(publishedAddresses(await this.inspectSelf()));
    const host = await this.deps.tailnetHost();
    this.tailnetName = host?.split(":")[0];
    const tailnet = host ? tailnetAddress(host) : undefined;
    if (tailnet && !addresses.has("0.0.0.0")) addresses.add(tailnet);
    if (addresses.size === 0) throw new Error("ShipIt is not published on an IPv4 address of this machine");
    return [...addresses].sort();
  }

  // --- Building it --------------------------------------------------------

  private async converge(wanted: SessionNetwork[]): Promise<void> {
    const bindings = await this.readBindings();
    if (this.relay && (this.relay.ended || this.relay.bindings !== bindings.join(" "))) await this.tearDown();
    this.relay ??= await this.launch(bindings);
    const relay = this.relay;

    // Leaving comes first and is complete, rules included, before anything joins: Docker reuses
    // both the interface's name and the network's range.
    const isSame = (s: SessionNetwork): boolean => relay.attached.get(s.sessionId)?.networkId === s.networkId
      && s.relayAddress !== undefined && relay.attached.get(s.sessionId)?.relayAddress === s.relayAddress;
    const staying = wanted.filter(isSame);
    const leaving = [...relay.attached.values()].filter((a) => !staying.some((s) => s.sessionId === a.sessionId));
    if (leaving.length > 0) {
      await this.apply(relay, staying);
      for (const session of leaving) await this.leave(relay, session);
    }

    const joining = wanted.filter((s) => !isSame(s));
    for (const session of joining) {
      await this.deps.docker.getNetwork(session.networkId).connect({ Container: relay.id });
      relay.attached.set(session.sessionId, session);
    }
    if (joining.length === 0) {
      await this.apply(relay, staying);
      return;
    }
    // Read again: the relay's own addresses exist only now, and a server can have moved.
    const now = (await this.readSessions()).filter((s) => relay.attached.get(s.sessionId)?.networkId === s.networkId);
    for (const session of now) {
      if (!session.relayAddress) throw new Error(`the relay got no address on ${session.networkName}`);
      this.refuse(`${session.relayAddress}/32`);
      relay.attached.set(session.sessionId, session);
    }
    await this.apply(relay, now);
    if (now.length < relay.attached.size) this.again = true;
  }

  private async leave(relay: RunningRelay, session: SessionNetwork): Promise<void> {
    try {
      await this.deps.docker.getNetwork(session.networkId).disconnect({ Container: relay.id, Force: true });
    } catch (err) {
      if (![403, 404].includes(statusCode(err)) && !/not connected/i.test(getErrorMessage(err))) throw err;
    }
    relay.attached.delete(session.sessionId);
    if (session.relayAddress) this.stopRefusing(`${session.relayAddress}/32`);
  }

  private refuse(cidr: string): void {
    if (!registerUntrustedContainerNetwork(cidr)) throw new Error(`ShipIt cannot refuse ${cidr} at its own API`);
    this.refused.add(cidr);
  }

  private stopRefusing(cidr: string): void {
    unregisterUntrustedContainerNetwork(cidr);
    this.refused.delete(cidr);
  }

  private async launch(bindings: string[]): Promise<RunningRelay> {
    const { docker, port, stackName } = this.deps;
    await this.removeLeftovers();
    const labels = { ...stackLabel(stackName), [PREVIEW_RELAY_LABEL]: "true" };
    await docker.createNetwork({ Name: this.name, Driver: "bridge", EnableIPv6: false, Labels: labels });
    const network = await docker.getNetwork(this.name).inspect() as Docker.NetworkInspectInfo;
    const subnets = (network.IPAM?.Config ?? []).map((c) => c.Subnet).filter((s): s is string => Boolean(s));
    if (subnets.length === 0) throw new Error("the relay's network has no address range");
    for (const subnet of subnets) this.refuse(subnet);

    const ports = [`${port}/tcp`, `${port}/udp`];
    const container = await docker.createContainer({
      name: this.name,
      Image: this.deps.image,
      Entrypoint: ["/usr/local/bin/preview-relay"],
      User: RELAY_USER,
      Env: [`PREVIEW_RELAY_PORT=${port}`],
      Labels: labels,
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
        PidsLimit: 64,
        Memory: 256 * 1024 * 1024,
        MemorySwap: 256 * 1024 * 1024,
        // A restart by Docker would come up in a new namespace, without the firewall.
        RestartPolicy: { Name: "no" },
        LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } },
      },
    });
    const stdin = await attachStdio(docker, container.id);
    const relay: RunningRelay = {
      container, id: container.id, publishedAddress: "", bindings: bindings.join(" "), stdin,
      ended: false, listening: false, revision: 0, answers: new Map(), firewall: "", list: "", attached: new Map(),
    };
    this.follow(relay);
    await container.start();
    const info = await container.inspect();
    const address = info.NetworkSettings.Networks[this.name]?.IPAddress ?? "";
    if (!isValidIp(address)) throw new Error("the relay got no address on its own network");
    relay.publishedAddress = address;
    // Everything is closed before the first session network is attached.
    await this.applyFirewall(relay, []);
    return relay;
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
      // A relay that keeps ending must not be rebuilt in a tight loop.
      this.failedUntil = Date.now() + (this.deps.retryMinMs ?? RETRY_MIN_MS);
      console.warn("[preview-relay] the relay ended");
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
    if (!relay.listening) await this.applyFirewall(relay, sessions);
    await this.applyList(relay, sessions);
    relay.listening = true;
    await this.applyFirewall(relay, sessions);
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
  }

  private async applyFirewall(relay: RunningRelay, sessions: SessionNetwork[]): Promise<void> {
    const rules = sessions.map((s) => `${s.relayAddress}|${s.shipitAddress}|${s.servers.join(",")}`).join(" ");
    if (relay.firewall === `rules:${rules}`) return;
    const helper = await this.deps.docker.createContainer({
      Image: this.deps.image,
      Entrypoint: ["/usr/local/bin/relay-firewall.sh"],
      Labels: { ...stackLabel(this.deps.stackName), [EGRESS_SIDECAR_MARKER_LABEL]: "true" },
      Env: [`RELAY_PORT=${this.deps.port}`, `RELAY_PUBLISHED=${relay.publishedAddress}`, `RELAY_SESSIONS=${rules}`],
      HostConfig: { NetworkMode: `container:${relay.id}`, CapAdd: ["NET_ADMIN"], AutoRemove: false },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await helper.start();
      const { StatusCode } = await Promise.race([
        helper.wait() as Promise<{ StatusCode: number }>,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("the relay's firewall helper did not finish")), HELPER_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      if (StatusCode !== 0) {
        const logs = (await helper.logs({ stdout: true, stderr: true, tail: 20 })).toString("utf-8").replace(/[^\x20-\x7e\n]/g, "");
        throw new Error(`the relay's firewall helper exited ${StatusCode}: ${logs.trim()}`);
      }
    } finally {
      if (timer) clearTimeout(timer);
      try { await helper.remove({ force: true }); } catch { /* already gone */ }
    }
    relay.firewall = `rules:${rules}`;
  }

  // --- Taking it away -----------------------------------------------------

  private async tearDown(): Promise<void> {
    const relay = this.relay;
    this.relay = null;
    if (!relay && this.refused.size === 0) return;
    try {
      await this.removeLeftovers();
    } catch (err) {
      console.warn("[preview-relay] could not remove the relay:", getErrorMessage(err));
      return;
    }
    relay?.stdin.destroy();
    // Only now: until the container is gone it still holds these addresses.
    for (const cidr of this.refused) this.stopRefusing(cidr);
  }

  private async removeLeftovers(): Promise<void> {
    await removePreviewRelay(this.deps.docker, this.deps.stackName);
  }
}

function relayName(stackName: string | undefined): string {
  return stackName ? `shipit-preview-relay-${stackName}` : "shipit-preview-relay";
}

/** Also for ShipIt's start, before the sweeps: a relay of an earlier process holds session networks. */
export async function removePreviewRelay(docker: Docker, stackName: string | undefined): Promise<void> {
  const name = relayName(stackName);
  for (const leftover of [docker.getContainer(name), docker.getNetwork(name)]) {
    try {
      await leftover.remove({ force: true });
    } catch (err) {
      if (statusCode(err) !== 404) throw err;
    }
  }
}

function statusCode(err: unknown): number {
  return err && typeof err === "object" && "statusCode" in err ? Number(err.statusCode) : 0;
}
