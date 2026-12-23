import { Duplex, PassThrough } from "node:stream";
import type Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearUntrustedContainerNetworks, isUntrustedContainerIp } from "./api-container-guard.js";
import { composeProjectName } from "./compose-stack-reaper.js";
import { PreviewRelay, pinPreviewRelayImage, previewRelayImage, previewRelayPort, publishedAddresses, type PreviewRelayDeps } from "./preview-relay.js";
import { withoutPreviewRelay } from "./preview-relay-hooks.js";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const RELAY = "shipit-preview-relay-test";

function notFound(): Error {
  return Object.assign(new Error("no such object"), { statusCode: 404 });
}

interface FakeNetwork { relayLabel?: boolean; id: string; internal: boolean; noHostAddress: boolean; prefix: string; next: number; members: Map<string, string> }

/** The parts of Docker the relay uses, and the order it uses them in. */
class FakeDocker {
  readonly log: string[] = [];
  readonly networks = new Map<string, FakeNetwork>();
  /** `holds` is a namespace holder's service; `on` is the container whose network the service uses. */
  services: { id: string; session: string; service?: string; oneOff?: boolean; holds?: string; on?: string }[] = [];
  image = 1;
  removalFails = false;
  disconnectFails = false;
  /** Set to make every later read of ShipIt's own container, or join, wait. */
  selfGate: Promise<void> | undefined;
  joinGate: Promise<void> | undefined;
  leaveGate: Promise<void> | undefined;
  /** Set to make the next firewall helper wait. */
  firewallGate: Promise<void> | undefined;
  relayRunning = false;
  relayStream: Duplex | undefined;
  relayOptions: Docker.ContainerCreateOptions | undefined;
  firewallExit = 0;
  startError: Error | undefined;
  ports: unknown = { "4123/tcp": [{ HostIp: "127.0.0.1", HostPort: "4123" }] };
  private count = 0;

  addNetwork(name: string, prefix: string, overrides: Partial<FakeNetwork> = {}): FakeNetwork {
    const network = { id: `net-${++this.count}`, internal: true, noHostAddress: true, prefix, next: 1, members: new Map(), ...overrides };
    this.networks.set(name, network);
    return network;
  }

  join(name: string, id: string): void {
    const network = this.find(name)!;
    network.members.set(id, `${network.prefix}.${++network.next}`);
  }

  addService(session: string, service: string, oneOff = false): string {
    const id = `c-${service}-${++this.count}`;
    this.services.push({ id, session, service, oneOff });
    this.join(`shipit-session-${session}`, id);
    return this.find(`shipit-session-${session}`)!.members.get(id)!;
  }

  addHolder(session: string, holds: string | undefined): { id: string; address: string } {
    const id = `c-holder-${++this.count}`;
    this.services.push({ id, session, ...(holds ? { holds } : {}) });
    this.join(`shipit-session-${session}`, id);
    return { id, address: this.find(`shipit-session-${session}`)!.members.get(id)! };
  }

  addServiceOn(session: string, service: string, on: string): void {
    this.services.push({ id: `c-${service}-${++this.count}`, session, service, on });
  }

  removeService(session: string, service: string): void {
    for (const s of this.services.filter((x) => x.session === session && x.service === service)) {
      this.find(`shipit-session-${session}`)?.members.delete(s.id);
    }
    this.services = this.services.filter((s) => s.session !== session || s.service !== service);
  }

  private find(ref: string): FakeNetwork | undefined {
    return this.networks.get(ref) ?? [...this.networks.values()].find((n) => n.id === ref);
  }

  private nameOf(ref: string): string {
    return [...this.networks].find(([name, n]) => name === ref || n.id === ref)?.[0] ?? ref;
  }

  readonly client = {
    modem: {
      dial: (_options: unknown, done: (err: Error | null, stream: Duplex) => void) => {
        this.relayStream = new Duplex({
          read: () => undefined,
          write: (chunk: Buffer, _encoding, next) => {
            const { rev, sessions } = JSON.parse(chunk.toString()) as { rev: number; sessions: { id: string; servers: string[] }[] };
            this.log.push(`list ${sessions.map((s) => `${s.id[0]}:${s.servers.join(",")}`).join(" ") || "-"}`);
            this.relayStream!.push(`applied ${rev}\n`);
            next();
          },
        });
        done(null, this.relayStream);
      },
      demuxStream: (stream: Duplex, out: PassThrough) => { stream.on("data", (chunk: Buffer) => out.write(chunk)); },
    },
    getImage: (name: string) => ({
      inspect: async () => {
        if (!this.image) throw notFound();
        return { Id: `sha256:${name}-${this.image}` };
      },
    }),
    listNetworks: async () => [...this.networks].filter(([, n]) => n.relayLabel).map(([Name, n]) => ({ Id: n.id, Name })),
    listContainers: async ({ filters }: { filters: { label: string[] } }) => (filters.label[0] === "shipit-egress-preview-relay=true"
      ? (this.relayRunning ? [{ Id: "relay-id" }] : [])
      : this.services
      .filter((s) => filters.label.includes(`shipit-parent-session=${s.session}`)
        && filters.label.includes(`com.docker.compose.project=${composeProjectName(s.session)}`))
      .map((s) => ({
        Id: s.id,
        HostConfig: { NetworkMode: s.on ? `container:${s.on}` : `shipit-session-${s.session}` },
        Labels: {
          ...(s.service ? { "shipit-service-name": s.service, "com.docker.compose.oneoff": s.oneOff ? "True" : "False" } : {}),
          ...(s.holds ? { "shipit-egress-netns-holder": s.holds } : {}),
        },
      }))),
    createNetwork: async ({ Name }: { Name: string }) => {
      this.log.push("create network");
      this.addNetwork(Name, "10.9.9", { internal: false, relayLabel: true });
    },
    getNetwork: (ref: string) => ({
      inspect: async () => {
        const network = this.find(ref);
        if (!network) throw notFound();
        return {
          Id: network.id, Internal: network.internal, EnableIPv6: false,
          Options: network.noHostAddress ? { "com.docker.network.bridge.inhibit_ipv4": "true" } : {},
          IPAM: { Config: [{ Subnet: `${network.prefix}.0/24` }] },
          Containers: Object.fromEntries([...network.members].map(([id, ip]) => [id, { IPv4Address: `${ip}/24` }])),
        };
      },
      connect: async ({ Container }: { Container: string }) => {
        await this.joinGate;
        if (!this.find(ref)) throw notFound();
        this.log.push(`join ${this.nameOf(ref).replace("shipit-session-", "")[0]}`);
        this.join(ref, Container);
      },
      disconnect: async ({ Container }: { Container: string }) => {
        if (!this.find(ref)) throw notFound();
        await this.leaveGate;
        if (this.disconnectFails) throw Object.assign(new Error("denied"), { statusCode: 403 });
        this.log.push(`leave ${this.nameOf(ref).replace("shipit-session-", "")[0]}`);
        this.find(ref)!.members.delete(Container);
      },
      remove: async () => {
        if (!this.networks.delete(this.nameOf(ref))) throw notFound();
      },
    }),
    createContainer: async (options: Docker.ContainerCreateOptions) => {
      if (options.name === RELAY) {
        this.relayOptions = options;
        return this.client.getContainer("relay-id");
      }
      const env = Object.fromEntries((options.Env ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
      this.log.push(`firewall ${env.RELAY_SESSIONS || "-"}`);
      return {
        start: async () => undefined,
        wait: async () => {
          await this.firewallGate;
          return { StatusCode: this.firewallExit };
        },
        logs: async () => Buffer.from("no iptables"),
        remove: async () => undefined,
      };
    },
    getContainer: (ref: string) => ({
      id: ref,
      start: async () => {
        if (this.startError) throw this.startError;
        this.log.push("start relay");
        this.relayRunning = true;
        this.join(RELAY, "relay-id");
      },
      inspect: async () => {
        if (ref === "relay-id") return { NetworkSettings: { Networks: { [RELAY]: { IPAddress: this.find(RELAY)!.members.get("relay-id") } } } };
        await this.selfGate;
        return { Id: "shipit-id", NetworkSettings: { Ports: this.ports } };
      },
      remove: async () => {
        if (!this.relayRunning) throw notFound();
        if (this.removalFails) throw new Error("docker is busy");
        this.log.push("remove relay");
        this.relayRunning = false;
        for (const network of this.networks.values()) network.members.delete("relay-id");
      },
    }),
  };
}

describe("PreviewRelay", () => {
  let docker: FakeDocker;
  let relay: PreviewRelay | undefined;
  let marks: Record<string, string[]>;
  let notes: string[];

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    docker = new FakeDocker();
    for (const [id, prefix] of [[A, "10.1.1"], [B, "10.1.2"]] as const) {
      docker.addNetwork(`shipit-session-${id}`, prefix);
      docker.join(`shipit-session-${id}`, "shipit-id");
    }
    marks = { [A]: [], [B]: [] };
    notes = [];
  });

  afterEach(async () => {
    await relay?.stop();
    relay = undefined;
    clearUntrustedContainerNetworks();
    vi.restoreAllMocks();
  });

  async function start(overrides: Partial<PreviewRelayDeps> = {}): Promise<PreviewRelay> {
    relay = new PreviewRelay({
      docker: docker.client as unknown as Docker,
      serviceManagers: new Map([A, B].map((id) => [id, {
        webrtcServices: () => marks[id]!,
        noteForService: (name: string, text: string) => { notes.push(`${name}: ${text}`); },
      }])),
      password: (id) => `password-${id}`,
      tailnetHost: async () => undefined,
      image: "sidecar",
      port: 4125,
      stackName: "test",
      ownPort: 4123,
      firewallAvailable: () => true,
      selfId: () => "self",
      coalesceMs: 0,
      retryMinMs: 20,
      ...overrides,
    });
    await relay.start();
    return relay;
  }

  /** The steps since the last call, once they stop. */
  async function steps(): Promise<string[]> {
    let seen = -1;
    while (seen !== docker.log.length) {
      seen = docker.log.length;
      await new Promise((resolve) => { setTimeout(resolve, 15); });
    }
    return docker.log.splice(0);
  }

  it("asks Docker for nothing while no project has the mark", async () => {
    docker.addService(A, "livekit");
    const r = await start();
    r.request();
    expect(await steps()).toEqual([]);
    expect(r.forPage(A)).toBeUndefined();
  });

  it("closes everything before it joins a session network, and opens it before it listens", async () => {
    const server = docker.addService(A, "livekit");
    docker.addService(A, "database");
    marks[A] = ["livekit"];
    await start();
    expect(await steps()).toEqual([
      "create network", "start relay", "firewall -", "join a",
      `firewall 10.1.1.5|10.1.1.2|${server}`, `list a:${server}`,
    ]);
    expect(notes).toEqual(["livekit: Live video: the relay is ready on port 4125 (UDP and TCP)."]);
  });

  it("has no rights, no mounts, no password in its settings, and no label that gives it to a session", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    await start();
    await steps();
    const options = docker.relayOptions!;
    expect(options.User).toBe("913:913");
    expect(options.HostConfig).toMatchObject({
      CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], ReadonlyRootfs: true, RestartPolicy: { Name: "no" },
      PortBindings: {
        "4125/tcp": [{ HostIp: "127.0.0.1", HostPort: "4125" }], "4125/udp": [{ HostIp: "127.0.0.1", HostPort: "4125" }],
      },
    });
    expect(options.HostConfig?.Binds).toBeUndefined();
    expect(options.Labels).toEqual({ "shipit-stack": "test", "shipit-egress-preview-relay": "true" });
    expect(JSON.stringify(options)).not.toContain("password-");
  });

  it("takes a lost server off the list before the rules, and leaves a session that has none", async () => {
    docker.addService(A, "livekit");
    const other = docker.addService(B, "sfu");
    marks[A] = ["livekit"];
    marks[B] = ["sfu"];
    const r = await start();
    await steps();
    docker.removeService(A, "livekit");
    r.request();
    const after = await steps();
    expect(after).toEqual([`list b:${other}`, expect.stringMatching(/^firewall 10\.1\.2\.\d+\|/), "leave a"]);
  });

  it("does not take a one-off container of the marked service for the media server", async () => {
    docker.addService(A, "livekit", true);
    marks[A] = ["livekit"];
    await start();
    expect(await steps()).toEqual([]);
  });

  it("opens a namespace holder's address only while the marked service runs on it, and follows a new holder", async () => {
    const first = docker.addHolder(A, "livekit");
    docker.addServiceOn(A, "livekit", first.id);
    const other = docker.addService(B, "sfu");
    marks[A] = ["livekit"];
    marks[B] = ["sfu"];
    const r = await start();
    expect(await steps()).toContain(`list a:${first.address} b:${other}`);

    // The replaced holder stays until its service has stopped.
    const second = docker.addHolder(A, "livekit");
    r.request();
    expect(await steps()).toEqual([]);
    docker.removeService(A, "livekit");
    docker.addServiceOn(A, "livekit", second.id);
    r.request();
    expect(await steps()).toContain(`list a:${second.address} b:${other}`);

    docker.removeService(A, "livekit");
    r.request();
    const stopped = await steps();
    expect(stopped).toContain(`list b:${other}`);
    expect(stopped).toContain("leave a");
  });

  it("closes a lost server before it waits for another session's network", async () => {
    const kept = docker.addService(A, "livekit");
    docker.addService(A, "sfu");
    marks[A] = ["livekit", "sfu"];
    const r = await start();
    await steps();
    docker.removeService(A, "sfu");
    const added = docker.addService(A, "sfu");
    docker.addService(B, "sfu");
    marks[B] = ["sfu"];
    let joined = (): void => undefined;
    docker.joinGate = new Promise((resolve) => { joined = resolve; });
    r.request();
    expect(await steps()).toEqual([`list a:${kept}`, expect.stringMatching(/^firewall /)]);
    marks[A] = ["livekit"];
    joined();
    const after = await steps();
    expect(after).toContain("join b");
    expect(after.join()).not.toContain(added);
  });

  it("does not open a server that loses its mark while the relay leaves another network", async () => {
    docker.addService(A, "livekit");
    docker.addService(B, "sfu");
    marks[A] = ["livekit"];
    marks[B] = ["sfu"];
    const r = await start();
    await steps();
    const added = docker.addService(A, "sfu");
    marks[A] = ["livekit", "sfu"];
    marks[B] = [];
    let left = (): void => undefined;
    docker.leaveGate = new Promise((resolve) => { left = resolve; });
    r.request();
    await steps();
    marks[A] = ["livekit"];
    left();
    const after = await steps();
    expect(after).toContain("leave b");
    expect(after.join()).not.toContain(added);
  });

  it("does not open the network of another service, or of a container that is no holder, for the marked one", async () => {
    marks[A] = ["livekit", "sfu"];
    docker.addServiceOn(A, "livekit", docker.addHolder(A, "database").id);
    docker.addServiceOn(A, "sfu", docker.addHolder(A, undefined).id);
    await start();
    expect(await steps()).toEqual([]);
  });

  it("uses the image that had the name when ShipIt started, or none", async () => {
    const client = docker.client as unknown as Docker;
    await pinPreviewRelayImage(client, "sidecar");
    docker.image = 2;
    expect(previewRelayImage()).toBe("sha256:sidecar-1");
    docker.image = 0;
    await pinPreviewRelayImage(client, "sidecar");
    docker.image = 3;
    expect(previewRelayImage()).toBeUndefined();
  });

  it("removes only its own network, not one that carries its label under another name", async () => {
    const foreign = docker.addNetwork("mine", "10.7.7", { relayLabel: true });
    foreign.members.set("a-container", "10.7.7.2");
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    await start();
    expect(await steps()).toContain("start relay");
    expect(docker.networks.has("mine")).toBe(true);
  });

  it("follows a server to its new address without leaving the network", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    const r = await start();
    await steps();
    docker.removeService(A, "livekit");
    const moved = docker.addService(A, "livekit");
    r.request();
    expect(await steps()).toEqual([`list a:${moved}`, `firewall 10.1.1.4|10.1.1.2|${moved}`]);
  });

  // Docker reuses the interface's name and the range, so no rule of the old network may be left.
  it("removes a replaced network's rules before it joins the new one", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    const r = await start();
    await steps();
    docker.networks.delete(`shipit-session-${A}`);
    docker.services = [];
    docker.addNetwork(`shipit-session-${A}`, "10.1.1");
    docker.join(`shipit-session-${A}`, "shipit-id");
    docker.addService(A, "livekit");
    r.request();
    const after = await steps();
    expect(after.slice(0, 3)).toEqual(["list -", "firewall -", "join a"]);
    expect(after.at(-1)).toMatch(/^firewall 10\.1\.1/);
  });

  it.each([
    ["has a way out", { internal: false }],
    ["gives the machine an address", { noHostAddress: false }],
  ])("does not join a session network that %s", async (_name, overrides) => {
    docker.addNetwork(`shipit-session-${A}`, "10.1.1", overrides);
    docker.join(`shipit-session-${A}`, "shipit-id");
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    await start();
    expect(await steps()).toEqual([]);
  });

  it("waits for ShipIt to join a session network first, because its address must be refused there", async () => {
    docker.networks.get(`shipit-session-${A}`)!.members.clear();
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    const r = await start();
    expect(await steps()).toEqual([]);
    docker.join(`shipit-session-${A}`, "shipit-id");
    r.request();
    expect(await steps()).toContain("join a");
  });

  it("is refused at ShipIt's own API on each of its addresses, for as long as it exists", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    const r = await start();
    await steps();
    const address = docker.networks.get(`shipit-session-${A}`)!.members.get("relay-id")!;
    expect(isUntrustedContainerIp(address)).toBe(true);
    expect(isUntrustedContainerIp("10.9.9.2")).toBe(true);
    expect(isUntrustedContainerIp("10.1.1.2")).toBe(false);
    marks[A] = [];
    r.request();
    expect(await steps()).toEqual(["remove relay"]);
    expect(isUntrustedContainerIp(address)).toBe(false);
    expect(isUntrustedContainerIp("10.9.9.2")).toBe(false);
  });

  it("stays refused at the API while Docker does not take it off a network", async () => {
    docker.addService(A, "livekit");
    docker.addService(B, "sfu");
    marks[A] = ["livekit"];
    marks[B] = ["sfu"];
    const r = await start();
    await steps();
    const address = docker.networks.get(`shipit-session-${A}`)!.members.get("relay-id")!;
    docker.disconnectFails = true;
    docker.removalFails = true;
    marks[A] = [];
    r.request();
    await vi.waitFor(() => { expect(notes.at(-1)).toContain("sfu: Live video does not work"); });
    expect(isUntrustedContainerIp(address)).toBe(true);
    docker.disconnectFails = false;
    docker.removalFails = false;
    await vi.waitFor(() => { expect(isUntrustedContainerIp(address)).toBe(false); });
  });

  it("ends the relay and keeps trying when Docker does not remove it, also without a mark", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    const r = await start();
    await steps();
    docker.removalFails = true;
    marks[A] = [];
    r.request();
    await vi.waitFor(() => { expect(docker.relayStream!.destroyed).toBe(true); });
    expect(docker.relayRunning).toBe(true);
    docker.removalFails = false;
    await vi.waitFor(() => { expect(docker.relayRunning).toBe(false); });
  });

  it("removes the relay when the firewall cannot be installed, says so, and tries again", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    docker.firewallExit = 1;
    await start();
    await vi.waitFor(() => { expect(docker.log).toContain("remove relay"); });
    expect(docker.log.filter((s) => s.startsWith("list"))).toEqual([]);
    expect(notes[0]).toContain("livekit: Live video does not work: the relay could not start");
    docker.firewallExit = 0;
    await vi.waitFor(() => { expect(notes.at(-1)).toContain("the relay is ready"); });
  });

  it("names the port and the setting when another program has the port", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    docker.startError = new Error("Bind for 127.0.0.1:4125 failed: port is already allocated");
    await start();
    await vi.waitFor(() => { expect(notes[0]).toMatch(/port 4125 .* in use .*SHIPIT_PREVIEW_RELAY_PORT/); });
  });

  it("is built again when it ends, and when ShipIt's own addresses change", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    const forwarder: { host?: string } = {};
    const r = await start({ tailnetHost: async () => forwarder.host });
    await steps();
    docker.relayStream!.destroy();
    await vi.waitFor(() => { expect(docker.log.filter((s) => s === "start relay")).toHaveLength(1); });
    await steps();
    forwarder.host = "100-64-0-7.sslip.io:4123";
    r.request();
    expect(await steps()).toContain("start relay");
    expect(docker.relayOptions!.HostConfig!.PortBindings).toMatchObject({
      "4125/udp": [{ HostIp: "100.64.0.7", HostPort: "4125" }, { HostIp: "127.0.0.1", HostPort: "4125" }],
    });
    expect(r.forPage(A)).toEqual({
      port: 4125, hosts: ["100-64-0-7.sslip.io"], username: A, credential: `password-${A}`,
    });
  });

  it("waits before it builds a new one also when the relay ends during a pass", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    const r = await start({ retryMinMs: 300 });
    await steps();
    docker.addService(B, "sfu");
    marks[B] = ["sfu"];
    let open = (): void => undefined;
    docker.firewallGate = new Promise((resolve) => { open = resolve; });
    r.request();
    await vi.waitFor(() => { expect(docker.log.at(-1)).toMatch(/^firewall/); });
    docker.relayStream!.destroy();
    docker.firewallGate = undefined;
    open();
    expect(await steps()).not.toContain("start relay");
    await vi.waitFor(() => { expect(docker.log).toContain("start relay"); });
  });

  it("stays off a network while other code holds it, and comes back", async () => {
    docker.addService(A, "livekit");
    docker.addService(B, "sfu");
    marks[A] = ["livekit"];
    marks[B] = ["sfu"];
    const r = await start();
    await steps();
    await withoutPreviewRelay(A, async () => {
      r.request();
      await steps();
      expect(docker.networks.get(`shipit-session-${A}`)!.members.has("relay-id")).toBe(false);
      expect(docker.networks.get(`shipit-session-${B}`)!.members.has("relay-id")).toBe(true);
    });
    expect(await steps()).toContain("join a");
  });

  it("lets a held network go while other events keep the relay busy", async () => {
    docker.addService(A, "livekit");
    docker.addService(B, "sfu");
    marks[A] = ["livekit"];
    marks[B] = ["sfu"];
    const r = await start();
    await steps();
    const noise = setInterval(() => r.request(), 1);
    try {
      await withoutPreviewRelay(A, async () => {
        expect(docker.networks.get(`shipit-session-${A}`)!.members.has("relay-id")).toBe(false);
      });
    } finally {
      clearInterval(noise);
    }
    expect(docker.log).not.toContain("remove relay");
  });

  it("does not join a network that is held since the pass began, also when the mark is gone", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    const r = await start();
    await steps();
    docker.addService(B, "sfu");
    marks[B] = ["sfu"];
    r.request();
    await new Promise((resolve) => { setTimeout(resolve, 2); });
    let open = (): void => undefined;
    docker.selfGate = new Promise((resolve) => { open = resolve; });
    marks[B] = [];
    await withoutPreviewRelay(B, async () => {
      docker.selfGate = undefined;
      open();
      await steps();
      expect(docker.networks.get(`shipit-session-${B}`)!.members.has("relay-id")).toBe(false);
    });
  });

  it("waits for a join that is under way before it lets the network go", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    let open = (): void => undefined;
    docker.joinGate = new Promise((resolve) => { open = resolve; });
    await start();
    await vi.waitFor(() => { expect(docker.log).toContain("firewall -"); });
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    const work = vi.fn(async () => {
      expect(docker.networks.get(`shipit-session-${A}`)!.members.has("relay-id")).toBe(false);
    });
    const held = withoutPreviewRelay(A, work);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    expect(work).not.toHaveBeenCalled();
    docker.joinGate = undefined;
    open();
    await held;
    expect(work).toHaveBeenCalledOnce();
  });

  it("does not name another session in a service's log", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    docker.startError = new Error(`network shipit-session-${B} is broken`);
    await start();
    await vi.waitFor(() => { expect(notes).toHaveLength(1); });
    expect(notes[0]).not.toContain(B);
  });

  it("ends a relay that cannot leave a held network in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      docker.addService(A, "livekit");
      docker.addService(B, "sfu");
      marks[A] = ["livekit"];
      marks[B] = ["sfu"];
      await start();
      await vi.waitFor(() => { expect(notes).toHaveLength(2); });
      let open = (): void => undefined;
      docker.firewallGate = new Promise((resolve) => { open = resolve; });
      const work = vi.fn(async () => undefined);
      const held = withoutPreviewRelay(A, work);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(work).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      await held;
      expect(docker.relayRunning).toBe(false);
      expect(work).toHaveBeenCalledOnce();
      docker.firewallGate = undefined;
      open();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still serves the page when the key cannot be read", async () => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    const r = await start({ password: () => { throw new Error("disk is full"); } });
    expect(r.forPage(A)).toBeUndefined();
    expect(notes).toContain("livekit: Live video does not work: ShipIt could not read its key (disk is full).");
  });

  it("knows the tailnet name before the first relay runs", async () => {
    marks[A] = ["livekit"];
    const r = await start({ tailnetHost: async () => "100-64-0-7.sslip.io:4123" });
    expect(r.forPage(A)?.hosts).toEqual(["100-64-0-7.sslip.io"]);
  });

  it.each([
    ["no image", { image: undefined }, "egress sidecar image was not on this machine"],
    ["no firewall", { firewallAvailable: () => false }, "cannot run ShipIt's firewall"],
    ["no usable port", { port: null }, "SHIPIT_PREVIEW_RELAY_PORT must be"],
  ])("does not run with %s, and says why", async (_name, overrides, reason) => {
    docker.addService(A, "livekit");
    marks[A] = ["livekit"];
    const r = await start(overrides);
    await vi.waitFor(() => { expect(notes[0]).toContain(reason); });
    expect(docker.log).toEqual([]);
    expect(r.forPage(A)).toBeUndefined();
  });
});

describe("the relay's addresses", () => {
  const inspect = (...ips: string[]): unknown => ({
    NetworkSettings: { Ports: { "4123/tcp": ips.map((HostIp) => ({ HostIp })), "5173/tcp": [{ HostIp: "192.0.2.7" }] } },
  });

  it("are the ones ShipIt is published on", () => {
    expect(publishedAddresses(inspect("127.0.0.1", "100.64.0.7", "127.0.0.1"), 4123)).toEqual(["100.64.0.7", "127.0.0.1"]);
    expect(publishedAddresses(inspect("0.0.0.0", "::"), 4123)).toEqual(["0.0.0.0"]);
    expect(publishedAddresses(inspect("::1"), 4123)).toEqual([]);
    expect(publishedAddresses({}, 4123)).toEqual([]);
  });

  it("use one port, which the installation can change", () => {
    expect(previewRelayPort({})).toBe(4125);
    expect(previewRelayPort({ SHIPIT_PREVIEW_RELAY_PORT: " 5000 " })).toBe(5000);
    for (const bad of ["80", "49152", "x", "5000.5"]) {
      expect(previewRelayPort({ SHIPIT_PREVIEW_RELAY_PORT: bad })).toBeNull();
    }
  });
});
